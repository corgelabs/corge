import { Timestamp, type DocumentReference } from 'firebase-admin/firestore'
import { CORGE_CONFIG, type DbRole } from '../config'
import { isSafeFirestoreDocId } from '../db'
import type { Corge } from '../index'
import { withEnvIsDev } from '../utils'
import { containsClaimCheckKey } from './claim-check'
import {
  StaleWorkerEpochError,
  type StepRunner,
  type TaskStatus,
  type TaskStatusRecord,
  type WorkflowContext,
  type WorkflowRuntimeEntry
} from './schema'
import { TaskStepsEngine } from './steps'
import { resolveTaskDeadline } from './utils'
import { TaskWatcherEngine } from './watcher'
import { TaskWorkerEngine } from './worker'

export class TasksService {
  readonly #corge: Corge
  readonly #worker: TaskWorkerEngine
  readonly #steps: TaskStepsEngine
  readonly #watcher: TaskWatcherEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#worker = new TaskWorkerEngine(corgeClient)
    this.#steps = new TaskStepsEngine(corgeClient, this.#worker.invokeChildWorkflow)
    this.#watcher = new TaskWatcherEngine(corgeClient, this.#steps)
    this.#worker.bindEngines(this.#steps, this.#watcher)
  }

  #useStep = (): StepRunner => {
    const store = this.#worker.getActiveWorkflowStore()
    return store?.step ?? this.#steps.createStepRunner('workflow')
  }

  #assertTaskOwnership = (data: Record<string, unknown> | undefined): void => {
    if (!data) throw this.#corge.errors.httpError(404, 'Task not found', 'NOT_FOUND')
    const caller = this.#corge.caller
    if (!caller || caller.role === 'admin' || caller.userId === CORGE_CONFIG.auth.adminUserId) return
    if (typeof data.userId !== 'string' || !data.userId || data.userId !== caller.userId) {
      throw this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
  }

  status = async <O = unknown>(taskId: string): Promise<TaskStatusRecord<O>> => {
    if (!isSafeFirestoreDocId(taskId)) {
      return this.#corge.errors.httpError(400, 'Invalid taskId', 'VALIDATION_ERROR')
    }
    const isDev = Boolean(this.#corge.env.isDev)
    const snap = await this.#corge.db.firestore(isDev).collection('_tasks').doc(taskId).get()
    const data = snap.exists ? (snap.data() as Record<string, unknown>) : undefined
    this.#assertTaskOwnership(data)
    const response =
      'response' in data! ? await this.#steps.maybeHydrateStepValue<O>(data!.response, taskId, isDev) : undefined
    return {
      taskId,
      workflowName: String(data!.workflowName ?? ''),
      status: (data!.status as TaskStatusRecord['status']) ?? 'running',
      ...(typeof data!.userId === 'string' ? { userId: data!.userId } : {}),
      ...(typeof data!.epoch === 'number' ? { epoch: data!.epoch } : {}),
      ...('activeRunId' in data! ? { activeRunId: (data!.activeRunId as string | null) ?? null } : {}),
      ...(typeof data!.lastHeartbeatAt === 'number' ? { lastHeartbeatAt: data!.lastHeartbeatAt } : {}),
      ...(data!.compensatedSteps
        ? { compensatedSteps: data!.compensatedSteps as Record<string, boolean> }
        : {}),
      ...(data!.progress ? { progress: data!.progress as TaskStatusRecord['progress'] } : {}),
      ...('response' in data! ? { response: response as O } : {}),
      ...(typeof data!.error === 'string' ? { error: data!.error } : {}),
      ...(data!.nonRetryable === true ? { nonRetryable: true } : {}),
      ...(typeof data!.errorCode === 'string' ? { errorCode: data!.errorCode } : {}),
      ...(typeof data!.createdAt === 'string' ? { createdAt: data!.createdAt } : {}),
      ...(typeof data!.updatedAt === 'string' ? { updatedAt: data!.updatedAt } : {})
    }
  }

  #requeueSignaledTask = async (
    docRef: DocumentReference,
    taskId: string,
    signalName: string,
    outcome: { workflowName: string; params: Record<string, unknown>; nextEpoch: number },
    isDev: boolean
  ): Promise<void> => {
    const wf = this.#worker.getRuntime().registry[outcome.workflowName]
    const deadline = resolveTaskDeadline(wf?.deadlineSeconds)
    const payload = {
      taskId, workflowName: outcome.workflowName, params: outcome.params, isDev, expectedEpoch: outcome.nextEpoch
    }
    if (!CORGE_CONFIG.tasks.useCloudTasks) {
      if (wf) void this.#worker.execute(payload).catch(() => {})
      return
    }
    try {
      await this.#watcher.enqueueBatched(payload, deadline)
    } catch (err) {
      await this.#corge.db
        .firestore(isDev)
        .runTransaction(async (tx) => {
          const snap = await tx.get(docRef)
          if (snap.data()?.epoch !== outcome.nextEpoch || snap.data()?.status !== 'running') return
          const revert = { status: 'waiting_signal', waitingSignal: signalName, updatedAt: new Date().toISOString() }
          tx.set(docRef, revert, { mergeFields: Object.keys(revert) })
        })
        .catch(() => {})
      throw err
    }
  }

  signal = async (
    taskId: string,
    signalName: string,
    payload?: unknown
  ): Promise<{ taskId: string; signaled: true }> => {
    if (!isSafeFirestoreDocId(taskId)) {
      return this.#corge.errors.httpError(400, 'Invalid taskId', 'VALIDATION_ERROR')
    }
    if (containsClaimCheckKey(payload)) {
      return this.#corge.errors.httpError(400, 'Reserved field "__claimCheck" is not allowed in signal payload', 'BAD_REQUEST')
    }
    const isDev = Boolean(this.#corge.env.isDev)
    const db = this.#corge.db.firestore(isDev)
    const docRef = db.collection('_tasks').doc(taskId)

    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef)
      const data = snap.exists ? (snap.data() as Record<string, unknown>) : undefined
      this.#assertTaskOwnership(data)

      const curStatus = String(data!.status ?? '')
      if (['completed', 'errored', 'cancelled', 'compensating'].includes(curStatus)) {
        return this.#corge.errors.httpError(409, `Cannot signal task in terminal state "${curStatus}"`, 'TASK_TERMINAL')
      }

      const workflowName = String(data!.workflowName ?? '')
      const params = (data!.params as Record<string, unknown> | undefined) ?? {}
      const signals = { ...((data!.signals as Record<string, unknown> | undefined) ?? {}), [signalName]: payload ?? true }
      const waitingSignal = typeof data!.waitingSignal === 'string' ? data!.waitingSignal : undefined
      const wasWaiting = curStatus === 'waiting_signal' && (!waitingSignal || waitingSignal === signalName)
      const currentEpoch = typeof data!.epoch === 'number' ? data!.epoch : 0
      const nextEpoch = wasWaiting ? currentEpoch + 1 : currentEpoch
      const patch: Record<string, unknown> = {
        signals,
        ...(wasWaiting ? { status: 'running', waitingSignal: null, epoch: nextEpoch, activeRunId: null } : {}),
        updatedAt: new Date().toISOString()
      }
      tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
      return { workflowName, params, wasWaiting, nextEpoch }
    })

    if (outcome.wasWaiting) await this.#requeueSignaledTask(docRef, taskId, signalName, outcome, isDev)
    return { taskId, signaled: true }
  }

  #replayUncompensatedSteps = async (
    taskId: string,
    docRef: DocumentReference,
    freshData: Record<string, unknown>,
    isDev: boolean
  ): Promise<void> => {
    const stepsMap = { ...((freshData.steps as Record<string, unknown> | undefined) ?? {}) }
    const compMap = { ...((freshData.compensatedSteps as Record<string, boolean> | undefined) ?? {}) }
    const workflowName = String(freshData.workflowName ?? '')
    const wf: WorkflowRuntimeEntry | undefined = this.#worker.getRuntime().registry[workflowName]
    if (!wf || !Object.keys(stepsMap).some((k) => !compMap[k])) return

    const effectiveEnv = withEnvIsDev(this.#corge.env, isDev)
    const expiresAt = Timestamp.fromMillis(Date.now() + CORGE_CONFIG.tasks.ttlMs)
    const now = Date.now()
    const wfCtx: WorkflowContext = {
      taskId,
      workflowName,
      attempt: 1,
      startedAt: now,
      deadlineMs: now + 60_000,
      signal: new AbortController().signal
    }
    const replayStep = this.#steps.createStepRunner(wf.mode, docRef, stepsMap, expiresAt, {
      isDev,
      workflowContext: wfCtx,
      canYield: false,
      compensatedSteps: compMap,
      replayOnly: true
    })
    const params = (freshData.params as Record<string, unknown> | undefined) ?? {}
    const ownerUserId = typeof freshData.userId === 'string' ? freshData.userId : this.#corge.userId
    const ownerRole = this.#corge.internals.auth.resolveUserRole(
      ownerUserId,
      freshData.userRole as DbRole | undefined
    )
    const ownerCtx = { wfCtx, step: replayStep, env: effectiveEnv, userId: ownerUserId, userRole: ownerRole }
    await this.#worker.runInOwnerContext(ownerCtx, async () => {
      try {
        await wf.runTask(params, replayStep)
      } catch {}
      await replayStep.compensate()
    })
  }

  #markTaskCancelledTx = async (
    db: ReturnType<Corge['db']['firestore']>,
    docRef: DocumentReference,
    expectedEpoch: number
  ): Promise<void> => {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef)
      const data = snap.data()
      const docEpoch = typeof data?.epoch === 'number' ? data.epoch : undefined
      if (docEpoch !== expectedEpoch || data?.status !== 'compensating') return
      const patch = {
        status: 'cancelled',
        epoch: expectedEpoch,
        activeRunId: null,
        error: 'Cancelled by caller',
        updatedAt: new Date().toISOString()
      }
      tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
    })
  }

  cancel = async (taskId: string): Promise<{ taskId: string; status: TaskStatus }> => {
    if (!isSafeFirestoreDocId(taskId)) {
      return this.#corge.errors.httpError(400, 'Invalid taskId', 'VALIDATION_ERROR')
    }
    const isDev = Boolean(this.#corge.env.isDev)
    const db = this.#corge.db.firestore(isDev)
    const docRef = db.collection('_tasks').doc(taskId)
    const preActiveExec = this.#worker.getActiveTaskExecution(taskId)

    const txResult = await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef)
      const data = snap.exists ? (snap.data() as Record<string, unknown>) : undefined
      this.#assertTaskOwnership(data)

      const currentStatus = data!.status as TaskStatus | undefined
      if (
        currentStatus === 'completed' ||
        currentStatus === 'errored' ||
        currentStatus === 'cancelled' ||
        currentStatus === 'compensating'
      ) {
        return { alreadyTerminal: true as const, status: currentStatus, data: data! }
      }

      const currentEpoch = typeof data!.epoch === 'number' ? data!.epoch : 0
      const nextEpoch = currentEpoch + 1
      const patch = {
        status: 'compensating',
        epoch: nextEpoch,
        activeRunId: null,
        updatedAt: new Date().toISOString()
      }
      tx.set(docRef, patch, { mergeFields: Object.keys(patch) })
      return { alreadyTerminal: false as const, nextEpoch, data: data! }
    })

    if (txResult.alreadyTerminal) return { taskId, status: txResult.status }

    const activeExec = preActiveExec ?? this.#worker.getActiveTaskExecution(taskId)
    if (activeExec) {
      activeExec.controller.abort(
        new StaleWorkerEpochError(`Task ${taskId} cancelled by caller`, {
          taskId,
          claimedEpoch: activeExec.claimedEpoch,
          actualEpoch: txResult.nextEpoch
        })
      )
      try {
        const freshCompCtx = {
          ...activeExec,
          wfCtx: { ...activeExec.wfCtx, signal: new AbortController().signal }
        }
        await this.#worker.runInOwnerContext(freshCompCtx, () => activeExec.step.compensate())
      } catch (compErr) {
        console.error(`[tasks.cancel:${taskId}] active compensation error:`, compErr)
      }
    }

    const freshSnap = await docRef.get().catch(() => null)
    const freshData = (freshSnap?.data() as Record<string, unknown> | undefined) ?? txResult.data
    try {
      await this.#replayUncompensatedSteps(taskId, docRef, freshData, isDev)
    } catch (compErr) {
      console.error(`[tasks.cancel:${taskId}] replay compensation error:`, compErr)
    }

    await this.#markTaskCancelledTx(db, docRef, txResult.nextEpoch)
    return { taskId, status: 'cancelled' }
  }

  get internals() {
    return {
      createStepRunner: this.#steps.createStepRunner,
      allWithRollback: this.#steps.allWithRollback,
      getContext: this.#worker.getContext,
      useStep: this.#useStep,
      getActiveWorkflowStore: this.#worker.getActiveWorkflowStore,
      dispatch: this.#worker.dispatch,
      execute: this.#worker.execute,
      registerRuntime: this.#worker.registerRuntime,
      getRuntime: this.#worker.getRuntime,
      watchTask: this.#watcher.watchTask,
      getActiveWatcherCount: this.#watcher.getActiveWatcherCount
    }
  }
}
