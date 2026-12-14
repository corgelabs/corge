import { createHmac, hkdfSync, randomBytes } from 'node:crypto'
import type { Context } from 'hono'
import { CORGE_CONFIG, type AppEnv, type AuthorizationDetail, type DpopSigningAlg } from '../config'
import type { Corge } from '../index'
import { constantTimeEqual, readRequestHeader } from '../utils'
import {
  buildWwwAuthenticateDpop,
  computeJwkThumbprint,
  createDpopProof,
  normalizeHtu,
  resolveTrustedRequestHtu,
  validatePublicDpopJwk,
  verifyAsymmetricJwsSignature
} from './dpop-crypto'
import { claimDpopJti } from './dpop-store'
import type {
  DpopNonceIssueResult,
  OidcTestJwk,
  VerifiedDpopJwt,
  VerifiedDpopProof,
  VerifyDpopJwtOptions,
  VerifyDpopProofOptions
} from './schema'
import { hashTokenBase64Url, parseAuthorizationHeader, parseJwtParts } from './utils'

export { buildWwwAuthenticateDpop, computeJwkThumbprint, createDpopProof, normalizeHtu, resolveTrustedRequestHtu }

const MAX_DPOP_HEADER_BYTES = 8_192
const MAX_JTI_LENGTH = 256
const EXTERNAL_JWKS_TTL_MS = 60 * 60 * 1000

const jtiMemoryCache = new Map<string, number>()
const externalJwksCache = new Map<string, { keys: OidcTestJwk[]; fetchedAt: number }>()
let ephemeralDevNonceSecret: Buffer | null = null

const readSingleDpopHeader = (c: Context<AppEnv>): { value?: string; duplicate: boolean } => {
  const raw = readRequestHeader(c, 'dpop')
  if (raw === undefined) return { duplicate: false }
  const trimmed = raw.trim()
  if (!trimmed) return { duplicate: false }
  if (trimmed.includes(',')) return { duplicate: true }
  return { value: trimmed, duplicate: false }
}

const rememberJtiInMemory = (cacheKey: string, expMs: number, maxSize: number): boolean => {
  const now = Date.now()
  const existing = jtiMemoryCache.get(cacheKey)
  if (existing !== undefined && existing > now) return false
  if (jtiMemoryCache.size >= maxSize) {
    for (const [k, exp] of jtiMemoryCache) {
      if (exp <= now) jtiMemoryCache.delete(k)
      if (jtiMemoryCache.size < maxSize) break
    }
    if (jtiMemoryCache.size >= maxSize) {
      const oldest = jtiMemoryCache.keys().next().value
      if (oldest) jtiMemoryCache.delete(oldest)
    }
  }
  jtiMemoryCache.set(cacheKey, expMs)
  return true
}

export class AuthDpopEngine {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  clearCaches = (): void => {
    jtiMemoryCache.clear()
    externalJwksCache.clear()
  }

  #resolveNonceKey = (isDev: boolean): Buffer => {
    const explicit = this.#corge.env.DPOP_NONCE_SECRET?.trim()
    if (explicit) {
      return Buffer.from(
        hkdfSync('sha256', explicit, 'corge:dpop:nonce:explicit:v1', `${CORGE_CONFIG.gcpProject}:${isDev ? 'dev' : 'prod'}`, 32)
      )
    }
    if (isDev) {
      if (!ephemeralDevNonceSecret) ephemeralDevNonceSecret = randomBytes(32)
      return ephemeralDevNonceSecret
    }
    return this.#corge.errors.httpError(
      503,
      'DPoP nonce secret is not configured (set DPOP_NONCE_SECRET)',
      'DPOP_CONFIG_ERROR'
    )
  }

  #computeNonceForBucket = (origin: string, bucket: number, isDev: boolean): string => {
    const key = this.#resolveNonceKey(isDev)
    const bucketHex = bucket.toString(16)
    const mac = createHmac('sha256', key)
      .update(`${isDev ? 'dev' : 'prod'}|${origin}|${bucketHex}`, 'utf8')
      .digest('base64url')
    return `v1.${bucketHex}.${mac}`
  }

  issueNonce = (origin = '', isDev = Boolean(this.#corge.env.isDev), nowMs = Date.now()): DpopNonceIssueResult => {
    const windowSec = Math.max(15, CORGE_CONFIG.auth.dpop.nonceWindowSeconds)
    const bucket = Math.floor(nowMs / 1000 / windowSec)
    const normalizedOrigin = origin ? new URL(origin).origin : ''
    return {
      nonce: this.#computeNonceForBucket(normalizedOrigin, bucket, isDev),
      algs: [...CORGE_CONFIG.auth.dpop.allowedAlgs],
      expiresInSeconds: windowSec * 2
    }
  }

  verifyNonce = (nonce: string, origin = '', isDev = Boolean(this.#corge.env.isDev), nowMs = Date.now()): boolean => {
    const parts = nonce.split('.')
    if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return false
    const bucket = Number.parseInt(parts[1], 16)
    if (!Number.isSafeInteger(bucket) || bucket < 0) return false
    const windowSec = Math.max(15, CORGE_CONFIG.auth.dpop.nonceWindowSeconds)
    const currentBucket = Math.floor(nowMs / 1000 / windowSec)
    if (bucket !== currentBucket && bucket !== currentBucket - 1) return false
    const normalizedOrigin = origin ? new URL(origin).origin : ''
    return constantTimeEqual(nonce, this.#computeNonceForBucket(normalizedOrigin, bucket, isDev))
  }

  dpopChallengeError = (opts: {
    error: 'invalid_dpop_proof' | 'use_dpop_nonce' | 'invalid_token'
    description: string
    code: string
    isTokenEndpoint?: boolean
    origin?: string
    isDev?: boolean
    includeNonce?: boolean
  }): never => {
    const algs = CORGE_CONFIG.auth.dpop.allowedAlgs
    const nonce = opts.includeNonce !== false ? this.issueNonce(opts.origin, opts.isDev).nonce : undefined
    const headers: Record<string, string> = {
      'Cache-Control': 'no-store',
      ...(nonce ? { 'DPoP-Nonce': nonce } : {})
    }
    if (opts.isTokenEndpoint) {
      return this.#corge.errors.httpError(400, opts.description, opts.code, {
        headers,
        extra: { oauthError: opts.error, error_description: opts.description }
      })
    }
    headers['WWW-Authenticate'] = buildWwwAuthenticateDpop({
      error: opts.error,
      errorDescription: opts.description,
      algs
    })
    return this.#corge.errors.httpError(401, opts.description, opts.code, { headers })
  }

  #parseAndVerifySignature = (
    proof: string,
    fail: (err: 'invalid_dpop_proof', desc: string, code: string) => never
  ): { alg: DpopSigningAlg; jwk: OidcTestJwk; jkt: string; payload: Record<string, unknown> } => {
    if (!proof || Buffer.byteLength(proof, 'utf8') > MAX_DPOP_HEADER_BYTES) {
      fail('invalid_dpop_proof', 'Malformed or oversized DPoP proof header', 'INVALID_DPOP_PROOF')
    }
    const parsed = parseJwtParts(proof)
    if (!parsed) fail('invalid_dpop_proof', 'Malformed DPoP proof JWT', 'INVALID_DPOP_PROOF')
    const { header, payload, headerB64, payloadB64, sigB64 } = parsed!
    if (header.typ !== 'dpop+jwt') fail('invalid_dpop_proof', 'DPoP proof typ header must be dpop+jwt', 'INVALID_DPOP_PROOF')
    const alg = header.alg as DpopSigningAlg
    if (typeof alg !== 'string' || !CORGE_CONFIG.auth.dpop.allowedAlgs.includes(alg)) {
      fail('invalid_dpop_proof', `Unsupported DPoP signing algorithm: ${String(alg ?? '')}`, 'INVALID_DPOP_PROOF')
    }
    try {
      const jwk = validatePublicDpopJwk(header.jwk, alg)
      const jkt = computeJwkThumbprint(jwk)
      if (!verifyAsymmetricJwsSignature(alg, Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), sigB64, jwk)) {
        fail('invalid_dpop_proof', 'Invalid DPoP proof signature', 'INVALID_DPOP_PROOF')
      }
      return { alg, jwk, jkt, payload }
    } catch (err) {
      if (this.#corge.errors.isCorgeHttpException(err)) throw err
      return fail('invalid_dpop_proof', err instanceof Error ? err.message : 'Invalid DPoP key or signature', 'INVALID_DPOP_PROOF')
    }
  }

  #validateClaims = (
    payload: Record<string, unknown>,
    jkt: string,
    expectedHtu: string,
    origin: string,
    isDev: boolean,
    nowMs: number,
    opts: VerifyDpopProofOptions,
    fail: (error: 'invalid_dpop_proof' | 'use_dpop_nonce', description: string, code: string) => never
  ): { jti: string; iat: number; ath?: string; nonce?: string; replayTtlMs: number } => {
    const jti = typeof payload.jti === 'string' ? payload.jti.trim() : ''
    if (!jti || jti.length > MAX_JTI_LENGTH) fail('invalid_dpop_proof', 'Missing or invalid DPoP jti claim', 'INVALID_DPOP_PROOF')
    if (payload.htm !== opts.method.toUpperCase()) fail('invalid_dpop_proof', 'DPoP htm claim does not match HTTP method', 'INVALID_DPOP_PROOF')
    const rawHtu = typeof payload.htu === 'string' ? payload.htu : ''
    if (!rawHtu || rawHtu.includes('?') || rawHtu.includes('#')) {
      fail('invalid_dpop_proof', 'DPoP htu claim must not contain query or fragment components', 'INVALID_DPOP_PROOF')
    }
    let proofHtu = ''
    try {
      proofHtu = normalizeHtu(rawHtu)
    } catch {}
    if (!proofHtu || proofHtu !== expectedHtu) fail('invalid_dpop_proof', 'DPoP htu claim does not match request URI', 'INVALID_DPOP_PROOF')
    const iat = typeof payload.iat === 'number' && Number.isFinite(payload.iat) ? payload.iat : NaN
    const nowSec = Math.floor(nowMs / 1000)
    const maxAge = Math.max(5, CORGE_CONFIG.auth.dpop.maxProofAgeSeconds)
    const skew = Math.max(0, CORGE_CONFIG.auth.dpop.clockSkewSeconds)
    if (!Number.isFinite(iat) || nowSec - iat > maxAge + skew || iat - nowSec > skew) {
      fail('invalid_dpop_proof', 'DPoP iat claim is expired or outside clock skew', 'INVALID_DPOP_PROOF')
    }
    if (opts.expectedJkt && !constantTimeEqual(jkt, opts.expectedJkt)) {
      fail('invalid_dpop_proof', 'DPoP key thumbprint does not match bound credential', 'DPOP_KEY_MISMATCH')
    }
    const ath = typeof payload.ath === 'string' ? payload.ath : undefined
    if (opts.isTokenEndpoint && ath !== undefined) fail('invalid_dpop_proof', 'DPoP ath claim forbidden on token issuance', 'INVALID_DPOP_PROOF')
    if (opts.accessToken) {
      if (!ath || !constantTimeEqual(ath, hashTokenBase64Url(opts.accessToken))) {
        fail('invalid_dpop_proof', 'DPoP ath claim missing or mismatched with access token', 'INVALID_DPOP_PROOF')
      }
    } else if (opts.cookieToken && ath !== undefined && !constantTimeEqual(ath, hashTokenBase64Url(opts.cookieToken))) {
      fail('invalid_dpop_proof', 'DPoP ath claim mismatched with session cookie', 'INVALID_DPOP_PROOF')
    }
    const nonce = typeof payload.nonce === 'string' ? payload.nonce : undefined
    if ((opts.requireNonce && (!nonce || !this.verifyNonce(nonce, origin, isDev, nowMs))) || (nonce && !this.verifyNonce(nonce, origin, isDev, nowMs))) {
      fail('use_dpop_nonce', 'Server requires a fresh DPoP-Nonce', 'USE_DPOP_NONCE')
    }
    return { jti, iat, ...(ath ? { ath } : {}), ...(nonce ? { nonce } : {}), replayTtlMs: (maxAge + skew) * 1000 }
  }

  verifyDpopProof = async (opts: VerifyDpopProofOptions): Promise<VerifiedDpopProof> => {
    const isDev = opts.isDev ?? Boolean(this.#corge.env.isDev)
    const nowMs = opts.nowMs ?? Date.now()
    const expectedHtu = normalizeHtu(opts.url)
    const origin = opts.origin ?? new URL(expectedHtu).origin
    const fail = (error: 'invalid_dpop_proof' | 'use_dpop_nonce', description: string, code: string): never =>
      this.dpopChallengeError({ error, description, code, isTokenEndpoint: opts.isTokenEndpoint, origin, isDev })

    const { alg, jwk, jkt, payload } = this.#parseAndVerifySignature(opts.proof, fail)
    const { jti, iat, ath, nonce, replayTtlMs } = this.#validateClaims(payload, jkt, expectedHtu, origin, isDev, nowMs, opts, fail)
    if (!rememberJtiInMemory(`${isDev ? '1' : '0'}:${jkt}:${jti}`, nowMs + replayTtlMs, CORGE_CONFIG.auth.dpop.jtiCacheMaxSize)) {
      fail('invalid_dpop_proof', 'DPoP proof jti has already been used', 'DPOP_REPLAY')
    }
    const storeMode = CORGE_CONFIG.auth.dpop.jtiReplayStore
    if (storeMode === 'all' || (storeMode === 'strict-only' && opts.strictReplay)) {
      let claimed: 'claimed' | 'replayed'
      try {
        claimed = await claimDpopJti(this.#corge.db.firestore(isDev), jkt, jti, replayTtlMs)
      } catch {
        return this.#corge.errors.httpError(503, 'DPoP replay store unavailable', 'DPOP_STORE_UNAVAILABLE')
      }
      if (claimed === 'replayed') fail('invalid_dpop_proof', 'DPoP proof jti replay detected', 'DPOP_REPLAY')
    }
    return { jkt, jti, htm: opts.method.toUpperCase(), htu: expectedHtu, iat, alg, jwk, ...(ath ? { ath } : {}), ...(nonce ? { nonce } : {}) }
  }

  verifyRequestProof = async (
    c: Context<AppEnv>,
    opts: { accessToken?: string; cookieToken?: string; expectedJkt?: string; isTokenEndpoint?: boolean; isStrictRoute?: boolean; isDev?: boolean }
  ): Promise<VerifiedDpopProof> => {
    const isDev = opts.isDev ?? Boolean(c.env?.isDev ?? this.#corge.env.isDev)
    const { htu, origin } = resolveTrustedRequestHtu(c)
    const { value: proof, duplicate } = readSingleDpopHeader(c)
    if (duplicate || !proof) {
      return this.dpopChallengeError({
        error: 'invalid_dpop_proof',
        description: duplicate ? 'Multiple DPoP headers are forbidden by RFC 9449' : 'Missing required DPoP proof header',
        code: duplicate ? 'INVALID_DPOP_PROOF' : 'DPOP_REQUIRED',
        isTokenEndpoint: opts.isTokenEndpoint,
        origin,
        isDev
      })
    }
    const noncePolicy = CORGE_CONFIG.auth.dpop.noncePolicy
    const requireNonce =
      noncePolicy === 'required' || (noncePolicy === 'issuance-and-strict' && Boolean(opts.isTokenEndpoint || opts.isStrictRoute))
    const verified = await this.verifyDpopProof({
      proof,
      method: c.req.method,
      url: htu,
      accessToken: opts.accessToken,
      cookieToken: opts.cookieToken,
      expectedJkt: opts.expectedJkt,
      requireNonce,
      strictReplay: Boolean(opts.isTokenEndpoint || opts.isStrictRoute),
      isTokenEndpoint: opts.isTokenEndpoint,
      origin,
      isDev
    })
    if (noncePolicy !== 'off') c.header('DPoP-Nonce', this.issueNonce(origin, isDev).nonce)
    return verified
  }

  #fetchExternalJwks = async (jwksUrl: string, force = false): Promise<OidcTestJwk[]> => {
    const cached = externalJwksCache.get(jwksUrl)
    if (!force && cached && Date.now() - cached.fetchedAt < EXTERNAL_JWKS_TTL_MS) return cached.keys
    return this.#corge.internals.resilience.singleflight(
      `auth:ext-jwks:${jwksUrl}`,
      async () => {
        const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(10_000) })
        if (!res.ok) throw new Error(`Failed to fetch JWKS (${res.status})`)
        const data = (await res.json()) as { keys?: OidcTestJwk[] }
        const keys = Array.isArray(data.keys) ? data.keys : []
        if (keys.length === 0) throw new Error('Empty JWKS response')
        externalJwksCache.set(jwksUrl, { keys, fetchedAt: Date.now() })
        return keys
      },
      { scope: 'global' }
    )
  }

  #verifyExternalJwtParts = async (
    token: string,
    opts: VerifyDpopJwtOptions
  ): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown>; boundJkt: string; sub: string }> => {
    const jwtParts = parseJwtParts(token)
    if (!jwtParts) return this.#corge.errors.httpError(401, 'Malformed DPoP JWT access token', 'INVALID_TOKEN')
    const alg = jwtParts.header.alg as DpopSigningAlg
    const allowedAlgs = opts.allowedJwtAlgs ?? ['RS256', 'ES256', 'ES384', 'PS256', 'EdDSA']
    if (typeof alg !== 'string' || !allowedAlgs.includes(alg as typeof allowedAlgs[number])) {
      return this.#corge.errors.httpError(401, 'Unsupported JWT signature algorithm', 'INVALID_TOKEN')
    }
    const keys = opts.publicKeys?.length ? [...opts.publicKeys] : opts.jwksUrl ? await this.#fetchExternalJwks(opts.jwksUrl) : []
    const kid = typeof jwtParts.header.kid === 'string' ? jwtParts.header.kid : undefined
    let key = kid ? keys.find((k) => k.kid === kid) : keys[0]
    if (!key && kid && opts.jwksUrl) key = (await this.#fetchExternalJwks(opts.jwksUrl, true)).find((k) => k.kid === kid)
    if (!key || !verifyAsymmetricJwsSignature(alg, Buffer.from(`${jwtParts.headerB64}.${jwtParts.payloadB64}`, 'utf8'), jwtParts.sigB64, key)) {
      return this.#corge.errors.httpError(401, 'Invalid JWT signature', 'INVALID_TOKEN')
    }
    const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000)
    const skew = CORGE_CONFIG.auth.dpop.clockSkewSeconds
    const exp = typeof jwtParts.payload.exp === 'number' ? jwtParts.payload.exp : 0
    if (exp <= nowSec - skew) return this.#corge.errors.httpError(401, 'Access token expired', 'TOKEN_EXPIRED')
    if (typeof jwtParts.payload.nbf === 'number' && jwtParts.payload.nbf > nowSec + skew) {
      return this.#corge.errors.httpError(401, 'Access token not yet valid', 'INVALID_TOKEN')
    }
    const allowedIss = Array.isArray(opts.issuer) ? opts.issuer : [opts.issuer]
    if (!allowedIss.includes(String(jwtParts.payload.iss ?? ''))) {
      return this.#corge.errors.httpError(401, 'Invalid token issuer', 'INVALID_ISSUER')
    }
    const allowedAud = Array.isArray(opts.audience) ? opts.audience : [opts.audience]
    const rawAud = jwtParts.payload.aud
    const audList = Array.isArray(rawAud) ? rawAud.map(String) : [String(rawAud ?? '')]
    if (!audList.some((a) => allowedAud.includes(a))) {
      return this.#corge.errors.httpError(401, 'Invalid token audience', 'INVALID_AUDIENCE')
    }
    const cnf = jwtParts.payload.cnf as { jkt?: unknown } | undefined
    const boundJkt = typeof cnf?.jkt === 'string' && cnf.jkt ? cnf.jkt : ''
    if (!boundJkt) return this.#corge.errors.httpError(401, 'JWT missing RFC 9449 cnf.jkt claim', 'INVALID_TOKEN')
    const sub = String(jwtParts.payload.sub ?? '').trim()
    if (!sub) return this.#corge.errors.httpError(401, 'JWT missing sub claim', 'INVALID_TOKEN')
    return { header: jwtParts.header, payload: jwtParts.payload, boundJkt, sub }
  }

  verifyDpopJwt = async (opts: VerifyDpopJwtOptions): Promise<VerifiedDpopJwt> => {
    const parsedAuth = parseAuthorizationHeader(opts.authorizationHeader)
    if (!parsedAuth || 'malformed' in parsedAuth || parsedAuth.scheme !== 'dpop') {
      return this.dpopChallengeError({ error: 'invalid_token', description: 'Authorization header must use DPoP scheme', code: 'INVALID_TOKEN', isDev: opts.isDev })
    }
    if (!opts.dpopHeader?.trim()) {
      return this.dpopChallengeError({ error: 'invalid_dpop_proof', description: 'Missing DPoP proof header', code: 'DPOP_REQUIRED', isDev: opts.isDev })
    }
    const { header, payload, boundJkt, sub } = await this.#verifyExternalJwtParts(parsedAuth.token, opts)
    const proof = await this.verifyDpopProof({
      proof: opts.dpopHeader.trim(),
      method: opts.method,
      url: opts.url,
      accessToken: parsedAuth.token,
      expectedJkt: boundJkt,
      requireNonce: opts.requireNonce,
      strictReplay: opts.strictReplay,
      isDev: opts.isDev,
      nowMs: opts.nowMs
    })
    return {
      payload,
      header,
      proof,
      jkt: boundJkt,
      sub,
      ...(typeof payload.auth_time === 'number' ? { authTime: payload.auth_time } : {}),
      ...(typeof payload.acr === 'string' ? { acr: payload.acr } : {}),
      ...(Array.isArray(payload.authorization_details) ? { authorizationDetails: payload.authorization_details as AuthorizationDetail[] } : {})
    }
  }
}
