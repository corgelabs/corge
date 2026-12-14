import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AiGenerateOptions, DecisionQuestion } from '../ai'
import type { ScheduleCloudTaskInput, SendPushInput } from '../cloud'
import { CORGE_CONFIG, type DbRole } from '../config'
import {
  CORGE_COLLECTION_NAMES,
  type DbCallContext,
  type DbListOptions,
  type EntryId,
  type InsertData,
  type SelectModel,
  type UpdateData
} from '../db'
import type { SendEmailInput } from '../emails'
import type { Corge as CorgeClient } from '../index'
import type { CallerScopesResolver, RouteConfig, WorkflowRegistryEntry } from '../router'
import { resolveTargetRole, withEnvIsDev } from '../utils'
import { buildCodeSearchResult, isRouteCallableInCodeMode } from './dts'
import { prepareSandboxSource, runCodeInWasmSandbox } from './sandbox'
import type {
  CodeExecuteInput,
  CodeExecuteOptions,
  CodeExecuteResult,
  CodeModeConfig,
  CodeSearchInput,
  CodeSearchResult,
  RegisteredRouteRuntime,
  RouteRuntimeState
} from './schema'

const routeRuntimeState: RouteRuntimeState = {
  routes: new Map<string, RegisteredRouteRuntime>(),
  resolveCallerScopes: undefined
}

export const registerRouteRuntime = (
  allRoutes: Record<string, RouteConfig>,
  routeInvokers: Map<RouteConfig, WorkflowRegistryEntry['invoke']>,
  resolveCallerScopes?: CallerScopesResolver
): void => {
  routeRuntimeState.routes.clear()
  for (const [key, cfg] of Object.entries(allRoutes)) {
    const invoke = routeInvokers.get(cfg)
    if (invoke) routeRuntimeState.routes.set(key, { key, cfg, invoke })
  }
  routeRuntimeState.resolveCallerScopes = resolveCallerScopes
}

export const getRegisteredRouteRuntime = (key: string): RegisteredRouteRuntime | undefined =>
  routeRuntimeState.routes.get(key)

export const listRegisteredRouteRuntimes = (): Iterable<RegisteredRouteRuntime> => routeRuntimeState.routes.values()

export const getCallerScopesResolver = (): CallerScopesResolver | undefined => routeRuntimeState.resolveCallerScopes

interface SdkPrimitiveCtx {
  userId: EntryId
  role: DbRole
  scopes: readonly string[]
  isDev: boolean
  chainDepth: number
  signal?: AbortSignal
}

interface SdkPrimitiveSpec {
  isAllowed: (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig) => boolean
  checkArgs?: (args: unknown[], ctx: SdkPrimitiveCtx) => boolean
  invoke: (client: CorgeClient, args: unknown[], ctx: SdkPrimitiveCtx) => Promise<unknown> | unknown
}

const BUILTIN_COLLECTION_SET = new Set<string>(CORGE_COLLECTION_NAMES)

const isAuthedUser = (ctx: SdkPrimitiveCtx): boolean => ctx.role !== 'anon' && Boolean(ctx.userId) && ctx.userId !== 'anon'
const isDbAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean =>
  cfg.allowDbAccess === true && (ctx.role === 'admin' || isAuthedUser(ctx))
const isFilesAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean =>
  ctx.role === 'admin' || (isAuthedUser(ctx) && cfg.allowUserFiles)
const isTasksAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean =>
  ctx.role === 'admin' || (isAuthedUser(ctx) && cfg.allowUserTasks)
const isCloudTasksAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean =>
  ctx.role === 'admin' || (isAuthedUser(ctx) && cfg.allowUserCloudTasks)
const isAdminSdkAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean =>
  ctx.role === 'admin' && cfg.allowAdminSdk

const canMutateDbCollection = (args: unknown[], ctx: SdkPrimitiveCtx): boolean =>
  ctx.role === 'admin' || !BUILTIN_COLLECTION_SET.has(String(args[0] ?? ''))

const toDbCallCtx = (ctx: SdkPrimitiveCtx): DbCallContext => ({
  userId: ctx.userId,
  userRole: ctx.role,
  bypassRbac: false
})

const clampListOpts = <M = Record<string, unknown>>(raw: unknown): DbListOptions<M> => {
  const opts = (raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}) as DbListOptions<M>
  const cap = CORGE_CONFIG.limits.defaultListLimit
  const reqLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : cap
  opts.limit = Math.min(Math.max(1, reqLimit), cap)
  if (Array.isArray(opts.ids) && opts.ids.length > cap) opts.ids = opts.ids.slice(0, cap)
  return opts
}

type CloudTaskListOpts = NonNullable<Parameters<CorgeClient['cloud']['tasks']['list']>[0]>

const SDK_PRIMITIVES: Record<string, SdkPrimitiveSpec> = {
  'db.read': { isAllowed: isDbAllowed, invoke: (c, a, ctx) => c.db.read<string>(String(a[0] ?? ''), String(a[1] ?? ''), false, toDbCallCtx(ctx)) },
  'db.list': { isAllowed: isDbAllowed, invoke: (c, a, ctx) => c.db.list<string>(String(a[0] ?? ''), clampListOpts<SelectModel<string>>(a[1]), toDbCallCtx(ctx)) },
  'db.listPage': { isAllowed: isDbAllowed, invoke: (c, a, ctx) => c.db.listPage<string>(String(a[0] ?? ''), clampListOpts<SelectModel<string>>(a[1]), toDbCallCtx(ctx)) },
  'db.create': { isAllowed: isDbAllowed, checkArgs: canMutateDbCollection, invoke: (c, a, ctx) => c.db.create<string>(String(a[0] ?? ''), (a[1] ?? {}) as InsertData<string>, toDbCallCtx(ctx)) },
  'db.update': { isAllowed: isDbAllowed, checkArgs: canMutateDbCollection, invoke: (c, a, ctx) => c.db.update<string>(String(a[0] ?? ''), String(a[1] ?? ''), (a[2] ?? {}) as UpdateData<string>, toDbCallCtx(ctx)) },
  'db.delete': { isAllowed: isDbAllowed, checkArgs: canMutateDbCollection, invoke: (c, a, ctx) => c.db.delete<string>(String(a[0] ?? ''), String(a[1] ?? ''), toDbCallCtx(ctx)) },
  'files.list': { isAllowed: isFilesAllowed, invoke: (c, a) => c.files.list(clampListOpts<SelectModel<'file'>>(a[0])) },
  'files.get': { isAllowed: isFilesAllowed, invoke: (c, a) => c.files.get(String(a[0] ?? '')) },
  'files.getSignedDownloadUrl': { isAllowed: isFilesAllowed, invoke: (c, a) => c.files.getSignedDownloadUrl(String(a[0] ?? ''), typeof a[1] === 'number' ? a[1] : undefined) },
  'tasks.status': { isAllowed: isTasksAllowed, invoke: (c, a) => c.tasks.status(String(a[0] ?? '')) },
  'tasks.signal': { isAllowed: isTasksAllowed, invoke: (c, a) => c.tasks.signal(String(a[0] ?? ''), String(a[1] ?? ''), a[2]) },
  'tasks.cancel': { isAllowed: isTasksAllowed, invoke: (c, a) => c.tasks.cancel(String(a[0] ?? '')) },
  'cloud.tasks.schedule': {
    isAllowed: isCloudTasksAllowed,
    invoke: (c, a, ctx) => c.cloud.tasks.schedule(a[0] as ScheduleCloudTaskInput, { userId: ctx.userId, role: ctx.role, callerScopes: ctx.scopes, chainDepth: ctx.chainDepth + 1, isDev: ctx.isDev })
  },
  'cloud.tasks.status': { isAllowed: isCloudTasksAllowed, invoke: (c, a) => c.cloud.tasks.status(String(a[0] ?? '')) },
  'cloud.tasks.list': {
    isAllowed: isCloudTasksAllowed,
    invoke: (c, a, ctx) => {
      const { isDev: _ignored, ...safeOpts } = (a[0] && typeof a[0] === 'object' ? a[0] : {}) as CloudTaskListOpts
      return c.cloud.tasks.list({ ...safeOpts, isDev: ctx.isDev })
    }
  },
  'cloud.tasks.cancel': { isAllowed: isCloudTasksAllowed, invoke: (c, a) => c.cloud.tasks.cancel(String(a[0] ?? '')) },
  'cloud.push.send': { isAllowed: isAdminSdkAllowed, invoke: (c, a, ctx) => c.cloud.push.send(a[0] as SendPushInput, { isDev: ctx.isDev, signal: ctx.signal }) },
  'cloud.push.sendBatch': {
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a, ctx) =>
      Array.isArray(a[0])
        ? c.cloud.push.sendBatch(a[0] as SendPushInput[], { isDev: ctx.isDev, signal: ctx.signal })
        : c.errors.httpError(400, 'sendBatch expects an array of push notifications', 'VALIDATION_ERROR')
  },
  'webhooks.emit': { isAllowed: isAdminSdkAllowed, invoke: (c, a, ctx) => c.webhooks.emit(String(a[0] ?? ''), (a[1] as Record<string, unknown>) ?? {}, { ...(a[2] as Record<string, unknown> | undefined), isDev: ctx.isDev }) },
  'emails.send': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.emails.send(a[0] as SendEmailInput) },
  'emails.sendBatch': {
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a) =>
      Array.isArray(a[0])
        ? c.emails.sendBatch(a[0] as SendEmailInput[])
        : c.errors.httpError(400, 'sendBatch expects an array of email inputs', 'VALIDATION_ERROR')
  },
  'ai.generate': {
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a, ctx) => {
      const rawOpts = a[1] && typeof a[1] === 'object' ? { ...(a[1] as Record<string, unknown>) } : {}
      delete rawOpts.signal
      return c.ai.generate(String(a[0] ?? ''), { ...(rawOpts as AiGenerateOptions), signal: ctx.signal })
    }
  },
  'ai.decide': { isAllowed: isAdminSdkAllowed, invoke: (c, a, ctx) => c.ai.decide(a[0], a[1] as Record<string, DecisionQuestion>, ctx.signal) },
  'ai.embed': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.ai.embed(String(a[0] ?? '')) },
  'payments.getSubscription': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.payments.getSubscription(typeof a[0] === 'string' ? a[0] : undefined) },
  'payments.getUsage': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.payments.getUsage(typeof a[0] === 'string' ? a[0] : undefined) },
  'payments.checkQuota': {
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a) => c.payments.checkQuota(typeof a[0] === 'string' ? a[0] : undefined, typeof a[1] === 'number' ? a[1] : undefined, typeof a[2] === 'string' ? a[2] : undefined, typeof a[3] === 'boolean' ? a[3] : undefined)
  }
}

const resolveExecutionTimeouts = (
  cfg: CodeModeConfig,
  inputTimeoutMs?: number,
  optsTimeoutMs?: number
): { timeoutMs: number; cpuTimeoutMs: number } => {
  const rawHostMax = optsTimeoutMs ?? cfg.timeoutMs
  const safeHostMax = Number.isFinite(rawHostMax) ? Math.min(Math.max(100, Math.floor(rawHostMax)), 60_000) : cfg.timeoutMs
  const rawReqTimeout = inputTimeoutMs ?? safeHostMax
  const timeoutMs = Number.isFinite(rawReqTimeout) ? Math.min(Math.max(100, Math.floor(rawReqTimeout)), safeHostMax) : safeHostMax
  const cpuTimeoutMs = Number.isFinite(cfg.cpuTimeoutMs) ? Math.min(Math.max(100, Math.floor(cfg.cpuTimeoutMs)), timeoutMs) : timeoutMs
  return { timeoutMs, cpuTimeoutMs }
}

export class CodeModeService {
  readonly #corge: CorgeClient

  constructor(corgeClient: CorgeClient) {
    this.#corge = corgeClient
  }

  #allowedSdkNamespaces = (role: DbRole, userId: EntryId): string[] => {
    const cfg = CORGE_CONFIG.codeMode
    const authed = role === 'admin' || (role !== 'anon' && Boolean(userId) && userId !== 'anon')
    const ns: string[] = ['routes']
    if (cfg.allowDbAccess === true && authed) ns.push('db')
    if (role === 'admin' || (authed && cfg.allowUserFiles)) ns.push('files')
    if (role === 'admin' || (authed && cfg.allowUserTasks)) ns.push('tasks')
    if (role === 'admin' || (authed && cfg.allowUserCloudTasks)) ns.push('cloud.tasks')
    if (role === 'admin' && cfg.allowAdminSdk) {
      ns.push('cloud.push', 'ai', 'emails', 'payments', 'webhooks')
    }
    return ns
  }

  resolveScopes = async (
    userId: EntryId,
    role: DbRole,
    explicitScopes?: readonly string[],
    signal?: AbortSignal
  ): Promise<readonly string[]> => {
    if (explicitScopes) return explicitScopes
    if (role === 'admin') return ['*']
    const resolver = routeRuntimeState.resolveCallerScopes
    if (!resolver) return []
    const sig = signal ?? new AbortController().signal
    return Promise.resolve(
      resolver({
        userId,
        role,
        corge: this.#corge.withState({ env: this.#corge.env, userId, role }),
        signal: sig
      })
    )
  }

  #resolveTargetRole = (userId: EntryId, explicitRole?: DbRole): DbRole =>
    resolveTargetRole(this.#corge.userId, this.#corge.role, userId, explicitRole, (uid) =>
      this.#corge.internals.auth.resolveUserRole(uid)
    )

  search = async (
    input: CodeSearchInput = {},
    opts?: { userId?: EntryId; role?: DbRole; callerScopes?: readonly string[]; signal?: AbortSignal }
  ): Promise<CodeSearchResult> => {
    const userId = opts?.userId ?? this.#corge.userId
    const role = this.#resolveTargetRole(userId, opts?.role)
    const scopes = await this.resolveScopes(userId, role, opts?.callerScopes, opts?.signal)
    return buildCodeSearchResult({
      input,
      role,
      scopes,
      routes: routeRuntimeState.routes.values(),
      sdkNamespaces: this.#allowedSdkNamespaces(role, userId)
    })
  }

  execute = async <T = unknown>(input: CodeExecuteInput, opts?: CodeExecuteOptions): Promise<CodeExecuteResult<T>> => {
    const cfg = CORGE_CONFIG.codeMode
    if (!cfg.enabled) {
      return this.#corge.errors.httpError(403, 'Code Mode is disabled in Corge configuration', 'CODE_MODE_DISABLED')
    }
    if (Buffer.byteLength(input.code, 'utf8') > cfg.maxCodeBytes) {
      return this.#corge.errors.httpError(
        400,
        `Code Mode script exceeds maximum size (${cfg.maxCodeBytes} bytes)`,
        'CODE_TOO_LARGE'
      )
    }

    await this.#corge.internals.resilience.acquireLimit('codeMode')
    return this.#corge.internals.resilience.withConcurrencyLimit('codeMode', cfg.maxConcurrentExecutions, () =>
      this.#runExecution<T>(input, opts)
    )
  }

  #makeRpcDispatcher = (
    scopedClient: CorgeClient,
    ctx: {
      userId: EntryId
      role: DbRole
      scopes: readonly string[]
      isDev: boolean
      chainDepth: number
      signal: AbortSignal
    }
  ) => (rpcPath: string, args: unknown[]): Promise<unknown> => {
    if (rpcPath === 'call') {
      const routeName = typeof args[0] === 'string' ? args[0] : ''
      const routeArgs = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>
      return this.#invokeRoute(routeName, routeArgs, ctx)
    }
    if (rpcPath.startsWith('routes.')) {
      const routeName = rpcPath.slice('routes.'.length)
      const routeArgs = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>
      return this.#invokeRoute(routeName, routeArgs, ctx)
    }
    return this.#invokeSdkPrimitive(scopedClient, rpcPath, args, ctx)
  }

  #runExecution = async <T>(input: CodeExecuteInput, opts?: CodeExecuteOptions): Promise<CodeExecuteResult<T>> => {
    const cfg = CORGE_CONFIG.codeMode
    const userId = opts?.userId ?? this.#corge.userId
    const role = this.#resolveTargetRole(userId, opts?.role)
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const activeDepth = this.#corge.internals.context.getState()?.taskChainDepth ?? 0
    const chainDepth = Math.max(opts?.chainDepth ?? 0, activeDepth)
    const { timeoutMs, cpuTimeoutMs } = resolveExecutionTimeouts(cfg, input.timeoutMs, opts?.timeoutMs)
    const runAbort = new AbortController()
    const effectiveSignal = opts?.signal ? AbortSignal.any([opts.signal, runAbort.signal]) : runAbort.signal
    const scopes = await this.resolveScopes(userId, role, opts?.callerScopes, effectiveSignal)
    const scopedEnv = withEnvIsDev(this.#corge.env, isDev)
    const scopedClient = this.#corge.withState({
      env: scopedEnv,
      userId,
      role,
      taskChainDepth: chainDepth
    })
    const dispatchRpc = this.#makeRpcDispatcher(scopedClient, {
      userId,
      role,
      scopes,
      isDev,
      chainDepth,
      signal: effectiveSignal
    })

    try {
      const res = await this.#corge.internals.context.run(
        { env: scopedEnv, userId, role, taskChainDepth: chainDepth },
        () =>
          runCodeInWasmSandbox({
            code: input.code,
            context: {
              userId,
              role,
              scopes,
              isDev,
              input: input.input ?? null,
              chainDepth,
              ...(opts?.taskId ? { taskId: opts.taskId } : {}),
              now: new Date().toISOString()
            },
            onRpc: dispatchRpc,
            memoryLimitBytes: cfg.memoryLimitBytes,
            timeoutMs,
            cpuTimeoutMs,
            maxRpcCalls: cfg.maxRpcCalls,
            maxInFlightRpcCalls: cfg.maxInFlightRpcCalls,
            maxResultBytes: cfg.maxResultBytes,
            maxLogs: cfg.maxLogs,
            maxWorkers: cfg.maxConcurrentExecutions,
            signal: effectiveSignal
          })
      )
      return res as CodeExecuteResult<T>
    } catch (err) {
      if (this.#corge.errors.isCorgeHttpException(err)) throw err
      const e = err as { message?: string; code?: string; status?: number; body?: Record<string, unknown> }
      const status = (typeof e?.status === 'number' && e.status >= 400 && e.status < 600 ? e.status : 400) as ContentfulStatusCode
      return this.#corge.errors.httpError(
        status,
        e?.message ?? (err instanceof Error ? err.message : String(err)),
        e?.code ?? 'CODE_EXECUTION_ERROR',
        e?.body ? { extra: e.body } : undefined
      )
    } finally {
      runAbort.abort()
    }
  }

  #invokeRoute = async (
    routeName: string,
    args: Record<string, unknown>,
    ctx: {
      userId: EntryId
      role: DbRole
      scopes: readonly string[]
      chainDepth: number
      signal?: AbortSignal
      isDev: boolean
    }
  ): Promise<unknown> => {
    const rt = routeRuntimeState.routes.get(routeName)
    if (!rt) {
      return this.#corge.errors.httpError(404, `Route "${routeName}" not found`, 'ROUTE_NOT_FOUND')
    }
    if (routeName.startsWith('cloud.tasks.') && ctx.role !== 'admin' && !CORGE_CONFIG.codeMode.allowUserCloudTasks) {
      return this.#corge.errors.httpError(
        403,
        `Forbidden: caller lacks permission to invoke route "${routeName}"`,
        'FORBIDDEN'
      )
    }
    if (!isRouteCallableInCodeMode(rt, ctx.role, ctx.scopes)) {
      return this.#corge.errors.httpError(
        403,
        `Forbidden: caller lacks permission to invoke route "${routeName}"`,
        'FORBIDDEN'
      )
    }
    const step = this.#corge.internals.workflows.createStepRunner('rest')
    return this.#corge.internals.context.run(
      { env: withEnvIsDev(this.#corge.env, ctx.isDev), userId: ctx.userId, role: ctx.role, step, taskChainDepth: ctx.chainDepth },
      () =>
        rt.invoke(args, ctx.userId, undefined, ctx.role, {
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          callerAuth: {
            kind: ctx.role === 'admin' ? 'admin' : ctx.userId ? 'user' : 'anon',
            userId: ctx.userId,
            role: ctx.role,
            scopes: [...ctx.scopes]
          },
          fromTool: true
        })
    )
  }

  #invokeSdkPrimitive = async (
    client: CorgeClient,
    rpcPath: string,
    args: unknown[],
    ctx: SdkPrimitiveCtx
  ): Promise<unknown> => {
    const cfg = CORGE_CONFIG.codeMode
    const spec = Object.hasOwn(SDK_PRIMITIVES, rpcPath) ? SDK_PRIMITIVES[rpcPath] : undefined
    if (!spec || !spec.isAllowed(ctx, cfg) || (spec.checkArgs && !spec.checkArgs(args, ctx))) {
      return this.#corge.errors.httpError(
        403,
        `Capability "${rpcPath}" is not permitted in Code Mode for role "${ctx.role}"`,
        'CODE_CAPABILITY_DENIED'
      )
    }
    return spec.invoke(client, args, ctx)
  }

  get internals() {
    return {
      registerRouteRuntime,
      getRegisteredRouteRuntime,
      listRegisteredRouteRuntimes,
      getCallerScopesResolver,
      prepareSandboxSource,
      runCodeInWasmSandbox,
      buildCodeSearchResult
    }
  }
}
