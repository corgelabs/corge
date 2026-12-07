import { deleteCookie, getCookie } from 'hono/cookie'
import type { Context } from 'hono'
import type { z } from 'zod'
import { CORGE_CONFIG, type AppEnv, type DbRole } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import type { StepRunner } from '../tasks'
import {
  blockUserBody,
  completeAccountRecoveryBody,
  customTokenBody,
  emailSignInBody,
  emailSignUpBody,
  eraseUserInput,
  eraseUserOutput,
  forgotPasswordBody,
  initiateAccountRecoveryBody,
  resetPasswordBody,
  sendVerificationEmailBody,
  sessionBody,
  setRecoveryEmailBody,
  signOutBody,
  socialSignInInput,
  verifyEmailBody,
  verifyRecoveryEmailBody,
  type AuthUser,
  type EraseUserInput
} from './schema'

const respondWithSession = async (
  corge: Corge,
  c: Context<AppEnv>,
  p: Promise<{ user: AuthUser; sessionCookie: string }>
): Promise<AuthUser> => {
  const { user, sessionCookie } = await p
  corge.internals.auth.setSessionCookie(c, sessionCookie)
  return user
}

export const corgeAuthRoutes = {
  'auth.custom-token': {
    input: customTokenBody,
    handler: async ({
      corge,
      input,
      userId,
      role
    }: {
      corge: Corge
      input: z.infer<typeof customTokenBody>
      userId: EntryId
      role: DbRole
    }) => {
      const isAdmin = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
      if ((input.uid || input.role || input.exchangeToken) && !isAdmin) {
        return corge.errors.httpError(
          403,
          'Admin privileges required to mint specific UID/role or exchange tokens',
          'FORBIDDEN'
        )
      }
      return corge.internals.auth.mintCustomToken(input.uid, {
        ...(input.role ? { role: input.role } : {}),
        ...(input.exchangeToken ? { exchangeToken: true } : {})
      })
    }
  },
  'auth.session.create': {
    input: sessionBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof sessionBody> }) =>
      respondWithSession(corge, c, corge.internals.auth.createSession(input.idToken)).catch(() =>
        corge.errors.httpError(401, 'Invalid ID token', 'INVALID_ID_TOKEN')
      )
  },
  'auth.session.get': {
    handler: async ({ userId }: { userId: EntryId }) => ({ userId })
  },
  'auth.sign-up.email': {
    input: emailSignUpBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof emailSignUpBody> }) =>
      respondWithSession(corge, c, corge.internals.auth.signUpEmail(input.email, input.password, input.name))
  },
  'auth.sign-in.email': {
    input: emailSignInBody,
    handler: async ({ corge, c, input }: { corge: Corge; c: Context<AppEnv>; input: z.infer<typeof emailSignInBody> }) =>
      respondWithSession(corge, c, corge.internals.auth.signInEmail(input.email, input.password))
  },
  'auth.sign-in.social': {
    input: socialSignInInput,
    handler: async ({
      corge,
      c,
      input
    }: {
      corge: Corge
      c: Context<AppEnv>
      input: z.infer<typeof socialSignInInput>
    }) => respondWithSession(corge, c, corge.auth.signInSocial(input))
  },
  'auth.email.send-verification': {
    input: sendVerificationEmailBody,
    handler: async ({ corge, userId }: { corge: Corge; userId: EntryId }) => corge.auth.sendVerificationEmail(userId)
  },
  'auth.email.verify': {
    input: verifyEmailBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof verifyEmailBody> }) =>
      corge.auth.verifyEmail(input)
  },
  'auth.password.forgot': {
    input: forgotPasswordBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof forgotPasswordBody> }) =>
      corge.auth.forgotPassword(input)
  },
  'auth.password.reset': {
    input: resetPasswordBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof resetPasswordBody> }) =>
      corge.auth.resetPassword(input)
  },
  'auth.recovery-email.set': {
    input: setRecoveryEmailBody,
    handler: async ({
      corge,
      userId,
      input
    }: {
      corge: Corge
      userId: EntryId
      input: z.infer<typeof setRecoveryEmailBody>
    }) => corge.auth.setRecoveryEmail(input, userId)
  },
  'auth.recovery-email.verify': {
    input: verifyRecoveryEmailBody,
    handler: async ({
      corge,
      userId,
      input
    }: {
      corge: Corge
      userId: EntryId
      input: z.infer<typeof verifyRecoveryEmailBody>
    }) => corge.auth.verifyRecoveryEmail(input, userId)
  },
  'auth.account-recovery.initiate': {
    input: initiateAccountRecoveryBody,
    handler: async ({ corge, input }: { corge: Corge; input: z.infer<typeof initiateAccountRecoveryBody> }) =>
      corge.auth.initiateAccountRecovery(input)
  },
  'auth.account-recovery.complete': {
    input: completeAccountRecoveryBody,
    handler: async ({
      corge,
      c,
      input
    }: {
      corge: Corge
      c: Context<AppEnv>
      input: z.infer<typeof completeAccountRecoveryBody>
    }) => respondWithSession(corge, c, corge.auth.completeAccountRecovery(input))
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
    handler: async ({
      corge,
      userId,
      role,
      input
    }: {
      corge: Corge
      userId: EntryId
      role: DbRole
      input: z.infer<typeof blockUserBody>
    }) => {
      const targetUserId = input.userId ?? userId
      const isAdmin = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
      if (!isAdmin && (!input.blocked || targetUserId !== userId)) {
        return corge.errors.httpError(
          403,
          'Admin privileges required to unblock users or block another user',
          'FORBIDDEN'
        )
      }
      return corge.auth.blockUser(targetUserId, input.blocked)
    }
  },
  'auth.users.delete': {
    mode: 'workflow' as const,
    workflowName: 'erase-user',
    input: eraseUserInput,
    output: eraseUserOutput,
    handler: async ({ corge, input, step }: { corge: Corge; input: EraseUserInput; step: StepRunner }) =>
      corge.auth.eraseUser(input, step)
  },
  'auth.sign-out': {
    input: signOutBody,
    handler: async ({ corge, c }: { corge: Corge; c: Context<AppEnv> }) => {
      const cookie = getCookie(c, CORGE_CONFIG.auth.sessionCookie)
      if (cookie) await corge.internals.auth.revokeSession(cookie).catch(() => {})
      deleteCookie(c, CORGE_CONFIG.auth.sessionCookie, { path: '/' })
      return { ok: true }
    }
  }
}
