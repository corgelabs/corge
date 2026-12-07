import { createHash } from 'node:crypto'
import { Timestamp } from 'firebase-admin/firestore'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { CORGE_CONFIG, type AppEnv, type DbRole, type RateLimitConfig } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { constantTimeEqual, readRequestHeader } from '../utils'
import { CORGE_ROUTE_DEFAULTS } from './defaults'
import type { AuthLevel, BaseRouteConfig, CorgeRouteId, CorgeRouteOverrides, RouteConfig } from './schema'

const HTTP_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const HTTP_IDEMPOTENCY_LEASE_MS = 60_000

export const getClientIp = (c: Context<AppEnv>): string => {
  const xff = readRequestHeader(c, 'x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean)
  if (xff && xff.length > 0) {
    const hops = Math.max(1, CORGE_CONFIG.limits.trustedProxyHops)
    return xff[Math.max(0, xff.length - hops)]!
  }
  return readRequestHeader(c, 'cf-connecting-ip') || readRequestHeader(c, 'x-real-ip') || 'anon'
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

export class RouterGuardEngine {
  readonly #corge: Corge
  readonly #httpIdemCache = new Map<string, { response: unknown; expiresAtMs: number }>()

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  applyRateLimit = (c: Context<AppEnv>, cfgOrLimit: BaseRouteConfig | RateLimitConfig, userIdOrScope?: EntryId): void => {
    const rl: RateLimitConfig = isBaseRouteConfig(cfgOrLimit)
      ? cfgOrLimit.rateLimit !== undefined
        ? cfgOrLimit.rateLimit
        : cfgOrLimit.auth === 'public'
          ? CORGE_CONFIG.limits.httpIp
          : CORGE_CONFIG.limits.httpUser
      : cfgOrLimit
    if (!rl) return
    const userId = c.get('userId') || userIdOrScope
    const prefix = isBaseRouteConfig(cfgOrLimit) && cfgOrLimit.path ? `${cfgOrLimit.method ?? c.req.method}:${cfgOrLimit.path}:` : ''
    const key =
      typeof rl.keyBy === 'function'
        ? rl.keyBy(c)
        : rl.keyBy === 'ip' || !userId
          ? `${prefix}ip:${getClientIp(c)}`
          : `${prefix}user:${userId}`
    this.#corge.internals.resilience.acquireHttpLimit(key, rl.max, rl.windowMs)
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

    const bearer = readRequestHeader(c, 'authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
    const cookie = !bearer ? getCookie(c, CORGE_CONFIG.auth.sessionCookie) : undefined
    if (!bearer && !cookie) return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    const expectedKey = c.env?.SDK_API_KEY ?? this.#corge.env.SDK_API_KEY
    if (isMasterKey(bearer, expectedKey)) {
      await this.#corge.internals.auth.authWarm
      return finishAuth(CORGE_CONFIG.auth.adminUserId, 'admin')
    }

    let verified: { uid: EntryId; role: DbRole }
    try {
      verified = await this.#corge.internals.auth.verifyToken(
        (bearer ?? cookie)!,
        !bearer,
        authLevel === 'strict',
        c.env?.isDev ?? this.#corge.env.isDev
      )
    } catch {
      return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    }
    return finishAuth(verified.uid, verified.role)
  }

  #enforceFileRefCheck = (
    checkFileRef: NonNullable<BaseRouteConfig['guard']>['checkFileRef'],
    c: Context<AppEnv> | undefined,
    userId: EntryId,
    input: unknown,
    obj: Record<string, unknown>,
    role: DbRole
  ): void => {
    if (!checkFileRef) return
    let refs: string[] = []
    if (typeof checkFileRef === 'function') {
      const extracted = checkFileRef(input, c)
      refs = typeof extracted === 'string' ? [extracted] : Array.isArray(extracted) ? extracted : []
    } else {
      const paramRef = c?.req.param('ref')
      const paramFileRef = c?.req.param('fileRef')
      refs = [
        ...(paramRef ? [paramRef] : []),
        ...(paramFileRef ? [paramFileRef] : []),
        ...(typeof obj.ref === 'string' ? [obj.ref] : []),
        ...(typeof obj.fileRef === 'string' ? [obj.fileRef] : []),
        ...(Array.isArray(obj.refs) ? obj.refs.map(extractRefEntry) : []),
        ...(Array.isArray(obj.fileRefs) ? obj.fileRefs.map(extractRefEntry) : [])
      ]
    }
    if (refs.some((r) => !this.#corge.files.canAccess(r, userId, role))) {
      this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
  }

  enforceGuard = async (
    c: Context<AppEnv> | undefined,
    cfg: BaseRouteConfig,
    userId: EntryId,
    input: unknown,
    role: DbRole = this.#corge.internals.auth.resolveUserRole(userId),
    rawBody?: string
  ): Promise<void> => {
    const g = cfg.guard
    if (!g) return
    const hasUserGuard = Boolean(g.checkFileRef || g.checkCollectionField || g.checkUserId || g.requireEmailVerified)
    if (hasUserGuard && !userId) return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>

    if (userId) {
      this.#enforceFileRefCheck(g.checkFileRef, c, userId, input, obj, role)

      if (g.checkCollectionField) {
        const { collection, param } = g.checkCollectionField
        const docId = c?.req.param(param) ?? (typeof obj[param] === 'string' ? (obj[param] as string) : '')
        const doc = await this.#corge.db.read(collection, docId, false, { bypassRbac: true })
        if (!doc) return this.#corge.errors.httpError(404, `${collection === 'chat' ? 'Chat' : 'Document'} not found`, 'NOT_FOUND')
        if (!(await this.#corge.db.canAccess(collection, doc, userId, 'read', role))) {
          return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
        }
      }

      if (g.checkUserId) {
        const target = typeof g.checkUserId === 'function' ? g.checkUserId(input, c) : typeof obj.userId === 'string' ? obj.userId : undefined
        const isAdmin = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
        if (!isAdmin && ((target && target !== userId) || obj.backupBeforeErase)) {
          this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
        }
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

  #claimHttpIdem = async <T>(
    keyHash: string,
    cacheKey: string,
    routeKey: string,
    userId: EntryId,
    isDev: boolean
  ): Promise<{ hit: true; response: T } | { hit: false; claimed: boolean }> => {
    const db = this.#corge.db.firestore(isDev)
    const docRef = db.collection('_idempotency').doc(keyHash)
    try {
      return await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef)
        const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined
        const now = Date.now()
        if (data?.status === 'completed' && typeof data.expiresAtMs === 'number' && data.expiresAtMs > now && 'response' in data) {
          this.#rememberHttpIdem(cacheKey, data.response, data.expiresAtMs)
          return { hit: true as const, response: data.response as T }
        }
        if (data?.status === 'in_progress' && typeof data.leaseUntilMs === 'number' && data.leaseUntilMs > now) {
          return this.#corge.errors.httpError(409, 'Request with this Idempotency-Key is already in progress', 'IDEMPOTENCY_CONFLICT')
        }
        const leaseUntilMs = now + HTTP_IDEMPOTENCY_LEASE_MS
        tx.set(docRef, {
          id: keyHash, routeKey, userId, status: 'in_progress', leaseUntilMs,
          createdAt: new Date(now).toISOString(), expiresAtMs: leaseUntilMs, expiresAt: Timestamp.fromMillis(leaseUntilMs)
        })
        return { hit: false as const, claimed: true }
      })
    } catch (err) {
      if (this.#corge.errors.isCorgeHttpException(err)) throw err
      return { hit: false, claimed: false }
    }
  }

  withHttpIdempotency = async <T>(
    routeKey: string,
    dedupeKey: string,
    userId: EntryId,
    isDev: boolean,
    fn: () => Promise<T>
  ): Promise<T> => {
    const keyHash = createHash('sha256').update(`${routeKey}:${userId}:${dedupeKey}`).digest('hex').slice(0, 40)
    const cacheKey = `${isDev ? 'dev' : 'prod'}:${keyHash}`
    return this.#corge.internals.resilience.singleflight(
      `http_idem:${cacheKey}`,
      async () => {
        const memHit = this.#httpIdemCache.get(cacheKey)
        if (memHit && memHit.expiresAtMs > Date.now()) return memHit.response as T

        const claim = await this.#claimHttpIdem<T>(keyHash, cacheKey, routeKey, userId, isDev)
        if (claim.hit) return claim.response

        const docRef = this.#corge.db.firestore(isDev).collection('_idempotency').doc(keyHash)
        try {
          const out = await fn()
          if (out instanceof Response) {
            if (claim.claimed) await docRef.delete().catch(() => {})
            return out
          }
          const expiresAtMs = Date.now() + HTTP_IDEMPOTENCY_TTL_MS
          this.#rememberHttpIdem(cacheKey, out ?? null, expiresAtMs)
          await docRef.set({
            id: keyHash, routeKey, userId, status: 'completed', response: out ?? null,
            createdAt: new Date().toISOString(), expiresAtMs, expiresAt: Timestamp.fromMillis(expiresAtMs)
          }).catch(() => {})
          return out
        } catch (err) {
          if (claim.claimed) await docRef.delete().catch(() => {})
          throw err
        }
      },
      { scope: 'tenant' }
    )
  }

  #rememberHttpIdem = (cacheKey: string, response: unknown, expiresAtMs: number): void => {
    if (this.#httpIdemCache.size >= 1_000) {
      const oldest = this.#httpIdemCache.keys().next().value
      if (oldest) this.#httpIdemCache.delete(oldest)
    }
    this.#httpIdemCache.set(cacheKey, { response, expiresAtMs })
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
              ...(attachmentTypesDesc
                ? { description: `OCR + classify + extract structured fields for a single attachment ref. Recognised types: ${attachmentTypesDesc}; or other.` }
                : {})
            }
          : {}
      const merged = { mcp: false, ...CORGE_ROUTE_DEFAULTS[id], ...rawCorgeRoutes[id], ...scanExtras, ...(overrides[id] ?? {}) } as RouteConfig
      merged.mcp = merged.mcp === true
      return [id, merged]
    })
  ) as Record<CorgeRouteId, RouteConfig>

  const domainRoutes: Record<string, RouteConfig> = {}
  for (const [name, routeCfg] of Object.entries(domainRouteDefs)) {
    const normalizedPath = routeCfg.path ? (routeCfg.path.startsWith('/') ? routeCfg.path : `/${routeCfg.path}`) : `/${name}`
    domainRoutes[name] = {
      ...routeCfg,
      mcp: routeCfg.mcp === true,
      path: normalizedPath,
      workflowName: routeCfg.workflowName ?? (routeCfg.mode === 'workflow' ? name : undefined)
    } as RouteConfig
  }
  return { ...corgeRoutes, ...domainRoutes }
}

export interface UnifiedToolSchemaResult {
  schema: z.ZodType<any>
  paramKeys: Set<string>
  queryKeys: Set<string>
}

/** Merges route `params`, `query`, and `input` Zod object shapes into a single flat tool schema, omitting `mcpStripFields`. */
export const buildUnifiedToolSchema = (
  cfg: Pick<BaseRouteConfig, 'params' | 'query' | 'input' | 'mcpStripFields'>
): UnifiedToolSchemaResult => {
  const paramKeys = new Set<string>()
  const queryKeys = new Set<string>()
  const stripSet = new Set(cfg.mcpStripFields ?? [])
  const mergedShape: Record<string, z.ZodType<any>> = {}

  const addShape = (schema: z.ZodType<any> | undefined, targetSet?: Set<string>) => {
    if (!(schema instanceof z.ZodObject)) return false
    for (const [k, v] of Object.entries(schema.shape as Record<string, z.ZodType<any>>)) {
      if (stripSet.has(k)) continue
      mergedShape[k] = v
      targetSet?.add(k)
    }
    return true
  }

  const hasParams = addShape(cfg.params, paramKeys)
  const hasQuery = addShape(cfg.query, queryKeys)
  const hasObjInput = addShape(cfg.input)
  if (!hasParams && !hasQuery && cfg.input && !hasObjInput) return { schema: cfg.input, paramKeys, queryKeys }
  return { schema: z.object(mergedShape), paramKeys, queryKeys }
}

/** Splits a flat MCP/Agent tool argument object back into HTTP-equivalent `params`, `query`, and `input` bags. */
export const splitUnifiedToolInput = (
  raw: unknown,
  paramKeys: Set<string>,
  queryKeys: Set<string>,
  stripKeys?: ReadonlySet<string>
): { rawParams: Record<string, unknown>; rawQuery: Record<string, unknown>; rawBody: unknown } => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { rawParams: {}, rawQuery: {}, rawBody: raw }
  const rawParams: Record<string, unknown> = {}
  const rawQuery: Record<string, unknown> = {}
  const rawBody: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (stripKeys?.has(k)) continue
    if (paramKeys.has(k)) rawParams[k] = v
    else if (queryKeys.has(k)) rawQuery[k] = v
    else rawBody[k] = v
  }
  return { rawParams, rawQuery, rawBody }
}
