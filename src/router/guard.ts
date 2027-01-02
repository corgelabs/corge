import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { parseAuthorizationHeader, resolveTrustedRequestHtu, type VerifiedSessionToken } from '../auth'
import { CORGE_CONFIG, type AppEnv, type DbAction, type DbRole, type DpopMode, type DpopRoutePolicy, type RateLimitConfig, type RateLimitSpec } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { constantTimeEqual, readRequestHeader } from '../utils'
import { CORGE_ROUTE_DEFAULTS } from './defaults'
import { buildUnifiedToolSchema, RouterIdempotencyEngine, splitUnifiedToolInput, type UnifiedToolSchemaResult } from './idempotency'
import type { AuthLevel, BaseRouteConfig, CallerAuthInfo, CorgeRouteId, CorgeRouteOverrides, RouteConfig } from './schema'

export { buildUnifiedToolSchema, splitUnifiedToolInput, type UnifiedToolSchemaResult }

const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export const getClientIp = (c: Context<AppEnv>): string => {
  if (CORGE_CONFIG.limits.trustCloudflareHeaders) {
    const cfIp = readRequestHeader(c, 'cf-connecting-ip')?.trim()
    if (cfIp) return cfIp
  }
  const xff = readRequestHeader(c, 'x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean)
  if (xff && xff.length > 0) {
    const hops = Math.max(1, CORGE_CONFIG.limits.trustedProxyHops)
    return xff[Math.max(0, xff.length - hops)]!
  }
  return 'anon'
}

export const toRateLimitSpecs = (rl: RateLimitConfig | undefined): readonly RateLimitSpec[] => {
  if (!rl) return []
  return Array.isArray(rl) ? rl : [rl as RateLimitSpec]
}

const buildRateLimitKey = (c: Context<AppEnv>, spec: RateLimitSpec, prefix: string, userId?: EntryId): string =>
  typeof spec.keyBy === 'function'
    ? spec.keyBy(c)
    : spec.keyBy === 'ip' || !userId
      ? `${prefix}ip:${getClientIp(c)}`
      : `${prefix}user:${userId}`

const normalizeRateLimitSpecs = (cfgOrLimit: BaseRouteConfig | RateLimitConfig): readonly RateLimitSpec[] => {
  const rl: RateLimitConfig | undefined = isBaseRouteConfig(cfgOrLimit)
    ? cfgOrLimit.rateLimit !== undefined
      ? cfgOrLimit.rateLimit
      : cfgOrLimit.auth === 'public'
        ? CORGE_CONFIG.limits.httpIp
        : CORGE_CONFIG.limits.httpUser
    : cfgOrLimit
  return toRateLimitSpecs(rl)
}

export const resolveConcurrencyLimits = (
  c: Context<AppEnv> | undefined,
  cfg: BaseRouteConfig,
  userId: EntryId
): Array<{ key: string; max: number }> => {
  if (!c || !cfg.rateLimit) return []
  const prefix = cfg.path ? `${cfg.method ?? c.req.method}:${cfg.path}:` : ''
  return toRateLimitSpecs(cfg.rateLimit)
    .filter((s): s is RateLimitSpec & { maxConcurrency: number } => typeof s.maxConcurrency === 'number' && s.maxConcurrency > 0)
    .map((s) => ({ key: `conc:${buildRateLimitKey(c, s, prefix, userId)}`, max: s.maxConcurrency }))
}

export const runWithRouteConcurrency = <T>(
  corge: Corge,
  c: Context<AppEnv> | undefined,
  cfg: BaseRouteConfig,
  userId: EntryId,
  fn: () => Promise<T>
): Promise<T> =>
  resolveConcurrencyLimits(c, cfg, userId).reduceRight<() => Promise<T>>(
    (next, lim) => () => corge.internals.resilience.withConcurrencyLimit(lim.key, lim.max, next),
    fn
  )()

export const buildCallerAuthFromContext = (
  c: Context<AppEnv> | undefined,
  userId: EntryId,
  role: DbRole,
  override?: CallerAuthInfo
): CallerAuthInfo => {
  const base: CallerAuthInfo = {
    kind: role === 'admin' ? 'admin' : userId ? 'user' : 'anon',
    userId,
    role,
    ...(c?.get('dpopJkt') ? { dpopJkt: c.get('dpopJkt') } : {}),
    ...(c?.get('authTime') !== undefined ? { authTime: c.get('authTime') } : {}),
    ...(c?.get('acr') ? { acr: c.get('acr') } : {}),
    ...(c?.get('sid') ? { sid: c.get('sid') } : {}),
    ...(c?.get('familyId') ? { familyId: c.get('familyId') } : {}),
    ...(c?.get('tokenType') ? { tokenType: c.get('tokenType') } : {}),
    ...(c?.get('authorizationDetails') ? { authorizationDetails: c.get('authorizationDetails') } : {})
  }
  const resolved = override ?? c?.get('callerAuth')
  return resolved ? { ...base, ...resolved } : base
}

export const isMasterKey = (bearer?: string, expected?: string): boolean => {
  if (!bearer || !expected) return false
  const a = createHash('sha256').update(bearer).digest('hex')
  const b = createHash('sha256').update(expected).digest('hex')
  return constantTimeEqual(a, b)
}

export const isBaseRouteConfig = (v: unknown): v is BaseRouteConfig =>
  Boolean(v && typeof v === 'object' && ('path' in v || 'mode' in v || 'auth' in v || 'handler' in v))

export const isRespondAsyncPreferred = (c: Context<AppEnv>): boolean =>
  c.req.query('wait') === 'false' || /\brespond-async\b/i.test(readRequestHeader(c, 'prefer') ?? '')

export const resolveAllowedCorsOrigin = (origin: string | undefined, c: Context<AppEnv>): string | undefined | null => {
  if (!origin) return undefined
  if (CORGE_CONFIG.auth.allowedOrigins.some((p) => (typeof p === 'string' ? p === origin : p.test(origin)))) return origin
  if (c.env?.isDev && LOCALHOST_ORIGIN_RE.test(origin)) return origin
  try {
    if (origin === new URL(c.req.url).origin) return origin
  } catch {}
  return null
}

const extractRefEntry = (entry: unknown): string => {
  if (typeof entry === 'string') return entry
  if (!entry || typeof entry !== 'object') return ''
  const rec = entry as { ref?: unknown; fileRef?: unknown }
  return typeof rec.ref === 'string' ? rec.ref : typeof rec.fileRef === 'string' ? rec.fileRef : ''
}

const resolveEffectiveDpopPolicy = (routePolicy: DpopRoutePolicy | undefined, globalMode: DpopMode): DpopMode | 'exempt' => {
  if (globalMode === 'off') return 'off'
  if (routePolicy === 'exempt') return 'exempt'
  return routePolicy ?? globalMode
}

export class RouterGuardEngine {
  readonly #corge: Corge
  readonly #idem: RouterIdempotencyEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#idem = new RouterIdempotencyEngine(corgeClient)
  }

  readonly withHttpIdempotency = (...args: Parameters<RouterIdempotencyEngine['withHttpIdempotency']>) =>
    this.#idem.withHttpIdempotency(...args)

  applyRateLimit = (c: Context<AppEnv>, cfgOrLimit: BaseRouteConfig | RateLimitConfig, userIdOrScope?: EntryId): void => {
    const specs = normalizeRateLimitSpecs(cfgOrLimit)
    if (specs.length === 0) return
    const userId = c.get('userId') || userIdOrScope
    const prefix = isBaseRouteConfig(cfgOrLimit) && cfgOrLimit.path ? `${cfgOrLimit.method ?? c.req.method}:${cfgOrLimit.path}:` : ''
    for (const spec of specs) {
      this.#corge.internals.resilience.acquireHttpLimit(buildRateLimitKey(c, spec, prefix, userId), spec.max, spec.windowMs)
    }
  }

  enforceCookieCsrf = (c: Context<AppEnv>): void => {
    if (SAFE_HTTP_METHODS.has(c.req.method.toUpperCase())) return
    const csrfCfg = CORGE_CONFIG.auth.csrf
    if (csrfCfg.enforceOrigin) {
      const origin = readRequestHeader(c, 'origin')?.trim()
      const secFetchSite = readRequestHeader(c, 'sec-fetch-site')?.trim().toLowerCase()
      if (origin) {
        if (resolveAllowedCorsOrigin(origin, c) === null) {
          this.#corge.errors.httpError(403, `Forbidden CSRF origin: ${origin}`, 'CSRF_ORIGIN_REJECTED')
        }
      } else if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        this.#corge.errors.httpError(403, `Forbidden cross-site cookie mutation (Sec-Fetch-Site: ${secFetchSite})`, 'CSRF_ORIGIN_REJECTED')
      }
    }
    if (csrfCfg.enforceContentType) {
      const ct = (readRequestHeader(c, 'content-type') ?? '').toLowerCase()
      const hasPreflightHeader = Boolean(
        readRequestHeader(c, 'dpop')?.trim() ||
        readRequestHeader(c, 'x-csrf')?.trim() ||
        readRequestHeader(c, 'x-requested-with')?.trim()
      )
      const isAllowedCt =
        ct.startsWith('application/json') ||
        ct.startsWith('multipart/form-data') ||
        ct.startsWith('application/octet-stream') ||
        (!ct && hasPreflightHeader)
      if (!isAllowedCt && !hasPreflightHeader) {
        this.#corge.errors.httpError(
          415,
          'Cookie-authenticated mutations require Content-Type: application/json or a CSRF/DPoP header',
          'CSRF_CONTENT_TYPE_REQUIRED'
        )
      }
    }
  }

  #enforceDpopProofForCredential = async (
    c: Context<AppEnv>,
    scheme: 'dpop' | 'bearer' | 'cookie',
    token: string,
    verified: VerifiedSessionToken,
    effectiveDpop: DpopMode | 'exempt',
    isStrictRoute: boolean,
    isDev: boolean
  ): Promise<string | undefined> => {
    const { origin } = resolveTrustedRequestHtu(c)
    const fail = (error: 'invalid_dpop_proof' | 'invalid_token', code: string, description: string): never =>
      this.#corge.internals.auth.dpopChallengeError({ error, description, code, origin, isDev })

    if (scheme === 'dpop') {
      if (CORGE_CONFIG.auth.dpop.mode === 'off') return this.#corge.errors.httpError(401, 'DPoP authentication is disabled', 'INVALID_TOKEN')
      if (!verified.dpopJkt || verified.dpopTransport === 'cookie') fail('invalid_token', 'INVALID_TOKEN', 'Token is not bound for Authorization: DPoP header transport')
      return (await this.#corge.internals.auth.verifyRequestDpop(c, { accessToken: token, expectedJkt: verified.dpopJkt!, isStrictRoute, isDev })).jkt
    }
    if (scheme === 'bearer') {
      if (verified.dpopJkt) fail('invalid_token', 'DPOP_REQUIRED', 'DPoP-bound token cannot be presented using the Bearer scheme')
      if (effectiveDpop === 'required') fail('invalid_dpop_proof', 'DPOP_REQUIRED', 'DPoP sender-constrained authentication is required')
      return undefined
    }
    if (verified.dpopJkt) {
      if (verified.dpopTransport === 'dpop') fail('invalid_token', 'INVALID_TOKEN', 'Header-only DPoP token cannot be presented as a cookie')
      return (await this.#corge.internals.auth.verifyRequestDpop(c, { cookieToken: token, expectedJkt: verified.dpopJkt, isStrictRoute, isDev })).jkt
    }
    if (effectiveDpop === 'required') fail('invalid_dpop_proof', 'DPOP_REQUIRED', 'DPoP sender-constrained session is required')
    return undefined
  }

  authenticateRequest = async (c: Context<AppEnv>, cfgOrAuth: BaseRouteConfig | AuthLevel = 'user'): Promise<EntryId> => {
    const authLevel: AuthLevel = isBaseRouteConfig(cfgOrAuth) ? (cfgOrAuth.auth ?? 'user') : cfgOrAuth
    if (authLevel === 'public') {
      c.set('userId', '')
      c.set('userRole', 'anon')
      if (isBaseRouteConfig(cfgOrAuth)) this.applyRateLimit(c, cfgOrAuth)
      return ''
    }

    const t0 = performance.now()
    const isDev = Boolean(c.env?.isDev ?? this.#corge.env.isDev)
    const routeDpop = isBaseRouteConfig(cfgOrAuth) ? cfgOrAuth.dpop : undefined
    const effectiveDpop = resolveEffectiveDpopPolicy(routeDpop, CORGE_CONFIG.auth.dpop.mode)
    const finishAuth = (uid: EntryId, role: DbRole): EntryId => {
      if (authLevel === 'admin' && role !== 'admin' && uid !== CORGE_CONFIG.auth.adminUserId) {
        return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
      c.set('userId', uid)
      c.set('userRole', role)
      if (isBaseRouteConfig(cfgOrAuth)) this.applyRateLimit(c, cfgOrAuth, uid)
      const dur = (performance.now() - t0).toFixed(3)
      c.header('x-auth-time-ms', dur)
      c.header('Server-Timing', `auth;dur=${dur}`)
      return uid
    }

    const parsedAuth = parseAuthorizationHeader(readRequestHeader(c, 'authorization'))
    if (parsedAuth && 'malformed' in parsedAuth) return this.#corge.errors.httpError(401, 'Malformed Authorization header', 'UNAUTHORIZED')
    const expectedKey = c.env?.SDK_API_KEY ?? this.#corge.env.SDK_API_KEY
    if (parsedAuth?.scheme === 'bearer' && isMasterKey(parsedAuth.token, expectedKey)) {
      if (CORGE_CONFIG.auth.dpop.allowMasterKeyWithoutDpop || effectiveDpop !== 'required') {
        c.set('tokenType', 'MasterKey')
        return finishAuth(CORGE_CONFIG.auth.adminUserId, 'admin')
      }
    }

    const cookie = !parsedAuth ? getCookie(c, CORGE_CONFIG.auth.sessionCookie) : undefined
    if (!parsedAuth && !cookie) {
      if (effectiveDpop === 'required') {
        const { origin } = resolveTrustedRequestHtu(c)
        return this.#corge.internals.auth.dpopChallengeError({
          error: 'invalid_token',
          description: 'Unauthorized: DPoP authentication required',
          code: 'UNAUTHORIZED',
          origin,
          isDev
        })
      }
      return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    }
    const scheme: 'dpop' | 'bearer' | 'cookie' = parsedAuth ? parsedAuth.scheme : 'cookie'
    const token = parsedAuth ? parsedAuth.token : cookie!
    if (scheme === 'cookie') this.enforceCookieCsrf(c)

    let verified: VerifiedSessionToken
    try {
      verified = await this.#corge.internals.auth.verifyToken(token, scheme === 'cookie', authLevel === 'strict', isDev)
    } catch (err) {
      if (this.#corge.errors.isCorgeHttpException(err) && (err.status >= 500 || err.code === 'TOKEN_EXPIRED')) throw err
      return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    }
    const verifiedJkt = await this.#enforceDpopProofForCredential(c, scheme, token, verified, effectiveDpop, authLevel === 'strict', isDev)
    if (verifiedJkt) c.set('dpopJkt', verifiedJkt)
    if (verified.authTime !== undefined) c.set('authTime', verified.authTime)
    if (verified.acr) c.set('acr', verified.acr)
    if (verified.sid) c.set('sid', verified.sid)
    if (verified.familyId) c.set('familyId', verified.familyId)
    if (verified.authorizationDetails) c.set('authorizationDetails', verified.authorizationDetails)
    c.set('tokenType', scheme === 'dpop' ? 'DPoP' : scheme === 'cookie' ? 'Cookie' : 'Bearer')
    return finishAuth(verified.uid, verified.role)
  }

  #enforceFileRefCheck = (
    checkFileRef: NonNullable<BaseRouteConfig['guard']>['checkFileRef'],
    c: Context<AppEnv> | undefined, userId: EntryId, input: unknown, obj: Record<string, unknown>,
    role: DbRole, parsedParams?: Record<string, unknown>
  ): void => {
    if (!checkFileRef) return
    let refs: string[] = []
    if (typeof checkFileRef === 'function') {
      const extracted = checkFileRef(input, c)
      refs = typeof extracted === 'string' ? [extracted] : Array.isArray(extracted) ? extracted : []
    } else {
      const paramRef = c?.req.param('ref') ?? (typeof parsedParams?.ref === 'string' ? parsedParams.ref : undefined)
      const paramFileRef = c?.req.param('fileRef') ?? (typeof parsedParams?.fileRef === 'string' ? parsedParams.fileRef : undefined)
      refs = [
        ...(paramRef ? [paramRef] : []), ...(paramFileRef ? [paramFileRef] : []),
        ...(typeof obj.ref === 'string' ? [obj.ref] : []), ...(typeof obj.fileRef === 'string' ? [obj.fileRef] : []),
        ...(Array.isArray(obj.refs) ? obj.refs.map(extractRefEntry) : []),
        ...(Array.isArray(obj.fileRefs) ? obj.fileRefs.map(extractRefEntry) : [])
      ]
    }
    if (refs.some((r) => !this.#corge.files.canAccess(r, userId, role))) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
  }

  enforceGuard = async (
    c: Context<AppEnv> | undefined,
    cfg: BaseRouteConfig,
    userId: EntryId,
    input: unknown,
    role: DbRole = this.#corge.internals.auth.resolveUserRole(userId),
    rawBody?: string,
    parsedParams?: Record<string, unknown>,
    callerAuth?: CallerAuthInfo
  ): Promise<void> => {
    if (cfg.stepUp && callerAuth?.tokenType !== 'MasterKey' && c?.get('tokenType') !== 'MasterKey') {
      const isAdminMaster = (role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId) && !c && callerAuth?.authTime === undefined
      if (!isAdminMaster) {
        await this.#corge.internals.auth.evaluateStepUp(
          cfg.stepUp,
          {
            userId,
            authTime: callerAuth?.authTime ?? c?.get('authTime'),
            acr: callerAuth?.acr ?? c?.get('acr'),
            dpopJkt: callerAuth?.dpopJkt ?? c?.get('dpopJkt'),
            authorizationDetails: callerAuth?.authorizationDetails ?? c?.get('authorizationDetails')
          },
          {
            ticketHeader: c ? readRequestHeader(c, 'x-step-up-ticket') : undefined,
            origin: c ? resolveTrustedRequestHtu(c).origin : undefined,
            isDev: Boolean(c?.env?.isDev ?? this.#corge.env.isDev)
          }
        )
      }
    }
    const g = cfg.guard
    if (!g) return
    const hasUserGuard = Boolean(g.checkFileRef || g.checkCollectionField || g.checkUserId || g.requireEmailVerified)
    if (hasUserGuard && !userId) return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>

    if (userId) {
      this.#enforceFileRefCheck(g.checkFileRef, c, userId, input, obj, role, parsedParams)
      if (g.checkCollectionField) {
        const { collection, param } = g.checkCollectionField
        const docId = c?.req.param(param) ?? (typeof parsedParams?.[param] === 'string' ? (parsedParams[param] as string) : undefined) ?? (typeof obj[param] === 'string' ? (obj[param] as string) : '')
        const method = (cfg.method ?? c?.req.method ?? 'GET').toUpperCase()
        const dbAction: DbAction = g.checkCollectionField.action ?? (method === 'DELETE' ? 'delete' : method === 'GET' || method === 'HEAD' ? 'read' : 'write')
        const doc = await this.#corge.db.read(collection, docId, false, { bypassRbac: true })
        if (!doc || !(await this.#corge.db.canAccess(collection, doc, userId, dbAction, role))) {
          return this.#corge.errors.httpError(404, `${collection === 'chat' ? 'Chat' : 'Document'} not found`, 'NOT_FOUND')
        }
      }
      if (g.checkUserId) {
        const targets = (
          typeof g.checkUserId === 'function'
            ? [g.checkUserId(input, c)]
            : [c?.req.param('userId'), typeof parsedParams?.userId === 'string' ? (parsedParams.userId as string) : undefined, typeof obj.userId === 'string' ? (obj.userId as string) : undefined]
        ).filter((v): v is string => Boolean(v))
        const isAdmin = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
        if (!isAdmin && (targets.some((t) => t !== userId) || obj.backupBeforeErase)) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
      if (g.requireEmailVerified && role !== 'admin' && userId !== CORGE_CONFIG.auth.adminUserId) {
        const authUser = await this.#corge.auth.getUser(userId)
        if (!authUser?.emailVerified) this.#corge.errors.httpError(403, 'Email verification required', 'EMAIL_NOT_VERIFIED')
      }
    }
    if (g.custom) {
      const ok = await g.custom({ userId, role, input, env: this.#corge.env, ...(rawBody !== undefined ? { rawBody } : {}), ...(c ? { c } : {}) })
      if (ok === false) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
  }
}

export const mergeCorgeAndDomainRoutes = (
  rawCorgeRoutes: Record<CorgeRouteId, Partial<RouteConfig>>,
  overrides: CorgeRouteOverrides,
  attachmentTypesDesc: string,
  domainRouteDefs: Record<string, RouteConfig<any, any, any, any>>
): Record<string, RouteConfig> => {
  const corgeRoutes = Object.fromEntries(
    (Object.keys(CORGE_ROUTE_DEFAULTS) as CorgeRouteId[]).map((id) => {
      const scanExtras =
        id === 'attachments.scan'
          ? {
              timeout: `${CORGE_CONFIG.tasks.scanDeadlineSeconds}s`,
              ...(attachmentTypesDesc ? { description: `OCR + classify + extract structured fields for a single attachment ref. Recognised types: ${attachmentTypesDesc}; or other.` } : {})
            }
          : {}
      const baseDef = CORGE_ROUTE_DEFAULTS[id]
      const rawDef = rawCorgeRoutes[id]
      const overrideDef = overrides[id]
      const mergedGuard = baseDef.guard || rawDef?.guard || overrideDef?.guard ? { ...baseDef.guard, ...rawDef?.guard, ...overrideDef?.guard } : undefined
      const merged = { mcp: false, ...baseDef, ...rawDef, ...scanExtras, ...(overrideDef ?? {}), ...(mergedGuard ? { guard: mergedGuard } : {}) } as RouteConfig
      merged.mcp = merged.mcp === true
      return [id, merged]
    })
  ) as Record<CorgeRouteId, RouteConfig>

  const domainRoutes: Record<string, RouteConfig> = {}
  for (const [name, routeCfg] of Object.entries(domainRouteDefs)) {
    const normalizedPath = routeCfg.path ? (routeCfg.path.startsWith('/') ? routeCfg.path : `/${routeCfg.path}`) : `/${name}`
    domainRoutes[name] = {
      ...routeCfg, mcp: routeCfg.mcp === true, path: normalizedPath,
      workflowName: routeCfg.workflowName ?? (routeCfg.mode === 'workflow' ? name : undefined)
    } as RouteConfig
  }
  return { ...corgeRoutes, ...domainRoutes }
}
