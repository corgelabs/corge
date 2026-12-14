import { setMaxListeners } from 'node:events'
import type { DocumentReference, Timestamp } from 'firebase-admin/firestore'
import { CORGE_CONFIG } from '../config'
import type { Corge } from '../index'
import type { RouteMode } from '../router'
import type { Duration } from '../utils'
import { maybeHydrateStepValue, maybeOffloadStepValue, offloadCumulativeSteps } from './claim-check'
import {
  ReplayCompleteSignal, TaskYieldSignal, type CreateStepRunnerOptions, type RollbackLeg, type StepContext,
  type StepFn, type StepMapOptions, type StepOptions, type StepRunner, type StepSpec, type TaskProgressUpdate,
  type WorkflowTargetRef
} from './schema'
import {
  abortableSleep, createStaleEpochError, executeCompensateState, isFencedOut, registerStepCommitHook,
  resolveTargetName, runSerializedCompensation, runStepWithRetry, type StepRunnerState
} from './utils'

type InvokeChildWorkflowFn = (
  targetName: string,
  input: unknown,
  options?: { timeout?: Duration; dedupeKey?: string; wait?: boolean; signal?: AbortSignal }
) => Promise<unknown>

export class TaskStepsEngine {
  readonly #corge: Corge
  readonly #invokeChildWorkflow: InvokeChildWorkflowFn

  constructor(corgeClient: Corge, invokeChildWorkflow: InvokeChildWorkflowFn) {
    this.#corge = corgeClient
    this.#invokeChildWorkflow = invokeChildWorkflow
  }

  maybeOffloadStepValue = (
    docRef: DocumentReference | undefined, stepId: string, val: unknown, isDev = false, forceOffload = false
  ): Promise<unknown> => maybeOffloadStepValue(this.#corge, docRef, stepId, val, isDev, forceOffload)

  maybeHydrateStepValue = <T>(raw: unknown, taskId?: string, isDev = false): Promise<T> =>
    maybeHydrateStepValue<T>(this.#corge, raw, taskId, isDev)

  allWithRollback = async <T extends readonly unknown[]>(
    legs: { [K in keyof T]: RollbackLeg<T[K]> }
  ): Promise<T> => {
    const settled = await Promise.allSettled(legs.map((l) => Promise.resolve().then(() => l.fn())))
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected')
    if (failed) {
      await Promise.allSettled(
        settled.map((s, i) =>
          s.status === 'fulfilled' && legs[i]?.rollback
            ? Promise.resolve().then(() => legs[i]!.rollback!(s.value))
            : undefined
        )
      )
      throw failed.reason
    }
    return settled.map((s) => (s as PromiseFulfilledResult<unknown>).value) as unknown as T
  }

  #assertNotFenced = (s: StepRunnerState): void => {
    if (s.fencedError) throw s.fencedError
    if (s.wfCtx?.signal?.aborted && this.#corge.errors.isStaleWorkerEpochError(s.wfCtx.signal.reason)) {
      s.fencedError = s.wfCtx.signal.reason
      throw s.fencedError
    }
  }

  #triggerFenceAbort = (s: StepRunnerState, actualEpoch?: number, status?: string): never => {
    if (!s.fencedError) s.fencedError = createStaleEpochError(s.docRef?.id, s.claimedEpoch, actualEpoch, status)
    s.abortController?.abort(s.fencedError)
    throw s.fencedError
  }

  #runFencedPersistOnce = async (s: StepRunnerState): Promise<void> => {
    if (!s.docRef) return
    this.#assertNotFenced(s)
    await offloadCumulativeSteps(this.#corge, s.docRef, s.steps, s.isDev)
    const docRef = s.docRef
    await docRef.firestore.runTransaction(async (tx) => {
      const data = (await tx.get(docRef)).data()
      const docEpoch = typeof data?.epoch === 'number' ? data.epoch : undefined
      const docStatus = typeof data?.status === 'string' ? data.status : undefined
      if (s.claimedEpoch === undefined && docEpoch !== undefined) s.claimedEpoch = docEpoch
      if (isFencedOut(s.claimedEpoch, docEpoch, docStatus)) this.#triggerFenceAbort(s, docEpoch, docStatus)
      const patch: Record<string, unknown> = {
        steps: { ...s.steps },
        lastHeartbeatAt: Date.now(),
        ...(s.expiresAt ? { expiresAt: s.expiresAt } : {})
      }
      tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
    })
  }

  #persistSteps = (s: StepRunnerState): Promise<void> => {
    if (!s.docRef) return Promise.resolve()
    this.#assertNotFenced(s)
    if (s.activePersistPromise) {
      s.pendingPersist = true
      return s.activePersistPromise
    }
    const loop = (async () => {
      try {
        do {
          s.pendingPersist = false
          await this.#runFencedPersistOnce(s)
        } while (s.pendingPersist && !s.fencedError)
      } finally {
        s.activePersistPromise = null
      }
    })()
    loop.catch(() => {})
    s.activePersistPromise = loop
    s.writes.push(loop)
    return loop
  }

  #executeSingleStep = async <T>(
    s: StepRunnerState, flushFn: () => Promise<unknown>, stepId: string, fnOrSpec: StepSpec<T>,
    options?: StepOptions<T>, signalOverride?: AbortSignal
  ): Promise<T> => {
    this.#assertNotFenced(s)
    const fn = typeof fnOrSpec === 'function' ? fnOrSpec : fnOrSpec.fn
    const rollback = options?.rollback ?? (typeof fnOrSpec === 'function' ? undefined : fnOrSpec.rollback)
    const retry = options?.retry ?? (typeof fnOrSpec === 'function' ? undefined : fnOrSpec.retry)
    const timeout = options?.timeout ?? (typeof fnOrSpec === 'function' ? undefined : fnOrSpec.timeout)

    const registerRollback = (val: T) => {
      if (!rollback) return
      const idx = s.rollbacks.findIndex((r) => r.name === stepId)
      if (idx !== -1) s.rollbacks.splice(idx, 1)
      s.rollbacks.push({ name: stepId, run: () => rollback(val) })
    }

    if (stepId in s.steps) {
      const cached = await this.maybeHydrateStepValue<T>(s.steps[stepId], s.docRef?.id, s.isDev)
      registerRollback(cached)
      return cached
    }
    if (s.replayOnly) throw new ReplayCompleteSignal()

    if (s.canYield && s.wfCtx) {
      const budgetMs = (s.wfCtx.deadlineMs - s.wfCtx.startedAt) * CORGE_CONFIG.tasks.yieldBudgetRatio
      if (budgetMs > 0 && Date.now() - s.wfCtx.startedAt > budgetMs) {
        await flushFn()
        throw new TaskYieldSignal('yield', { delaySeconds: 0 })
      }
    }
    this.#assertNotFenced(s)

    const parentSignal = signalOverride ?? s.wfCtx?.signal
    const val = await (s.mode !== 'rest' || retry !== undefined || timeout !== undefined
      ? runStepWithRetry(
          fn, retry ?? (s.mode !== 'rest' ? 2 : 0), 1000, stepId, timeout, parentSignal,
          this.#corge.errors.parseDuration, this.#corge.errors.isNonRetryableError
        )
      : fn({ signal: parentSignal ?? new AbortController().signal, attempt: 1, stepId }))

    this.#assertNotFenced(s)
    registerRollback(val)
    s.steps[stepId] = await this.maybeOffloadStepValue(s.docRef, stepId, val, s.isDev)
    if (s.docRef) {
      try {
        await this.#persistSteps(s)
      } catch (err) {
        delete s.steps[stepId]
        throw err
      }
    }
    return val
  }

  #runMapLiveWorkers = async <T, R>(
    s: StepRunnerState, flushFn: () => Promise<unknown>, stepId: string, items: readonly T[],
    pendingIndices: readonly number[], results: R[],
    fn: (item: T, index: number, ctx: StepContext) => Promise<R>, options?: StepMapOptions<T, R>
  ): Promise<void> => {
    if (s.wfCtx?.signal) {
      try { setMaxListeners(Math.max(100, pendingIndices.length + 10), s.wfCtx.signal) } catch {}
    }
    const mapAbort = new AbortController()
    const onParentAbort = () => mapAbort.abort(s.wfCtx?.signal?.reason)
    if (s.wfCtx?.signal) {
      if (s.wfCtx.signal.aborted) mapAbort.abort(s.wfCtx.signal.reason)
      else s.wfCtx.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const concurrency = Math.max(1, options?.concurrency ?? CORGE_CONFIG.tasks.defaultShardsCount)
    let cursor = 0
    let firstErr: unknown
    let hasErr = false
    const workers = Array.from({ length: Math.min(concurrency, pendingIndices.length) }, async () => {
      while (!hasErr && cursor < pendingIndices.length) {
        const idx = pendingIndices[cursor++]!
        try {
          results[idx] = await this.#executeSingleStep(
            s,
            flushFn,
            `${stepId}:${idx}`,
            (ctx) => fn(items[idx]!, idx, ctx),
            options,
            mapAbort.signal
          )
        } catch (err) {
          if (!hasErr) {
            hasErr = true
            firstErr = err
            mapAbort.abort(err)
          }
        }
      }
    })
    try {
      await Promise.allSettled(workers)
    } finally {
      s.wfCtx?.signal?.removeEventListener('abort', onParentAbort)
    }
    if (hasErr) throw firstErr
  }

  #mapStep = async <T, R>(
    s: StepRunnerState, flushFn: () => Promise<unknown>, stepId: string, items: readonly T[],
    fn: (item: T, index: number, ctx: StepContext) => Promise<R>, options?: StepMapOptions<T, R>
  ): Promise<R[]> => {
    if (items.length === 0) return []
    const scKey = `__map_sc:${stepId}`
    if (stepId in s.steps) {
      const hydrated = await this.maybeHydrateStepValue<R[]>(s.steps[stepId], s.docRef?.id, s.isDev)
      const rawSc = await this.maybeHydrateStepValue<unknown>(s.steps[scKey], s.docRef?.id, s.isDev)
      const scSet = new Set(Array.isArray(rawSc) ? (rawSc as number[]) : [])
      if (options?.rollback && Array.isArray(hydrated)) {
        hydrated.forEach((val, idx) => {
          const itemStepId = `${stepId}:${idx}`
          if (!scSet.has(idx) && !s.compensatedSteps[itemStepId]) {
            s.rollbacks.push({ name: itemStepId, run: () => options.rollback!(val) })
          }
        })
      }
      return hydrated
    }

    const results = new Array<R>(items.length)
    const pendingIndices: number[] = []
    const shortCircuited: number[] = []
    if (options?.shortCircuit && !s.replayOnly) {
      const checks = await Promise.all(items.map((item, idx) => options.shortCircuit!(item, idx)))
      for (let i = 0; i < items.length; i++) {
        if (checks[i] !== undefined) {
          results[i] = checks[i]!
          shortCircuited.push(i)
        } else pendingIndices.push(i)
      }
    } else {
      for (let i = 0; i < items.length; i++) pendingIndices.push(i)
    }

    if (pendingIndices.length > 0) {
      if (s.replayOnly) {
        let sawIncomplete = false
        for (const idx of pendingIndices) {
          const itemStepId = `${stepId}:${idx}`
          if (itemStepId in s.steps) {
            results[idx] = await this.#executeSingleStep(s, flushFn, itemStepId, (ctx) => fn(items[idx]!, idx, ctx), options)
          } else sawIncomplete = true
        }
        if (sawIncomplete) throw new ReplayCompleteSignal()
      } else {
        const liveIndices: number[] = []
        for (const idx of pendingIndices) {
          const itemStepId = `${stepId}:${idx}`
          if (itemStepId in s.steps) {
            results[idx] = await this.#executeSingleStep(s, flushFn, itemStepId, (ctx) => fn(items[idx]!, idx, ctx), options)
          } else liveIndices.push(idx)
        }
        if (liveIndices.length > 0) await this.#runMapLiveWorkers(s, flushFn, stepId, items, liveIndices, results, fn, options)
      }
    }

    for (const idx of pendingIndices) delete s.steps[`${stepId}:${idx}`]
    if (shortCircuited.length > 0) s.steps[scKey] = shortCircuited
    s.steps[stepId] = await this.maybeOffloadStepValue(s.docRef, stepId, results, s.isDev, items.length > 25)
    if (s.docRef) await this.#persistSteps(s)
    return results
  }

  #waitForSignalStep = async <T = unknown>(
    s: StepRunnerState, flushFn: () => Promise<unknown>, stepId: string, signalName: string, options?: { timeout?: Duration }
  ): Promise<T> => {
    this.#assertNotFenced(s)
    if (stepId in s.steps) return this.maybeHydrateStepValue<T>(s.steps[stepId], s.docRef?.id, s.isDev)
    if (s.replayOnly) throw new ReplayCompleteSignal()
    if (signalName in s.signals) {
      const payload = s.signals[signalName] as T
      s.steps[stepId] = await this.maybeOffloadStepValue(s.docRef, stepId, payload, s.isDev)
      if (s.docRef) await this.#persistSteps(s)
      return payload
    }
    if (s.docRef) {
      const freshSnap = await s.docRef.get().catch(() => null)
      const freshSignals = (freshSnap?.data()?.signals as Record<string, unknown> | undefined) ?? {}
      if (signalName in freshSignals) {
        const payload = freshSignals[signalName] as T
        s.steps[stepId] = await this.maybeOffloadStepValue(s.docRef, stepId, payload, s.isDev)
        await this.#persistSteps(s)
        return payload
      }
      const timeoutKey = `__signal_deadline:${stepId}`
      const timeoutMs = options?.timeout ? this.#corge.errors.parseDuration(options.timeout, 0) : 0
      const now = Date.now()
      const existingDeadline = typeof s.steps[timeoutKey] === 'number' ? (s.steps[timeoutKey] as number) : undefined
      if (existingDeadline && now >= existingDeadline) {
        throw this.#corge.errors.nonRetryableError(`Timed out waiting for signal "${signalName}"`, 'SIGNAL_TIMEOUT')
      }
      if (!existingDeadline && timeoutMs > 0) {
        s.steps[timeoutKey] = now + timeoutMs
        await this.#persistSteps(s)
      }
      if (s.canYield) {
        await flushFn()
        throw new TaskYieldSignal('waiting_signal', {
          signalName,
          ...(timeoutMs > 0 ? { timeoutMs: existingDeadline ? Math.max(1000, existingDeadline - now) : timeoutMs } : {})
        })
      }
    }
    throw this.#corge.errors.nonRetryableError(`Signal "${signalName}" not received`, 'SIGNAL_TIMEOUT')
  }

  #invokeChildStep = <I, O>(
    s: StepRunnerState, flush: () => Promise<PromiseSettledResult<unknown>[]>, step: StepFn, stepId: string,
    target: string | WorkflowTargetRef<I, unknown>, input: I, options: { timeout?: Duration; dedupeKey?: string } | undefined,
    wait: boolean
  ): Promise<O> =>
    this.#executeSingleStep(s, flush, stepId, async () => {
      if (wait && typeof target === 'object' && target.handler && !target.workflowName) {
        return (await target.handler({ input, step })) as O
      }
      const workflowName = resolveTargetName(target)
      const timeout = options?.timeout ?? (typeof target === 'object' ? target.timeout : undefined)
      return (await this.#invokeChildWorkflow(workflowName, input, {
        ...(timeout !== undefined ? { timeout } : {}),
        ...(options?.dedupeKey ? { dedupeKey: options.dedupeKey } : {}),
        ...(s.wfCtx?.signal ? { signal: s.wfCtx.signal } : {}),
        wait
      })) as O
    })

  #sleepStep = async (
    s: StepRunnerState, flush: () => Promise<PromiseSettledResult<unknown>[]>, stepId: string, duration: Duration
  ): Promise<void> => {
    this.#assertNotFenced(s)
    if (s.steps[stepId] === true) return
    if (s.replayOnly) throw new ReplayCompleteSignal()
    const ms = Math.max(0, this.#corge.errors.parseDuration(duration, 0))
    if (!s.canYield || ms <= 2_000) {
      await abortableSleep(ms, s.wfCtx?.signal)
      s.steps[stepId] = true
      if (s.docRef) await this.#persistSteps(s)
      return
    }
    await flush()
    throw new TaskYieldSignal('sleeping', { delaySeconds: Math.ceil(ms / 1000), sleepStepId: stepId })
  }

  #progressStep = async (s: StepRunnerState, update: TaskProgressUpdate): Promise<void> => {
    this.#assertNotFenced(s)
    if (s.replayOnly) return
    if (!s.docRef || !s.expiresAt) return
    const ref = s.docRef
    const p = ref.firestore
      .runTransaction(async (tx) => {
        const data = (await tx.get(ref)).data()
        const docEpoch = typeof data?.epoch === 'number' ? data.epoch : undefined
        const docStatus = typeof data?.status === 'string' ? data.status : undefined
        if (isFencedOut(s.claimedEpoch, docEpoch, docStatus)) this.#triggerFenceAbort(s, docEpoch, docStatus)
        const patch = { progress: update, updatedAt: new Date().toISOString(), expiresAt: s.expiresAt }
        tx.set(ref, patch, { mergeFields: Object.keys(patch) })
      })
      .catch((err) => {
        if (this.#corge.errors.isStaleWorkerEpochError(err)) throw err
      })
    p.catch(() => {})
    s.writes.push(p)
    await p
  }

  #flushSteps = async (s: StepRunnerState): Promise<PromiseSettledResult<unknown>[]> => {
    this.#assertNotFenced(s)
    if (s.docRef && s.claimedEpoch !== undefined && !s.activePersistPromise) await this.#persistSteps(s)
    const writes = s.writes.splice(0)
    const settled = await Promise.allSettled(writes)
    for (const item of settled) {
      if (item.status === 'rejected') throw item.reason
    }
    this.#assertNotFenced(s)
    return settled
  }

  createStepRunner = (
    mode: RouteMode = 'workflow', docRef?: DocumentReference, steps: Record<string, unknown> = {},
    expiresAt?: Timestamp, runnerOpts?: CreateStepRunnerOptions
  ): StepRunner => {
    const s: StepRunnerState = {
      mode, docRef, steps, expiresAt,
      isDev: Boolean(runnerOpts?.isDev ?? this.#corge.env.isDev),
      signals: runnerOpts?.signals ?? {},
      wfCtx: runnerOpts?.workflowContext,
      canYield: Boolean(runnerOpts?.canYield && docRef && expiresAt && mode === 'workflow'),
      compensatedSteps: runnerOpts?.compensatedSteps ?? {},
      replayOnly: Boolean(runnerOpts?.replayOnly),
      claimedEpoch: runnerOpts?.claimedEpoch,
      fencedError: null, activePersistPromise: null, pendingPersist: false,
      writes: [], rollbacks: [], callCounts: new Map<string, number>(),
      abortController: runnerOpts?.abortController
    }

    const nextStepKey = (baseName: string): string => {
      const count = (s.callCounts.get(baseName) ?? 0) + 1
      s.callCounts.set(baseName, count)
      return count === 1 ? baseName : `${baseName}#${count}`
    }

    const flush = (): Promise<PromiseSettledResult<unknown>[]> => this.#flushSteps(s)
    const step: StepFn = <T>(name: string, fnOrSpec: StepSpec<T>, options?: StepOptions<T>): Promise<T> =>
      this.#executeSingleStep(s, flush, nextStepKey(name), fnOrSpec, options)
    const compensate = (): Promise<void> =>
      s.docRef ? runSerializedCompensation(s.docRef.id, () => executeCompensateState(s)) : executeCompensateState(s)

    const runner: StepRunner = Object.assign(step, {
      map: <T, R>(name: string, items: readonly T[], fn: (item: T, index: number, ctx: StepContext) => Promise<R>, options?: StepMapOptions<T, R>): Promise<R[]> =>
        this.#mapStep(s, flush, nextStepKey(name), items, fn, options),
      invoke: <I = unknown, O = unknown>(name: string, target: string | WorkflowTargetRef<I, O>, input: I, options?: { timeout?: Duration; dedupeKey?: string }): Promise<O> =>
        this.#invokeChildStep<I, O>(s, flush, step, nextStepKey(name), target, input, options, true),
      spawn: <I = unknown>(name: string, target: string | WorkflowTargetRef<I, unknown>, input: I, options?: { dedupeKey?: string; timeout?: Duration }): Promise<{ taskId: string }> =>
        this.#invokeChildStep<I, { taskId: string }>(s, flush, step, nextStepKey(name), target, input, options, false),
      sleep: (name: string, duration: Duration) => this.#sleepStep(s, flush, nextStepKey(name), duration),
      waitForSignal: <T = unknown>(name: string, signalName: string, options?: { timeout?: Duration }): Promise<T> =>
        this.#waitForSignalStep(s, flush, nextStepKey(name), signalName, options),
      continueAsNew: async <I = unknown>(newInput: I): Promise<never> => {
        this.#assertNotFenced(s)
        if (s.replayOnly) throw new ReplayCompleteSignal()
        await flush()
        throw new TaskYieldSignal('continue_as_new', { newInput })
      },
      progress: (update: TaskProgressUpdate) => this.#progressStep(s, update),
      flush,
      compensate,
      onCommit: (fn: () => Promise<void>) => registerStepCommitHook(runner, fn)
    })
    return runner
  }
}
