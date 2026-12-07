import { CORGE_CONFIG, type DbRole } from '../config'
import type { EntryId } from '../db'
import type { Corge as CorgeClient, CorgeRuntimeState } from '../index'
import type { CallerScopesResolver, RouteConfig, WorkflowRegistryEntry } from '../router'
import { buildCodeSearchResult, isRouteCallableInCodeMode } from './dts'
import { runCodeInWasmSandbox } from './sandbox'
import type {
  CodeExecuteInput,
  CodeExecuteOptions,
  CodeExecuteResult,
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

const USER_ALLOWED_DB_METHODS = new Set(['read', 'list', 'listPage', 'create', 'update', 'delete'])
const USER_ALLOWED_FILES_METHODS = new Set(['list', 'get', 'getSignedDownloadUrl'])
const USER_ALLOWED_TASKS_METHODS = new Set(['status', 'signal', 'cancel'])
const USER_ALLOWED_CLOUD_TASKS_METHODS = new Set(['schedule', 'status', 'list', 'cancel'])

export class CodeModeService {
  readonly #corge: CorgeClient

  constructor(corgeClient: CorgeClient) {
    this.#corge = corgeClient
  }

  #allowedSdkNamespaces = (role: DbRole): string[] => {
    const cfg = CORGE_CONFIG.codeMode
    const ns: string[] = ['routes']
    if (role === 'admin' || cfg.allowUserDb) ns.push('db')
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
    const CorgeCtor = this.#corge.constructor as new (state: CorgeRuntimeState) => CorgeClient
    return Promise.resolve(
      resolver({
        userId,
        role,
        corge: new CorgeCtor({ env: this.#corge.env, userId, role }),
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

    const userId = opts?.userId ?? this.#corge.userId
    const role = opts?.role ?? this.#corge.role
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const dryRun = Boolean(opts?.dryRun ?? input.dryRun)
    const chainDepth = opts?.chainDepth ?? 0
    const timeoutMs = Math.min(input.timeoutMs ?? opts?.timeoutMs ?? cfg.timeoutMs, 60_000)
    const scopes = await this.resolveScopes(userId, role, opts?.callerScopes, opts?.signal)
    const CorgeCtor = this.#corge.constructor as new (state: CorgeRuntimeState) => CorgeClient
    const scopedClient = new CorgeCtor({ env: { ...this.#corge.env, isDev }, userId, role })

    const dispatchRpc = async (rpcPath: string, args: unknown[]): Promise<unknown> => {
      if (rpcPath === 'call') {
        const routeName = typeof args[0] === 'string' ? args[0] : ''
        const routeArgs = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>
        return this.#invokeRoute(routeName, routeArgs, { userId, role, scopes, dryRun, signal: opts?.signal, isDev })
      }
      if (rpcPath.startsWith('routes.')) {
        const routeName = rpcPath.slice('routes.'.length)
        const routeArgs = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>
        return this.#invokeRoute(routeName, routeArgs, { userId, role, scopes, dryRun, signal: opts?.signal, isDev })
      }
      return this.#invokeSdkPrimitive(scopedClient, rpcPath, args, {
        userId,
        role,
        scopes,
        isDev,
        chainDepth,
        signal: opts?.signal
      })
    }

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
          signal: opts?.signal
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
    const effectiveArgs = ctx.dryRun && !('dryRun' in args) ? { ...args, dryRun: true } : args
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
    ctx: {
      userId: EntryId
      role: DbRole
      scopes: readonly string[]
      isDev: boolean
      chainDepth: number
      signal?: AbortSignal
    }
  ): Promise<unknown> => {
    const cfg = CORGE_CONFIG.codeMode
    const deny = () =>
      this.#corge.errors.httpError(
        403,
        `Capability "${rpcPath}" is not permitted in Code Mode for role "${ctx.role}"`,
        'CODE_CAPABILITY_DENIED'
      )

    if (rpcPath.startsWith('db.')) {
      const method = rpcPath.slice(3)
      if (!USER_ALLOWED_DB_METHODS.has(method)) return deny()
      if (ctx.role !== 'admin' && !cfg.allowUserDb) return deny()
      const callCtx = { userId: ctx.userId, role: ctx.role, bypassRbac: false }
      const col = String(args[0] ?? '') as never
      if (method === 'read') return client.db.read(col, String(args[1] ?? ''), false, callCtx)
      if (method === 'list') return client.db.list(col, (args[1] as never) ?? {}, callCtx)
      if (method === 'listPage') return client.db.listPage(col, (args[1] as never) ?? {}, callCtx)
      if (method === 'create') return client.db.create(col, (args[1] as never) ?? {}, callCtx)
      if (method === 'update') return client.db.update(col, String(args[1] ?? ''), (args[2] as never) ?? {}, callCtx)
      if (method === 'delete') return client.db.delete(col, String(args[1] ?? ''), callCtx)
    }

    if (rpcPath.startsWith('files.')) {
      const method = rpcPath.slice(6)
      if (!USER_ALLOWED_FILES_METHODS.has(method)) return deny()
      if (ctx.role !== 'admin' && !cfg.allowUserFiles) return deny()
      if (method === 'list') return client.files.list((args[0] as never) ?? {})
      if (method === 'get') return client.files.get(String(args[0] ?? ''))
      if (method === 'getSignedDownloadUrl') {
        return client.files.getSignedDownloadUrl(
          String(args[0] ?? ''),
          typeof args[1] === 'number' ? args[1] : undefined
        )
      }
    }

    if (rpcPath.startsWith('tasks.')) {
      const method = rpcPath.slice(6)
      if (!USER_ALLOWED_TASKS_METHODS.has(method)) return deny()
      if (ctx.role !== 'admin' && !cfg.allowUserTasks) return deny()
      if (method === 'status') return client.tasks.status(String(args[0] ?? ''))
      if (method === 'signal') return client.tasks.signal(String(args[0] ?? ''), String(args[1] ?? ''), args[2])
      if (method === 'cancel') return client.tasks.cancel(String(args[0] ?? ''))
    }

    if (rpcPath.startsWith('cloud.tasks.')) {
      const method = rpcPath.slice('cloud.tasks.'.length)
      if (!USER_ALLOWED_CLOUD_TASKS_METHODS.has(method)) return deny()
      if (ctx.role !== 'admin' && !cfg.allowUserCloudTasks) return deny()
      if (method === 'schedule') {
        return client.cloud.tasks.schedule(args[0] as never, {
          userId: ctx.userId,
          role: ctx.role,
          callerScopes: ctx.scopes,
          chainDepth: ctx.chainDepth + 1,
          isDev: ctx.isDev
        })
      }
      if (method === 'status') return client.cloud.tasks.status(String(args[0] ?? ''))
      if (method === 'list') return client.cloud.tasks.list((args[0] as never) ?? {})
      if (method === 'cancel') return client.cloud.tasks.cancel(String(args[0] ?? ''))
    }

    if (ctx.role === 'admin' && cfg.allowAdminSdk) {
      if (rpcPath === 'cloud.push.send') return client.cloud.push.send(args[0] as never, { isDev: ctx.isDev, signal: ctx.signal })
      if (rpcPath === 'cloud.push.sendBatch') return client.cloud.push.sendBatch(args[0] as never, { isDev: ctx.isDev, signal: ctx.signal })
      if (rpcPath === 'webhooks.emit') {
        return client.webhooks.emit(
          String(args[0] ?? ''),
          (args[1] as Record<string, unknown>) ?? {},
          { ...(args[2] as Record<string, unknown> | undefined), isDev: ctx.isDev }
        )
      }
      if (rpcPath === 'emails.send') return client.emails.send(args[0] as never)
      if (rpcPath === 'emails.sendBatch') return client.emails.sendBatch(args[0] as never)
      if (rpcPath === 'ai.generate') return client.ai.generate(args[0] as never, args[1] as never)
      if (rpcPath === 'ai.decide') return client.ai.decide(args[0], args[1] as never)
      if (rpcPath === 'ai.embed') return client.ai.embed(String(args[0] ?? ''))
      if (rpcPath === 'payments.getSubscription') return client.payments.getSubscription(args[0] as never)
      if (rpcPath === 'payments.getUsage') return client.payments.getUsage(args[0] as never)
      if (rpcPath === 'payments.checkQuota') {
        return client.payments.checkQuota(args[0] as never, args[1] as never, args[2] as never, args[3] as never)
      }
    }

    return deny()
  }

  get internals() {
    return {
      registerRouteRuntime,
      getRegisteredRouteRuntime,
      listRegisteredRouteRuntimes,
      getCallerScopesResolver
    }
  }
}
