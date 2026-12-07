import { CORGE_CONFIG, type DbRole } from '../config'
import { CORGE_COLLECTION_NAMES, type DbCallContext, type EntryId } from '../db'
import type { Corge as CorgeClient } from '../index'
import type { CallerScopesResolver, RouteConfig, WorkflowRegistryEntry } from '../router'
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
  dryRun: boolean
  chainDepth: number
  signal?: AbortSignal
}

interface SdkPrimitiveSpec {
  mutating?: boolean
  isAllowed: (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig) => boolean
  checkArgs?: (args: unknown[], ctx: SdkPrimitiveCtx) => boolean
  invoke: (client: CorgeClient, args: unknown[], ctx: SdkPrimitiveCtx) => Promise<unknown> | unknown
}

const BUILTIN_COLLECTION_SET = new Set<string>(CORGE_COLLECTION_NAMES)

const isDbAllowed = (_ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean => cfg.allowDbAccess === true
const isFilesAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean => ctx.role === 'admin' || cfg.allowUserFiles
const isTasksAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean => ctx.role === 'admin' || cfg.allowUserTasks
const isCloudTasksAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean =>
  ctx.role === 'admin' || cfg.allowUserCloudTasks
const isAdminSdkAllowed = (ctx: SdkPrimitiveCtx, cfg: CodeModeConfig): boolean =>
  ctx.role === 'admin' && cfg.allowAdminSdk

const canMutateDbCollection = (args: unknown[], ctx: SdkPrimitiveCtx): boolean =>
  ctx.role === 'admin' || !BUILTIN_COLLECTION_SET.has(String(args[0] ?? ''))

const toDbCallCtx = (ctx: SdkPrimitiveCtx): DbCallContext => ({
  userId: ctx.userId,
  userRole: ctx.role,
  bypassRbac: false
})

const SDK_PRIMITIVES: Record<string, SdkPrimitiveSpec> = {
  'db.read': {
    isAllowed: isDbAllowed,
    invoke: (c, a, ctx) => c.db.read(String(a[0] ?? '') as never, String(a[1] ?? ''), false, toDbCallCtx(ctx))
  },
  'db.list': {
    isAllowed: isDbAllowed,
    invoke: (c, a, ctx) => c.db.list(String(a[0] ?? '') as never, (a[1] as never) ?? {}, toDbCallCtx(ctx))
  },
  'db.listPage': {
    isAllowed: isDbAllowed,
    invoke: (c, a, ctx) => c.db.listPage(String(a[0] ?? '') as never, (a[1] as never) ?? {}, toDbCallCtx(ctx))
  },
  'db.create': {
    mutating: true,
    isAllowed: isDbAllowed,
    checkArgs: canMutateDbCollection,
    invoke: (c, a, ctx) => c.db.create(String(a[0] ?? '') as never, (a[1] as never) ?? {}, toDbCallCtx(ctx))
  },
  'db.update': {
    mutating: true,
    isAllowed: isDbAllowed,
    checkArgs: canMutateDbCollection,
    invoke: (c, a, ctx) =>
      c.db.update(String(a[0] ?? '') as never, String(a[1] ?? ''), (a[2] as never) ?? {}, toDbCallCtx(ctx))
  },
  'db.delete': {
    mutating: true,
    isAllowed: isDbAllowed,
    checkArgs: canMutateDbCollection,
    invoke: (c, a, ctx) => c.db.delete(String(a[0] ?? '') as never, String(a[1] ?? ''), toDbCallCtx(ctx))
  },
  'files.list': { isAllowed: isFilesAllowed, invoke: (c, a) => c.files.list((a[0] as never) ?? {}) },
  'files.get': { isAllowed: isFilesAllowed, invoke: (c, a) => c.files.get(String(a[0] ?? '')) },
  'files.getSignedDownloadUrl': {
    isAllowed: isFilesAllowed,
    invoke: (c, a) => c.files.getSignedDownloadUrl(String(a[0] ?? ''), typeof a[1] === 'number' ? a[1] : undefined)
  },
  'tasks.status': { isAllowed: isTasksAllowed, invoke: (c, a) => c.tasks.status(String(a[0] ?? '')) },
  'tasks.signal': {
    mutating: true,
    isAllowed: isTasksAllowed,
    invoke: (c, a) => c.tasks.signal(String(a[0] ?? ''), String(a[1] ?? ''), a[2])
  },
  'tasks.cancel': {
    mutating: true,
    isAllowed: isTasksAllowed,
    invoke: (c, a) => c.tasks.cancel(String(a[0] ?? ''))
  },
  'cloud.tasks.schedule': {
    mutating: true,
    isAllowed: isCloudTasksAllowed,
    invoke: (c, a, ctx) =>
      c.cloud.tasks.schedule(a[0] as never, {
        userId: ctx.userId,
        role: ctx.role,
        callerScopes: ctx.scopes,
        chainDepth: ctx.chainDepth + 1,
        isDev: ctx.isDev
      })
  },
  'cloud.tasks.status': { isAllowed: isCloudTasksAllowed, invoke: (c, a) => c.cloud.tasks.status(String(a[0] ?? '')) },
  'cloud.tasks.list': { isAllowed: isCloudTasksAllowed, invoke: (c, a) => c.cloud.tasks.list((a[0] as never) ?? {}) },
  'cloud.tasks.cancel': {
    mutating: true,
    isAllowed: isCloudTasksAllowed,
    invoke: (c, a) => c.cloud.tasks.cancel(String(a[0] ?? ''))
  },
  'cloud.push.send': {
    mutating: true,
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a, ctx) => c.cloud.push.send(a[0] as never, { isDev: ctx.isDev, signal: ctx.signal })
  },
  'cloud.push.sendBatch': {
    mutating: true,
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a, ctx) => c.cloud.push.sendBatch(a[0] as never, { isDev: ctx.isDev, signal: ctx.signal })
  },
  'webhooks.emit': {
    mutating: true,
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a, ctx) =>
      c.webhooks.emit(String(a[0] ?? ''), (a[1] as Record<string, unknown>) ?? {}, {
        ...(a[2] as Record<string, unknown> | undefined),
        isDev: ctx.isDev
      })
  },
  'emails.send': { mutating: true, isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.emails.send(a[0] as never) },
  'emails.sendBatch': {
    mutating: true,
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a) => c.emails.sendBatch(a[0] as never)
  },
  'ai.generate': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.ai.generate(a[0] as never, a[1] as never) },
  'ai.decide': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.ai.decide(a[0], a[1] as never) },
  'ai.embed': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.ai.embed(String(a[0] ?? '')) },
  'payments.getSubscription': {
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a) => c.payments.getSubscription(a[0] as never)
  },
  'payments.getUsage': { isAllowed: isAdminSdkAllowed, invoke: (c, a) => c.payments.getUsage(a[0] as never) },
  'payments.checkQuota': {
    isAllowed: isAdminSdkAllowed,
    invoke: (c, a) => c.payments.checkQuota(a[0] as never, a[1] as never, a[2] as never, a[3] as never)
  }
}

export class CodeModeService {
  readonly #corge: CorgeClient

  constructor(corgeClient: CorgeClient) {
    this.#corge = corgeClient
  }

  #allowedSdkNamespaces = (role: DbRole): string[] => {
    const cfg = CORGE_CONFIG.codeMode
    const ns: string[] = ['routes']
    if (cfg.allowDbAccess === true) ns.push('db')
    if (role === 'admin' || cfg.allowUserFiles) ns.push('files')
    if (role === 'admin' || cfg.allowUserTasks) ns.push('tasks')
    if (role === 'admin' || cfg.allowUserCloudTasks) ns.push('cloud.tasks')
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
    if (role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId) return ['*']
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

  search = async (
    input: CodeSearchInput = {},
    opts?: { userId?: EntryId; role?: DbRole; callerScopes?: readonly string[]; signal?: AbortSignal }
  ): Promise<CodeSearchResult> => {
    const userId = opts?.userId ?? this.#corge.userId
    const role = opts?.role ?? this.#corge.role
    const scopes = await this.resolveScopes(userId, role, opts?.callerScopes, opts?.signal)
    return buildCodeSearchResult({
      input,
      role,
      scopes,
      routes: routeRuntimeState.routes.values(),
      sdkNamespaces: this.#allowedSdkNamespaces(role)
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
      dryRun: boolean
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
    const role = opts?.role ?? this.#corge.role
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const dryRun = Boolean(opts?.dryRun ?? input.dryRun)
    const chainDepth = opts?.chainDepth ?? 0
    const maxAllowed = Math.min(opts?.timeoutMs ?? cfg.timeoutMs, 60_000)
    const timeoutMs = Math.min(input.timeoutMs ?? maxAllowed, maxAllowed)
    const runAbort = new AbortController()
    const effectiveSignal = opts?.signal ? AbortSignal.any([opts.signal, runAbort.signal]) : runAbort.signal
    const scopes = await this.resolveScopes(userId, role, opts?.callerScopes, effectiveSignal)
    const scopedClient = this.#corge.withState({ env: { ...this.#corge.env, isDev }, userId, role })
    const dispatchRpc = this.#makeRpcDispatcher(scopedClient, {
      userId,
      role,
      scopes,
      isDev,
      dryRun,
      chainDepth,
      signal: effectiveSignal
    })

    try {
      const res = await this.#corge.internals.context.run({ env: { ...this.#corge.env, isDev }, userId, role }, () =>
        runCodeInWasmSandbox({
          code: input.code,
          context: {
            userId,
            role,
            scopes,
            isDev,
            input: input.input ?? null,
            dryRun,
            chainDepth,
            ...(opts?.taskId ? { taskId: opts.taskId } : {}),
            now: new Date().toISOString()
          },
          onRpc: dispatchRpc,
          memoryLimitBytes: cfg.memoryLimitBytes,
          timeoutMs,
          maxRpcCalls: cfg.maxRpcCalls,
          maxResultBytes: cfg.maxResultBytes,
          maxLogs: cfg.maxLogs,
          signal: effectiveSignal
        })
      )
      return res as CodeExecuteResult<T>
    } catch (err) {
      if (this.#corge.errors.isCorgeHttpException(err)) throw err
      const e = err as { message?: string; code?: string; status?: number; body?: Record<string, unknown> }
      const status = typeof e?.status === 'number' && e.status >= 400 && e.status < 600 ? e.status : 400
      return this.#corge.errors.httpError(
        status as never,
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
      dryRun: boolean
      signal?: AbortSignal
      isDev: boolean
    }
  ): Promise<unknown> => {
    const rt = routeRuntimeState.routes.get(routeName)
    if (!rt) {
      return this.#corge.errors.httpError(404, `Route "${routeName}" not found`, 'ROUTE_NOT_FOUND')
    }
    if (!isRouteCallableInCodeMode(rt, ctx.role, ctx.scopes)) {
      return this.#corge.errors.httpError(
        403,
        `Forbidden: caller lacks permission to invoke route "${routeName}"`,
        'FORBIDDEN'
      )
    }
    const effectiveArgs = ctx.dryRun ? { ...args, dryRun: true } : args
    const step = this.#corge.internals.workflows.createStepRunner('rest')
    return this.#corge.internals.context.run(
      { env: { ...this.#corge.env, isDev: ctx.isDev }, userId: ctx.userId, role: ctx.role, step },
      () =>
        rt.invoke(effectiveArgs, ctx.userId, undefined, ctx.role, {
          ...(ctx.signal ? { signal: ctx.signal } : {}),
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
    if (spec.mutating && ctx.dryRun) {
      return this.#corge.errors.httpError(
        403,
        `Mutating capability "${rpcPath}" is blocked during dryRun execution`,
        'CODE_DRY_RUN_BLOCKED'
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
