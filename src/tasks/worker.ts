import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore'
import { CORGE_CONFIG, type AppBindings, type DbRole } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import type { RouteMode } from '../router'
import { resolveTargetRole, withEnvIsDev, type Duration } from '../utils'
import type {
  ActiveTaskExecution, ActiveWorkflowStore, DispatchWorkflowOptions, ExecuteWorkflowTaskOptions,
  StepRunner, TaskRecord, TaskYieldSignal, WorkflowContext, WorkflowRuntimeEntry, WorkflowTaskPayload
} from './schema'
import type { TaskStepsEngine } from './steps'
import {
  claimTaskEpochTx, commitTaskCompensatingTx, commitTaskCompletionTx, commitTaskErrorTx,
  commitTaskYieldTx, drainStepCommitHooks, isTaskYieldSignal, releaseTaskLeaseTx,
  resolveTaskDeadline, revertTaskYieldTx, setTaskDoc, startTaskHeartbeatTimer
} from './utils'
import type { TaskWatcherEngine } from './watcher'

type TaskOwnerCtx = { wfCtx: WorkflowContext; step: StepRunner; env: AppBindings; userId: EntryId; userRole: DbRole }

interface TaskCommitBase {
  db: Firestore; docRef: DocumentReference; taskId: string; claimedEpoch: number
  baseMeta: { taskId: string; workflowName: string; userId: EntryId; userRole: DbRole }
  steps: Record<string, unknown>; expiresAt: Timestamp
}

const activeTaskExecutions = new Map<string, ActiveTaskExecution>()
const workflowStorage = new AsyncLocalStorage<ActiveWorkflowStore>()
let activeRegistry: Record<string, WorkflowRuntimeEntry> = {}

export class TaskWorkerEngine {
  readonly #corge: Corge
  #steps!: TaskStepsEngine
  #watcher!: TaskWatcherEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  bindEngines = (steps: TaskStepsEngine, watcher: TaskWatcherEngine): void => {
    this.#steps = steps
    this.#watcher = watcher
  }

  getActiveWorkflowStore = (): ActiveWorkflowStore | undefined => workflowStorage.getStore()

  getContext = (): WorkflowContext => {
    const store = workflowStorage.getStore()
    if (store) return store.workflow
    const now = Date.now()
    return {
      taskId: 'inline', workflowName: 'inline', attempt: 1, startedAt: now,
      deadlineMs: now + CORGE_CONFIG.tasks.defaultDeadlineSeconds * 1000,
      signal: new AbortController().signal
    }
  }

  runWithWorkflowContext = <T>(store: ActiveWorkflowStore, fn: () => Promise<T>): Promise<T> =>
    workflowStorage.run(store, fn)

  runInOwnerContext = <T>(
    ctx: { wfCtx: WorkflowContext; step: StepRunner; env: AppBindings; userId: EntryId; userRole: DbRole },
    fn: () => Promise<T>
  ): Promise<T> =>
    this.runWithWorkflowContext({ workflow: ctx.wfCtx, step: ctx.step, env: ctx.env }, () =>
      this.#corge.internals.context.run({ env: ctx.env, userId: ctx.userId, role: ctx.userRole, step: ctx.step }, fn)
    )

  registerActiveTaskExecution = (exec: ActiveTaskExecution): void => {
    activeTaskExecutions.set(exec.taskId, exec)
  }

  unregisterActiveTaskExecution = (taskId: string, step?: StepRunner): void => {
    const existing = activeTaskExecutions.get(taskId)
    if (existing && (!step || existing.step === step)) activeTaskExecutions.delete(taskId)
  }

  getActiveTaskExecution = (taskId: string): ActiveTaskExecution | undefined => activeTaskExecutions.get(taskId)

  registerRuntime = (registry: Record<string, WorkflowRuntimeEntry>): void => {
    activeRegistry = registry
  }

  getRuntime = (): { registry: Record<string, WorkflowRuntimeEntry> } => ({ registry: activeRegistry })

  invokeChildWorkflow = async (
    targetName: string, input: unknown, options?: { timeout?: Duration; dedupeKey?: string; wait?: boolean; signal?: AbortSignal }
  ): Promise<unknown> => {
    const wf = activeRegistry[targetName]
    if (!wf) throw new Error(`Unknown child workflow: ${targetName}`)
    const timeout: Duration | undefined =
      options?.timeout ?? (wf.deadlineSeconds !== undefined ? `${wf.deadlineSeconds}s` : undefined)
    return this.dispatch<unknown, unknown>(targetName, wf.runTask, input, {
      mode: wf.mode,
      ...(timeout !== undefined ? { timeout } : {}),
      ...(options?.dedupeKey ? { dedupeKey: options.dedupeKey } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      wait: options?.wait !== false,
      userId: this.#corge.userId,
      userRole: this.#corge.role
    })
  }

  #unwrapTaskRecord = <O>(res: TaskRecord<O>): O => {
    if (res.status === 'completed') return res.response
    if (res.status === 'cancelled') {
      return this.#corge.errors.httpError(409, res.error ?? 'Workflow task cancelled', 'TASK_CANCELLED')
    }
    if (res.nonRetryable) return this.#corge.errors.httpError(400, res.error, res.errorCode ?? 'NON_RETRYABLE_ERROR')
    return this.#corge.errors.httpError(502, res.error, 'WORKFLOW_ERROR')
  }

  #dispatchInline = async <I, O>(
    workflowName: string, mode: RouteMode, deadline: number, userId: EntryId, userRole: DbRole,
    fn: (input: I, step: StepRunner) => Promise<O>, params: I, signal?: AbortSignal
  ): Promise<O> => {
    const env = this.#corge.env
    const now = Date.now()
    const wfCtx: WorkflowContext = {
      taskId: 'inline', workflowName, attempt: 1, startedAt: now,
      deadlineMs: now + deadline * 1000, signal: signal ?? new AbortController().signal
    }
    const step = this.#steps.createStepRunner(mode, undefined, {}, undefined, {
      isDev: env.isDev, workflowContext: wfCtx, canYield: false
    })
    const ownerCtx = { wfCtx, step, env, userId, userRole }
    try {
      return await this.runInOwnerContext(ownerCtx, async () => {
        const result = await fn(params, step)
        await drainStepCommitHooks(step)
        return result
      })
    } catch (err) {
      await this.runInOwnerContext(ownerCtx, () => step.compensate())
      if (err instanceof this.#corge.errors.NonRetryableError) {
        return this.#corge.errors.httpError(400, err.message, err.code ?? 'NON_RETRYABLE_ERROR')
      }
      return this.#corge.errors.httpError(502, err instanceof Error ? err.message : String(err), 'WORKFLOW_ERROR')
    }
  }

  #initOrReuseTaskDoc = async <O>(
    db: Firestore, docRef: DocumentReference, deterministicId: string | undefined,
    workflowName: string, params: unknown, userId: EntryId, userRole: DbRole
  ): Promise<{ settled: true; response: O } | { settled: false; shouldDispatch: boolean; expectedEpoch: number }> => {
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const buildInitialDoc = (epoch: number) => ({
      taskId: docRef.id, workflowName, status: 'running', epoch, activeRunId: null, compensatedSteps: {},
      params: (params ?? {}) as Record<string, unknown>, steps: {}, userId, userRole, keepAlive: true,
      lastHeartbeatAt: nowMs, createdAt: nowIso, updatedAt: nowIso,
      expiresAt: Timestamp.fromMillis(nowMs + CORGE_CONFIG.tasks.ttlMs)
    })

    if (!deterministicId) {
      await docRef.set(buildInitialDoc(0))
      return { settled: false, shouldDispatch: true, expectedEpoch: 0 }
    }

    return db.runTransaction(async (tx) => {
      const data = (await tx.get(docRef)).data()
      if (data?.userId && data.userId !== userId && userRole !== 'admin') {
        throw this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
      if (data?.status === 'completed') return { settled: true as const, response: data.response as O }
      if (['running', 'sleeping', 'waiting_signal', 'compensating'].includes(String(data?.status))) {
        return { settled: false as const, shouldDispatch: false, expectedEpoch: typeof data?.epoch === 'number' ? data.epoch : 0 }
      }
      const nextEpoch = typeof data?.epoch === 'number' ? data.epoch + 1 : 0
      tx.set(docRef, buildInitialDoc(nextEpoch))
      return { settled: false as const, shouldDispatch: true, expectedEpoch: nextEpoch }
    })
  }

  #enqueueAsyncOrMarkError = async (docRef: DocumentReference, useQueue: boolean, dispatchFn: () => Promise<void>): Promise<void> => {
    if (!useQueue) {
      void dispatchFn().catch(() => {})
      return
    }
    try {
      await dispatchFn()
    } catch (err) {
      await docRef
        .set({ status: 'errored', error: err instanceof Error ? err.message : String(err), updatedAt: new Date().toISOString() }, { merge: true })
        .catch(() => {})
      throw err
    }
  }

  dispatch = async <I, O>(
    workflowName: string, fn: (input: I, step: StepRunner) => Promise<O>, params: I, opts?: DispatchWorkflowOptions
  ): Promise<O> => {
    const env = this.#corge.env
    const mode = opts?.mode ?? 'workflow'
    const regWf = activeRegistry[workflowName]
    const explicitDeadline = opts?.timeout
      ? Math.max(15, Math.ceil(this.#corge.errors.parseDuration(opts.timeout, CORGE_CONFIG.tasks.defaultDeadlineSeconds * 1000) / 1000))
      : regWf?.deadlineSeconds
    const deadline = resolveTaskDeadline(explicitDeadline)
    const useQueue = mode !== 'rest' && CORGE_CONFIG.tasks.useCloudTasks
    const userId = opts?.userId ?? this.#corge.userId ?? CORGE_CONFIG.auth.adminUserId
    const userRole = resolveTargetRole(this.#corge.userId, this.#corge.role, opts?.userId, opts?.userRole, (uid) =>
      this.#corge.internals.auth.resolveUserRole(uid)
    )

    const db = this.#corge.db.firestore(env.isDev)
    const deterministicId = opts?.dedupeKey
      ? `dedupe_${createHash('sha256').update(`${workflowName}:${userId}:${opts.dedupeKey}`).digest('hex').slice(0, 24)}`
      : undefined

    if (!useQueue && opts?.wait !== false && !deterministicId && opts?.maxWaitMs === undefined) {
      return this.#dispatchInline(workflowName, mode, deadline, userId, userRole, fn, params, opts?.signal)
    }

    const docRef = deterministicId ? db.collection('_tasks').doc(deterministicId) : db.collection('_tasks').doc()
    const taskId = docRef.id
    const keepAlive = Boolean(deterministicId || opts?.wait === false || opts?.maxWaitMs !== undefined)
    const initRes = await this.#initOrReuseTaskDoc<O>(db, docRef, deterministicId, workflowName, params, userId, userRole)
    if (initRes.settled) {
      return opts?.wait === false
        ? ({ taskId } as unknown as O)
        : await this.#steps.maybeHydrateStepValue<O>(initRes.response, taskId, Boolean(env.isDev))
    }

    const payload: WorkflowTaskPayload = {
      taskId, workflowName, params: (params ?? {}) as Record<string, unknown>, isDev: Boolean(env.isDev), expectedEpoch: initRes.expectedEpoch
    }
    const dispatchFn = () =>
      useQueue
        ? this.#watcher.enqueueBatched(payload, deadline)
        : this.execute(payload, {
            ...activeRegistry,
            [workflowName]: { mode, deadlineSeconds: deadline, runTask: (p, s) => fn(p as I, s) }
          })

    if (opts?.wait === false) {
      if (initRes.shouldDispatch) await this.#enqueueAsyncOrMarkError(docRef, useQueue, dispatchFn)
      return { taskId } as unknown as O
    }

    const record = await this.#watcher.watchTask<O>(taskId, {
      isDev: Boolean(env.isDev), docRef, workflowName, hedgeable: Boolean(regWf?.hedgeable),
      keepAlive, timeoutMs: CORGE_CONFIG.tasks.timeoutMs,
      ...(opts?.maxWaitMs !== undefined ? { maxWaitMs: opts.maxWaitMs } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(initRes.shouldDispatch ? { dispatch: dispatchFn } : {})
    })
    return this.#unwrapTaskRecord(record)
  }

  #commitCompletion = async (opts: TaskCommitBase & { response: unknown; isDev: boolean; step: StepRunner; ownerCtx: TaskOwnerCtx }): Promise<void> => {
    const stored = await this.#steps.maybeOffloadStepValue(opts.docRef, '__response', opts.response, opts.isDev)
    await commitTaskCompletionTx(opts.db, opts.docRef, opts.baseMeta, opts.taskId, opts.claimedEpoch, stored, opts.steps, opts.expiresAt)
    await this.runInOwnerContext(opts.ownerCtx, () => drainStepCommitHooks(opts.step))
  }

  #commitYieldAndEnqueue = async (
    opts: TaskCommitBase & {
      workflowName: string; err: TaskYieldSignal; effectiveParams: Record<string, unknown>
      isDev: boolean; useQueue: boolean; deadlineSeconds: number; step: StepRunner; ownerCtx: TaskOwnerCtx
    }
  ): Promise<{ continueInline?: { nextEpoch: number; nextParams: Record<string, unknown> } }> => {
    const nextEpoch = opts.claimedEpoch + 1
    const nextParams =
      opts.err.reason === 'continue_as_new' ? ((opts.err.meta.newInput ?? {}) as Record<string, unknown>) : opts.effectiveParams
    const nextSteps = opts.err.reason === 'continue_as_new' ? {} : opts.steps
    const nextStatus =
      opts.err.reason === 'sleeping' ? 'sleeping' : opts.err.reason === 'waiting_signal' ? 'waiting_signal' : 'running'
    const yieldRes = await commitTaskYieldTx(
      opts.db, opts.docRef, opts.baseMeta, opts.taskId, opts.claimedEpoch,
      opts.err, nextEpoch, nextParams, nextSteps, nextStatus, opts.expiresAt
    )
    if (!opts.useQueue) {
      if (opts.err.reason === 'continue_as_new') {
        await this.runInOwnerContext(opts.ownerCtx, () => drainStepCommitHooks(opts.step))
        return { continueInline: { nextEpoch, nextParams } }
      }
      return {}
    }
    const nextPayload: WorkflowTaskPayload = {
      taskId: opts.taskId, workflowName: opts.workflowName, params: nextParams, isDev: opts.isDev, expectedEpoch: nextEpoch
    }
    try {
      if (opts.err.reason === 'continue_as_new' || opts.err.reason === 'yield' || yieldRes.alreadySignaled) {
        await this.#watcher.enqueueBatched(nextPayload, opts.deadlineSeconds)
      } else if (opts.err.reason === 'sleeping') {
        await this.#watcher.enqueueBatched(nextPayload, opts.deadlineSeconds, opts.err.meta.delaySeconds ?? 1)
      } else if (opts.err.reason === 'waiting_signal' && opts.err.meta.timeoutMs && opts.err.meta.timeoutMs > 0) {
        await this.#watcher.enqueueBatched(nextPayload, opts.deadlineSeconds, Math.ceil(opts.err.meta.timeoutMs / 1000))
      }
    } catch (enqueueErr) {
      const sleepStepId = opts.err.reason === 'sleeping' ? opts.err.meta.sleepStepId : undefined
      await revertTaskYieldTx(opts.db, opts.docRef, nextEpoch, opts.expiresAt, sleepStepId).catch(() => {})
      throw enqueueErr
    }
    if (opts.err.reason === 'continue_as_new') {
      await this.runInOwnerContext(opts.ownerCtx, () => drainStepCommitHooks(opts.step))
    }
    return {}
  }

  #commitErrorAndCompensate = async (
    opts: TaskCommitBase & { err: unknown; step: StepRunner; env: AppBindings; wfCtx: WorkflowContext }
  ): Promise<void> => {
    const error = opts.err instanceof Error ? opts.err.message : String(opts.err)
    const nonRetryable = opts.err instanceof this.#corge.errors.NonRetryableError
    const errorCode =
      opts.err instanceof this.#corge.errors.NonRetryableError ? (opts.err.code ?? 'NON_RETRYABLE_ERROR') : undefined
    const compensatingEpoch = await commitTaskCompensatingTx(opts.db, opts.docRef, opts.taskId, opts.claimedEpoch, opts.expiresAt)
    const compWfCtx: WorkflowContext = { ...opts.wfCtx, signal: new AbortController().signal }
    try {
      await this.runInOwnerContext(
        { wfCtx: compWfCtx, step: opts.step, env: opts.env, userId: opts.baseMeta.userId, userRole: opts.baseMeta.userRole },
        () => opts.step.compensate()
      )
    } catch (compErr) {
      console.error(`[tasks] compensation failed on ${opts.taskId}:`, compErr)
    }
    await commitTaskErrorTx(
      opts.db, opts.docRef, opts.baseMeta, opts.taskId, compensatingEpoch, error, nonRetryable, errorCode, opts.steps, opts.expiresAt
    )
  }

  #runSingleAttempt = async (
    db: Firestore, docRef: DocumentReference, payload: WorkflowTaskPayload, wf: WorkflowRuntimeEntry,
    attempt: number, expectedEpoch: number | undefined, deadlineSeconds: number, useQueue: boolean, canYield: boolean
  ): Promise<{ done: true } | { done: false; nextExpectedEpoch: number; nextParams?: Record<string, unknown>; resetAttempts?: boolean }> => {
    const { taskId, workflowName, isDev: rawIsDev } = payload
    const isDev = Boolean(rawIsDev)
    const claim = await claimTaskEpochTx(db, docRef, payload, expectedEpoch, this.#corge.internals.auth.resolveUserRole)
    if (claim.aborted) {
      if (claim.leaseContended && useQueue) return this.#corge.errors.httpError(503, `Task lease active on ${taskId}`, 'TASK_LEASE_ACTIVE')
      return { done: true }
    }
    const { claimedEpoch, startedAt, expiresAt, effectiveParams, userId, userRole, steps, signals, compensatedSteps } = claim
    const baseMeta = { taskId, workflowName, userId, userRole }
    const env = withEnvIsDev(this.#corge.env, isDev)
    const controller = new AbortController()
    const wfCtx: WorkflowContext = {
      taskId, workflowName, attempt: attempt + 1, startedAt, deadlineMs: startedAt + deadlineSeconds * 1000, signal: controller.signal
    }
    const step = this.#steps.createStepRunner(wf.mode, docRef, steps, expiresAt, {
      isDev, signals, workflowContext: wfCtx, canYield, claimedEpoch, abortController: controller, compensatedSteps
    })
    const ownerCtx = { wfCtx, step, env, userId, userRole }
    this.registerActiveTaskExecution({ taskId, step, controller, claimedEpoch, env, userId, userRole, wfCtx })
    const hbTimer = startTaskHeartbeatTimer(db, docRef, taskId, claimedEpoch, expiresAt, controller)
    let releaseLeaseOnEscape = true
    try {
      const response = await this.runInOwnerContext(ownerCtx, () => wf.runTask(effectiveParams, step))
      await step.flush()
      await this.#commitCompletion({ db, docRef, baseMeta, taskId, claimedEpoch, response, steps, expiresAt, isDev, step, ownerCtx })
      releaseLeaseOnEscape = false
      return { done: true }
    } catch (err) {
      if (this.#corge.errors.isStaleWorkerEpochError(err)) { releaseLeaseOnEscape = false; throw err }
      if (isTaskYieldSignal(err)) {
        await step.flush()
        const yRes = await this.#commitYieldAndEnqueue({
          db, docRef, baseMeta, taskId, workflowName, claimedEpoch, err, effectiveParams, steps, expiresAt, isDev, useQueue, deadlineSeconds, step, ownerCtx
        })
        releaseLeaseOnEscape = false
        return yRes.continueInline
          ? { done: false, nextExpectedEpoch: yRes.continueInline.nextEpoch, nextParams: yRes.continueInline.nextParams, resetAttempts: true }
          : { done: true }
      }
      const isQueueRetriedInternal =
        useQueue && (workflowName === '_corge.cloud.task.execute' || workflowName === '_corge.webhook.deliver' || workflowName === '_corge_payment_meter_retry')
      if (isQueueRetriedInternal && !this.#corge.errors.isNonRetryableError(err)) {
        clearInterval(hbTimer)
        await step.flush().catch(() => {})
        await releaseTaskLeaseTx(db, docRef, claimedEpoch, expiresAt).catch(() => {})
        releaseLeaseOnEscape = false
        throw err
      }
      if (this.#corge.errors.isNonRetryableError(err) || attempt >= CORGE_CONFIG.tasks.maxAttempts - 1) {
        clearInterval(hbTimer)
        await this.#commitErrorAndCompensate({ db, docRef, baseMeta, taskId, claimedEpoch, err, step, steps, expiresAt, env, wfCtx })
        releaseLeaseOnEscape = false
        return { done: true }
      }
      await step.flush()
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
      releaseLeaseOnEscape = false
      return { done: false, nextExpectedEpoch: claimedEpoch }
    } finally {
      clearInterval(hbTimer)
      if (releaseLeaseOnEscape) await releaseTaskLeaseTx(db, docRef, claimedEpoch, expiresAt).catch(() => {})
      this.unregisterActiveTaskExecution(taskId, step)
    }
  }

  execute = async (
    payload: WorkflowTaskPayload,
    workflowRegistry: Record<string, WorkflowRuntimeEntry> = activeRegistry,
    execOpts?: ExecuteWorkflowTaskOptions
  ): Promise<void> => {
    const { taskId, workflowName, isDev } = payload
    const db = this.#corge.db.firestore(Boolean(isDev))
    const docRef = db.collection('_tasks').doc(taskId)
    const wf = workflowRegistry[workflowName]

    if (!wf) {
      await setTaskDoc(docRef, {
        taskId, workflowName, status: 'errored', error: `Unknown workflow: ${workflowName}`,
        expiresAt: Timestamp.fromMillis(Date.now() + CORGE_CONFIG.tasks.ttlMs)
      })
      return
    }

    const deadlineSeconds = resolveTaskDeadline(wf.deadlineSeconds)
    const useQueue = CORGE_CONFIG.tasks.useCloudTasks
    const canYield = execOpts?.canYield ?? useQueue

    let currentPayload = payload
    let expectedEpoch = payload.expectedEpoch
    let continuations = 0
    for (let attempt = 0; attempt < CORGE_CONFIG.tasks.maxAttempts; attempt++) {
      const outcome = await this.#runSingleAttempt(
        db, docRef, currentPayload, wf, attempt, expectedEpoch, deadlineSeconds, useQueue, canYield
      )
      if (outcome.done) return
      expectedEpoch = outcome.nextExpectedEpoch
      if (outcome.resetAttempts) {
        if (++continuations > 50) throw new Error(`Exceeded inline continueAsNew limit on ${taskId}`)
        currentPayload = { ...currentPayload, params: outcome.nextParams ?? currentPayload.params, expectedEpoch }
        attempt = -1
      }
    }
  }
}
