import { createHash, randomUUID } from 'node:crypto'
import { getRegisteredRouteRuntime, isRouteCallableInCodeMode } from '../../code'
import { CORGE_CONFIG, type DbRole } from '../../config'
import type { EntryId } from '../../db'
import type { Corge as CorgeClient } from '../../index'
import type { WorkflowRuntimeEntry } from '../../tasks'
import { isSafePublicUrl, isScopeMatch } from '../../utils'
import {
  scheduleCloudTaskInput,
  type CloudTaskExecuteResult,
  type CloudTaskExecutionJob,
  type CloudTaskHandlerDefinition,
  type CloudTaskRecord,
  type CloudTasksMap,
  type CloudTaskStatus,
  type ScheduleCloudTaskInput,
  type ScheduleCloudTaskOptions,
  type ScheduleCloudTaskResult
} from './schema'
import {
  assertWebhookTargetOrigin,
  claimTaskForExecution,
  clearTestDispatcher,
  executeHttpTask,
  getTestCallerActiveChecker,
  getTestDispatcher,
  listTasks,
  patchTask,
  readTask,
  setTestCallerActiveChecker,
  setTestDispatcher,
  writeTask
} from './store'
import {
  computeHopSchedule,
  deleteScheduledCloudTaskHttp,
  enqueueScheduledCloudTask,
  getScheduledQueueName,
  isTaskDue,
  sanitizeCloudTaskId
} from './utils'

const handlerRegistry = new Map<string, CloudTaskHandlerDefinition<any, any>>()

export const registerCloudTasks = (defs: CloudTasksMap, reset = false): void => {
  if (reset) handlerRegistry.clear()
  for (const [name, def] of Object.entries(defs)) handlerRegistry.set(name, def)
}

export const getRegisteredCloudTasks = (): CloudTasksMap => Object.fromEntries(handlerRegistry)

const buildScopedDedupeId = (userId: EntryId, rawDedupeId: string): string =>
  `ctd_${createHash('sha256').update(`${userId}:${sanitizeCloudTaskId(rawDedupeId)}`).digest('hex').slice(0, 32)}`

export class CloudTasksService {
  readonly #corge: CorgeClient

  constructor(corgeClient: CorgeClient) {
    this.#corge = corgeClient
  }

  #assertOwnership = (record: CloudTaskRecord | undefined, userId: EntryId, role: DbRole): CloudTaskRecord => {
    if (!record) return this.#corge.errors.httpError(404, 'Cloud task not found', 'CLOUD_TASK_NOT_FOUND')
    if (role !== 'admin' && userId !== CORGE_CONFIG.auth.adminUserId && record.userId !== userId) {
      return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    return record
  }

  #enqueue = (taskId: string, isDev: boolean, scheduleTimeIso: string, dedupeName?: string) =>
    enqueueScheduledCloudTask({
      taskId,
      isDev,
      scheduleTimeIso,
      dedupeName,
      dispatcher: getTestDispatcher(),
      getAccessToken: () => this.#corge.internals.registry.getGcpAccessToken()
    })

  #validateTargetPermission = (input: ScheduleCloudTaskInput, role: DbRole, scopes: readonly string[], isDev: boolean): string => {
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
      if (!h) return this.#corge.errors.httpError(404, `Cloud task handler "${input.handler}" not found`, 'HANDLER_NOT_FOUND')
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
      if (!CORGE_CONFIG.codeMode.enabled) this.#corge.errors.httpError(403, 'Code Mode is disabled', 'CODE_MODE_DISABLED')
      if (Buffer.byteLength(input.code, 'utf8') > CORGE_CONFIG.codeMode.maxCodeBytes) {
        this.#corge.errors.httpError(400, 'Code payload exceeds maxCodeBytes', 'CODE_TOO_LARGE')
      }
      return 'code'
    }
    if (role !== 'admin') this.#corge.errors.httpError(403, 'Scheduled HTTP tasks require admin role', 'FORBIDDEN')
    if (!isSafePublicUrl(input.url)) this.#corge.errors.httpError(400, `Unsafe or non-public URL rejected: ${input.url}`, 'UNSAFE_URL')
    if (input.webhookTarget) assertWebhookTargetOrigin(this.#corge, input.url, input.webhookTarget, isDev)
    return input.url
  }

  #computeHop = (input: ScheduleCloudTaskInput, cfg: typeof CORGE_CONFIG.cloud.tasks, nowMs?: number) => {
    try {
      return computeHopSchedule({
        executeAt: input.executeAt,
        delaySeconds: input.delaySeconds,
        defaultDelaySeconds: cfg.defaultDelaySeconds,
        maxHorizonDays: cfg.maxHorizonDays,
        nowMs
      })
    } catch (err) {
      return this.#corge.errors.httpError(400, err instanceof Error ? err.message : String(err), 'VALIDATION_ERROR')
    }
  }

  schedule = async (rawInput: ScheduleCloudTaskInput, opts?: ScheduleCloudTaskOptions): Promise<ScheduleCloudTaskResult> => {
    const cfg = CORGE_CONFIG.cloud.tasks
    if (!cfg.enabled) return this.#corge.errors.httpError(503, 'Cloud Tasks scheduler is disabled', 'CLOUD_TASKS_DISABLED')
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
    const target = this.#validateTargetPermission(input, role, scopes, isDev)
    const hop = this.#computeHop(input, cfg, opts?.nowMs)
    const dedupeKey = input.dedupeTaskId ? buildScopedDedupeId(userId, input.dedupeTaskId) : undefined
    const taskId = dedupeKey ?? `ct_${randomUUID().replace(/-/g, '')}`
    const queue = getScheduledQueueName(isDev)
    const record: CloudTaskRecord = {
      taskId, userId, userRole: role, kind: input.kind, target, status: 'scheduled',
      executeAt: hop.executeAtIso, scheduledFor: hop.scheduledForIso, hopsRemaining: hop.hopsRemaining,
      chainDepth, queue, ...(dedupeKey ? { dedupeKey } : {}), payload: input as unknown as Record<string, unknown>
    }

    if (!(await writeTask(this.#corge, record, isDev, Boolean(dedupeKey)))) {
      const existing = await readTask(this.#corge, taskId, isDev)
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

    const enqueued = await this.#enqueue(taskId, isDev, hop.scheduledForIso, dedupeKey)
    if (enqueued.cloudTaskName) await patchTask(this.#corge, taskId, isDev, { cloudTaskName: enqueued.cloudTaskName })
    return {
      taskId, status: 'scheduled', executeAt: hop.executeAtIso, scheduledFor: hop.scheduledForIso,
      hopsRemaining: hop.hopsRemaining, queue, ...(enqueued.deduplicated ? { deduplicated: true } : {})
    }
  }

  #reauthorizeCaller = async (userId: EntryId, storedRole: DbRole, isDev: boolean): Promise<{ active: boolean; role: DbRole }> => {
    if (userId === CORGE_CONFIG.auth.adminUserId) return { active: true, role: 'admin' }
    const checker = getTestCallerActiveChecker()
    if (checker) return { active: await checker(userId, isDev), role: storedRole }
    if (getTestDispatcher()) return { active: true, role: storedRole }
    try {
      const user = (await this.#corge.auth.getUser(userId)) as
        | { deleted?: boolean; disabled?: boolean; customClaims?: Record<string, unknown> }
        | undefined
      if (!user || user.deleted || user.disabled) return { active: false, role: 'user' }
      return { active: true, role: user.customClaims?.role === 'admin' ? 'admin' : 'user' }
    } catch {
      return { active: false, role: 'user' }
    }
  }

  #failTask = async (taskId: string, isDev: boolean, error: string, errorCode?: string, nowMs = Date.now()): Promise<CloudTaskExecuteResult> => {
    await patchTask(this.#corge, taskId, isDev, {
      status: 'failed', error, ...(errorCode ? { errorCode } : {}), executedAt: new Date(nowMs).toISOString()
    })
    return { taskId, status: 'failed', error, ...(errorCode ? { errorCode } : {}) }
  }

  #scheduleNextHop = async (record: CloudTaskRecord, isDev: boolean, nowMs: number): Promise<CloudTaskExecuteResult> => {
    const nextHop = computeHopSchedule({
      executeAt: record.executeAt,
      defaultDelaySeconds: 0,
      maxHorizonDays: CORGE_CONFIG.cloud.tasks.maxHorizonDays,
      nowMs
    })
    const enqueued = await this.#enqueue(record.taskId, isDev, nextHop.scheduledForIso)
    await patchTask(this.#corge, record.taskId, isDev, {
      status: 'hopping',
      scheduledFor: nextHop.scheduledForIso,
      hopsRemaining: nextHop.hopsRemaining,
      ...(enqueued.cloudTaskName ? { cloudTaskName: enqueued.cloudTaskName } : {})
    })
    return { taskId: record.taskId, status: 'hopping', hopped: true, nextScheduledFor: nextHop.scheduledForIso }
  }

  executeTask = async (
    job: CloudTaskExecutionJob,
    opts?: { nowMs?: number; signal?: AbortSignal }
  ): Promise<CloudTaskExecuteResult> => {
    const isDev = job.isDev ?? Boolean(this.#corge.env.isDev)
    const nowMs = opts?.nowMs ?? Date.now()
    const signal = opts?.signal ?? new AbortController().signal
    const initial = await readTask(this.#corge, job.taskId, isDev)
    if (!initial) return { taskId: job.taskId, status: 'failed', skipped: true, error: 'Task not found' }
    if (initial.status === 'cancelled' || initial.status === 'completed') {
      return { taskId: job.taskId, status: initial.status, skipped: true }
    }
    if (initial.status === 'running' && typeof initial.leaseUntilMs === 'number' && initial.leaseUntilMs > nowMs) {
      return { taskId: job.taskId, status: 'running', skipped: true }
    }
    if (!isTaskDue(initial.executeAt, nowMs)) return this.#scheduleNextHop(initial, isDev, nowMs)

    const claim = await claimTaskForExecution(this.#corge, job.taskId, isDev, nowMs)
    if (claim.outcome === 'missing') return { taskId: job.taskId, status: 'failed', skipped: true, error: 'Task not found' }
    if (claim.outcome === 'skip') return { taskId: job.taskId, status: claim.status, skipped: true }
    return this.#runClaimedTask(claim.record, isDev, nowMs, signal)
  }

  #runClaimedTask = async (
    record: CloudTaskRecord,
    isDev: boolean,
    nowMs: number,
    signal: AbortSignal
  ): Promise<CloudTaskExecuteResult> => {
    const auth = await this.#reauthorizeCaller(record.userId, record.userRole, isDev)
    if (!auth.active) {
      return this.#failTask(record.taskId, isDev, 'Scheduled task aborted: caller account is disabled or deleted', 'CALLER_REVOKED', nowMs)
    }

    const liveRecord: CloudTaskRecord = { ...record, userRole: auth.role }
    const freshScopes = await this.#corge.code.resolveScopes(liveRecord.userId, auth.role, undefined, signal)
    const parsedInput = scheduleCloudTaskInput.parse(liveRecord.payload)
    try {
      this.#validateTargetPermission(parsedInput, auth.role, freshScopes, isDev)
    } catch (permErr) {
      return this.#failTask(liveRecord.taskId, isDev, permErr instanceof Error ? permErr.message : String(permErr), 'FORBIDDEN', nowMs)
    }

    try {
      const result = await this.#corge.internals.context.run(
        { env: { ...this.#corge.env, isDev }, userId: liveRecord.userId, role: auth.role },
        () => this.#dispatchPayload(parsedInput, liveRecord, freshScopes, isDev, signal)
      )
      await patchTask(this.#corge, liveRecord.taskId, isDev, {
        status: 'completed',
        result: result ?? null,
        executedAt: new Date().toISOString()
      })
      return { taskId: liveRecord.taskId, status: 'completed', result }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code = this.#corge.errors.isCorgeHttpException(err) ? err.code : undefined
      const failed = await this.#failTask(liveRecord.taskId, isDev, msg, code)
      if (this.#corge.errors.isNonRetryableError(err) || this.#corge.errors.isCorgeHttpException(err)) return failed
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
      return def.handler({
        input: def.input.parse(input.input ?? {}),
        taskId: record.taskId,
        userId: record.userId,
        role: record.userRole,
        scopes,
        isDev,
        chainDepth: record.chainDepth,
        corge: this.#corge.withState({ env: { ...this.#corge.env, isDev }, userId: record.userId, role: record.userRole }),
        signal
      })
    }
    if (input.kind === 'code') {
      return this.#corge.code.execute(
        { code: input.code, input: input.input, timeoutMs: input.timeoutMs },
        { userId: record.userId, role: record.userRole, callerScopes: scopes, isDev, signal, taskId: record.taskId, chainDepth: record.chainDepth }
      )
    }
    return executeHttpTask(this.#corge, input, isDev, signal)
  }

  status = async (taskId: string, opts?: { isDev?: boolean }): Promise<CloudTaskRecord> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    return this.#assertOwnership(await readTask(this.#corge, taskId, isDev), this.#corge.userId, this.#corge.role)
  }

  list = async (opts?: {
    status?: CloudTaskStatus
    kind?: CloudTaskRecord['kind']
    limit?: number
    isDev?: boolean
  }): Promise<CloudTaskRecord[]> =>
    listTasks(this.#corge, {
      userId: this.#corge.userId,
      isAdmin: this.#corge.role === 'admin' || this.#corge.userId === CORGE_CONFIG.auth.adminUserId,
      isDev: opts?.isDev ?? Boolean(this.#corge.env.isDev),
      ...(opts?.status ? { status: opts.status } : {}),
      ...(opts?.kind ? { kind: opts.kind } : {}),
      limit: Math.min(Math.max(opts?.limit ?? 50, 1), 100)
    })

  cancel = async (taskId: string, opts?: { isDev?: boolean }): Promise<{ taskId: string; status: 'cancelled' }> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const rec = this.#assertOwnership(await readTask(this.#corge, taskId, isDev), this.#corge.userId, this.#corge.role)
    if (rec.status === 'completed' || rec.status === 'cancelled') return { taskId, status: 'cancelled' }
    await patchTask(this.#corge, taskId, isDev, { status: 'cancelled' })
    if (!getTestDispatcher() && rec.cloudTaskName) {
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
      setTestDispatcher,
      clearTestDispatcher,
      setTestCallerActiveChecker
    }
  }
}
