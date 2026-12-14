import { randomBytes } from 'node:crypto'
import { CORGE_CONFIG, type AuthorizationDetail, type DpopSigningAlg, type StepUpRequirement } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { buildWwwAuthenticateDpop, verifyAsymmetricJwsSignature } from './dpop-crypto'
import type { AuthDpopEngine } from './dpop'
import { claimDpopJti, consumeStepUpTicketTx, resolveOidcIdentity, saveStepUpTicket } from './dpop-store'
import type { AuthOidcEngine } from './oidc'
import type { BackchannelLogoutResult, OidcTestJwk, StepUpTicketResult } from './schema'
import type { AuthSessionEngine } from './session'
import { hashToken, parseJwtParts } from './utils'

const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout'
const LOGOUT_MAX_IAT_AGE_SEC = 300

const matchesAuthorizationDetail = (
  required: NonNullable<StepUpRequirement['authorizationDetail']>,
  held?: readonly AuthorizationDetail[]
): boolean => {
  if (!held?.length) return false
  return held.some((detail) => {
    if (detail.type !== required.type) return false
    if (required.action && (!Array.isArray(detail.actions) || !detail.actions.includes(required.action))) return false
    if (required.location && (!Array.isArray(detail.locations) || !detail.locations.includes(required.location))) return false
    if (required.identifier && detail.identifier !== required.identifier) return false
    return true
  })
}

export class AuthStepUpEngine {
  readonly #corge: Corge
  readonly #dpop: AuthDpopEngine
  readonly #session: AuthSessionEngine
  readonly #oidc: AuthOidcEngine

  constructor(corgeClient: Corge, dpop: AuthDpopEngine, session: AuthSessionEngine, oidc: AuthOidcEngine) {
    this.#corge = corgeClient
    this.#dpop = dpop
    this.#session = session
    this.#oidc = oidc
  }

  #stepUpError = (opts: {
    description: string
    code: string
    maxAge?: number
    acrValues?: readonly string[]
    origin?: string
    isDev?: boolean
  }): never => {
    const nonce = CORGE_CONFIG.auth.dpop.noncePolicy !== 'off' ? this.#dpop.issueNonce(opts.origin, opts.isDev).nonce : undefined
    const headers: Record<string, string> = {
      'Cache-Control': 'no-store',
      'WWW-Authenticate': buildWwwAuthenticateDpop({
        error: 'insufficient_user_authentication',
        errorDescription: opts.description,
        maxAge: opts.maxAge,
        acrValues: opts.acrValues,
        algs: CORGE_CONFIG.auth.dpop.allowedAlgs
      }),
      ...(nonce ? { 'DPoP-Nonce': nonce } : {})
    }
    return this.#corge.errors.httpError(401, opts.description, opts.code, { headers })
  }

  evaluateStepUp = async (
    requirement: StepUpRequirement,
    caller: { userId: EntryId; authTime?: number; acr?: string; dpopJkt?: string; authorizationDetails?: readonly AuthorizationDetail[] },
    opts?: { ticketHeader?: string; resource?: string; origin?: string; isDev?: boolean; nowMs?: number }
  ): Promise<void> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const nowSec = Math.floor((opts?.nowMs ?? Date.now()) / 1000)
    const maxAge = requirement.maxAgeSeconds
    const fail = (description: string, code: string): never =>
      this.#stepUpError({ description, code, maxAge, acrValues: requirement.acrValues, origin: opts?.origin, isDev })

    if (maxAge !== undefined) {
      if (typeof caller.authTime !== 'number' || !Number.isFinite(caller.authTime) || nowSec - caller.authTime > maxAge) {
        fail(`Recent re-authentication required (max_age=${maxAge}s)`, 'STEP_UP_REQUIRED')
      }
    }
    if (requirement.acrValues?.length) {
      const allowedGlobal = CORGE_CONFIG.auth.stepUp.allowedAcrValues
      const validAcr =
        typeof caller.acr === 'string' &&
        requirement.acrValues.includes(caller.acr) &&
        (allowedGlobal.length === 0 || allowedGlobal.includes(caller.acr))
      if (!validAcr) fail(`Higher authentication assurance level required (${requirement.acrValues.join(' ')})`, 'INSUFFICIENT_ACR')
    }
    if (requirement.authorizationDetail && !matchesAuthorizationDetail(requirement.authorizationDetail, caller.authorizationDetails)) {
      fail(`Missing required authorization_details for ${requirement.authorizationDetail.type}`, 'INSUFFICIENT_AUTHORIZATION_DETAILS')
    }
    if (requirement.singleUseAction) {
      const rawTicket = opts?.ticketHeader?.trim()
      if (!rawTicket) fail(`Single-use step-up ticket required for action "${requirement.singleUseAction}"`, 'STEP_UP_TICKET_REQUIRED')
      const outcome = await consumeStepUpTicketTx(this.#corge.db.firestore(isDev), hashToken(rawTicket!), {
        userId: caller.userId,
        action: requirement.singleUseAction,
        resource: opts?.resource,
        dpopJkt: caller.dpopJkt
      })
      if (outcome !== 'valid') {
        fail(`Step-up ticket ${outcome === 'expired' ? 'expired' : 'invalid or already consumed'}`, 'INVALID_STEP_UP_TICKET')
      }
    }
  }

  issueStepUpTicket = async (opts: {
    userId: EntryId
    action: string
    resource?: string
    dpopJkt?: string
    isDev?: boolean
  }): Promise<StepUpTicketResult> => {
    const isDev = opts.isDev ?? Boolean(this.#corge.env.isDev)
    const ttlSec = Math.max(15, CORGE_CONFIG.auth.stepUp.ticketTtlSeconds)
    const ticket = `sut_${randomBytes(32).toString('base64url')}`
    await saveStepUpTicket(this.#corge.db.firestore(isDev), hashToken(ticket), {
      userId: opts.userId,
      action: opts.action,
      ...(opts.resource ? { resource: opts.resource } : {}),
      ...(opts.dpopJkt ? { dpopJkt: opts.dpopJkt } : {}),
      expiresAtMs: Date.now() + ttlSec * 1000
    })
    return { ticket, action: opts.action, expiresInSeconds: ttlSec }
  }

  #resolveLogoutProvider = (
    iss: string,
    explicitProvider?: string
  ): { providerKey: string; clientIds: readonly string[]; allowedAlgs: readonly DpopSigningAlg[]; jwksUrl?: string } => {
    if (explicitProvider === 'google' || (!explicitProvider && (iss === 'https://accounts.google.com' || iss === 'accounts.google.com'))) {
      return { providerKey: 'google', clientIds: CORGE_CONFIG.auth.oauth?.googleClientIds ?? [], allowedAlgs: ['RS256'] }
    }
    if (explicitProvider === 'apple' || (!explicitProvider && iss === 'https://appleid.apple.com')) {
      return { providerKey: 'apple', clientIds: CORGE_CONFIG.auth.oauth?.appleClientIds ?? [], allowedAlgs: ['RS256'] }
    }
    const customProviders = CORGE_CONFIG.auth.oauth?.providers ?? {}
    const explicitCfg = explicitProvider ? customProviders[explicitProvider] : undefined
    if (explicitCfg) {
      return { providerKey: explicitProvider!, clientIds: explicitCfg.clientIds, allowedAlgs: explicitCfg.allowedAlgs ?? ['RS256', 'ES256', 'EdDSA'], jwksUrl: explicitCfg.jwksUrl }
    }
    for (const [name, cfg] of Object.entries(customProviders)) {
      if (cfg.issuer === iss) {
        return { providerKey: name, clientIds: cfg.clientIds, allowedAlgs: cfg.allowedAlgs ?? ['RS256', 'ES256', 'EdDSA'], jwksUrl: cfg.jwksUrl }
      }
    }
    return this.#corge.errors.httpError(400, `Untrusted back-channel logout issuer: ${iss}`, 'INVALID_ISSUER')
  }

  #parseAndVerifyLogoutJwt = async (
    logoutToken: string,
    explicitProvider: string | undefined,
    targetIsDev: boolean
  ): Promise<{ iss: string; sub?: string; sid?: string; jti: string; providerKey: string }> => {
    const parsed = parseJwtParts(logoutToken)
    if (!parsed) return this.#corge.errors.httpError(400, 'Malformed logout_token', 'INVALID_LOGOUT_TOKEN')
    const { header, payload, headerB64, payloadB64, sigB64 } = parsed
    if ('nonce' in payload) return this.#corge.errors.httpError(400, 'logout_token MUST NOT contain a nonce claim', 'INVALID_LOGOUT_TOKEN')
    const events = payload.events as Record<string, unknown> | undefined
    if (!events || typeof events !== 'object' || !events[BACKCHANNEL_LOGOUT_EVENT] || typeof events[BACKCHANNEL_LOGOUT_EVENT] !== 'object') {
      return this.#corge.errors.httpError(400, 'logout_token missing backchannel-logout events claim', 'INVALID_LOGOUT_TOKEN')
    }
    const iss = String(payload.iss ?? '').trim()
    const sub = typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : undefined
    const sid = typeof payload.sid === 'string' && payload.sid.trim() ? payload.sid.trim() : undefined
    if (!iss || (!sub && !sid)) return this.#corge.errors.httpError(400, 'logout_token missing iss or sub/sid', 'INVALID_LOGOUT_TOKEN')
    const provider = this.#resolveLogoutProvider(iss, explicitProvider)
    const alg = header.alg as DpopSigningAlg
    if (typeof alg !== 'string' || !provider.allowedAlgs.includes(alg)) {
      return this.#corge.errors.httpError(400, 'Unsupported logout_token algorithm', 'INVALID_LOGOUT_TOKEN')
    }
    const kid = typeof header.kid === 'string' ? header.kid : undefined
    const jwk: OidcTestJwk | undefined = await this.#oidc.resolveJwkForIssuer(provider.providerKey, kid, targetIsDev, provider.jwksUrl)
    const usingDevTestKey = Boolean(targetIsDev && jwk && this.#oidc.isDevTestJwk(kid))
    if (!usingDevTestKey && provider.clientIds.length === 0) {
      return this.#corge.errors.httpError(503, `OIDC ${provider.providerKey} client IDs not configured`, 'OIDC_NOT_CONFIGURED')
    }
    if (provider.clientIds.length > 0) {
      const audList = Array.isArray(payload.aud) ? payload.aud.map(String) : [String(payload.aud ?? '')]
      if (!audList.some((a) => provider.clientIds.includes(a))) {
        return this.#corge.errors.httpError(400, 'Invalid logout_token audience', 'INVALID_AUDIENCE')
      }
    }
    if (!jwk || !verifyAsymmetricJwsSignature(alg, Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), sigB64, jwk)) {
      return this.#corge.errors.httpError(400, 'Invalid logout_token signature', 'INVALID_LOGOUT_TOKEN')
    }
    const nowSec = Math.floor(Date.now() / 1000)
    const skew = CORGE_CONFIG.auth.dpop.clockSkewSeconds
    const iat = typeof payload.iat === 'number' ? payload.iat : 0
    if (!iat || nowSec - iat > LOGOUT_MAX_IAT_AGE_SEC + skew || iat - nowSec > skew) {
      return this.#corge.errors.httpError(400, 'logout_token iat is stale or invalid', 'INVALID_LOGOUT_TOKEN')
    }
    if (typeof payload.exp === 'number' && payload.exp <= nowSec - skew) {
      return this.#corge.errors.httpError(400, 'logout_token expired', 'TOKEN_EXPIRED')
    }
    const jti = typeof payload.jti === 'string' && payload.jti.trim() ? payload.jti.trim() : hashToken(logoutToken)
    return { iss, ...(sub ? { sub } : {}), ...(sid ? { sid } : {}), jti, providerKey: provider.providerKey }
  }

  verifyLogoutToken = async (
    logoutToken: string,
    explicitProvider?: string,
    isDev?: boolean
  ): Promise<BackchannelLogoutResult> => {
    const targetIsDev = this.#session.resolveDefaultIsDev(isDev)
    const { iss, sub, sid, jti, providerKey } = await this.#parseAndVerifyLogoutJwt(logoutToken, explicitProvider, targetIsDev)
    const claimed = await claimDpopJti(this.#corge.db.firestore(targetIsDev), `bcl:${iss}`, jti, LOGOUT_MAX_IAT_AGE_SEC * 1000)
    if (claimed === 'replayed') return this.#corge.errors.httpError(400, 'logout_token already processed', 'LOGOUT_TOKEN_REPLAYED')
    const db = this.#corge.db.firestore(targetIsDev)
    let resolvedUid: EntryId | undefined
    if (sub) {
      resolvedUid = (await resolveOidcIdentity(db, iss, sub))?.userId
      if (!resolvedUid && (providerKey === 'google' || providerKey === 'apple')) {
        const snap = await db.collection('user_auth_meta').where('deleted', '==', false)
          .where('providerKeys', 'array-contains', `${providerKey}:${sub}`).limit(1).get()
        if (!snap.empty) resolvedUid = snap.docs[0]!.id
      }
    }
    if (resolvedUid) await this.#session.revokeUserSessions(resolvedUid, targetIsDev)
    if (sid) await this.#session.recordSessionRevocation(sid, targetIsDev)
    return { ok: true, iss, ...(sub ? { sub } : {}), ...(sid ? { sid } : {}), ...(resolvedUid ? { uid: resolvedUid } : {}) }
  }
}
