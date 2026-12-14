import { Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore'
import { z } from 'zod'
import { CORGE_CONFIG, type DbRole } from '../config'
import type { EntryId } from '../db'
import type { RouteMode } from '../router'
import type { Duration } from '../utils'
import {
  StaleWorkerEpochError, TaskWaitDetachedSignal, TaskYieldSignal, type StepContext,
  type StepRetryPolicy, type StepRunner, type TaskRecord, type WorkflowContext, type WorkflowTaskPayload
} from './schema'

export interface StepRunnerState {
  mode: RouteMode
  docRef?: DocumentReference
  steps: Record<string, unknown>
  expiresAt?: Timestamp
  isDev: boolean
  signals: Record<string, unknown>
  wfCtx?: WorkflowContext
  canYield: boolean
  compensatedSteps: Record<string, boolean>
  replayOnly: boolean
  claimedEpoch?: number
  fencedError: Error | null
  activePersistPromise: Promise<void> | null
  pendingPersist: boolean
  writes: Promise<unknown>[]
  rollbacks: { name: string; run: () => Promise<unknown> }[]
  callCounts: Map<string, number>
  abortController?: AbortController
}

export const isTaskYieldSignal = (err: unknown): err is TaskYieldSignal =>
  err instanceof TaskYieldSignal ||
  Boolean(err && typeof err === 'object' && (err as { isTaskYield?: unknown }).isTaskYield === true)

export const isTaskWaitDetachedSignal = (err: unknown): err is TaskWaitDetachedSignal =>
  err instanceof TaskWaitDetachedSignal ||
  Boolean(err && typeof err === 'object' && (err as { isTaskWaitDetached?: unknown }).isTaskWaitDetached === true)

export const zodToJsonSchemaSafe = (schema?: z.ZodType): Record<string, unknown> | null => {
  if (!schema) return null
  try {
    const raw = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>
    const { $schema: _$schema, ...rest } = raw
    return rest
  } catch {
    return null
  }
}

export const resolveTaskDeadline = (deadlineSeconds?: number): number =>
  deadlineSeconds ?? CORGE_CONFIG.tasks.defaultDeadlineSeconds

export const getQueueLoc = (): string => `projects/${CORGE_CONFIG.gcpProject}/locations/${CORGE_CONFIG.region}`

export const getQueueBase = (isDev = false): string =>
  `${getQueueLoc()}/queues/${isDev ? CORGE_CONFIG.queueBaseNames.dev : CORGE_CONFIG.queueBaseNames.prod}`

export const getQueueParent = (idx: number, isDev = false): string => {
  const base = getQueueBase(isDev)
  return idx === 0 ? base : `${base}-${String(idx).padStart(2, '0')}`
}

export const getWorkerUri = (isDev = false): string =>
  isDev ? CORGE_CONFIG.workerUris.dev : CORGE_CONFIG.workerUris.prod

export const isTerminalRecord = (d: TaskRecord<unknown> | undefined): d is TaskRecord<unknown> =>
  Boolean(d && (d.status === 'completed' || d.status === 'errored' || d.status === 'cancelled'))

export const setTaskDoc = (docRef: DocumentReference, patch: Record<string, unknown>): Promise<void> =>
  docRef
    .set(patch, { mergeFields: Object.keys(patch).filter((k) => patch[k] !== undefined) })
    .then(() => {})
    .catch(() => {})

export const resolveTargetName = (target: string | { workflowName?: string }): string => {
  if (typeof target === 'string') return target
  if (target.workflowName) return target.workflowName
  throw new Error('Workflow target must specify a workflowName or route key')
}

export const isFencedOut = (
  claimedEpoch: number | undefined, docEpoch: number | undefined, docStatus: string | undefined, requireRunning = false
): boolean => {
  if (claimedEpoch !== undefined && docEpoch !== undefined && docEpoch !== claimedEpoch) return true
  if (requireRunning) return docStatus !== 'running'
  return docStatus === 'compensating' || docStatus === 'cancelled' || docStatus === 'completed' || docStatus === 'errored'
}

export const createStaleEpochError = (
  taskId: string | undefined, claimedEpoch: number | undefined, actualEpoch: number | undefined, status?: string
): StaleWorkerEpochError =>
  new StaleWorkerEpochError(
    `Worker epoch ${claimedEpoch ?? 'unknown'} superseded by epoch ${actualEpoch ?? 'unknown'} (status=${status ?? 'unknown'})`,
    {
      ...(taskId ? { taskId } : {}),
      ...(claimedEpoch !== undefined ? { claimedEpoch } : {}),
      ...(actualEpoch !== undefined ? { actualEpoch } : {})
    }
  )

const compensationLocks = new Map<string, Promise<void>>()
const stepCommitHooks = new WeakMap<StepRunner, Array<() => Promise<void>>>()

export const registerStepCommitHook = (step: StepRunner, fn: () => Promise<void>): void => {
  const list = stepCommitHooks.get(step)
  if (list) list.push(fn)
  else stepCommitHooks.set(step, [fn])
}

export const drainStepCommitHooks = async (step: StepRunner): Promise<void> => {
  const hooks = stepCommitHooks.get(step)
  if (!hooks?.length) return
  stepCommitHooks.delete(step)
  await Promise.allSettled(hooks.map((fn) => Promise.resolve().then(fn)))
}

export const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Sleep aborted'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Sleep aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export const runSerializedCompensation = async (taskId: string, fn: () => Promise<void>): Promise<void> => {
  const prev = compensationLocks.get(taskId) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  compensationLocks.set(taskId, next)
  try {
    await next
  } finally {
    if (compensationLocks.get(taskId) === next) compensationLocks.delete(taskId)
  }
}

export const executeCompensateState = async (s: StepRunnerState): Promise<void> => {
  await Promise.allSettled(s.writes)
  if (!s.rollbacks.length) return
  if (s.docRef) {
    const snap = await s.docRef.get().catch(() => null)
    const remoteComp = snap?.data()?.compensatedSteps as Record<string, boolean> | undefined
    if (remoteComp && typeof remoteComp === 'object') Object.assign(s.compensatedSteps, remoteComp)
  }
  const errors: unknown[] = []
  for (const item of [...s.rollbacks].reverse()) {
    if (s.compensatedSteps[item.name]) {
      delete s.steps[item.name]
      continue
    }
    try {
      await item.run()
      s.compensatedSteps[item.name] = true
      delete s.steps[item.name]
      if (s.docRef) {
        const patch: Record<string, unknown> = {
          compensatedSteps: { ...s.compensatedSteps },
          steps: { ...s.steps },
          updatedAt: new Date().toISOString(),
          ...(s.expiresAt ? { expiresAt: s.expiresAt } : {})
        }
        await s.docRef.set(patch, { mergeFields: Object.keys(patch) })
      }
    } catch (err) {
      errors.push(err)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} compensation steps failed`)
}

export const runStepWithRetry = async <T>(
  fn: (ctx: StepContext) => Promise<T>,
  retryOrCount: number | StepRetryPolicy = 2,
  delayMs = 1000,
  stepId = 'step',
  timeout: Duration | undefined,
  parentSignal: AbortSignal | undefined,
  parseDuration: (d: Duration | undefined, fallbackMs: number) => number,
  isNonRetryableError: (err: unknown) => boolean
): Promise<T> => {
  const policy: StepRetryPolicy =
    typeof retryOrCount === 'number'
      ? { maxAttempts: retryOrCount + 1, initialInterval: delayMs, backoffCoefficient: 1.5 }
      : retryOrCount
  const maxAttempts = Math.max(1, policy.maxAttempts ?? 3)
  const initialMs = parseDuration(policy.initialInterval, delayMs)
  const backoff = policy.backoffCoefficient ?? 1.5
  const maxIntervalMs = policy.maxInterval ? parseDuration(policy.maxInterval, 30_000) : 30_000
  const useJitter = policy.jitter !== false
  const timeoutMs = timeout ? parseDuration(timeout, 0) : 0

  let lastErr: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(parentSignal?.reason)
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort(parentSignal.reason)
      else parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer =
      timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`Step "${stepId}" timed out after ${timeoutMs}ms`)), timeoutMs)
        : undefined
    try {
      const result = await fn({ signal: controller.signal, attempt, stepId })
      if (timer) clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
      return result
    } catch (err) {
      if (timer) clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
      if (isTaskYieldSignal(err)) throw err
      lastErr = err
      const errName = err instanceof Error ? err.name : ''
      if (isNonRetryableError(err) || (errName && policy.nonRetryableErrorTypes?.includes(errName))) throw err
      if (attempt < maxAttempts) {
        const rawWait = Math.min(maxIntervalMs, initialMs * Math.pow(backoff, attempt - 1))
        const waitMs = useJitter ? Math.round(rawWait * (0.75 + Math.random() * 0.5)) : Math.round(rawWait)
        if (parentSignal?.aborted) throw parentSignal.reason ?? err
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => {
            parentSignal?.removeEventListener('abort', onAbort)
            resolve()
          }, waitMs)
          const onAbort = () => {
            clearTimeout(t)
            reject(parentSignal?.reason ?? err)
          }
          parentSignal?.addEventListener('abort', onAbort, { once: true })
        })
      }
    }
  }
  throw lastErr
}

const assertFencedState = (
  data: Record<string, unknown> | undefined, taskId: string, expectedEpoch: number, expectedStatus: string, label: string
): void => {
  const docEpoch = typeof data?.epoch === 'number' ? data.epoch : undefined
  if (docEpoch !== expectedEpoch || data?.status !== expectedStatus) {
    throw new StaleWorkerEpochError(`${label} fenced on ${taskId}`, { taskId, claimedEpoch: expectedEpoch, actualEpoch: docEpoch })
  }
}

export const claimTaskEpochTx = (
  db: Firestore,
  docRef: DocumentReference,
  payload: WorkflowTaskPayload,
  expectedEpoch: number | undefined,
  resolveRole: (userId?: EntryId, explicitRole?: DbRole) => DbRole
) =>
  db.runTransaction(async (tx) => {
    const data = (await tx.get(docRef)).data()
    if (['completed', 'errored', 'cancelled', 'compensating'].includes(String(data?.status))) return { aborted: true as const }
    const now = Date.now()
    if (data?.status === 'sleeping' && typeof data.wakeAtMs === 'number' && now < data.wakeAtMs - 1_000) {
      return { aborted: true as const }
    }
    if (data?.status === 'waiting_signal') {
      const sigName = typeof data.waitingSignal === 'string' ? data.waitingSignal : ''
      const sigs = (data.signals as Record<string, unknown> | undefined) ?? {}
      const deadlineMs = typeof data.signalDeadlineMs === 'number' ? data.signalDeadlineMs : 0
      if (sigName && !(sigName in sigs) && (!deadlineMs || now < deadlineMs - 1_000)) {
        return { aborted: true as const }
      }
    }
    const currentEpoch = typeof data?.epoch === 'number' ? data.epoch : 0
    const lastHeartbeatAt = typeof data?.lastHeartbeatAt === 'number' ? data.lastHeartbeatAt : 0
    const heartbeatStale = !lastHeartbeatAt || now - lastHeartbeatAt > CORGE_CONFIG.tasks.heartbeatStaleMs
    if (
      data?.status === 'running' &&
      !heartbeatStale &&
      ((expectedEpoch !== undefined && currentEpoch !== expectedEpoch) ||
        (expectedEpoch === undefined && Boolean(data?.activeRunId)))
    ) {
      const maxDelta = Math.max(1, CORGE_CONFIG.tasks.maxAttempts)
      const leaseContended =
        Boolean(data?.activeRunId) &&
        (expectedEpoch === undefined || (currentEpoch >= expectedEpoch && currentEpoch <= expectedEpoch + maxDelta))
      return { aborted: true as const, ...(leaseContended ? { leaseContended: true as const } : {}) }
    }
    const claimedEpoch = currentEpoch + 1
    const startedAt = Date.now()
    const expiresAt = Timestamp.fromMillis(startedAt + CORGE_CONFIG.tasks.ttlMs)
    const effectiveParams = (data?.params as Record<string, unknown> | undefined) ?? payload.params
    const userId: EntryId = typeof data?.userId === 'string' ? data.userId : ''
    const userRole = resolveRole(userId, data?.userRole as DbRole | undefined)
    const steps: Record<string, unknown> = { ...((data?.steps as Record<string, unknown> | undefined) ?? {}) }
    const signals: Record<string, unknown> = { ...((data?.signals as Record<string, unknown> | undefined) ?? {}) }
    const compensatedSteps: Record<string, boolean> = { ...((data?.compensatedSteps as Record<string, boolean> | undefined) ?? {}) }
    const patch: Record<string, unknown> = {
      taskId: payload.taskId, workflowName: payload.workflowName, userId, userRole, status: 'running',
      epoch: claimedEpoch, activeRunId: crypto.randomUUID(), lastHeartbeatAt: startedAt,
      params: effectiveParams, steps, compensatedSteps, updatedAt: new Date(startedAt).toISOString(), expiresAt
    }
    tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
    return { aborted: false as const, claimedEpoch, startedAt, expiresAt, effectiveParams, userId, userRole, steps, signals, compensatedSteps }
  })

export const startTaskHeartbeatTimer = (
  db: Firestore, docRef: DocumentReference, taskId: string, claimedEpoch: number, expiresAt: Timestamp, controller: AbortController
): ReturnType<typeof setInterval> => {
  const timer = setInterval(() => {
    void db
      .runTransaction(async (tx) => {
        const data = (await tx.get(docRef)).data()
        if (data?.epoch !== claimedEpoch || data?.status !== 'running') {
          controller.abort(
            new StaleWorkerEpochError(`Heartbeat detected stale epoch on ${taskId}`, {
              taskId, claimedEpoch, actualEpoch: typeof data?.epoch === 'number' ? data.epoch : undefined
            })
          )
          return
        }
        const patch = { lastHeartbeatAt: Date.now(), updatedAt: new Date().toISOString(), expiresAt }
        tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
      })
      .catch(() => {})
  }, CORGE_CONFIG.tasks.heartbeatIntervalMs)
  timer.unref?.()
  return timer
}

export const commitTaskCompletionTx = (
  db: Firestore, docRef: DocumentReference, baseMeta: Record<string, unknown>, taskId: string,
  claimedEpoch: number, storedResponse: unknown, steps: Record<string, unknown>, expiresAt: Timestamp
): Promise<void> =>
  db.runTransaction(async (tx) => {
    assertFencedState((await tx.get(docRef)).data(), taskId, claimedEpoch, 'running', 'Completion')
    const patch: Record<string, unknown> = {
      ...baseMeta, status: 'completed', epoch: claimedEpoch, activeRunId: null,
      ...(storedResponse !== undefined ? { response: storedResponse } : {}),
      steps, lastHeartbeatAt: Date.now(), updatedAt: new Date().toISOString(), expiresAt
    }
    tx.set(docRef, patch, { mergeFields: Object.keys(patch).filter((k) => patch[k] !== undefined) })
  })

export const releaseTaskLeaseTx = (
  db: Firestore, docRef: DocumentReference, claimedEpoch: number, expiresAt: Timestamp
): Promise<void> =>
  db.runTransaction(async (tx) => {
    const data = (await tx.get(docRef)).data()
    if (data?.epoch !== claimedEpoch || data?.status !== 'running') return
    const patch = { activeRunId: null, lastHeartbeatAt: 0, updatedAt: new Date().toISOString(), expiresAt }
    tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
  })

export const revertTaskYieldTx = (
  db: Firestore, docRef: DocumentReference, expectedEpoch: number, expiresAt: Timestamp, sleepStepId?: string
): Promise<void> =>
  db.runTransaction(async (tx) => {
    const data = (await tx.get(docRef)).data()
    if (data?.epoch !== expectedEpoch) return
    if (data?.status !== 'sleeping' && data?.status !== 'waiting_signal' && data?.status !== 'running') return
    const patch: Record<string, unknown> = {
      status: 'running', activeRunId: null, lastHeartbeatAt: 0, wakeAtMs: null,
      waitingSignal: null, signalDeadlineMs: null, updatedAt: new Date().toISOString(), expiresAt
    }
    if (sleepStepId && data?.steps && typeof data.steps === 'object') {
      const nextSteps = { ...(data.steps as Record<string, unknown>) }
      delete nextSteps[sleepStepId]
      patch.steps = nextSteps
    }
    tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
  })

export const commitTaskYieldTx = async (
  db: Firestore, docRef: DocumentReference, baseMeta: Record<string, unknown>, taskId: string, claimedEpoch: number,
  err: TaskYieldSignal, nextEpoch: number, nextParams: Record<string, unknown>, nextSteps: Record<string, unknown>,
  nextStatus: string, expiresAt: Timestamp
): Promise<{ alreadySignaled: boolean }> =>
  db.runTransaction(async (tx) => {
    const data = (await tx.get(docRef)).data()
    assertFencedState(data, taskId, claimedEpoch, 'running', 'Yield')
    const sigName = err.reason === 'waiting_signal' ? err.meta.signalName : undefined
    const existingSignals = (data?.signals as Record<string, unknown> | undefined) ?? {}
    const alreadySignaled = Boolean(sigName && sigName in existingSignals)
    const now = Date.now()
    const committedSteps =
      err.reason === 'sleeping' && err.meta.sleepStepId
        ? { ...nextSteps, [err.meta.sleepStepId]: true }
        : nextSteps
    const patch: Record<string, unknown> = {
      ...baseMeta,
      status: alreadySignaled ? 'running' : nextStatus,
      epoch: nextEpoch,
      activeRunId: null,
      params: nextParams,
      steps: committedSteps,
      ...(err.reason === 'continue_as_new' ? { signals: {}, waitingSignal: null, signalDeadlineMs: null } : {}),
      ...(err.reason === 'sleeping' ? { wakeAtMs: now + Math.max(1, err.meta.delaySeconds ?? 1) * 1000 } : { wakeAtMs: null }),
      ...(err.reason === 'waiting_signal'
        ? {
            waitingSignal: alreadySignaled ? null : (sigName ?? null),
            signalDeadlineMs: !alreadySignaled && err.meta.timeoutMs ? now + err.meta.timeoutMs : null
          }
        : {}),
      updatedAt: new Date(now).toISOString(),
      expiresAt
    }
    tx.set(docRef, patch, { mergeFields: Object.keys(patch).filter((k) => patch[k] !== undefined) })
    return { alreadySignaled }
  })

export const commitTaskCompensatingTx = async (
  db: Firestore, docRef: DocumentReference, taskId: string, claimedEpoch: number, expiresAt: Timestamp
): Promise<number> => {
  const compensatingEpoch = claimedEpoch + 1
  await db.runTransaction(async (tx) => {
    assertFencedState((await tx.get(docRef)).data(), taskId, claimedEpoch, 'running', 'Error compensation')
    const patch = {
      status: 'compensating', epoch: compensatingEpoch, activeRunId: null, updatedAt: new Date().toISOString(), expiresAt
    }
    tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
  })
  return compensatingEpoch
}

export const commitTaskErrorTx = async (
  db: Firestore, docRef: DocumentReference, baseMeta: Record<string, unknown>, taskId: string,
  compensatingEpoch: number, error: string, nonRetryable: boolean, errorCode: string | undefined,
  steps: Record<string, unknown>, expiresAt: Timestamp
): Promise<void> =>
  db.runTransaction(async (tx) => {
    assertFencedState((await tx.get(docRef)).data(), taskId, compensatingEpoch, 'compensating', 'Error finalization')
    const patch: Record<string, unknown> = {
      ...baseMeta, status: 'errored', epoch: compensatingEpoch, activeRunId: null, error,
      ...(nonRetryable ? { nonRetryable: true, errorCode } : {}),
      steps, updatedAt: new Date().toISOString(), expiresAt
    }
    tx.set(docRef, patch, { mergeFields: Object.keys(patch).filter((k) => patch[k] !== undefined) })
  })
