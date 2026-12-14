import { randomBytes, randomUUID, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import { Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore'
import { setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import {
  CORGE_CONFIG,
  type AppEnv,
  type AuthorizationDetail,
  type DbRole,
  type DpopTokenTransport
} from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { constantTimeEqual } from '../utils'
import {
  decryptGracePayload,
  encryptGracePayload,
  keyBundleFromEd25519Seed,
  parseExplicitEd25519Key,
  type SigningKeyBundle
} from './dpop-crypto'
import { REFRESH_FAMILIES_COLLECTION, REFRESH_TOKENS_COLLECTION } from './dpop-store'
import type { OidcTestJwk, RefreshTokenResult, VerifiedSessionToken } from './schema'
import { hashToken, parseJwtParts, refreshCookieAttrs } from './utils'

let ephemeralDevSigningSeed: Buffer | null = null

type RotationTxOutcome =
  | { kind: 'ok'; result: RefreshTokenResult }
  | { kind: 'invalid'; message: string; code: string }
  | { kind: 'reuse'; familyId: string; userId: EntryId }

export class AuthTokenEngine {
  readonly #corge: Corge
  readonly #keyCache = new Map<string, SigningKeyBundle>()

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #resolveIssuer = (isDev: boolean): string => `corge:${CORGE_CONFIG.gcpProject || 'local'}:${isDev ? 'dev' : 'prod'}`
  #resolveAudience = (): string => CORGE_CONFIG.appName || CORGE_CONFIG.gcpProject || 'corge-api'

  #resolveSigningBundle = (isDev: boolean): SigningKeyBundle => {
    const explicit = this.#corge.env.AUTH_SIGNING_KEY?.trim()
    const keyTag = explicit ? hashToken(explicit).slice(0, 12) : 'dev-ephem'
    const cacheTag = `${isDev ? '1' : '0'}:${CORGE_CONFIG.gcpProject}:${keyTag}`
    const cached = this.#keyCache.get(cacheTag)
    if (cached) return cached
    let bundle: SigningKeyBundle
    if (explicit) {
      bundle = parseExplicitEd25519Key(explicit, isDev)
    } else if (isDev) {
      if (!ephemeralDevSigningSeed) ephemeralDevSigningSeed = randomBytes(32)
      bundle = keyBundleFromEd25519Seed(ephemeralDevSigningSeed)
    } else {
      return this.#corge.errors.httpError(
        503,
        'Auth signing key is not configured (set AUTH_SIGNING_KEY)',
        'AUTH_CONFIG_ERROR'
      )
    }
    this.#keyCache.set(cacheTag, bundle)
    return bundle
  }

  getPublicJwks = (isDev = Boolean(this.#corge.env.isDev)): { keys: OidcTestJwk[] } => ({
    keys: [this.#resolveSigningBundle(isDev).publicJwk]
  })

  signAccessToken = (opts: {
    uid: EntryId
    role: DbRole
    emailVerified: boolean
    dpopJkt?: string | null
    transport?: DpopTokenTransport
    authTime?: number
    acr?: string
    sid: string
    familyId: string
    authorizationDetails?: readonly AuthorizationDetail[]
    ttlMs?: number
    isDev?: boolean
  }): { accessToken: string; expiresInSeconds: number; expMs: number } => {
    const isDev = opts.isDev ?? Boolean(this.#corge.env.isDev)
    const bundle = this.#resolveSigningBundle(isDev)
    const nowSec = Math.floor(Date.now() / 1000)
    const ttlSec = Math.floor(Math.max(60_000, opts.ttlMs ?? CORGE_CONFIG.auth.accessTokenTtlMs) / 1000)
    const expSec = nowSec + ttlSec
    const headerB64 = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt', kid: bundle.kid }), 'utf8').toString('base64url')
    const payload: Record<string, unknown> = {
      iss: this.#resolveIssuer(isDev),
      sub: opts.uid,
      aud: this.#resolveAudience(),
      role: opts.role,
      email_verified: opts.emailVerified,
      iat: nowSec,
      nbf: nowSec,
      exp: expSec,
      jti: randomUUID(),
      sid: opts.sid,
      fam: opts.familyId,
      transport: opts.transport ?? 'cookie',
      ...(typeof opts.authTime === 'number' ? { auth_time: Math.floor(opts.authTime) } : {}),
      ...(opts.acr ? { acr: opts.acr } : {}),
      ...(opts.dpopJkt ? { cnf: { jkt: opts.dpopJkt } } : {}),
      ...(opts.authorizationDetails?.length ? { authorization_details: opts.authorizationDetails } : {})
    }
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const sig = cryptoSign(null, Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), bundle.privateKey).toString('base64url')
    return { accessToken: `${headerB64}.${payloadB64}.${sig}`, expiresInSeconds: ttlSec, expMs: expSec * 1000 }
  }

  verifyAccessToken = (
    token: string,
    isDev = Boolean(this.#corge.env.isDev)
  ): (VerifiedSessionToken & { expMs: number; iatMs: number }) | null => {
    const parsed = parseJwtParts(token)
    if (!parsed || parsed.header.typ !== 'at+jwt') return null
    if (parsed.header.alg !== 'EdDSA') return this.#corge.errors.httpError(401, 'Unsupported access token algorithm', 'INVALID_TOKEN')
    const bundle = this.#resolveSigningBundle(isDev)
    const sig = Buffer.from(parsed.sigB64, 'base64url')
    if (sig.byteLength !== 64 || !cryptoVerify(null, Buffer.from(`${parsed.headerB64}.${parsed.payloadB64}`, 'utf8'), bundle.publicKey, sig)) {
      return this.#corge.errors.httpError(401, 'Invalid access token signature', 'INVALID_TOKEN')
    }
    const p = parsed.payload
    const nowSec = Math.floor(Date.now() / 1000)
    const skew = Math.min(30, CORGE_CONFIG.auth.dpop.clockSkewSeconds)
    const exp = typeof p.exp === 'number' ? p.exp : 0
    if (exp <= nowSec) return this.#corge.errors.httpError(401, 'Access token expired', 'TOKEN_EXPIRED')
    if (typeof p.nbf === 'number' && p.nbf > nowSec + skew) return this.#corge.errors.httpError(401, 'Access token not yet valid', 'INVALID_TOKEN')
    if (p.iss !== this.#resolveIssuer(isDev) || p.aud !== this.#resolveAudience()) {
      return this.#corge.errors.httpError(401, 'Access token issuer or audience mismatch', 'INVALID_TOKEN')
    }
    const uid = typeof p.sub === 'string' && p.sub.trim() ? p.sub.trim() : ''
    if (!uid) return this.#corge.errors.httpError(401, 'Access token missing sub', 'INVALID_TOKEN')
    const role: DbRole = p.role === 'admin' || uid === CORGE_CONFIG.auth.adminUserId ? 'admin' : 'user'
    const cnf = p.cnf as { jkt?: unknown } | undefined
    const dpopJkt = typeof cnf?.jkt === 'string' && cnf.jkt ? cnf.jkt : null
    const dpopTransport: DpopTokenTransport | null =
      p.transport === 'dpop' || p.transport === 'both' || p.transport === 'cookie' ? p.transport : null
    return {
      uid,
      role,
      emailVerified: Boolean(p.email_verified),
      dpopJkt,
      dpopTransport,
      ...(typeof p.auth_time === 'number' ? { authTime: p.auth_time } : {}),
      ...(typeof p.acr === 'string' ? { acr: p.acr } : {}),
      ...(typeof p.sid === 'string' ? { sid: p.sid } : {}),
      ...(typeof p.fam === 'string' ? { familyId: p.fam } : {}),
      ...(Array.isArray(p.authorization_details) ? { authorizationDetails: p.authorization_details as AuthorizationDetail[] } : {}),
      expMs: exp * 1000,
      iatMs: (typeof p.iat === 'number' ? p.iat : nowSec) * 1000
    }
  }

  setRefreshCookie = (c: Context<AppEnv>, refreshToken: string): void => {
    setCookie(c, CORGE_CONFIG.auth.refreshCookie, refreshToken, {
      ...refreshCookieAttrs(this.#corge.env.isDev, c),
      maxAge: Math.floor(CORGE_CONFIG.auth.refreshTokenTtlMs / 1000)
    })
  }

  issueTokenPair = async (opts: {
    uid: EntryId
    role: DbRole
    emailVerified: boolean
    dpopJkt?: string | null
    transport: DpopTokenTransport
    authTime: number
    acr: string
    authorizationDetails?: readonly AuthorizationDetail[]
    isDev?: boolean
  }): Promise<RefreshTokenResult> => {
    const isDev = opts.isDev ?? Boolean(this.#corge.env.isDev)
    const db = this.#corge.db.firestore(isDev)
    const familyId = `fam_${randomUUID().replace(/-/g, '')}`
    const sid = `sid_${randomUUID().replace(/-/g, '')}`
    const rawRefreshToken = `rt_${randomBytes(32).toString('base64url')}`
    const tokenHash = hashToken(rawRefreshToken)
    const nowMs = Date.now()
    const refreshExpMs = nowMs + CORGE_CONFIG.auth.refreshTokenTtlMs
    const signed = this.signAccessToken({ ...opts, sid, familyId, isDev })
    const familyDoc = {
      familyId, userId: opts.uid, role: opts.role, emailVerified: opts.emailVerified,
      ...(opts.dpopJkt ? { jkt: opts.dpopJkt } : {}), transport: opts.transport,
      authTime: opts.authTime, acr: opts.acr, generation: 1, revoked: false,
      createdAtMs: nowMs, expiresAtMs: refreshExpMs, expiresAt: Timestamp.fromMillis(refreshExpMs)
    }
    const tokenDoc = {
      tokenHash, familyId, sid, userId: opts.uid, generation: 1, used: false,
      ...(opts.dpopJkt ? { jkt: opts.dpopJkt } : {}), transport: opts.transport,
      createdAtMs: nowMs, expiresAtMs: refreshExpMs, expiresAt: Timestamp.fromMillis(refreshExpMs)
    }
    const familyRef = db.collection(REFRESH_FAMILIES_COLLECTION).doc(familyId)
    const tokenRef = db.collection(REFRESH_TOKENS_COLLECTION).doc(tokenHash)
    if (typeof db.batch === 'function') {
      const batch = db.batch()
      batch.set(familyRef, familyDoc)
      batch.set(tokenRef, tokenDoc)
      await batch.commit()
    } else {
      await Promise.all([familyRef.set(familyDoc), tokenRef.set(tokenDoc)])
    }
    return {
      accessToken: signed.accessToken, refreshToken: rawRefreshToken, tokenType: opts.dpopJkt ? 'DPoP' : 'Bearer',
      expiresIn: signed.expiresInSeconds, userId: opts.uid, role: opts.role,
      ...(opts.dpopJkt ? { dpopJkt: opts.dpopJkt } : {}), transport: opts.transport,
      authTime: opts.authTime, acr: opts.acr, sid, familyId
    }
  }

  #tryGraceRetry = (
    t: Record<string, unknown>,
    rawRefreshToken: string,
    tokenHash: string,
    familyId: string,
    userId: EntryId,
    role: DbRole,
    fJkt: string | undefined,
    transport: DpopTokenTransport,
    authTime: number | undefined,
    acr: string | undefined,
    nowMs: number
  ): RefreshTokenResult | null => {
    const graceUntil = typeof t.graceExpiresAtMs === 'number' ? t.graceExpiresAtMs : 0
    const cipher = typeof t.graceCiphertext === 'string' ? t.graceCiphertext : ''
    if (nowMs > graceUntil || !cipher) return null
    const decrypted = decryptGracePayload(rawRefreshToken, familyId, tokenHash, cipher)
    if (!decrypted) return null
    return {
      accessToken: decrypted.accessToken, refreshToken: decrypted.refreshToken,
      tokenType: fJkt ? 'DPoP' : 'Bearer', expiresIn: decrypted.expiresIn, userId, role,
      ...(fJkt ? { dpopJkt: fJkt } : {}), transport,
      ...(authTime !== undefined ? { authTime } : {}), ...(acr ? { acr } : {}),
      sid: decrypted.sid, familyId
    }
  }

  #runRotationTx = (
    db: Firestore,
    tokenRef: DocumentReference,
    familyRef: DocumentReference,
    tokenHash: string,
    rawRefreshToken: string,
    dpopJkt: string | undefined,
    liveUser: { role: DbRole; emailVerified: boolean },
    isDev: boolean
  ): Promise<RotationTxOutcome> =>
    db.runTransaction<RotationTxOutcome>(async (tx) => {
      const [tSnap, fSnap] = await Promise.all([tx.get(tokenRef), tx.get(familyRef)])
      if (!tSnap.exists || !fSnap.exists) return { kind: 'invalid', message: 'Invalid refresh token', code: 'INVALID_REFRESH_TOKEN' }
      const t = tSnap.data() as Record<string, unknown> | undefined
      const f = fSnap.data() as Record<string, unknown> | undefined
      if (!t || !f) return { kind: 'invalid', message: 'Invalid refresh token', code: 'INVALID_REFRESH_TOKEN' }
      const familyId = String(f.familyId ?? familyRef.id)
      const userId = String(f.userId ?? '')
      const nowMs = Date.now()
      if (f.revoked === true) return { kind: 'invalid', message: 'Refresh token family has been revoked', code: 'REFRESH_TOKEN_REVOKED' }
      if (typeof t.expiresAtMs === 'number' && t.expiresAtMs <= nowMs) return { kind: 'invalid', message: 'Refresh token expired', code: 'TOKEN_EXPIRED' }
      const fJkt = typeof f.jkt === 'string' && f.jkt ? f.jkt : undefined
      if (fJkt && (!dpopJkt || !constantTimeEqual(fJkt, dpopJkt))) {
        return { kind: 'invalid', message: 'DPoP key mismatch for refresh token', code: 'DPOP_KEY_MISMATCH' }
      }
      const transport: DpopTokenTransport = f.transport === 'dpop' || f.transport === 'both' ? f.transport : 'cookie'
      const authTime = typeof f.authTime === 'number' ? f.authTime : undefined
      const acr = typeof f.acr === 'string' ? f.acr : undefined

      if (t.used === true) {
        const graceResult = this.#tryGraceRetry(t, rawRefreshToken, tokenHash, familyId, userId, liveUser.role, fJkt, transport, authTime, acr, nowMs)
        if (graceResult) return { kind: 'ok', result: graceResult }
        tx.update(familyRef, { revoked: true, revokedReason: 'reuse_detected', revokedAtMs: nowMs })
        tx.update(tokenRef, { reuseDetectedAtMs: nowMs })
        return { kind: 'reuse', familyId, userId }
      }

      const nextGen = (typeof f.generation === 'number' ? f.generation : 1) + 1
      const nextSid = `sid_${randomUUID().replace(/-/g, '')}`
      const nextRefresh = `rt_${randomBytes(32).toString('base64url')}`
      const nextHash = hashToken(nextRefresh)
      const nextExpMs = nowMs + CORGE_CONFIG.auth.refreshTokenTtlMs
      const signed = this.signAccessToken({
        uid: userId, role: liveUser.role, emailVerified: liveUser.emailVerified,
        dpopJkt: fJkt, transport, authTime, acr, sid: nextSid, familyId, isDev
      })
      const graceMs = Math.max(0, CORGE_CONFIG.auth.refreshGracePeriodMs)
      const graceCiphertext =
        graceMs > 0
          ? encryptGracePayload(rawRefreshToken, familyId, tokenHash, {
              accessToken: signed.accessToken, refreshToken: nextRefresh, expiresIn: signed.expiresInSeconds, sid: nextSid
            })
          : ''
      tx.update(tokenRef, { used: true, usedAtMs: nowMs, graceExpiresAtMs: nowMs + graceMs, ...(graceCiphertext ? { graceCiphertext } : {}) })
      tx.set(db.collection(REFRESH_TOKENS_COLLECTION).doc(nextHash), {
        tokenHash: nextHash, familyId, sid: nextSid, userId, generation: nextGen, used: false,
        ...(fJkt ? { jkt: fJkt } : {}), transport, createdAtMs: nowMs, expiresAtMs: nextExpMs, expiresAt: Timestamp.fromMillis(nextExpMs)
      })
      tx.update(familyRef, { generation: nextGen, lastRotatedAtMs: nowMs, role: liveUser.role, emailVerified: liveUser.emailVerified })
      return {
        kind: 'ok',
        result: {
          accessToken: signed.accessToken, refreshToken: nextRefresh, tokenType: fJkt ? 'DPoP' : 'Bearer',
          expiresIn: signed.expiresInSeconds, userId, role: liveUser.role,
          ...(fJkt ? { dpopJkt: fJkt } : {}), transport,
          ...(authTime !== undefined ? { authTime } : {}), ...(acr ? { acr } : {}), sid: nextSid, familyId
        }
      }
    })

  rotateRefreshToken = async (opts: {
    rawRefreshToken: string
    dpopJkt?: string
    isDev?: boolean
    verifyUserActive: (uid: EntryId) => Promise<{ active: boolean; role: DbRole; emailVerified: boolean }>
    onRevokeFamily: (familyId: string, uid: EntryId) => Promise<void>
  }): Promise<RefreshTokenResult> => {
    const isDev = opts.isDev ?? Boolean(this.#corge.env.isDev)
    const db = this.#corge.db.firestore(isDev)
    const tokenHash = hashToken(opts.rawRefreshToken)
    const tokenRef = db.collection(REFRESH_TOKENS_COLLECTION).doc(tokenHash)
    const preSnap = await tokenRef.get()
    if (!preSnap.exists) return this.#corge.errors.httpError(401, 'Invalid refresh token', 'INVALID_REFRESH_TOKEN')
    const preData = preSnap.data() as Record<string, unknown> | undefined
    if (!preData || typeof preData.familyId !== 'string' || typeof preData.userId !== 'string') {
      return this.#corge.errors.httpError(401, 'Invalid refresh token', 'INVALID_REFRESH_TOKEN')
    }
    const boundJkt = typeof preData.jkt === 'string' && preData.jkt ? preData.jkt : undefined
    if (boundJkt && (!opts.dpopJkt || !constantTimeEqual(boundJkt, opts.dpopJkt))) {
      return this.#corge.errors.httpError(401, 'DPoP key mismatch for refresh token', 'DPOP_KEY_MISMATCH')
    }
    const liveUser = await opts.verifyUserActive(preData.userId)
    if (!liveUser.active) return this.#corge.errors.httpError(401, 'Account disabled or revoked', 'SESSION_REVOKED')
    const familyRef = db.collection(REFRESH_FAMILIES_COLLECTION).doc(preData.familyId)
    const txOut = await this.#runRotationTx(db, tokenRef, familyRef, tokenHash, opts.rawRefreshToken, opts.dpopJkt, liveUser, isDev)
    if (txOut.kind === 'reuse') {
      await opts.onRevokeFamily(txOut.familyId, txOut.userId)
      return this.#corge.errors.httpError(401, 'Refresh token reuse detected; entire session family revoked', 'REFRESH_TOKEN_REUSE_DETECTED')
    }
    if (txOut.kind === 'invalid') return this.#corge.errors.httpError(401, txOut.message, txOut.code)
    return txOut.result
  }

  revokeRefreshFamily = async (familyId: string, isDev = Boolean(this.#corge.env.isDev)): Promise<void> => {
    await this.#corge.db.firestore(isDev).collection(REFRESH_FAMILIES_COLLECTION).doc(familyId)
      .set({ revoked: true, revokedAtMs: Date.now() }, { merge: true }).catch(() => {})
  }

  resolveFamilyByRefreshToken = async (
    rawRefreshToken: string,
    isDev = Boolean(this.#corge.env.isDev)
  ): Promise<{ familyId: string; userId: EntryId; jkt?: string } | null> => {
    const snap = await this.#corge.db.firestore(isDev).collection(REFRESH_TOKENS_COLLECTION).doc(hashToken(rawRefreshToken)).get()
    if (!snap.exists) return null
    const d = snap.data() as Record<string, unknown> | undefined
    if (!d || typeof d.familyId !== 'string' || typeof d.userId !== 'string') return null
    return { familyId: d.familyId, userId: d.userId, ...(typeof d.jkt === 'string' && d.jkt ? { jkt: d.jkt } : {}) }
  }
}
