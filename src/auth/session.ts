import { getAuth, type Auth } from 'firebase-admin/auth'
import { setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import { CORGE_CONFIG, type AppEnv, type AuthorizationDetail, type DbRole, type DpopTokenTransport } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { deleteDpopBinding, deleteUserDpopBindings, getDpopBinding, saveDpopBinding } from './dpop-store'
import { getUserAuthMetaDoc, upsertUserAuthMetaDoc } from './meta'
import {
  clearUserRevocationInFirestore,
  ensureBackgroundRevocationSync,
  evictCachedFamilyTokens,
  evictCachedSessionTokens,
  evictCachedUserTokens,
  REVOCATION_SYNC_TTL_MS,
  revocationWatermarks,
  revokeUserRefreshFamiliesInFirestore,
  syncRevocationsFromFirestore,
  tokenCache,
  updateRevocationMapInFirestore,
  type RevocationWatermarkState
} from './revocations'
import type { RefreshTokenResult, SessionIssuanceResult, UserAuthMetaRecord, VerifiedSessionToken } from './schema'
import { AuthTokenEngine } from './tokens'
import {
  buildSessionAuthUser,
  fetchIdentityToolkit,
  hashToken,
  resolveFirebaseAcr,
  resolveTokenRole,
  sessionCookieAttrs
} from './utils'

export { tokenCache }

const AUTH_WARM_TIMEOUT_MS = 3_000
type InternalVerifier = { signatureVerifier?: { keyFetcher?: { fetchPublicKeys?: () => Promise<unknown> } } }
let authWarmPromise: Promise<void> | undefined

const raceWarmTimeout = (promise: Promise<unknown>): Promise<void> =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, AUTH_WARM_TIMEOUT_MS)
    timer.unref?.()
    const done = () => { clearTimeout(timer); resolve() }
    void promise.then(done, done)
  })

export interface SessionIssuanceOpts {
  skipRevocationWatermark?: boolean
  dpopJkt?: string
  tokenMode?: DpopTokenTransport
  acr?: string
  authorizationDetails?: readonly AuthorizationDetail[]
}

export interface TokenCacheExtra {
  dpopJkt?: string | null
  dpopTransport?: DpopTokenTransport | null
  authTime?: number
  acr?: string
  sid?: string
  familyId?: string
  authorizationDetails?: readonly AuthorizationDetail[]
}

export class AuthSessionEngine {
  readonly #corge: Corge
  readonly #tokens: AuthTokenEngine

  constructor(corgeClient: Corge, tokens?: AuthTokenEngine) {
    this.#corge = corgeClient
    this.#tokens = tokens ?? new AuthTokenEngine(corgeClient)
  }

  get tokens(): AuthTokenEngine {
    return this.#tokens
  }

  getAuth = (): Auth => {
    this.#corge.internals.registry.ensureFirebaseApp()
    return getAuth()
  }

  getAuthWarm = (): Promise<void> => {
    if (!CORGE_CONFIG.gcpProject) return Promise.resolve()
    if (!authWarmPromise) {
      const rawAuth = this.getAuth() as unknown as {
        idTokenVerifier?: InternalVerifier
        sessionCookieVerifier?: InternalVerifier
      }
      authWarmPromise = raceWarmTimeout(
        Promise.all([
          rawAuth.idTokenVerifier?.signatureVerifier?.keyFetcher?.fetchPublicKeys?.(),
          rawAuth.sessionCookieVerifier?.signatureVerifier?.keyFetcher?.fetchPublicKeys?.()
        ])
      )
    }
    return authWarmPromise
  }

  resolveDefaultIsDev = (isDev?: boolean): boolean => isDev ?? this.#corge.env.isDev

  setTokenCache = (
    token: string,
    uid: EntryId,
    role: DbRole = uid === CORGE_CONFIG.auth.adminUserId ? 'admin' : 'user',
    exp = Date.now() + CORGE_CONFIG.auth.tokenCacheTtlMs,
    strictVerified = false,
    emailVerified = false,
    authTimeMs?: number,
    minCachedAt?: number,
    extra?: TokenCacheExtra
  ): void => {
    const cacheKey = hashToken(token)
    const existing = tokenCache.get(cacheKey)
    if (!existing && tokenCache.size >= CORGE_CONFIG.auth.tokenCacheMaxSize) {
      tokenCache.delete(tokenCache.keys().next().value!)
    }
    const pick = <K extends keyof TokenCacheExtra>(k: K) => (extra?.[k] !== undefined ? extra[k] : existing?.[k])
    tokenCache.set(cacheKey, {
      uid, role, exp, cachedAt: Math.max(Date.now(), minCachedAt ?? 0),
      ...(authTimeMs !== undefined ? { authTimeMs } : {}),
      ...(pick('authTime') !== undefined ? { authTime: pick('authTime') } : {}),
      ...(pick('acr') !== undefined ? { acr: pick('acr') } : {}),
      ...(pick('sid') !== undefined ? { sid: pick('sid') } : {}),
      ...(pick('familyId') !== undefined ? { familyId: pick('familyId') } : {}),
      ...(pick('dpopJkt') !== undefined ? { dpopJkt: pick('dpopJkt') } : {}),
      ...(pick('dpopTransport') !== undefined ? { dpopTransport: pick('dpopTransport') } : {}),
      ...(pick('authorizationDetails') !== undefined ? { authorizationDetails: pick('authorizationDetails') } : {}),
      strictVerified: Boolean(strictVerified || existing?.strictVerified),
      emailVerified: Boolean(emailVerified || existing?.emailVerified)
    })
    ensureBackgroundRevocationSync()
  }

  evictUserTokens = (uid: EntryId, revokedAt?: number): void => evictCachedUserTokens(uid, revokedAt)

  recordRevocation = async (uid: EntryId, isDev?: boolean, opts?: { throwOnError?: boolean }): Promise<number> => {
    this.evictUserTokens(uid)
    return updateRevocationMapInFirestore(this.#corge.db.firestore(this.resolveDefaultIsDev(isDev)), 'revokedUsers', uid, opts)
  }

  recordFamilyRevocation = async (familyId: string, isDev?: boolean): Promise<number> => {
    const targetIsDev = this.resolveDefaultIsDev(isDev)
    evictCachedFamilyTokens(familyId)
    await this.#tokens.revokeRefreshFamily(familyId, targetIsDev)
    return updateRevocationMapInFirestore(this.#corge.db.firestore(targetIsDev), 'revokedFamilies', familyId)
  }

  recordSessionRevocation = async (sid: string, isDev?: boolean): Promise<number> => {
    evictCachedSessionTokens(sid)
    return updateRevocationMapInFirestore(this.#corge.db.firestore(this.resolveDefaultIsDev(isDev)), 'revokedSessions', sid)
  }

  revokeUserSessions = async (uid: EntryId, isDev?: boolean, opts?: { throwOnAuthError?: boolean }): Promise<number> => {
    const targetIsDev = this.resolveDefaultIsDev(isDev)
    this.evictUserTokens(uid)
    const db = this.#corge.db.firestore(targetIsDev)
    const [revokedAt] = await Promise.all([
      this.recordRevocation(uid, targetIsDev, { throwOnError: opts?.throwOnAuthError }),
      deleteUserDpopBindings(db, uid),
      revokeUserRefreshFamiliesInFirestore(db, uid),
      this.getAuth().revokeRefreshTokens(uid).catch((err) => { if (opts?.throwOnAuthError) throw err })
    ])
    return revokedAt
  }

  clearUserRevocation = async (uid: EntryId, isDev?: boolean): Promise<void> =>
    clearUserRevocationInFirestore(this.#corge.db.firestore(this.resolveDefaultIsDev(isDev)), uid)

  syncRevocations = async (isDev?: boolean, force = false, failClosed = false): Promise<Record<string, number>> => {
    const targetIsDev = this.resolveDefaultIsDev(isDev)
    const state = revocationWatermarks[targetIsDev ? 1 : 0]
    if (!force && state.lastSyncedAt > 0 && Date.now() - state.lastSyncedAt < REVOCATION_SYNC_TTL_MS) return state.revokedUsers
    return this.#corge.internals.resilience.singleflight(
      `auth:revocations:${targetIsDev ? 'dev' : 'prod'}:${failClosed ? 'strict' : 'soft'}`,
      () => syncRevocationsFromFirestore(this.#corge.db.firestore(targetIsDev), targetIsDev, failClosed),
      { scope: 'global' }
    )
  }

  #assertNotRevoked = (state: RevocationWatermarkState, uid: EntryId, tokenTimeMs: number, familyId?: string, sid?: string): void => {
    const revokedAt = state.revokedUsers[uid]
    if ((typeof revokedAt === 'number' && tokenTimeMs > 0 && tokenTimeMs <= revokedAt) ||
        (familyId && typeof state.revokedFamilies[familyId] === 'number') ||
        (sid && typeof state.revokedSessions[sid] === 'number')) {
      this.#corge.errors.httpError(401, 'Session revoked', 'SESSION_REVOKED')
    }
  }

  #verifyFreshToken = async (
    token: string, isCookie: boolean, targetIsDev: boolean, state: RevocationWatermarkState
  ): Promise<VerifiedSessionToken> => {
    const corgeAt = this.#tokens.verifyAccessToken(token, targetIsDev)
    if (corgeAt) {
      const checkTimeMs = corgeAt.authTime ? corgeAt.authTime * 1000 : corgeAt.iatMs
      this.#assertNotRevoked(state, corgeAt.uid, checkTimeMs, corgeAt.familyId, corgeAt.sid)
      this.setTokenCache(token, corgeAt.uid, corgeAt.role, Math.min(corgeAt.expMs, Date.now() + CORGE_CONFIG.auth.tokenCacheTtlMs),
        true, corgeAt.emailVerified, checkTimeMs, undefined, corgeAt)
      return {
        uid: corgeAt.uid, role: corgeAt.role, emailVerified: corgeAt.emailVerified,
        dpopJkt: corgeAt.dpopJkt, dpopTransport: corgeAt.dpopTransport,
        ...(corgeAt.authTime !== undefined ? { authTime: corgeAt.authTime } : {}),
        ...(corgeAt.acr ? { acr: corgeAt.acr } : {}), ...(corgeAt.sid ? { sid: corgeAt.sid } : {}),
        ...(corgeAt.familyId ? { familyId: corgeAt.familyId } : {}),
        ...(corgeAt.authorizationDetails ? { authorizationDetails: corgeAt.authorizationDetails } : {})
      }
    }
    void this.getAuthWarm()
    const auth = this.getAuth()
    const readBinding = async () => {
      if (CORGE_CONFIG.auth.dpop.mode === 'off') return null
      try { return await getDpopBinding(this.#corge.db.firestore(targetIsDev), hashToken(token)) } catch {
        return this.#corge.errors.httpError(503, 'DPoP binding store unavailable', 'DPOP_STORE_UNAVAILABLE')
      }
    }
    const [d, binding] = await Promise.all([
      isCookie ? auth.verifySessionCookie(token, true) : auth.verifyIdToken(token, true).catch(() => auth.verifySessionCookie(token, true)),
      readBinding()
    ])
    const rawAuthTime = typeof d.auth_time === 'number' ? d.auth_time : undefined
    const authTimeMs = rawAuthTime !== undefined ? rawAuthTime * 1000 : typeof d.iat === 'number' ? d.iat * 1000 : 0
    this.#assertNotRevoked(state, d.uid, authTimeMs)
    const role = resolveTokenRole(d, d.uid)
    const emailVerified = Boolean(d.email_verified)
    const acr = resolveFirebaseAcr(d as unknown as Record<string, unknown>)
    const dpopJkt = binding?.jkt ?? null
    const dpopTransport = binding?.transport ?? null
    this.setTokenCache(token, d.uid, role, Math.min(d.exp * 1000, Date.now() + CORGE_CONFIG.auth.tokenCacheTtlMs),
      true, emailVerified, authTimeMs || undefined, undefined,
      { dpopJkt, dpopTransport, ...(rawAuthTime !== undefined ? { authTime: rawAuthTime } : {}), ...(acr ? { acr } : {}) })
    return { uid: d.uid, role, emailVerified, dpopJkt, dpopTransport, ...(rawAuthTime !== undefined ? { authTime: rawAuthTime } : {}), ...(acr ? { acr } : {}) }
  }

  verifyToken = async (token: string, isCookie: boolean, checkRevoked: boolean, isDev?: boolean): Promise<VerifiedSessionToken> => {
    const targetIsDev = this.resolveDefaultIsDev(isDev)
    const state = revocationWatermarks[targetIsDev ? 1 : 0]
    if (checkRevoked) {
      try { await this.syncRevocations(targetIsDev, true, true) } catch {
        return this.#corge.errors.httpError(503, 'Strict session revocation check unavailable', 'REVOCATION_CHECK_UNAVAILABLE')
      }
    } else if (state.lastSyncedAt === 0) await this.syncRevocations(targetIsDev, true, false)
    else if (Date.now() - state.lastSyncedAt >= REVOCATION_SYNC_TTL_MS) void this.syncRevocations(targetIsDev)

    const cacheKey = hashToken(token)
    let hit = tokenCache.get(cacheKey)
    if (hit && hit.exp > Date.now()) {
      const revokedAt = state.revokedUsers[hit.uid]
      const isRev = (typeof revokedAt === 'number' && revokedAt >= (hit.authTimeMs ?? hit.cachedAt)) ||
        Boolean(hit.familyId && typeof state.revokedFamilies[hit.familyId] === 'number') ||
        Boolean(hit.sid && typeof state.revokedSessions[hit.sid] === 'number')
      if (isRev) {
        tokenCache.delete(cacheKey)
        if (typeof revokedAt === 'number') this.evictUserTokens(hit.uid, revokedAt)
        hit = undefined
      }
    }
    if (hit && hit.exp > Date.now() && (!checkRevoked || hit.strictVerified)) {
      tokenCache.delete(cacheKey)
      tokenCache.set(cacheKey, hit)
      return {
        uid: hit.uid, role: hit.role, emailVerified: Boolean(hit.emailVerified),
        dpopJkt: hit.dpopJkt ?? null, dpopTransport: hit.dpopTransport ?? null,
        ...(hit.authTime !== undefined ? { authTime: hit.authTime } : {}), ...(hit.acr ? { acr: hit.acr } : {}),
        ...(hit.sid ? { sid: hit.sid } : {}), ...(hit.familyId ? { familyId: hit.familyId } : {}),
        ...(hit.authorizationDetails ? { authorizationDetails: hit.authorizationDetails } : {})
      }
    }
    return this.#corge.internals.resilience.singleflight(
      `auth:${isCookie ? 'c' : 'b'}:${checkRevoked ? '1' : '0'}:${cacheKey}`,
      () => this.#verifyFreshToken(token, isCookie, targetIsDev, state)
    )
  }

  getUserAuthMeta = (uid: EntryId, isDev?: boolean): Promise<UserAuthMetaRecord | undefined> =>
    getUserAuthMetaDoc(this.#corge.db.firestore(this.resolveDefaultIsDev(isDev)), uid)

  upsertUserAuthMeta = (uid: EntryId, patch: Partial<UserAuthMetaRecord>, isDev?: boolean): Promise<UserAuthMetaRecord> =>
    upsertUserAuthMetaDoc(this.#corge.db.firestore(this.resolveDefaultIsDev(isDev)), uid, patch)

  setSessionCookie = (c: Context<AppEnv>, sessionCookie: string, maxAgeSeconds?: number): void => {
    setCookie(c, CORGE_CONFIG.auth.sessionCookie, sessionCookie, {
      ...sessionCookieAttrs(this.#corge.env.isDev, c),
      maxAge: maxAgeSeconds ?? Math.floor(CORGE_CONFIG.auth.sessionExpiresInMs / 1000)
    })
  }

  mintCustomToken = async (
    uid = `anon_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    opts?: { role?: 'user' | 'admin'; exchangeToken?: boolean; dpopJkt?: string; tokenMode?: DpopTokenTransport }
  ): Promise<{
    uid: string; customToken: string; role?: 'user' | 'admin'; idToken?: string; token?: string
    accessToken?: string; refreshToken?: string; tokenType?: 'DPoP' | 'Bearer'; expiresIn?: number; expiresInSeconds?: number
  }> => {
    const auth = this.getAuth()
    const customToken = await auth.createCustomToken(uid, opts?.role ? { role: opts.role } : undefined)
    if (!opts?.exchangeToken) return { uid, customToken, ...(opts?.role ? { role: opts.role } : {}) }
    const webApiKey = this.#corge.env.WEB_API_KEY
    if (!webApiKey) return this.#corge.errors.httpError(500, 'WEB_API_KEY is required for server-side token exchange', 'CONFIG_ERROR')
    const { ok, status, data } = await fetchIdentityToolkit<{ idToken?: string }>(
      'accounts:signInWithCustomToken', webApiKey, { token: customToken, returnSecureToken: true }
    )
    if (!ok) return this.#corge.errors.httpError(502, `IdentityToolkit token exchange HTTP ${status}`, 'UPSTREAM_ERROR')
    if (!data.idToken) return this.#corge.errors.httpError(502, 'IdentityToolkit returned empty idToken', 'UPSTREAM_ERROR')
    const expiresInMs = CORGE_CONFIG.auth.sessionExpiresInMs
    const sessionToken = await auth.createSessionCookie(data.idToken, { expiresIn: expiresInMs })
    if (opts.dpopJkt) {
      const transport: DpopTokenTransport = opts.tokenMode ?? 'dpop'
      const db = this.#corge.db.firestore(this.#corge.env.isDev)
      const nowMs = Date.now()
      const [, , pair] = await Promise.all([
        saveDpopBinding(db, hashToken(sessionToken), { userId: uid, jkt: opts.dpopJkt, transport, expiresAtMs: nowMs + expiresInMs }),
        saveDpopBinding(db, hashToken(data.idToken), { userId: uid, jkt: opts.dpopJkt, transport, expiresAtMs: nowMs + 3_600_000 }),
        this.#tokens.issueTokenPair({ uid, role: opts.role ?? 'user', emailVerified: false, dpopJkt: opts.dpopJkt, transport, authTime: Math.floor(nowMs / 1000), acr: 'pwd', isDev: this.#corge.env.isDev })
      ])
      return { uid, role: opts.role ?? 'user', customToken, idToken: data.idToken, token: sessionToken, accessToken: pair.accessToken, refreshToken: pair.refreshToken, tokenType: 'DPoP', expiresIn: pair.expiresIn, expiresInSeconds: pair.expiresIn }
    }
    const ttlSec = Math.floor(expiresInMs / 1000)
    return { uid, role: opts.role ?? 'user', customToken, idToken: data.idToken, token: sessionToken, expiresIn: ttlSec, expiresInSeconds: ttlSec }
  }

  createSession = async (
    idToken: string,
    profile?: { email?: string; name?: string; avatarUrl?: string; emailVerified?: boolean },
    internalOpts?: SessionIssuanceOpts
  ): Promise<SessionIssuanceResult> => {
    const auth = this.getAuth()
    const targetIsDev = this.#corge.env.isDev
    const cacheTtl = CORGE_CONFIG.auth.tokenCacheTtlMs
    const sessionExpiresIn = CORGE_CONFIG.auth.sessionExpiresInMs
    const now = new Date()
    if (!internalOpts?.skipRevocationWatermark) {
      try { await this.syncRevocations(targetIsDev, true, true) } catch {
        return this.#corge.errors.httpError(503, 'Session revocation check unavailable', 'REVOCATION_CHECK_UNAVAILABLE')
      }
    }
    const decoded = await auth.verifyIdToken(idToken, true)
    const rawAuthTime = typeof decoded.auth_time === 'number' ? decoded.auth_time : Math.floor(now.getTime() / 1000)
    const authTimeMs = typeof decoded.auth_time === 'number' ? decoded.auth_time * 1000 : typeof decoded.iat === 'number' ? decoded.iat * 1000 : 0
    const revokedAt = revocationWatermarks[targetIsDev ? 1 : 0].revokedUsers[decoded.uid]
    if (!internalOpts?.skipRevocationWatermark && typeof revokedAt === 'number' && authTimeMs > 0 && authTimeMs <= revokedAt) {
      return this.#corge.errors.httpError(401, 'Session revoked', 'SESSION_REVOKED')
    }
    const role = resolveTokenRole(decoded, decoded.uid)
    const emailVerified = Boolean(decoded.email_verified || profile?.emailVerified)
    const acr = resolveFirebaseAcr(decoded as unknown as Record<string, unknown>, internalOpts?.acr) ?? 'pwd'
    const tokenMode: DpopTokenTransport = internalOpts?.tokenMode ?? 'cookie'
    const updates: { displayName?: string; photoURL?: string } = {}
    if (profile?.name && decoded.name !== profile.name) updates.displayName = profile.name
    if (profile?.avatarUrl && decoded.picture !== profile.avatarUrl) updates.photoURL = profile.avatarUrl
    const [meta, , sessionCookie] = await Promise.all([
      this.getUserAuthMeta(decoded.uid, targetIsDev),
      Object.keys(updates).length > 0 ? auth.updateUser(decoded.uid, updates).catch(() => {}) : Promise.resolve(),
      auth.createSessionCookie(idToken, { expiresIn: sessionExpiresIn })
    ])
    const db = this.#corge.db.firestore(targetIsDev)
    if (internalOpts?.dpopJkt) {
      await Promise.all([
        saveDpopBinding(db, hashToken(sessionCookie), { userId: decoded.uid, jkt: internalOpts.dpopJkt, transport: tokenMode, expiresAtMs: Date.now() + sessionExpiresIn }),
        saveDpopBinding(db, hashToken(idToken), { userId: decoded.uid, jkt: internalOpts.dpopJkt, transport: tokenMode, expiresAtMs: decoded.exp * 1000 })
      ])
    }
    const pair = await this.#tokens.issueTokenPair({
      uid: decoded.uid, role, emailVerified, dpopJkt: internalOpts?.dpopJkt ?? null, transport: tokenMode,
      authTime: rawAuthTime, acr, authorizationDetails: internalOpts?.authorizationDetails, isDev: targetIsDev
    }).catch(() => null)
    const dpopExtra = { dpopJkt: internalOpts?.dpopJkt ?? null, dpopTransport: internalOpts?.dpopJkt ? tokenMode : null, authTime: rawAuthTime, acr }
    this.setTokenCache(idToken, decoded.uid, role, Math.min(decoded.exp * 1000, Date.now() + cacheTtl), true, emailVerified, authTimeMs || undefined, undefined, dpopExtra)
    this.setTokenCache(sessionCookie, decoded.uid, role, Date.now() + cacheTtl, true, emailVerified, authTimeMs || undefined, undefined, dpopExtra)
    if (pair) {
      this.setTokenCache(pair.accessToken, decoded.uid, role, Date.now() + Math.min(cacheTtl, pair.expiresIn * 1000), true, emailVerified, rawAuthTime * 1000, undefined, { dpopJkt: internalOpts?.dpopJkt ?? null, dpopTransport: tokenMode, authTime: rawAuthTime, acr, sid: pair.sid, familyId: pair.familyId })
    }
    const user = buildSessionAuthUser(decoded, role, emailVerified, now, profile, meta)
    return {
      user, sessionCookie,
      ...(pair ? { accessToken: pair.accessToken, refreshToken: pair.refreshToken, expiresInSeconds: pair.expiresIn } : {}),
      ...(internalOpts?.dpopJkt ? { dpopJkt: internalOpts.dpopJkt } : {}), tokenMode
    }
  }

  mintSessionForUid = async (
    uid: EntryId,
    profile?: { email?: string; name?: string; avatarUrl?: string; emailVerified?: boolean },
    issuanceOpts?: SessionIssuanceOpts
  ): Promise<SessionIssuanceResult> => {
    const targetIsDev = this.#corge.env.isDev
    const watermarks = await this.syncRevocations(targetIsDev, true, false)
    const revokedAt = watermarks[uid]
    if (typeof revokedAt === 'number' && Math.floor(revokedAt / 1000) >= Math.floor(Date.now() / 1000)) {
      const waitMs = (Math.floor(revokedAt / 1000) + 1) * 1000 - Date.now() + 50
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs))
    }
    const exchangeAndCreate = async () => {
      const customToken = await this.getAuth().createCustomToken(uid)
      const { ok, data } = await fetchIdentityToolkit<{ idToken?: string; error?: { message?: string } }>(
        'accounts:signInWithCustomToken', this.#corge.env.WEB_API_KEY, { token: customToken, returnSecureToken: true }
      )
      if (!ok || !data.idToken) return this.#corge.errors.httpError(401, data.error?.message ?? 'CUSTOM_TOKEN_EXCHANGE_FAILED', data.error?.message ?? 'CUSTOM_TOKEN_EXCHANGE_FAILED')
      return this.createSession(data.idToken, profile, issuanceOpts)
    }
    try { return await exchangeAndCreate() } catch (err) {
      if (!this.#corge.errors.isCorgeHttpException(err) || err.code !== 'SESSION_REVOKED') throw err
      await new Promise((r) => setTimeout(r, 1_050))
      return exchangeAndCreate()
    }
  }

  refreshSession = async (rawRefreshToken: string, dpopJkt?: string, isDev?: boolean): Promise<RefreshTokenResult> => {
    const targetIsDev = this.resolveDefaultIsDev(isDev)
    return this.#tokens.rotateRefreshToken({
      rawRefreshToken, dpopJkt, isDev: targetIsDev,
      verifyUserActive: async (uid) => {
        try {
          const u = await this.getAuth().getUser(uid)
          if (u.disabled) return { active: false, role: 'user', emailVerified: false }
          return { active: true, role: resolveTokenRole((u.customClaims ?? {}) as { role?: unknown }, u.uid), emailVerified: Boolean(u.emailVerified) }
        } catch (err) {
          if ((err as { code?: unknown } | undefined)?.code === 'auth/user-not-found') return { active: false, role: 'user', emailVerified: false }
          throw err
        }
      },
      onRevokeFamily: async (familyId) => { await this.recordFamilyRevocation(familyId, targetIsDev) }
    })
  }

  revokeSession = async (tokenOrCookie: string, isCookie = true, rawRefreshToken?: string): Promise<void> => {
    const targetIsDev = this.#corge.env.isDev
    const db = this.#corge.db.firestore(targetIsDev)
    const cacheKey = hashToken(tokenOrCookie)
    const cached = tokenCache.get(cacheKey)
    tokenCache.delete(cacheKey)
    await deleteDpopBinding(db, cacheKey)
    if (rawRefreshToken) {
      const fam = await this.#tokens.resolveFamilyByRefreshToken(rawRefreshToken, targetIsDev).catch(() => null)
      if (fam) await this.recordFamilyRevocation(fam.familyId, targetIsDev)
    }
    const corgeAt = (() => { try { return this.#tokens.verifyAccessToken(tokenOrCookie, targetIsDev) } catch { return null } })()
    if (corgeAt?.familyId) await this.recordFamilyRevocation(corgeAt.familyId, targetIsDev)
    if (corgeAt?.sid) await this.recordSessionRevocation(corgeAt.sid, targetIsDev)
    const auth = this.getAuth()
    const uid =
      cached?.uid ??
      corgeAt?.uid ??
      (isCookie
        ? (await auth.verifySessionCookie(tokenOrCookie)).sub
        : (await auth.verifyIdToken(tokenOrCookie).catch(() => auth.verifySessionCookie(tokenOrCookie))).sub)
    await this.revokeUserSessions(uid, targetIsDev)
  }
}
