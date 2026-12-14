import { deleteCookie, getCookie } from 'hono/cookie'
import type { Context } from 'hono'
import type { z } from 'zod'
import { CORGE_CONFIG, type AppEnv, type DbRole, type DpopTokenTransport } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import type { StepRunner } from '../tasks'
import { readRequestHeader } from '../utils'
import { resolveTrustedRequestHtu } from './dpop-crypto'
import {
  backchannelLogoutBody,
  blockUserBody,
  completeAccountRecoveryBody,
  customTokenBody,
  emailSignInBody,
  emailSignUpBody,
  eraseUserInput,
  eraseUserOutput,
  forgotPasswordBody,
  initiateAccountRecoveryBody,
  refreshBody,
  resetPasswordBody,
  sendVerificationEmailBody,
  sessionBody,
  setRecoveryEmailBody,
  signOutBody,
  socialLinkInput,
  socialSignInInput,
  stepUpTicketBody,
  verifyEmailBody,
  verifyRecoveryEmailBody,
  type EraseUserInput,
  type SessionIssuanceResult
} from './schema'
import type { SessionIssuanceOpts } from './session'
import { parseAuthorizationHeader, refreshCookieAttrs, sessionCookieAttrs } from './utils'

const resolveTokenMode = (c: Context<AppEnv>, bodyMode?: DpopTokenTransport): DpopTokenTransport => {
  const headerMode = readRequestHeader(c, 'x-auth-token-mode')?.trim().toLowerCase()
  if (headerMode === 'dpop' || headerMode === 'both' || headerMode === 'cookie') return headerMode
  return bodyMode ?? 'cookie'
}

const verifyIssuanceDpop = async (
  corge: Corge,
  c: Context<AppEnv>,
  bodyTokenMode?: DpopTokenTransport
): Promise<SessionIssuanceOpts> => {
  const tokenMode = resolveTokenMode(c, bodyTokenMode)
  const dpopMode = CORGE_CONFIG.auth.dpop.mode
  const hasDpopHeader = Boolean(readRequestHeader(c, 'dpop')?.trim())
  if (dpopMode === 'off') {
    if (tokenMode !== 'cookie') {
      corge.errors.httpError(400, 'DPoP must be enabled to request header token delivery', 'DPOP_REQUIRED')
    }
    return { tokenMode: 'cookie' }
  }
  if (dpopMode === 'required' || tokenMode !== 'cookie' || hasDpopHeader) {
    const proof = await corge.internals.auth.verifyRequestDpop(c, { isTokenEndpoint: true })
    return { dpopJkt: proof.jkt, tokenMode }
  }
  return { tokenMode: 'cookie' }
}

const respondWithSession = async (
  corge: Corge,
  c: Context<AppEnv>,
  p: Promise<SessionIssuanceResult>
): Promise<Record<string, unknown>> => {
  const res = await p
  const mode: DpopTokenTransport = res.tokenMode ?? 'cookie'
  const activeToken = res.accessToken ?? res.sessionCookie
  const cookieMaxAge = res.accessToken
    ? (res.expiresInSeconds ?? Math.floor(CORGE_CONFIG.auth.accessTokenTtlMs / 1000))
    : Math.floor(CORGE_CONFIG.auth.sessionExpiresInMs / 1000)
  if (mode === 'cookie' || mode === 'both') {
    corge.internals.auth.setSessionCookie(c, activeToken, cookieMaxAge)
    if (res.refreshToken) corge.internals.auth.setRefreshCookie(c, res.refreshToken)
  }
  if (mode === 'dpop' || mode === 'both') {
    return {
      ...res.user,
      accessToken: activeToken,
      ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
      tokenType: res.dpopJkt ? 'DPoP' : 'Bearer',
      expiresIn: res.expiresInSeconds ?? Math.floor(CORGE_CONFIG.auth.accessTokenTtlMs / 1000)
    }
  }
  return res.user as unknown as Record<string, unknown>
}

export const corgeAuthRoutes = {
  'auth.dpop.nonce': {
    handler: async ({ corge, c }: { corge: Corge; c: Context<AppEnv> }) => {
      const { origin } = resolveTrustedRequestHtu(c)
      const issued = corge.internals.auth.issueDpopNonce(origin, Boolean(c.env?.isDev ?? corge.env.isDev))
      c.header('DPoP-Nonce', issued.nonce)
      c.header('Cache-Control', 'no-store')
      return issued
    }
  },
  'auth.jwks': {
    handler: async ({ corge, c }: { corge: Corge; c: Context<AppEnv> }) => {
      c.header('Cache-Control', 'public, max-age=300')
      return corge.auth.getPublicJwks(Boolean(c.env?.isDev ?? corge.env.isDev))
    }
  },
  'auth.oauth-protected-resource': {
    handler: async ({ c }: { c: Context<AppEnv> }) => {
      const { origin } = resolveTrustedRequestHtu(c)
      const dpop = CORGE_CONFIG.auth.dpop
      c.header('Cache-Control', 'public, max-age=300')
      return {
        resource: `${origin}/api`,
        jwks_uri: `${origin}/api/.well-known/jwks.json`,
        bearer_methods_supported: ['header'],
        dpop_signing_alg_values_supported: [...dpop.allowedAlgs],
        dpop_bound_access_tokens_required: dpop.mode === 'required',
        dpop_nonce_endpoint: `${origin}/api/auth/dpop/nonce`,
        mcp_endpoint: `${origin}/api/mcp`
      }
    }
  },
  'auth.custom-token': {
    input: customTokenBody,
    handler: async ({ corge, input, userId, role }: { corge: Corge; input: z.infer<typeof customTokenBody>; userId: EntryId; role: DbRole }) => {
      const isAdmin = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
      if ((input.uid || input.role || input.exchangeToken || input.dpopJkt) && !isAdmin) {
        return corge.errors.httpError(403, 'Admin privileges required to mint specific UID/role or exchange tokens', 'FORBIDDEN')
      }
      return corge.internals.auth.mintCustomToken(input.uid, {
        ...(input.role ? { role: input.role } : {}),
        ...(input.exchangeToken ? { exchangeToken: true } : {}),
        ...(input.dpopJkt ? { dpopJkt: input.dpopJkt } : {}),
        ...(input.tokenMode ? { tokenMode: input.tokenMode } : {})
      })
    }
  },
  'auth.session.create': {
    input: sessionBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof sessionBody> }) => {
      const issuanceOpts = await verifyIssuanceDpop(corge, c, input.tokenMode)
      return respondWithSession(corge, c, corge.internals.auth.createSession(input.idToken, undefined, issuanceOpts)).catch((err) => {
        if (corge.errors.isCorgeHttpException(err)) throw err
        return corge.errors.httpError(401, 'Invalid ID token', 'INVALID_ID_TOKEN')
      })
    }
  },
  'auth.session.get': {
    handler: async ({ userId }: { userId: EntryId }) => ({ userId })
  },
  'auth.refresh': {
    input: refreshBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof refreshBody> }) => {
      const cookieRt = getCookie(c, CORGE_CONFIG.auth.refreshCookie)
      if (!input.refreshToken && cookieRt) corge.internals.context.enforceCookieCsrf(c)
      const rawRt = input.refreshToken ?? cookieRt
      if (!rawRt) return corge.errors.httpError(401, 'Missing refresh token', 'MISSING_REFRESH_TOKEN')
      const dpopMode = CORGE_CONFIG.auth.dpop.mode
      const hasDpop = Boolean(readRequestHeader(c, 'dpop')?.trim())
      const proof =
        dpopMode !== 'off' && (dpopMode === 'required' || hasDpop)
          ? await corge.internals.auth.verifyRequestDpop(c, { isTokenEndpoint: true })
          : undefined
      const rotated = await corge.auth.refreshSession(rawRt, proof?.jkt, Boolean(c.env?.isDev ?? corge.env.isDev))
      const mode: DpopTokenTransport = input.tokenMode ?? rotated.transport
      if (mode === 'cookie' || mode === 'both') {
        corge.internals.auth.setSessionCookie(c, rotated.accessToken, rotated.expiresIn)
        corge.internals.auth.setRefreshCookie(c, rotated.refreshToken)
      }
      if (mode === 'dpop' || mode === 'both') {
        return {
          accessToken: rotated.accessToken,
          refreshToken: rotated.refreshToken,
          tokenType: rotated.tokenType,
          expiresIn: rotated.expiresIn
        }
      }
      return { ok: true, expiresIn: rotated.expiresIn }
    }
  },
  'auth.sign-up.email': {
    input: emailSignUpBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof emailSignUpBody> }) => {
      const issuanceOpts = await verifyIssuanceDpop(corge, c, input.tokenMode)
      return respondWithSession(corge, c, corge.internals.auth.signUpEmail(input.email, input.password, input.name, issuanceOpts))
    }
  },
  'auth.sign-in.email': {
    input: emailSignInBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof emailSignInBody> }) => {
      const issuanceOpts = await verifyIssuanceDpop(corge, c, input.tokenMode)
      return respondWithSession(corge, c, corge.internals.auth.signInEmail(input.email, input.password, issuanceOpts))
    }
  },
  'auth.sign-in.social': {
    input: socialSignInInput,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof socialSignInInput> }) => {
      const issuanceOpts = await verifyIssuanceDpop(corge, c, input.tokenMode)
      return respondWithSession(corge, c, corge.auth.signInSocial(input, issuanceOpts))
    }
  },
  'auth.social.link': {
    input: socialLinkInput,
    handler: async ({ corge, c, userId, input }: { corge: Corge; c: Context<AppEnv>; userId: EntryId; input: z.infer<typeof socialLinkInput> }) =>
      corge.auth.linkSocialProvider(input, userId, c.get('dpopJkt'))
  },
  'auth.step-up.ticket': {
    input: stepUpTicketBody,
    handler: async ({ corge, c, userId, input }: { corge: Corge; c: Context<AppEnv>; userId: EntryId; input: z.infer<typeof stepUpTicketBody> }) =>
      corge.auth.issueStepUpTicket({ userId, action: input.action, resource: input.resource, dpopJkt: c.get('dpopJkt') })
  },
  'auth.backchannel-logout': {
    input: backchannelLogoutBody,
    handler: async ({ corge, c, input, rawBody }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof backchannelLogoutBody>; rawBody?: string }) => {
      c.header('Cache-Control', 'no-store')
      let logoutToken = input.logout_token
      let provider = input.provider
      if (!logoutToken && rawBody) {
        const params = new URLSearchParams(rawBody)
        logoutToken = params.get('logout_token') ?? undefined
        provider = provider ?? params.get('provider') ?? undefined
      }
      if (!logoutToken) return corge.errors.httpError(400, 'Missing logout_token parameter', 'INVALID_LOGOUT_TOKEN')
      return corge.auth.verifyLogoutToken(logoutToken, provider, Boolean(c.env?.isDev ?? corge.env.isDev))
    }
  },
  'auth.email.send-verification': {
    input: sendVerificationEmailBody,
    handler: async ({ corge, userId }: { corge: Corge; userId: EntryId }) => corge.auth.sendVerificationEmail(userId)
  },
  'auth.email.verify': {
    input: verifyEmailBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof verifyEmailBody> }) => corge.auth.verifyEmail(input)
  },
  'auth.password.forgot': {
    input: forgotPasswordBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof forgotPasswordBody> }) => corge.auth.forgotPassword(input)
  },
  'auth.password.reset': {
    input: resetPasswordBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof resetPasswordBody> }) => corge.auth.resetPassword(input)
  },
  'auth.recovery-email.set': {
    input: setRecoveryEmailBody,
    handler: async ({ corge, userId, input }: { corge: Corge; userId: EntryId; input: z.infer<typeof setRecoveryEmailBody> }) =>
      corge.auth.setRecoveryEmail(input, userId)
  },
  'auth.recovery-email.verify': {
    input: verifyRecoveryEmailBody,
    handler: async ({ corge, userId, input }: { corge: Corge; userId: EntryId; input: z.infer<typeof verifyRecoveryEmailBody> }) =>
      corge.auth.verifyRecoveryEmail(input, userId)
  },
  'auth.account-recovery.initiate': {
    input: initiateAccountRecoveryBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof initiateAccountRecoveryBody> }) =>
      corge.auth.initiateAccountRecovery(input)
  },
  'auth.account-recovery.complete': {
    input: completeAccountRecoveryBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof completeAccountRecoveryBody> }) => {
      const issuanceOpts = await verifyIssuanceDpop(corge, c, input.tokenMode)
      return respondWithSession(corge, c, corge.auth.completeAccountRecovery(input, issuanceOpts))
    }
  },
  'auth.users.list': {
    handler: async ({ corge, query }: { corge: Corge; query?: Record<string, string | undefined> }) => {
      const includeDeleted = query?.includeDeleted === 'true' || query?.includeDeleted === '1'
      const rawLimit = query?.limit
      const pageToken = query?.pageToken?.trim() || undefined
      if (rawLimit !== undefined || pageToken !== undefined) {
        const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined
        if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000)) {
          return corge.errors.httpError(400, 'Invalid limit query parameter (1..1000)', 'VALIDATION_ERROR')
        }
        return corge.auth.listUsersPage({
          includeDeleted,
          ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
          ...(pageToken ? { pageToken } : {})
        })
      }
      return corge.auth.listUsers(includeDeleted)
    }
  },
  'auth.users.block': {
    input: blockUserBody,
    handler: async ({ corge, userId, role, input }: { corge: Corge; userId: EntryId; role: DbRole; input: z.infer<typeof blockUserBody> }) => {
      const isAdmin = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
      if (isAdmin && !input.userId) return corge.errors.httpError(400, 'Target userId is required for admin block/unblock', 'VALIDATION_ERROR')
      const targetUserId = input.userId ?? userId
      if (!isAdmin && (!input.blocked || targetUserId !== userId)) {
        return corge.errors.httpError(403, 'Admin privileges required to unblock users or block another user', 'FORBIDDEN')
      }
      return corge.auth.blockUser(targetUserId, input.blocked)
    }
  },
  'auth.users.delete': {
    mode: 'workflow' as const,
    workflowName: 'erase-user',
    input: eraseUserInput,
    output: eraseUserOutput,
    handler: async ({ corge, input, step }: { corge: Corge; input: EraseUserInput; step: StepRunner }) => corge.auth.eraseUser(input, step)
  },
  'auth.sign-out': {
    input: signOutBody,
    handler: async ({ corge, c }: { corge: Corge; c: Context<AppEnv> }) => {
      const cookie = getCookie(c, CORGE_CONFIG.auth.sessionCookie)
      const refreshCookie = getCookie(c, CORGE_CONFIG.auth.refreshCookie)
      const parsedAuth = parseAuthorizationHeader(readRequestHeader(c, 'authorization'))
      if (!parsedAuth && (cookie || refreshCookie)) corge.internals.context.enforceCookieCsrf(c)
      const headerToken = parsedAuth && !('malformed' in parsedAuth) ? parsedAuth.token : ''
      if (parsedAuth && !('malformed' in parsedAuth) && parsedAuth.scheme === 'dpop' && CORGE_CONFIG.auth.dpop.mode !== 'off') {
        await corge.internals.auth.verifyRequestDpop(c, { accessToken: headerToken })
      }
      await Promise.all([
        cookie ? corge.internals.auth.revokeSession(cookie, true, refreshCookie).catch(() => {}) : Promise.resolve(),
        headerToken && headerToken !== cookie ? corge.internals.auth.revokeSession(headerToken, false, refreshCookie).catch(() => {}) : Promise.resolve()
      ])
      deleteCookie(c, CORGE_CONFIG.auth.sessionCookie, sessionCookieAttrs(corge.env.isDev, c))
      deleteCookie(c, CORGE_CONFIG.auth.refreshCookie, refreshCookieAttrs(corge.env.isDev, c))
      return { ok: true }
    }
  }
}
