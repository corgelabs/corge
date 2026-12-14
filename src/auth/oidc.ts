import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto'
import type { UserRecord } from 'firebase-admin/auth'
import { HTTPException } from 'hono/http-exception'
import { CORGE_CONFIG } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import {
  claimOidcIdentity,
  consumeOidcIdToken,
  resolveOidcIdentity,
  unconsumeOidcIdToken
} from './dpop-store'
import { linkSocialProviderMetaDoc } from './meta'
import {
  socialLinkInput,
  socialSignInInput,
  type OAuthProvider,
  type OidcTestJwk,
  type SessionIssuanceResult,
  type SocialLinkInput,
  type SocialSignInInput,
  type VerifiedOidcClaims
} from './schema'
import type { AuthSessionEngine, SessionIssuanceOpts } from './session'
import { fetchIdentityToolkit } from './utils'

interface JwksCacheEntry {
  keys: OidcTestJwk[]
  fetchedAt: number
}

const jwksCache = new Map<string, JwksCacheEntry>()
const lastForceRefreshAt = new Map<string, number>()
const JWKS_TTL_MS = 60 * 60 * 1000
const JWKS_FORCE_COOLDOWN_MS = 30_000
const BUILTIN_JWKS_URLS: Record<OAuthProvider, string> = {
  google: 'https://www.googleapis.com/oauth2/v3/certs',
  apple: 'https://appleid.apple.com/auth/keys'
}

let testOidcPublicKeyJwk: OidcTestJwk | null = null

export class AuthOidcEngine {
  readonly #corge: Corge
  readonly #session: AuthSessionEngine

  constructor(corgeClient: Corge, session: AuthSessionEngine) {
    this.#corge = corgeClient
    this.#session = session
  }

  registerTestOidcPublicKey = (jwk: OidcTestJwk | null): void => {
    testOidcPublicKeyJwk = jwk
  }

  isDevTestJwk = (kid?: string): boolean =>
    Boolean(testOidcPublicKeyJwk && kid === (testOidcPublicKeyJwk.kid ?? 'test-oidc-key'))

  #getProviderJwks = async (providerKey: string, jwksUrl: string, force = false): Promise<OidcTestJwk[]> => {
    const now = Date.now()
    const cached = jwksCache.get(providerKey)
    if (!force && cached && now - cached.fetchedAt < JWKS_TTL_MS) return cached.keys
    if (force && cached && now - (lastForceRefreshAt.get(providerKey) ?? 0) < JWKS_FORCE_COOLDOWN_MS) return cached.keys
    return this.#corge.internals.resilience.singleflight(
      `auth:jwks:${providerKey}`,
      async () => {
        const currentNow = Date.now()
        const latest = jwksCache.get(providerKey)
        if (!force && latest && currentNow - latest.fetchedAt < JWKS_TTL_MS) return latest.keys
        if (force && latest && currentNow - (lastForceRefreshAt.get(providerKey) ?? 0) < JWKS_FORCE_COOLDOWN_MS) return latest.keys
        if (force) lastForceRefreshAt.set(providerKey, currentNow)
        try {
          const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(10_000) })
          if (!res.ok) throw new Error(`Failed to fetch ${providerKey} JWKS (${res.status})`)
          const data = (await res.json()) as { keys?: OidcTestJwk[] }
          const keys = Array.isArray(data.keys) ? data.keys : []
          if (keys.length === 0) throw new Error(`Empty JWKS response from ${providerKey}`)
          jwksCache.set(providerKey, { keys, fetchedAt: Date.now() })
          return keys
        } catch (err) {
          if (latest?.keys.length) return latest.keys
          throw err
        }
      },
      { scope: 'global' }
    )
  }

  resolveJwkForIssuer = async (
    providerKey: string,
    kid: string | undefined,
    isDev: boolean,
    explicitJwksUrl?: string
  ): Promise<OidcTestJwk | undefined> => {
    if (isDev && testOidcPublicKeyJwk && kid === (testOidcPublicKeyJwk.kid ?? 'test-oidc-key')) {
      return testOidcPublicKeyJwk
    }
    const jwksUrl =
      explicitJwksUrl ??
      (providerKey === 'google' || providerKey === 'apple' ? BUILTIN_JWKS_URLS[providerKey] : CORGE_CONFIG.auth.oauth?.providers?.[providerKey]?.jwksUrl)
    if (!jwksUrl) return undefined
    const keys = await this.#getProviderJwks(providerKey, jwksUrl)
    let jwk = kid ? keys.find((k) => k.kid === kid) : keys[0]
    if (!jwk && kid) {
      const refreshed = await this.#getProviderJwks(providerKey, jwksUrl, true)
      jwk = refreshed.find((k) => k.kid === kid)
    }
    return jwk
  }

  #verifyNonceClaim = (rawNonce: string | undefined, tokenNonce: unknown, dpopJkt?: string): void => {
    const bindingPolicy = CORGE_CONFIG.auth.dpop.oidcNonceBinding
    const hasTokenNonce = typeof tokenNonce === 'string' && tokenNonce.length > 0
    const boundCandidates = dpopJkt
      ? [
          dpopJkt,
          createHash('sha256').update(dpopJkt).digest('hex'),
          createHash('sha256').update(dpopJkt).digest('base64url'),
          ...(rawNonce
            ? [
                createHash('sha256').update(`${dpopJkt}:${rawNonce}`).digest('hex'),
                createHash('sha256').update(`${dpopJkt}:${rawNonce}`).digest('base64url')
              ]
            : [])
        ]
      : []
    if (bindingPolicy === 'required') {
      if (!dpopJkt || !hasTokenNonce || !boundCandidates.includes(tokenNonce)) {
        this.#corge.errors.httpError(401, 'OIDC nonce must be cryptographically bound to the DPoP key thumbprint', 'INVALID_NONCE')
      }
      return
    }
    if (!rawNonce) {
      if (hasTokenNonce && (!dpopJkt || !boundCandidates.includes(tokenNonce))) {
        this.#corge.errors.httpError(401, 'OIDC ID token contains a nonce claim that was not supplied or bound to DPoP key', 'INVALID_NONCE')
      }
      return
    }
    if (!hasTokenNonce) this.#corge.errors.httpError(401, 'Missing OIDC nonce claim in ID token', 'INVALID_NONCE')
    const rawCandidates = [
      rawNonce,
      createHash('sha256').update(rawNonce).digest('hex'),
      createHash('sha256').update(rawNonce).digest('base64url'),
      ...boundCandidates
    ]
    if (!rawCandidates.includes(tokenNonce as string)) {
      this.#corge.errors.httpError(401, 'OIDC nonce mismatch', 'INVALID_NONCE')
    }
  }

  #verifyOidcSignature = async (
    provider: OAuthProvider,
    header: { kid?: string; alg?: string },
    headerB64: string,
    payloadB64: string,
    sigB64: string,
    isDev: boolean
  ): Promise<void> => {
    const jwk = await this.resolveJwkForIssuer(provider, header.kid, isDev)
    if (!jwk) this.#corge.errors.httpError(401, 'Unable to find matching OIDC JWK for token kid', 'INVALID_ID_TOKEN')
    try {
      const pubKey = createPublicKey({ key: jwk as unknown as import('node:crypto').JsonWebKey, format: 'jwk' })
      const valid = cryptoVerify('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), pubKey, Buffer.from(sigB64, 'base64url'))
      if (!valid) this.#corge.errors.httpError(401, 'Invalid OIDC ID token signature', 'INVALID_ID_TOKEN')
    } catch (err) {
      if (err instanceof HTTPException) throw err
      this.#corge.errors.httpError(401, 'OIDC signature verification failed', 'INVALID_ID_TOKEN')
    }
  }

  #parseOidcJwt = (
    idToken: string
  ): { headerB64: string; payloadB64: string; sigB64: string; header: { kid?: string; alg?: string }; payload: Record<string, unknown> } => {
    const parts = idToken.split('.')
    if (parts.length !== 3) return this.#corge.errors.httpError(401, 'Malformed OIDC ID token', 'INVALID_ID_TOKEN')
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string]
    try {
      const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as { kid?: string; alg?: string }
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>
      return { headerB64, payloadB64, sigB64, header, payload }
    } catch {
      return this.#corge.errors.httpError(401, 'Malformed OIDC ID token JSON', 'INVALID_ID_TOKEN')
    }
  }

  verifyOidcIdToken = async (
    provider: OAuthProvider,
    idToken: string,
    nonce?: string,
    isDev?: boolean,
    dpopJkt?: string
  ): Promise<VerifiedOidcClaims & { iss: string; expMs: number }> => {
    const { headerB64, payloadB64, sigB64, header, payload } = this.#parseOidcJwt(idToken)
    if (header.alg !== 'RS256') return this.#corge.errors.httpError(401, 'Unsupported OIDC signature algorithm', 'INVALID_ID_TOKEN')
    const nowMs = Date.now()
    const skewMs = CORGE_CONFIG.auth.dpop.clockSkewSeconds * 1000
    const exp = typeof payload.exp === 'number' ? payload.exp : 0
    if (exp * 1000 <= nowMs) return this.#corge.errors.httpError(401, 'OIDC ID token has expired', 'TOKEN_EXPIRED')
    if (typeof payload.nbf === 'number' && payload.nbf * 1000 > nowMs + skewMs) {
      return this.#corge.errors.httpError(401, 'OIDC ID token is not yet valid', 'INVALID_ID_TOKEN')
    }
    const iss = String(payload.iss ?? '')
    const validIss = provider === 'google' ? iss === 'https://accounts.google.com' || iss === 'accounts.google.com' : iss === 'https://appleid.apple.com'
    if (!validIss) return this.#corge.errors.httpError(401, `Invalid OIDC issuer for ${provider}: ${iss}`, 'INVALID_ISSUER')
    const targetIsDev = this.#session.resolveDefaultIsDev(isDev)
    const usingDevTestKey = Boolean(targetIsDev && this.isDevTestJwk(header.kid))
    const allowedClientIds = provider === 'google' ? CORGE_CONFIG.auth.oauth?.googleClientIds : CORGE_CONFIG.auth.oauth?.appleClientIds
    if (!usingDevTestKey && !allowedClientIds?.length) {
      return this.#corge.errors.httpError(503, `OIDC ${provider} client IDs not configured`, 'OIDC_NOT_CONFIGURED')
    }
    if (allowedClientIds?.length) {
      const aud = payload.aud
      const audList = Array.isArray(aud) ? aud.map(String) : [String(aud ?? '')]
      if (!audList.some((a) => allowedClientIds.includes(a))) {
        return this.#corge.errors.httpError(401, `Invalid OIDC audience for ${provider}`, 'INVALID_AUDIENCE')
      }
      if (Array.isArray(aud) && aud.length > 1) {
        const azp = typeof payload.azp === 'string' ? payload.azp : ''
        if (!azp || !allowedClientIds.includes(azp)) {
          return this.#corge.errors.httpError(401, `Invalid OIDC authorized party (azp) for ${provider}`, 'INVALID_AUDIENCE')
        }
      }
    }
    this.#verifyNonceClaim(nonce, payload.nonce, dpopJkt)
    await this.#verifyOidcSignature(provider, header, headerB64, payloadB64, sigB64, targetIsDev)
    const sub = String(payload.sub ?? '').trim()
    if (!sub) return this.#corge.errors.httpError(401, 'Missing OIDC subject (sub) claim', 'INVALID_ID_TOKEN')
    const email = typeof payload.email === 'string' && payload.email ? payload.email.trim().toLowerCase() : null
    const emailVerified = payload.email_verified === true || payload.email_verified === 'true'
    return {
      iss: provider === 'google' ? 'https://accounts.google.com' : iss,
      expMs: exp * 1000,
      sub,
      email,
      emailVerified,
      ...(typeof payload.name === 'string' && payload.name ? { name: payload.name } : {}),
      ...(typeof payload.picture === 'string' && payload.picture ? { picture: payload.picture } : {})
    }
  }

  #rotateUnverifiedAccount = async (
    auth: ReturnType<AuthSessionEngine['getAuth']>,
    uid: string,
    isDev: boolean
  ): Promise<UserRecord> => {
    const updated = await auth.updateUser(uid, { emailVerified: true, password: randomBytes(32).toString('base64url') })
    await this.#session.revokeUserSessions(uid, isDev, { throwOnAuthError: true })
    return updated
  }

  #lookupExistingSocialUid = async (
    db: FirebaseFirestore.Firestore,
    issuer: string,
    sub: string,
    providerKey: string
  ): Promise<EntryId | undefined> => {
    const identity = await resolveOidcIdentity(db, issuer, sub)
    if (identity?.userId) return identity.userId
    const snap = await db.collection('user_auth_meta').where('deleted', '==', false)
      .where('providerKeys', 'array-contains', providerKey).limit(1).get()
    return snap.empty ? undefined : snap.docs[0]!.id
  }

  #resolveOrCreateSocialUser = async (
    provider: OAuthProvider,
    issuer: string,
    oidcClaims: VerifiedOidcClaims,
    resolvedName: string | undefined,
    resolvedAvatar: string | undefined,
    isDev: boolean
  ): Promise<{ userRecord: UserRecord; isNewUser: boolean; wasUnverifiedTakeover: boolean }> => {
    const auth = this.#session.getAuth()
    const db = this.#corge.db.firestore(isDev)
    const providerKey = `${provider}:${oidcClaims.sub}`
    let userRecord: UserRecord | undefined
    let wasUnverifiedTakeover = false

    const existingUid = await this.#lookupExistingSocialUid(db, issuer, oidcClaims.sub, providerKey)
    if (existingUid) {
      userRecord = await auth.getUser(existingUid).catch((err: unknown) => {
        if ((err as { code?: unknown } | undefined)?.code === 'auth/user-not-found') return undefined
        throw err
      })
      if (userRecord?.disabled) return this.#corge.errors.httpError(403, 'Account is disabled', 'ACCOUNT_DISABLED')
    }
    if (!userRecord && oidcClaims.email && oidcClaims.emailVerified) {
      const byEmail = await auth.getUserByEmail(oidcClaims.email).catch((err: unknown) => {
        if ((err as { code?: unknown } | undefined)?.code === 'auth/user-not-found') return undefined
        throw err
      })
      if (byEmail?.disabled) return this.#corge.errors.httpError(403, 'Account is disabled', 'ACCOUNT_DISABLED')
      if (byEmail && !byEmail.emailVerified) {
        wasUnverifiedTakeover = true
        userRecord = await this.#rotateUnverifiedAccount(auth, byEmail.uid, isDev)
      } else if (byEmail) {
        if (CORGE_CONFIG.auth.oauth?.autoLinkVerifiedEmail !== true) {
          return this.#corge.errors.httpError(
            409,
            'An account with this verified email already exists; sign in and link this provider via POST /api/auth/social/link',
            'ACCOUNT_LINK_REQUIRED'
          )
        }
        userRecord = byEmail
      }
    }
    if (!userRecord) {
      const created = await auth.createUser({
        ...(oidcClaims.email ? { email: oidcClaims.email } : {}),
        emailVerified: oidcClaims.emailVerified,
        ...(resolvedName ? { displayName: resolvedName } : {}),
        ...(resolvedAvatar ? { photoURL: resolvedAvatar } : {})
      })
      const claimed = await claimOidcIdentity(db, { issuer, sub: oidcClaims.sub, provider, userId: created.uid })
      if (claimed.outcome === 'exists' && claimed.userId !== created.uid) {
        await auth.deleteUser(created.uid).catch(() => {})
        const winner = await auth.getUser(claimed.userId)
        if (winner.disabled) return this.#corge.errors.httpError(403, 'Account is disabled', 'ACCOUNT_DISABLED')
        return { userRecord: winner, isNewUser: false, wasUnverifiedTakeover: false }
      }
      return { userRecord: created, isNewUser: true, wasUnverifiedTakeover: false }
    }
    await claimOidcIdentity(db, { issuer, sub: oidcClaims.sub, provider, userId: userRecord.uid, overwriteIfOwnedBy: userRecord.uid })
    const updates: { displayName?: string; photoURL?: string; emailVerified?: boolean } = {}
    if (resolvedName && !userRecord.displayName) updates.displayName = resolvedName
    if (resolvedAvatar && !userRecord.photoURL) updates.photoURL = resolvedAvatar
    if (oidcClaims.emailVerified && !userRecord.emailVerified && userRecord.email?.trim().toLowerCase() === oidcClaims.email?.trim().toLowerCase()) {
      updates.emailVerified = true
    }
    if (Object.keys(updates).length > 0) userRecord = await auth.updateUser(userRecord.uid, updates).catch(() => userRecord!)
    return { userRecord, isNewUser: false, wasUnverifiedTakeover }
  }

  #maybeSendWelcomeEmail = async (userId: string, email?: string | null): Promise<void> => {
    const normalized = email?.trim().toLowerCase()
    if (!normalized) return
    const flowCfg = this.#corge.config.emails.authFlows.welcome
    const hasWelcome = Boolean(this.#corge.internals.registry.getEmailTemplate('welcome') || flowCfg?.onSend || this.#corge.config.emails.onAuthEmail)
    if (!hasWelcome) return
    await this.#corge.internals.emails.dispatchAuthEmail({ to: normalized, purpose: 'welcome', code: '', token: '', expiresInMinutes: 0, userId }).catch(() => {})
  }

  signInSocial = async (raw: SocialSignInInput, issuanceOpts?: SessionIssuanceOpts): Promise<SessionIssuanceResult> => {
    const { provider, idToken, nonce, profile, tokenMode } = socialSignInInput.parse(raw)
    const targetIsDev = this.#corge.env.isDev
    const oidcClaims = await this.verifyOidcIdToken(provider, idToken, nonce, targetIsDev, issuanceOpts?.dpopJkt)
    const db = this.#corge.db.firestore(targetIsDev)
    const consumed = await consumeOidcIdToken(db, provider, idToken, oidcClaims.expMs)
    if (consumed === 'replayed') return this.#corge.errors.httpError(401, 'OIDC ID token has already been used', 'OIDC_TOKEN_REPLAYED')
    try {
      const resolvedName = profile?.name ?? oidcClaims.name
      const resolvedAvatar = profile?.avatarUrl ?? oidcClaims.picture
      const { userRecord, isNewUser, wasUnverifiedTakeover } = await this.#resolveOrCreateSocialUser(
        provider, oidcClaims.iss, oidcClaims, resolvedName, resolvedAvatar, targetIsDev
      )
      const oidcMatchesPrimary = Boolean(
        oidcClaims.emailVerified && oidcClaims.email && userRecord.email && oidcClaims.email.toLowerCase() === userRecord.email.toLowerCase()
      )
      const effectiveEmailVerified = Boolean(userRecord.emailVerified || oidcMatchesPrimary)
      await linkSocialProviderMetaDoc(db, userRecord.uid, {
        provider, providerUserId: oidcClaims.sub, providerEmail: oidcClaims.email,
        email: userRecord.email ?? oidcClaims.email ?? null, emailVerified: effectiveEmailVerified,
        name: userRecord.displayName ?? resolvedName ?? null, avatarUrl: userRecord.photoURL ?? resolvedAvatar ?? null,
        resetOnTakeover: wasUnverifiedTakeover
      })
      if (isNewUser) await this.#maybeSendWelcomeEmail(userRecord.uid, userRecord.email ?? oidcClaims.email)
      return await this.#session.mintSessionForUid(
        userRecord.uid,
        {
          ...(userRecord.email ?? oidcClaims.email ? { email: (userRecord.email ?? oidcClaims.email)! } : {}),
          ...(userRecord.displayName ?? resolvedName ? { name: (userRecord.displayName ?? resolvedName)! } : {}),
          ...(userRecord.photoURL ?? resolvedAvatar ? { avatarUrl: (userRecord.photoURL ?? resolvedAvatar)! } : {}),
          emailVerified: effectiveEmailVerified
        },
        { ...issuanceOpts, ...(tokenMode ? { tokenMode } : {}), acr: `oidc:${provider}` }
      )
    } catch (err) {
      await unconsumeOidcIdToken(db, provider, idToken)
      throw err
    }
  }

  linkSocialProvider = async (userId: EntryId, raw: SocialLinkInput, dpopJkt?: string): Promise<{ linked: true; provider: OAuthProvider; providerUserId: string }> => {
    if (!userId) return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    const { provider, idToken, nonce } = socialLinkInput.parse(raw)
    const targetIsDev = this.#corge.env.isDev
    const oidcClaims = await this.verifyOidcIdToken(provider, idToken, nonce, targetIsDev, dpopJkt)
    const db = this.#corge.db.firestore(targetIsDev)
    const consumed = await consumeOidcIdToken(db, provider, idToken, oidcClaims.expMs)
    if (consumed === 'replayed') return this.#corge.errors.httpError(401, 'OIDC ID token has already been used', 'OIDC_TOKEN_REPLAYED')
    try {
      const userRecord = await this.#session.getAuth().getUser(userId)
      if (userRecord.disabled) return this.#corge.errors.httpError(403, 'Account is disabled', 'ACCOUNT_DISABLED')
      const claimed = await claimOidcIdentity(db, { issuer: oidcClaims.iss, sub: oidcClaims.sub, provider, userId, overwriteIfOwnedBy: userId })
      if (claimed.outcome === 'exists' && claimed.userId !== userId) {
        return this.#corge.errors.httpError(409, 'This social identity is already linked to another account', 'PROVIDER_ALREADY_LINKED')
      }
      await linkSocialProviderMetaDoc(db, userId, {
        provider, providerUserId: oidcClaims.sub, providerEmail: oidcClaims.email,
        email: userRecord.email ?? oidcClaims.email ?? null, emailVerified: Boolean(userRecord.emailVerified),
        name: userRecord.displayName ?? oidcClaims.name ?? null, avatarUrl: userRecord.photoURL ?? oidcClaims.picture ?? null,
        resetOnTakeover: false
      })
      return { linked: true, provider, providerUserId: oidcClaims.sub }
    } catch (err) {
      await unconsumeOidcIdToken(db, provider, idToken)
      throw err
    }
  }

  #identityToolkit = async (
    key: string, endpoint: 'accounts:signUp' | 'accounts:signInWithPassword', email: string, password: string, displayName?: string
  ): Promise<{ idToken: string; localId: string; displayName?: string }> => {
    const { ok, data } = await fetchIdentityToolkit<{ idToken?: string; localId?: string; displayName?: string; error?: { message?: string } }>(
      endpoint, key, { email, password, ...(displayName ? { displayName } : {}), returnSecureToken: true }
    )
    if (!ok || !data.idToken) {
      const rawMsg = data.error?.message ?? 'AUTH_FAILED'
      if (endpoint === 'accounts:signInWithPassword' && (rawMsg === 'EMAIL_NOT_FOUND' || rawMsg === 'INVALID_PASSWORD')) {
        return this.#corge.errors.httpError(401, 'Invalid email or password', 'INVALID_CREDENTIALS')
      }
      return this.#corge.errors.httpError(rawMsg === 'EMAIL_EXISTS' ? 409 : 401, rawMsg, rawMsg)
    }
    return data as { idToken: string; localId: string; displayName?: string }
  }

  signUpEmail = async (email: string, password: string, name?: string, issuanceOpts?: SessionIssuanceOpts): Promise<SessionIssuanceResult> => {
    const { idToken } = await this.#identityToolkit(this.#corge.env.WEB_API_KEY, 'accounts:signUp', email, password, name)
    const session = await this.#session.createSession(idToken, { email, name }, { ...issuanceOpts, acr: 'pwd' })
    await this.#maybeSendWelcomeEmail(session.user.id, session.user.email ?? email)
    return session
  }

  signInEmail = async (email: string, password: string, issuanceOpts?: SessionIssuanceOpts): Promise<SessionIssuanceResult> => {
    const attemptSignIn = async () => {
      const { idToken, displayName } = await this.#identityToolkit(this.#corge.env.WEB_API_KEY, 'accounts:signInWithPassword', email, password)
      return this.#session.createSession(idToken, { email, ...(displayName ? { name: displayName } : {}) }, { ...issuanceOpts, acr: 'pwd' })
    }
    try {
      return await attemptSignIn()
    } catch (err) {
      if (!this.#corge.errors.isCorgeHttpException(err) || err.code !== 'SESSION_REVOKED') throw err
      await new Promise((r) => setTimeout(r, 1_050))
      return attemptSignIn()
    }
  }
}
