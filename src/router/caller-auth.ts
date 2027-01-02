import type { Context } from 'hono'
import { CORGE_CONFIG, type AppEnv, type DbRole } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { readRequestHeader } from '../utils'
import { toRateLimitSpecs, type RouterGuardEngine } from './guard'
import type { CallerAuthInfo, CallerAuthResolver, CallerScopesResolver, RouteConfig } from './schema'

export const isTextOrJsonBody = (c: Context<AppEnv>): boolean => {
  const ct = (readRequestHeader(c, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  return (
    !ct ||
    ct === 'application/json' ||
    ct.endsWith('+json') ||
    ct === 'application/x-www-form-urlencoded' ||
    ct.startsWith('text/')
  )
}

export const isRejectedResolvedAuth = (resolved: CallerAuthInfo): boolean => {
  const uid = resolved.userId.trim()
  return resolved.kind === 'anon' || resolved.role === 'anon' || (resolved.kind !== 'service' && (!uid || uid === 'anon'))
}

export const resolveEffectiveCallerScopes = async (opts: {
  corge: Corge
  c: Context<AppEnv>
  userId: EntryId
  role: DbRole
  callerCorge: Corge
  existingScopes?: readonly string[]
  resolveCallerScopes?: CallerScopesResolver
}): Promise<readonly string[] | undefined> => {
  if (opts.existingScopes !== undefined) return opts.existingScopes
  if (opts.resolveCallerScopes) {
    return opts.corge.internals.context.run({ env: opts.c.env, userId: opts.userId, role: opts.role }, () =>
      Promise.resolve(
        opts.resolveCallerScopes!({
          userId: opts.userId,
          role: opts.role,
          c: opts.c,
          corge: opts.callerCorge,
          signal: opts.c.req.raw.signal
        })
      )
    )
  }
  return opts.role === 'admin' || opts.userId === CORGE_CONFIG.auth.adminUserId ? ['*'] : undefined
}

const runCustomAuthResolver = (
  corge: Corge,
  c: Context<AppEnv>,
  resolver: CallerAuthResolver,
  rawBody: string | undefined
): Promise<CallerAuthInfo | null | undefined> => {
  const baseCorge = corge.withState({ env: c.env, userId: '', role: 'anon' })
  return corge.internals.context.run({ env: c.env, userId: '', role: 'anon' }, () =>
    Promise.resolve(resolver({ c, ...(rawBody !== undefined ? { rawBody } : {}), corge: baseCorge }))
  )
}

const readRouteRawBody = async (
  c: Context<AppEnv>,
  cfg: RouteConfig,
  method: string,
  hasResolver: boolean
): Promise<{ rawInput: unknown; rawText?: string; readBodyText: boolean }> => {
  const isNoBodyMethod = method === 'get' || method === 'head'
  const readBodyText = Boolean(cfg.rawBody || (hasResolver && isTextOrJsonBody(c)))
  if (!readBodyText) return { rawInput: undefined, readBodyText: false }
  const rawText = isNoBodyMethod ? '' : await c.req.text().catch(() => '')
  let rawInput: unknown
  if (cfg.input && !isNoBodyMethod) {
    try {
      rawInput = rawText ? JSON.parse(rawText) : {}
    } catch {
      rawInput = {}
    }
  } else if (cfg.rawBody && !isNoBodyMethod) {
    rawInput = rawText
  }
  return { rawInput, rawText, readBodyText: true }
}

const partitionRouteRateLimits = (cfg: RouteConfig) => {
  const configuredSpecs = toRateLimitSpecs(cfg.rateLimit)
  const ipSpecs = configuredSpecs.filter((spec) => spec.keyBy === 'ip')
  const nonIpSpecs = configuredSpecs.filter((spec) => spec.keyBy !== 'ip')
  const isIpOnly =
    (configuredSpecs.length > 0 && nonIpSpecs.length === 0) ||
    (cfg.rateLimit === undefined && cfg.auth === 'public')
  const preAuthCfg =
    ipSpecs.length > 0
      ? { ...cfg, rateLimit: ipSpecs }
      : cfg.rateLimit === undefined && cfg.auth === 'public'
        ? cfg
        : { ...cfg, rateLimit: CORGE_CONFIG.limits.httpIp }
  const postAuthCfg = nonIpSpecs.length > 0 ? { ...cfg, rateLimit: nonIpSpecs } : cfg
  return { isIpOnly, preAuthCfg, postAuthCfg }
}

export const resolveRouteCaller = async (opts: {
  corge: Corge
  c: Context<AppEnv>
  cfg: RouteConfig
  method: string
  authenticateRequest: RouterGuardEngine['authenticateRequest']
  applyRateLimit: RouterGuardEngine['applyRateLimit']
  appAuthResolver?: CallerAuthResolver
  resolveCallerScopes?: CallerScopesResolver
}): Promise<{
  userId: EntryId
  role: DbRole
  callerAuth?: CallerAuthInfo
  rawInput: unknown
  rawText?: string
}> => {
  const { corge, c, cfg, method, authenticateRequest, applyRateLimit, appAuthResolver, resolveCallerScopes } = opts
  const effectiveResolver =
    cfg.authResolver === false
      ? undefined
      : (cfg.authResolver ?? (cfg.auth !== 'public' ? appAuthResolver : undefined))
  const { isIpOnly, preAuthCfg, postAuthCfg } = partitionRouteRateLimits(cfg)
  if (effectiveResolver && cfg.rateLimit !== false) applyRateLimit(c, preAuthCfg)

  let { rawInput, rawText, readBodyText } = await readRouteRawBody(c, cfg, method, Boolean(effectiveResolver))
  let callerAuth: CallerAuthInfo | undefined
  let userId: EntryId
  let role: DbRole
  if (effectiveResolver) {
    const resolved = await runCustomAuthResolver(corge, c, effectiveResolver, rawText)
    if (resolved) {
      if ((cfg.auth ?? 'user') !== 'public' && isRejectedResolvedAuth(resolved)) {
        return corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
      }
      callerAuth = resolved
      userId = resolved.userId
      role = resolved.role
      c.set('userId', userId)
      c.set('userRole', role)
      c.set('callerAuth', callerAuth)
      if (!isIpOnly) {
        const rateKey = userId || (resolved.provider ? `service:${resolved.provider}` : '')
        if (rateKey) applyRateLimit(c, postAuthCfg, rateKey)
      }
    } else {
      userId = await authenticateRequest(c, isIpOnly ? (cfg.auth ?? 'user') : postAuthCfg)
      role = corge.internals.auth.resolveUserRole(userId, c.get('userRole') as DbRole | undefined)
    }
  } else {
    userId = await authenticateRequest(c, cfg)
    role = corge.internals.auth.resolveUserRole(userId, c.get('userRole') as DbRole | undefined)
  }

  if (!readBodyText && cfg.input && method !== 'get' && method !== 'head') rawInput = await c.req.json().catch(() => ({}))
  if (
    cfg.scopes?.length &&
    role !== 'admin' &&
    userId !== CORGE_CONFIG.auth.adminUserId &&
    callerAuth?.scopes === undefined &&
    resolveCallerScopes
  ) {
    const callerCorge = corge.withState({ env: c.env, userId, role })
    const scopes = await resolveEffectiveCallerScopes({ corge, c, userId, role, callerCorge, resolveCallerScopes })
    callerAuth = { ...(callerAuth ?? { kind: userId ? 'user' : 'anon', userId, role }), scopes: [...(scopes ?? [])] }
    if (c.get('callerAuth')) c.set('callerAuth', callerAuth)
  }
  return { userId, role, ...(callerAuth ? { callerAuth } : {}), rawInput, ...(rawText !== undefined ? { rawText } : {}) }
}

export const resolveMcpCaller = async (opts: {
  corge: Corge
  c: Context<AppEnv>
  authenticateRequest: RouterGuardEngine['authenticateRequest']
  applyRateLimit: RouterGuardEngine['applyRateLimit']
  authResolver?: CallerAuthResolver
  resolveCallerScopes?: CallerScopesResolver
}): Promise<{
  userId: EntryId
  role: DbRole
  callerScopes?: readonly string[]
  callerCorge: Corge
  callerAuth?: CallerAuthInfo
}> => {
  const { corge, c, authenticateRequest, applyRateLimit, authResolver, resolveCallerScopes } = opts
  let userId: EntryId
  let role: DbRole
  let callerAuth: CallerAuthInfo | undefined
  if (authResolver) {
    applyRateLimit(c, { path: '/mcp', auth: 'public', rateLimit: CORGE_CONFIG.limits.httpIp })
    const rawBody =
      c.req.method === 'GET' || c.req.method === 'HEAD' ? '' : await c.req.raw.clone().text().catch(() => '')
    const resolved = await runCustomAuthResolver(corge, c, authResolver, rawBody)
    if (resolved) {
      if (isRejectedResolvedAuth(resolved)) {
        return corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
      }
      userId = resolved.userId
      role = resolved.role
      callerAuth = resolved
      c.set('userId', userId)
      c.set('userRole', role)
      c.set('callerAuth', callerAuth)
      const rateKey = userId || (resolved.provider ? `service:${resolved.provider}` : '')
      if (rateKey) applyRateLimit(c, { path: '/mcp', auth: 'user' }, rateKey)
    } else {
      userId = await authenticateRequest(c, { path: '/mcp', auth: 'user' })
      role = corge.internals.auth.resolveUserRole(userId, c.get('userRole') as DbRole | undefined)
    }
  } else {
    userId = await authenticateRequest(c, { path: '/mcp', auth: 'user' })
    role = corge.internals.auth.resolveUserRole(userId, c.get('userRole') as DbRole | undefined)
  }
  const callerCorge = corge.withState({ env: c.env, userId, role })
  const callerScopes = await resolveEffectiveCallerScopes({
    corge,
    c,
    userId,
    role,
    callerCorge,
    existingScopes: callerAuth?.scopes,
    resolveCallerScopes
  })
  if (callerAuth && callerAuth.scopes === undefined && callerScopes !== undefined) {
    callerAuth = { ...callerAuth, scopes: [...callerScopes] }
    c.set('callerAuth', callerAuth)
  }
  return { userId, role, callerScopes, callerCorge, ...(callerAuth ? { callerAuth } : {}) }
}
