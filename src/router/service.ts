import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { z } from 'zod'
import { corgeAttachmentsRoutes, getRegisteredAttachmentTypes, registerAttachmentTypes } from '../attachments'
import { corgeAuthRoutes } from '../auth'
import { corgeChatRoutes, FORBIDDEN_TOOL_SCHEMA_KEYS, mcpRoute } from '../chat'
import {
  CLOUD_TASK_EXECUTE_WORKFLOW, corgeCloudPushRoutes, corgeCloudTaskRoutes, registerCloudDbs, registerCloudTasks
} from '../cloud'
import { corgeCodeRoutes, registerRouteRuntime } from '../code'
import { CORGE_CONFIG, type AppBindings, type AppEnv, type DbRole } from '../config'
import { registerCollections, type EntryId } from '../db'
import { corgeEmailRoutes, registerEmailTemplates } from '../emails'
import { corgeFilesRoutes } from '../files'
import type { Corge } from '../index'
import { corgePaymentRoutes, PAYMENT_METER_RETRY_WORKFLOW, registerPlans, registerProducts } from '../payments'
import {
  buildHealthRoute, buildRoutesListRoute, buildTaskCancelRoute, buildTaskSignalRoute, buildTaskStatusRoute,
  drainStepCommitHooks, TaskWaitDetachedSignal, type RouteRegistryItem, type StepRunner, type WorkflowRuntimeEntry
} from '../tasks'
import { registerWebhooks, WEBHOOK_DELIVER_WORKFLOW } from '../webhooks'
import { isScopeMatch, withEnvIsDev } from '../utils'
import { createCloudFunctions } from './functions'
import {
  buildCallerAuthFromContext, buildUnifiedToolSchema, isRespondAsyncPreferred, mergeCorgeAndDomainRoutes,
  resolveAllowedCorsOrigin, RouterGuardEngine, splitUnifiedToolInput
} from './guard'
import type {
  CallerAuthInfo, CallerScopesResolver, CorgeAppInit, CorgeRouteId, RouteConfig, RouteExecutionContext,
  RouteMode, WorkflowRegistryEntry
} from './schema'

interface ExecuteRouteParams {
  key: string
  wfName: string
  cfg: RouteConfig
  mode: RouteMode
  runTask: (taskInput: unknown, step: StepRunner) => Promise<unknown>
  parseOut: (out: unknown) => unknown
  env: AppBindings
  userId: EntryId
  role: DbRole
  parsed: unknown
  parsedParams: Record<string, unknown>
  parsedQuery: Record<string, unknown>
  rawBody?: string
  signal?: AbortSignal
  callerAuth: CallerAuthInfo
  c?: Context<AppEnv>
  wait: boolean
}

export class RouterService {
  readonly #corge: Corge
  readonly #guard: RouterGuardEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#guard = new RouterGuardEngine(corgeClient)
  }

  readonly applyRateLimit = (...args: Parameters<RouterGuardEngine['applyRateLimit']>) => this.#guard.applyRateLimit(...args)
  readonly authenticateRequest = (...args: Parameters<RouterGuardEngine['authenticateRequest']>) =>
    this.#guard.authenticateRequest(...args)
  readonly enforceCookieCsrf = (...args: Parameters<RouterGuardEngine['enforceCookieCsrf']>) =>
    this.#guard.enforceCookieCsrf(...args)

  #makeCtx = <I, P = Record<string, string>, Q = Record<string, string>>(
    env: AppBindings, userId: EntryId, role: DbRole, mode: RouteMode, input: I,
    step: StepRunner = this.#corge.internals.workflows.createStepRunner('rest'),
    c?: Context<AppEnv>, params?: P, query?: Q, rawBody?: string, signal?: AbortSignal, callerAuth?: CallerAuthInfo
  ): RouteExecutionContext<I, P, Q> => ({
    corge: this.#corge.withState({ env, userId, role, step }),
    c: c as Context<AppEnv>,
    env,
    userId,
    role,
    callerAuth: callerAuth ?? { kind: role === 'admin' ? 'admin' : userId ? 'user' : 'anon', userId, role },
    signal: signal ?? c?.req.raw?.signal ?? this.#corge.internals.workflows.getContext().signal,
    mode,
    step,
    allWithRollback: this.#corge.internals.workflows.allWithRollback,
    input,
    params: (params ?? (c ? c.req.param() : {})) as P,
    query: (query ?? (c ? c.req.query() : {})) as Q,
    ...(rawBody !== undefined ? { rawBody } : {})
  })

  #respondAsync202 = (c: Context<AppEnv> | undefined, taskId: string) => {
    const body = { taskId, status: 'running', pollUrl: `/api/tasks/${taskId}` }
    if (!c) return body
    c.header('Preference-Applied', 'respond-async')
    c.header('Location', `/api/tasks/${taskId}`)
    return c.json(body, 202)
  }

  #executeRoute = async (opts: ExecuteRouteParams): Promise<unknown> => {
    const {
      key, wfName, cfg, mode, runTask, parseOut, env, userId, role, parsed, parsedParams, parsedQuery,
      rawBody, signal, callerAuth, c, wait
    } = opts
    await this.#guard.enforceGuard(c, cfg, userId, parsed, role, rawBody, parsedParams, callerAuth)
    const isDryRun = Boolean(parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).dryRun === true)
    const customDedupeKey = isDryRun
      ? undefined
      : cfg.idempotencyKey?.(parsed, { userId, params: parsedParams, query: parsedQuery, callerAuth })
    const allowHeaderIdem = !isDryRun && cfg.auth !== 'public' && Boolean(userId || callerAuth.kind === 'service')
    const dedupeKey = customDedupeKey ?? (allowHeaderIdem ? c?.req.header('idempotency-key')?.trim() || undefined : undefined)
    const runWithStep = <T>(
      m: RouteMode,
      fn: (ctx: RouteExecutionContext<unknown, Record<string, unknown>, Record<string, unknown>>) => Promise<T> | T
    ): Promise<T> => {
      const step = this.#corge.internals.workflows.createStepRunner(m)
      return this.#corge.internals.context.run({ env, userId, role, step }, async () => {
        try {
          const out = await fn(this.#makeCtx(env, userId, role, m, parsed, step, c, parsedParams, parsedQuery, rawBody, signal, callerAuth))
          if (m === 'rest') await drainStepCommitHooks(step)
          return out
        } catch (err) {
          if (m === 'rest') await step.compensate().catch(() => {})
          throw err
        }
      })
    }

    if (mode === 'rest') {
      const executeRest = async () => parseOut(await runWithStep('rest', cfg.handler))
      const idemScope = callerAuth.kind === 'service' ? `svc:${callerAuth.provider ?? 'service'}` : userId
      return dedupeKey
        ? this.#guard.withHttpIdempotency(key, dedupeKey, idemScope, Boolean(env.isDev), executeRest)
        : executeRest()
    }

    const cached = wait && cfg.shortCircuit ? await runWithStep('workflow', cfg.shortCircuit) : undefined
    if (cached !== undefined && cached !== null) return parseOut(cached)

    try {
      const wfSignal = signal ?? c?.req.raw?.signal
      const dispatched = await this.#corge.internals.workflows.dispatch(wfName, runTask, parsed, {
        mode: 'workflow',
        ...(cfg.timeout !== undefined ? { timeout: cfg.timeout } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        wait,
        ...(wait ? { maxWaitMs: CORGE_CONFIG.limits.maxWaitMs, ...(wfSignal ? { signal: wfSignal } : {}) } : {}),
        userId,
        userRole: role
      })
      return !wait ? this.#respondAsync202(c, (dispatched as { taskId: string }).taskId) : parseOut(dispatched)
    } catch (err) {
      if (err instanceof TaskWaitDetachedSignal) return this.#respondAsync202(c, err.taskId)
      throw err
    }
  }

  #registerRouteSpecAndTools = (
    key: string, wfName: string, mode: RouteMode, cfg: RouteConfig, description: string,
    inputSchema: z.ZodType, paramKeys: ReadonlySet<string>,
    runTask: (taskInput: unknown, step: StepRunner) => Promise<unknown>,
    invoke: WorkflowRegistryEntry['invoke'], workflowRegistry: Record<string, WorkflowRegistryEntry>,
    routeRegistryItems: RouteRegistryItem[]
  ): void => {
    const auth = cfg.auth ?? 'user'
    const deadlineSeconds = cfg.timeout
      ? Math.max(15, Math.ceil(this.#corge.errors.parseDuration(cfg.timeout, 540_000) / 1000))
      : undefined

    routeRegistryItems.push({
      id: key, mode, method: (cfg.method ?? 'POST').toUpperCase(), path: cfg.path ?? `/${key}`,
      ...(mode === 'workflow' || cfg.workflowName ? { workflowName: wfName } : {}),
      auth, description, mcp: cfg.mcp === true, tool: cfg.tool !== false,
      ...(cfg.input ? { input: cfg.input } : {}), ...(cfg.output ? { output: cfg.output } : {}),
      ...(cfg.guard ? { guard: cfg.guard } : {})
    })

    if (mode === 'workflow' || cfg.workflowName) {
      workflowRegistry[wfName] = {
        name: wfName, description, input: inputSchema, output: cfg.output, mode,
        ...(deadlineSeconds !== undefined ? { deadlineSeconds } : {}),
        ...(cfg.hedgeable ? { hedgeable: true } : {}),
        guard: cfg.guard, runTask, invoke
      }
    }

    if (cfg.tool !== false || cfg.mcp === true || mode === 'workflow' || cfg.workflowName) {
      this.#corge.internals.registry.registerWorkflowTool(wfName, {
        description, input: inputSchema, auth, mcp: cfg.mcp === true, tool: cfg.tool !== false,
        ...(cfg.scopes ? { scopes: cfg.scopes } : {}), ...(paramKeys.size > 0 ? { preserveKeys: [...paramKeys] } : {}),
        execute: (inp, u, toolOpts) => {
          const r = toolOpts?.role ?? this.#corge.internals.auth.resolveUserRole(u)
          return invoke(inp, u, undefined, toolOpts?.role, {
            ...(toolOpts?.signal ? { signal: toolOpts.signal } : {}),
            ...(toolOpts?.scopes !== undefined ? { callerAuth: { kind: r === 'admin' ? 'admin' : u ? 'user' : 'anon', userId: u, role: r, scopes: [...toolOpts.scopes] } } : {}),
            fromTool: true
          })
        }
      })
    }
  }

  #assertRouteAuthAndScopes = (
    key: string,
    cfg: RouteConfig,
    userId: EntryId,
    role: DbRole,
    callerAuth: CallerAuthInfo
  ): void => {
    const authLevel = cfg.auth ?? 'user'
    const isAdminCaller = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
    if (callerAuth.kind !== 'service') {
      if (authLevel !== 'public' && !userId) this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
      if (authLevel === 'admin' && !isAdminCaller) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    if (cfg.scopes?.length) {
      if (!isAdminCaller && !isScopeMatch(cfg.scopes, callerAuth.scopes)) {
        this.#corge.errors.httpError(403, `Forbidden: missing required scope for ${key}`, 'FORBIDDEN')
      }
      if (isAdminCaller && callerAuth.scopes !== undefined && !isScopeMatch(cfg.scopes, callerAuth.scopes)) {
        this.#corge.errors.httpError(403, `Forbidden: missing required scope for ${key}`, 'FORBIDDEN')
      }
    }
  }

  #buildRouteInvoker = (
    key: string,
    cfg: RouteConfig,
    workflowRegistry: Record<string, WorkflowRegistryEntry>,
    routeRegistryItems: RouteRegistryItem[]
  ): WorkflowRegistryEntry['invoke'] => {
    const mode: RouteMode = cfg.mode ?? 'rest'
    const wfName = cfg.workflowName ?? key
    const { schema: toolSchema, paramKeys, queryKeys } = buildUnifiedToolSchema(cfg)
    for (const match of (cfg.path ?? '').matchAll(/:([A-Za-z0-9_]+)/g)) {
      if (match[1]) paramKeys.add(match[1])
    }
    const adminStripKeys = new Set(cfg.mcpStripFields ?? [])
    const userStripKeys = new Set([
      ...(cfg.mcpStripFields ?? []),
      ...[...FORBIDDEN_TOOL_SCHEMA_KEYS].filter((k) => !paramKeys.has(k))
    ])
    const description = cfg.description ?? wfName
    const parseOut = (out: unknown) => (out instanceof Response ? out : cfg.output ? cfg.output.parse(out) : out)

    const runTask = async (taskInput: unknown, step: StepRunner) => {
      const active = this.#corge.internals.context.getState()
      const env = active?.env ?? this.#corge.env
      const uid = active ? active.userId : this.#corge.userId
      const role = active ? active.role : this.#corge.role
      return cfg.handler(this.#makeCtx(env, uid, role, mode, taskInput, step))
    }

    const invoke: WorkflowRegistryEntry['invoke'] = async (rawInput, userId, c, explicitRole, opts) => {
      const env = c?.env ?? this.#corge.env
      const role = this.#corge.internals.auth.resolveUserRole(userId, explicitRole ?? (c?.get('userRole') as DbRole | undefined))
      const callerAuth = buildCallerAuthFromContext(c, userId, role, opts?.callerAuth)
      this.#assertRouteAuthAndScopes(key, cfg, userId, role, callerAuth)

      let parsedParams: Record<string, unknown>
      let parsedQuery: Record<string, unknown>
      let parsed: unknown
      if (!c && opts?.fromTool) {
        const stripKeys = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId ? adminStripKeys : userStripKeys
        const split = splitUnifiedToolInput(rawInput, paramKeys, queryKeys, stripKeys)
        parsedParams = cfg.params ? (cfg.params.parse(split.rawParams) as Record<string, unknown>) : split.rawParams
        parsedQuery = cfg.query ? (cfg.query.parse(split.rawQuery) as Record<string, unknown>) : split.rawQuery
        parsed = cfg.input ? cfg.input.parse(split.rawBody ?? {}) : split.rawBody
      } else {
        parsedParams = cfg.params && c ? (cfg.params.parse(c.req.param()) as Record<string, unknown>) : c?.req.param() ?? {}
        parsedQuery = cfg.query && c ? (cfg.query.parse(c.req.query()) as Record<string, unknown>) : c?.req.query() ?? {}
        parsed = cfg.input ? cfg.input.parse(rawInput ?? {}) : rawInput
      }

      return this.#corge.internals.context.run({ env, userId, role }, () =>
        this.#executeRoute({
          key, wfName, cfg, mode, runTask, parseOut, env, userId, role, parsed, parsedParams, parsedQuery,
          rawBody: opts?.rawBody, signal: opts?.signal, callerAuth, c, wait: opts?.wait !== false
        })
      )
    }

    this.#registerRouteSpecAndTools(key, wfName, mode, cfg, description, toolSchema, paramKeys, runTask, invoke, workflowRegistry, routeRegistryItems)
    return invoke
  }

  #mountRoute = (
    app: Hono<AppEnv>,
    cfg: RouteConfig,
    invoke: WorkflowRegistryEntry['invoke'],
    resolveCallerScopes?: CallerScopesResolver
  ): void => {
    const method = (cfg.method ?? 'POST').toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete' | 'all'
    app[method](cfg.path ?? '/', async (c) => {
      const isIpRateLimit =
        (cfg.rateLimit && cfg.rateLimit.keyBy === 'ip') || (cfg.rateLimit === undefined && cfg.auth === 'public')
      if (cfg.authResolver && cfg.rateLimit !== false) {
        this.applyRateLimit(c, isIpRateLimit ? cfg : { ...cfg, rateLimit: CORGE_CONFIG.limits.httpIp })
      }

      let rawInput: unknown
      let rawText: string | undefined
      const needsRawBody = Boolean(cfg.rawBody || cfg.authResolver)
      if (needsRawBody) {
        rawText = method === 'get' ? '' : await c.req.text().catch(() => '')
        if (cfg.input && method !== 'get') {
          try { rawInput = rawText ? JSON.parse(rawText) : {} } catch { rawInput = {} }
        } else if (cfg.rawBody && method !== 'get') rawInput = rawText
      }

      let callerAuth: CallerAuthInfo | undefined
      let userId: EntryId
      let role: DbRole
      if (cfg.authResolver) {
        const resolved = await cfg.authResolver({ c, rawBody: rawText, corge: this.#corge.withState({ env: c.env, userId: '', role: 'anon' }) })
        if (resolved) {
          callerAuth = resolved
          userId = resolved.userId
          role = resolved.role
          c.set('userId', userId)
          c.set('userRole', role)
          if (!isIpRateLimit) this.applyRateLimit(c, cfg, userId)
        } else {
          userId = await this.authenticateRequest(c, isIpRateLimit ? (cfg.auth ?? 'user') : cfg)
          role = this.#corge.internals.auth.resolveUserRole(userId, c.get('userRole') as DbRole | undefined)
        }
      } else {
        userId = await this.authenticateRequest(c, cfg)
        role = this.#corge.internals.auth.resolveUserRole(userId, c.get('userRole') as DbRole | undefined)
      }

      if (!needsRawBody && cfg.input && method !== 'get') rawInput = await c.req.json().catch(() => ({}))
      if (cfg.scopes?.length && role !== 'admin' && userId !== CORGE_CONFIG.auth.adminUserId && !callerAuth?.scopes && resolveCallerScopes) {
        const callerCorge = this.#corge.withState({ env: c.env, userId, role })
        const scopes = await this.#corge.internals.context.run({ env: c.env, userId, role }, () =>
          Promise.resolve(resolveCallerScopes({ userId, role, c, corge: callerCorge, signal: c.req.raw.signal }))
        )
        callerAuth = {
          ...(callerAuth ?? { kind: userId ? 'user' : 'anon', userId, role }),
          scopes: [...scopes]
        }
      }
      const wait = !(cfg.mode === 'workflow' && isRespondAsyncPreferred(c))
      const out = await invoke(rawInput, userId, c, role, { wait, ...(rawText !== undefined ? { rawBody: rawText } : {}), ...(callerAuth ? { callerAuth } : {}) })
      return out instanceof Response ? out : c.json(out)
    })
  }

  #createHonoApp = (
    isDev: boolean,
    allRoutes: Record<string, RouteConfig>,
    routeInvokers: Map<RouteConfig, WorkflowRegistryEntry['invoke']>,
    resolveCallerScopes?: CallerScopesResolver
  ): Hono<AppEnv> => {
    const app = new Hono<AppEnv>().basePath('/api')
    app.use('*', async (c, next) => {
      const env = withEnvIsDev(this.#corge.env, isDev)
      if (c.env && Object.keys(c.env).length > 0) Object.assign(env, c.env, { isDev })
      c.env = env
      await this.#corge.internals.context.run({ env, userId: '', role: 'anon' }, () => next())
    })
    app.use('*', cors({
      origin: resolveAllowedCorsOrigin, credentials: true,
      exposeHeaders: ['DPoP-Nonce', 'WWW-Authenticate', 'x-auth-time-ms', 'Server-Timing', 'Preference-Applied', 'Location']
    }))
    app.use('*', bodyLimit({
      maxSize: CORGE_CONFIG.limits.maxBodyBytes,
      onError: () => this.#corge.errors.httpError(413, 'Payload too large (max 25MiB)', 'PAYLOAD_TOO_LARGE')
    }))
    app.onError((err, c) => { const res = this.#corge.errors.toHttpError(err).getResponse(); return c.newResponse(res.body, res) })

    for (const r of Object.values(allRoutes)) this.#mountRoute(app, r, routeInvokers.get(r)!, resolveCallerScopes)

    app.all('/mcp', async (c) => {
      const userId = await this.authenticateRequest(c, { path: '/mcp', auth: 'user' })
      const role = this.#corge.internals.auth.resolveUserRole(userId, c.get('userRole') as DbRole | undefined)
      const callerCorge = this.#corge.withState({ env: c.env, userId, role })
      const callerScopes = resolveCallerScopes
        ? await this.#corge.internals.context.run({ env: c.env, userId, role }, () =>
            Promise.resolve(resolveCallerScopes({ userId, role, c, corge: callerCorge, signal: c.req.raw.signal }))
          )
        : role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
          ? ['*']
          : undefined
      return mcpRoute(c.req.raw, userId, this.#corge.internals.context.getMcpTools(), {
        callerScopes, signal: c.req.raw.signal, role, corge: callerCorge
      })
    })
    return app
  }

  #registerInternalWorkflow = (
    workflowRegistry: Record<string, WorkflowRegistryEntry>,
    name: string,
    description: string,
    entry: WorkflowRuntimeEntry
  ): void => {
    workflowRegistry[name] = {
      name, description, input: z.record(z.string(), z.unknown()), mode: 'workflow',
      deadlineSeconds: entry.deadlineSeconds, runTask: entry.runTask,
      invoke: (params) => entry.runTask(params, this.#corge.internals.workflows.createStepRunner('workflow'))
    }
  }

  createApp = (init: CorgeAppInit = {}) => {
    registerEmailTemplates(init.emailTemplates ?? {}, true)
    registerPlans(init.plans ?? {}, true)
    registerProducts(init.products ?? {}, true)
    registerCloudDbs(init.cloudDbs ?? {}, true)
    registerCloudTasks(init.cloudTasks ?? {}, true)
    registerWebhooks(init.webhooks ?? {}, true)
    registerCollections(init.collections ?? {}, true)
    registerAttachmentTypes(init.attachmentTypes ?? {}, true)
    this.#corge.internals.registry.registerAgents(init.agents ?? {}, true)
    this.#corge.internals.registry.registerContextCatalog(init.context ?? [], true)
    this.#corge.internals.registry.clearWorkflowTools()

    const workflowRegistry: Record<string, WorkflowRegistryEntry> = {}
    const routeRegistryItems: RouteRegistryItem[] = []
    const attachmentTypesDesc = Object.entries(getRegisteredAttachmentTypes())
      .map(([k, v]) => `${k} (${v.description})`)
      .join('; ')

    const rawCorgeRoutes: Record<CorgeRouteId, Partial<RouteConfig>> = {
      health: buildHealthRoute(), ...corgeAuthRoutes, ...corgeFilesRoutes, ...corgeChatRoutes,
      ...corgeAttachmentsRoutes, ...corgeEmailRoutes, ...corgePaymentRoutes, ...corgeCloudTaskRoutes,
      ...corgeCloudPushRoutes, ...corgeCodeRoutes,
      'routes.list': buildRoutesListRoute(() => routeRegistryItems),
      'tasks.status': buildTaskStatusRoute(), 'tasks.signal': buildTaskSignalRoute(), 'tasks.cancel': buildTaskCancelRoute()
    }

    const allRoutes = mergeCorgeAndDomainRoutes(rawCorgeRoutes, init.corgeRouteOverrides ?? {}, attachmentTypesDesc, init.routes ?? {})
    const routeInvokers = new Map<RouteConfig, WorkflowRegistryEntry['invoke']>()
    for (const [id, r] of Object.entries(allRoutes)) routeInvokers.set(r, this.#buildRouteInvoker(id, r, workflowRegistry, routeRegistryItems))
    registerRouteRuntime(allRoutes, routeInvokers, init.resolveCallerScopes)

    this.#registerInternalWorkflow(workflowRegistry, WEBHOOK_DELIVER_WORKFLOW, 'Internal durable outbound webhook delivery task.', this.#corge.internals.webhooks.buildWorkflowEntry())
    this.#registerInternalWorkflow(workflowRegistry, CLOUD_TASK_EXECUTE_WORKFLOW, 'Internal dedicated-queue scheduled cloud task executor.', this.#corge.internals.cloud.tasks.buildWorkflowEntry())
    this.#registerInternalWorkflow(workflowRegistry, PAYMENT_METER_RETRY_WORKFLOW, 'Internal durable payment overage meter ingestion retry task.', this.#corge.internals.payments.buildMeterRetryWorkflowEntry())
    this.#corge.internals.workflows.registerRuntime(workflowRegistry)

    const app = this.#createHonoApp(false, allRoutes, routeInvokers, init.resolveCallerScopes)
    const devApp = this.#createHonoApp(true, allRoutes, routeInvokers, init.resolveCallerScopes)
    const functions = createCloudFunctions(this.#corge, app, devApp, workflowRegistry)
    return { app, devApp, functions, workflowRegistry, agents: this.#corge.internals.registry.getRegisteredAgents() }
  }
}
