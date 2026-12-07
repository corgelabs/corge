import { randomUUID } from 'node:crypto'
import { getRegisteredRouteRuntime, isRouteCallableInCodeMode, isScopeMatch } from '../../code'
import { CORGE_CONFIG, type DbRole } from '../../config'
import type { EntryId } from '../../db'
import type { Corge as CorgeClient, CorgeRuntimeState } from '../../index'
import type { WorkflowRuntimeEntry } from '../../tasks'
import { getRegisteredWebhooks, resolveHmacSecret, signHmacRequest } from '../../webhooks'
import {
  CLOUD_TASK_EXECUTE_WORKFLOW,
  scheduleCloudTaskInput,
  type CloudTaskCallerActiveChecker,
  type CloudTaskExecuteResult,
  type CloudTaskExecutionJob,
  type CloudTaskHandlerDefinition,
  type CloudTaskRecord,
  type CloudTasksMap,
  type CloudTaskStatus,
  type CloudTaskTestDispatcher,
  type ScheduleCloudTaskInput,
  type ScheduleCloudTaskOptions,
  type ScheduleCloudTaskResult
} from './schema'
import {
  computeHopSchedule,
  createScheduledCloudTaskHttp,
  deleteScheduledCloudTaskHttp,
  getScheduledQueueName,
  getScheduledQueueParent,
  isTaskDue,
  sanitizeCloudTaskId
} from './utils'

const handlerRegistry = new Map<string, CloudTaskHandlerDefinition<any, any>>()
let testDispatcher: CloudTaskTestDispatcher | undefined
let testCallerActiveChecker: CloudTaskCallerActiveChecker | undefined
const testTaskStore = new Map<string, CloudTaskRecord>()

export const registerCloudTasks = (defs: CloudTasksMap, reset = false): void => {
  if (reset) handlerRegistry.clear()
  for (const [name, def] of Object.entries(defs)) {
    handlerRegistry.set(name, def)
  }
}

export const getRegisteredCloudTasks = (): CloudTasksMap => Object.fromEntries(handlerRegistry)

const storeKey = (taskId: string, isDev: boolean) => `${isDev ? 'dev' : 'prod'}:${taskId}`

const ACTIVE_STATUSES = new Set<CloudTaskStatus>(['scheduled', 'hopping', 'running'])

export class CloudTasksService {
  readonly #corge: CorgeClient

  constructor(corgeClient: CorgeClient) {
    this.#corge = corgeClient
  }

  #readTask = async (taskId: string, isDev: boolean): Promise<CloudTaskRecord | undefined> => {
    if (testDispatcher) return testTaskStore.get(storeKey(taskId, isDev))
    const snap = await this.#corge.db.firestore(isDev).collection('cloud_task').doc(taskId).get()
    return snap.exists ? (snap.data() as CloudTaskRecord) : undefined
  }

  #writeTask = async (record: CloudTaskRecord, isDev: boolean, createOnly = false): Promise<boolean> => {
    const key = storeKey(record.taskId, isDev)
    if (testDispatcher) {
      if (createOnly) {
        const existing = testTaskStore.get(key)
        if (existing && ACTIVE_STATUSES.has(existing.status)) return false
      }
      testTaskStore.set(key, structuredClone(record))
      return true
    }
    const docRef = this.#corge.db.firestore(isDev).collection('cloud_task').doc(record.taskId)
    const now = new Date()
    if (createOnly) {
      try {
        await docRef.create({ id: record.taskId, deleted: false, ...record, createdAt: now, updatedAt: now })
        return true
      } catch (err: unknown) {
        const code = (err as { code?: number | string } | undefined)?.code
        if (code === 6 || code === 'already-exists' || String(err).includes('ALREADY_EXISTS')) {
          const existing = await this.#readTask(record.taskId, isDev)
          if (existing && ACTIVE_STATUSES.has(existing.status)) return false
        } else {
          throw err
        }
      }
    }
    await docRef.set({ id: record.taskId, deleted: false, ...record, updatedAt: now }, { merge: true })
    return true
  }

  #patchTask = async (taskId: string, isDev: boolean, patch: Partial<CloudTaskRecord>): Promise<void> => {
    const key = storeKey(taskId, isDev)
    if (testDispatcher) {
      const existing = testTaskStore.get(key)
      if (existing) testTaskStore.set(key, { ...existing, ...patch })
      return
    }
    await this.#corge.db
      .firestore(isDev)
      .collection('cloud_task')
      .doc(taskId)
      .set({ ...patch, updatedAt: new Date() }, { merge: true })
      .catch(() => {})
  }

  #assertOwnership = (record: CloudTaskRecord | undefined, userId: EntryId, role: DbRole): CloudTaskRecord => {
    if (!record) return this.#corge.errors.httpError(404, 'Cloud task not found', 'CLOUD_TASK_NOT_FOUND')
    if (role !== 'admin' && userId !== CORGE_CONFIG.auth.adminUserId && record.userId !== userId) {
      return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    return record
  }

  #enqueueCloudTask = async (opts: {
    taskId: string
    isDev: boolean
    scheduleTimeIso: string
    dedupeName?: string
  }): Promise<{ cloudTaskName?: string; deduplicated: boolean }> => {
    const queueParent = getScheduledQueueParent(opts.isDev)
    const jobPayload: CloudTaskExecutionJob = { taskId: opts.taskId, isDev: opts.isDev }
    if (testDispatcher) {
      const out = await testDispatcher({
        taskId: opts.taskId,
        queue: getScheduledQueueName(opts.isDev),
        scheduleTimeIso: opts.scheduleTimeIso,
        payload: jobPayload,
        dedupeName: opts.dedupeName
      })
      return {
        cloudTaskName: out?.cloudTaskName ?? `${queueParent}/tasks/${opts.dedupeName ?? opts.taskId}`,
        deduplicated: Boolean(out?.deduplicated)
      }
    }
    const accessToken = await this.#corge.internals.registry.getGcpAccessToken()
    const workerUri = opts.isDev ? CORGE_CONFIG.workerUris.dev : CORGE_CONFIG.workerUris.prod
    return createScheduledCloudTaskHttp({
      queueParent,
      workerUri,
      accessToken,
      scheduleTimeIso: opts.scheduleTimeIso,
      workflowPayload: {
        taskId: `ct_${opts.taskId}_${Date.now()}`,
        workflowName: CLOUD_TASK_EXECUTE_WORKFLOW,
        params: jobPayload,
        isDev: opts.isDev
      },
      dedupeTaskName: opts.dedupeName
    })
  }

  #validateTargetPermission = (
    input: ScheduleCloudTaskInput,
    role: DbRole,
    scopes: readonly string[]
  ): string => {
    if (input.kind === 'route') {
      const rt = getRegisteredRouteRuntime(input.route)
      if (!rt) return this.#corge.errors.httpError(404, `Route "${input.route}" not found`, 'ROUTE_NOT_FOUND')
      if (!isRouteCallableInCodeMode(rt, role, scopes)) {
        return this.#corge.errors.httpError(403, `Forbidden: cannot schedule route "${input.route}"`, 'FORBIDDEN')
      }
      return input.route
    }
    if (input.kind === 'handler') {
      const h = handlerRegistry.get(input.handler)
      if (!h) {
        return this.#corge.errors.httpError(404, `Cloud task handler "${input.handler}" not found`, 'HANDLER_NOT_FOUND')
      }
      if (h.auth === 'admin' && role !== 'admin') {
        return this.#corge.errors.httpError(403, `Forbidden: handler "${input.handler}" requires admin`, 'FORBIDDEN')
      }
      if (!isScopeMatch(h.scopes, scopes)) {
        return this.#corge.errors.httpError(403, `Forbidden: missing scope for handler "${input.handler}"`, 'FORBIDDEN')
      }
      h.input.parse(input.input ?? {})
      return input.handler
    }
    if (input.kind === 'code') {
      if (!CORGE_CONFIG.codeMode.enabled) {
        this.#corge.errors.httpError(403, 'Code Mode is disabled', 'CODE_MODE_DISABLED')
      }
      if (Buffer.byteLength(input.code, 'utf8') > CORGE_CONFIG.codeMode.maxCodeBytes) {
        this.#corge.errors.httpError(400, 'Code payload exceeds maxCodeBytes', 'CODE_TOO_LARGE')
      }
      return 'code'
    }
    if (role !== 'admin') {
      this.#corge.errors.httpError(403, 'Scheduled HTTP tasks require admin role', 'FORBIDDEN')
    }
    return input.url
  }

  schedule = async (
    rawInput: ScheduleCloudTaskInput,
    opts?: ScheduleCloudTaskOptions
  ): Promise<ScheduleCloudTaskResult> => {
    const cfg = CORGE_CONFIG.cloud.tasks
    if (!cfg.enabled) {
      return this.#corge.errors.httpError(503, 'Cloud Tasks scheduler is disabled', 'CLOUD_TASKS_DISABLED')
    }
    const input = scheduleCloudTaskInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const role = opts?.role ?? this.#corge.role
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const chainDepth = opts?.chainDepth ?? 0
    if (chainDepth > cfg.maxChainDepth) {
      return this.#corge.errors.httpError(
        429,
        `Cloud task chain depth (${chainDepth}) exceeds maxChainDepth (${cfg.maxChainDepth})`,
        'CLOUD_TASK_CHAIN_DEPTH_EXCEEDED'
      )
    }

    const scopes = await this.#corge.code.resolveScopes(userId, role, opts?.callerScopes)
    const target = this.#validateTargetPermission(input, role, scopes)

    let hop: ReturnType<typeof computeHopSchedule>
    try {
      hop = computeHopSchedule({
        executeAt: input.executeAt,
        delaySeconds: input.delaySeconds,
        defaultDelaySeconds: cfg.defaultDelaySeconds,
        maxHorizonDays: cfg.maxHorizonDays,
        nowMs: opts?.nowMs
      })
    } catch (err) {
      return this.#corge.errors.httpError(400, err instanceof Error ? err.message : String(err), 'VALIDATION_ERROR')
    }

    const dedupeKey = input.dedupeTaskId ? sanitizeCloudTaskId(input.dedupeTaskId) : undefined
    const taskId = dedupeKey ?? `ct_${randomUUID().replace(/-/g, '')}`
    const queue = getScheduledQueueName(isDev)
    const record: CloudTaskRecord = {
      taskId,
      userId,
      userRole: role,
      kind: input.kind,
      target,
      status: 'scheduled',
      executeAt: hop.executeAtIso,
      scheduledFor: hop.scheduledForIso,
      hopsRemaining: hop.hopsRemaining,
      chainDepth,
      queue,
      ...(dedupeKey ? { dedupeKey } : {}),
      payload: input as unknown as Record<string, unknown>
    }

    const created = await this.#writeTask(record, isDev, Boolean(dedupeKey))
    if (!created) {
      const existing = await this.#readTask(taskId, isDev)
      return {
        taskId,
        status: existing?.status ?? 'scheduled',
        executeAt: existing?.executeAt ?? hop.executeAtIso,
        scheduledFor: existing?.scheduledFor ?? hop.scheduledForIso,
        hopsRemaining: existing?.hopsRemaining ?? hop.hopsRemaining,
        queue,
        deduplicated: true
      }
    }

    const enqueued = await this.#enqueueCloudTask({
      taskId,
      isDev,
      scheduleTimeIso: hop.scheduledForIso,
      dedupeName: dedupeKey
    })
    if (enqueued.cloudTaskName) {
      await this.#patchTask(taskId, isDev, { cloudTaskName: enqueued.cloudTaskName })
    }

    return {
      taskId,
      status: 'scheduled',
      executeAt: hop.executeAtIso,
      scheduledFor: hop.scheduledForIso,
      hopsRemaining: hop.hopsRemaining,
      queue,
      ...(enqueued.deduplicated ? { deduplicated: true } : {})
    }
  }

  #isCallerStillActive = async (userId: EntryId, role: DbRole, isDev: boolean): Promise<boolean> => {
    if (role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId) return true
    if (testCallerActiveChecker) return testCallerActiveChecker(userId, isDev)
    if (testDispatcher) return true
    try {
      const user = await this.#corge.auth.getUser(userId)
      if (!user) return false
      return !user.deleted
    } catch {
      return false
    }
  }

  executeTask = async (
    job: CloudTaskExecutionJob,
    opts?: { nowMs?: number; signal?: AbortSignal }
  ): Promise<CloudTaskExecuteResult> => {
    const isDev = job.isDev ?? Boolean(this.#corge.env.isDev)
    const nowMs = opts?.nowMs ?? Date.now()
    const signal = opts?.signal ?? new AbortController().signal
    const record = await this.#readTask(job.taskId, isDev)
    if (!record) {
      return { taskId: job.taskId, status: 'failed', skipped: true, error: 'Task not found' }
    }
    if (record.status === 'cancelled' || record.status === 'completed') {
      return { taskId: job.taskId, status: record.status, skipped: true }
    }

    if (!isTaskDue(record.executeAt, nowMs)) {
      const nextHop = computeHopSchedule({
        executeAt: record.executeAt,
        defaultDelaySeconds: 0,
        maxHorizonDays: CORGE_CONFIG.cloud.tasks.maxHorizonDays,
        nowMs
      })
      const enqueued = await this.#enqueueCloudTask({
        taskId: record.taskId,
        isDev,
        scheduleTimeIso: nextHop.scheduledForIso
      })
      await this.#patchTask(record.taskId, isDev, {
        status: 'hopping',
        scheduledFor: nextHop.scheduledForIso,
        hopsRemaining: nextHop.hopsRemaining,
        ...(enqueued.cloudTaskName ? { cloudTaskName: enqueued.cloudTaskName } : {})
      })
      return {
        taskId: record.taskId,
        status: 'hopping',
        hopped: true,
        nextScheduledFor: nextHop.scheduledForIso
      }
    }

    const active = await this.#isCallerStillActive(record.userId, record.userRole, isDev)
    if (!active) {
      await this.#patchTask(record.taskId, isDev, {
        status: 'failed',
        error: 'Scheduled task aborted: caller account is disabled or deleted',
        errorCode: 'CALLER_REVOKED',
        executedAt: new Date(nowMs).toISOString()
      })
      return { taskId: record.taskId, status: 'failed', errorCode: 'CALLER_REVOKED' }
    }

    const freshScopes = await this.#corge.code.resolveScopes(record.userId, record.userRole, undefined, signal)
    const parsedInput = scheduleCloudTaskInput.parse(record.payload)

    try {
      this.#validateTargetPermission(parsedInput, record.userRole, freshScopes)
    } catch (permErr) {
      const msg = permErr instanceof Error ? permErr.message : String(permErr)
      await this.#patchTask(record.taskId, isDev, {
        status: 'failed',
        error: msg,
        errorCode: 'FORBIDDEN',
        executedAt: new Date(nowMs).toISOString()
      })
      return { taskId: record.taskId, status: 'failed', error: msg, errorCode: 'FORBIDDEN' }
    }

    await this.#patchTask(record.taskId, isDev, { status: 'running' })
    const runEnv = { ...this.#corge.env, isDev }

    try {
      const result = await this.#corge.internals.context.run(
        { env: runEnv, userId: record.userId, role: record.userRole },
        () => this.#dispatchPayload(parsedInput, record, freshScopes, isDev, signal)
      )
      await this.#patchTask(record.taskId, isDev, {
        status: 'completed',
        result: result ?? null,
        executedAt: new Date().toISOString()
      })
      return { taskId: record.taskId, status: 'completed', result }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code = this.#corge.errors.isCorgeHttpException(err) ? err.code : undefined
      await this.#patchTask(record.taskId, isDev, {
        status: 'failed',
        error: msg,
        ...(code ? { errorCode: code } : {}),
        executedAt: new Date().toISOString()
      })
      if (this.#corge.errors.isNonRetryableError(err) || this.#corge.errors.isCorgeHttpException(err)) {
        return { taskId: record.taskId, status: 'failed', error: msg, ...(code ? { errorCode: code } : {}) }
      }
      throw err
    }
  }

  #dispatchPayload = async (
    input: ScheduleCloudTaskInput,
    record: CloudTaskRecord,
    scopes: readonly string[],
    isDev: boolean,
    signal: AbortSignal
  ): Promise<unknown> => {
    if (input.kind === 'route') {
      const rt = getRegisteredRouteRuntime(input.route)!
      const mergedArgs: Record<string, unknown> = {
        ...(input.params ?? {}),
        ...(input.query ?? {}),
        ...(input.input && typeof input.input === 'object' ? (input.input as Record<string, unknown>) : {})
      }
      return rt.invoke(mergedArgs, record.userId, undefined, record.userRole, { signal, fromTool: true })
    }
    if (input.kind === 'handler') {
      const def = handlerRegistry.get(input.handler)!
      const validated = def.input.parse(input.input ?? {})
      const CorgeCtor = this.#corge.constructor as new (state: CorgeRuntimeState) => CorgeClient
      return def.handler({
        input: validated,
        taskId: record.taskId,
        userId: record.userId,
        role: record.userRole,
        scopes,
        isDev,
        chainDepth: record.chainDepth,
        corge: new CorgeCtor({ env: { ...this.#corge.env, isDev }, userId: record.userId, role: record.userRole }),
        signal
      })
    }
    if (input.kind === 'code') {
      return this.#corge.code.execute(
        { code: input.code, input: input.input, timeoutMs: input.timeoutMs },
        {
          userId: record.userId,
          role: record.userRole,
          callerScopes: scopes,
          isDev,
          signal,
          taskId: record.taskId,
          chainDepth: record.chainDepth
        }
      )
    }
    return this.#executeHttpTask(input, isDev, signal)
  }

  #executeHttpTask = async (
    input: Extract<ScheduleCloudTaskInput, { kind: 'http' }>,
    isDev: boolean,
    signal: AbortSignal
  ): Promise<{ status: number; ok: boolean; body: string }> => {
    const method = input.method ?? 'POST'
    const rawBody = input.body !== undefined ? (typeof input.body === 'string' ? input.body : JSON.stringify(input.body)) : ''
    let signedHeaders: Record<string, string> = {}
    if (input.webhookTarget) {
      const target = getRegisteredWebhooks()[input.webhookTarget]
      if (target?.hmac) {
        const secret = resolveHmacSecret(target.hmac, isDev, process.env)
        if (secret) signedHeaders = signHmacRequest({ method, url: input.url, rawBody, secret, spec: target.hmac })
      }
    }
    const res = await fetch(input.url, {
      method,
      headers: {
        ...(rawBody ? { 'Content-Type': 'application/json' } : {}),
        ...signedHeaders,
        ...(input.headers ?? {})
      },
      ...(method !== 'GET' && rawBody ? { body: rawBody } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs ?? 15_000)])
    })
    const body = (await res.text().catch(() => '')).slice(0, 4_000)
    if (!res.ok) throw new Error(`Scheduled HTTP task returned ${res.status}: ${body.slice(0, 300)}`)
    return { status: res.status, ok: res.ok, body }
  }

  status = async (taskId: string, opts?: { isDev?: boolean }): Promise<CloudTaskRecord> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const rec = await this.#readTask(taskId, isDev)
    return this.#assertOwnership(rec, this.#corge.userId, this.#corge.role)
  }

  list = async (opts?: { status?: CloudTaskStatus; kind?: CloudTaskRecord['kind']; limit?: number; isDev?: boolean }): Promise<CloudTaskRecord[]> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 100)
    const isAdmin = this.#corge.role === 'admin' || this.#corge.userId === CORGE_CONFIG.auth.adminUserId
    let rows: CloudTaskRecord[]
    if (testDispatcher) {
      const prefix = `${isDev ? 'dev' : 'prod'}:`
      rows = [...testTaskStore.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v)
    } else {
      const snap = await this.#corge.db
        .firestore(isDev)
        .collection('cloud_task')
        .where('deleted', '==', false)
        .limit(limit * 2)
        .get()
      rows = snap.docs.map((d) => d.data() as CloudTaskRecord)
    }
    return rows
      .filter((r) => isAdmin || r.userId === this.#corge.userId)
      .filter((r) => !opts?.status || r.status === opts.status)
      .filter((r) => !opts?.kind || r.kind === opts.kind)
      .slice(0, limit)
  }

  cancel = async (taskId: string, opts?: { isDev?: boolean }): Promise<{ taskId: string; status: 'cancelled' }> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const rec = this.#assertOwnership(await this.#readTask(taskId, isDev), this.#corge.userId, this.#corge.role)
    if (rec.status === 'completed' || rec.status === 'cancelled') {
      return { taskId, status: 'cancelled' }
    }
    await this.#patchTask(taskId, isDev, { status: 'cancelled' })
    if (!testDispatcher && rec.cloudTaskName) {
      const token = await this.#corge.internals.registry.getGcpAccessToken().catch(() => undefined)
      if (token) await deleteScheduledCloudTaskHttp(rec.cloudTaskName, token)
    }
    return { taskId, status: 'cancelled' }
  }

  #buildWorkflowEntry = (): WorkflowRuntimeEntry => ({
    mode: 'workflow',
    deadlineSeconds: CORGE_CONFIG.tasks.defaultDeadlineSeconds,
    runTask: (params) => this.executeTask(params as CloudTaskExecutionJob)
  })

  get internals() {
    return {
      registerCloudTasks,
      getRegisteredCloudTasks,
      buildWorkflowEntry: this.#buildWorkflowEntry,
      executeTask: this.executeTask,
      setTestDispatcher: (dispatcher: CloudTaskTestDispatcher | undefined) => {
        testDispatcher = dispatcher
        testTaskStore.clear()
      },
      clearTestDispatcher: () => {
        testDispatcher = undefined
        testCallerActiveChecker = undefined
        testTaskStore.clear()
      },
      setTestCallerActiveChecker: (checker: CloudTaskCallerActiveChecker | undefined) => {
        testCallerActiveChecker = checker
      }
    }
  }
}
