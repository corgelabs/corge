import { randomBytes, randomInt } from 'node:crypto'
import type { UserRecord } from 'firebase-admin/auth'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { constantTimeEqual, normalizeDate } from '../utils'
import {
  completeAccountRecoveryBody,
  forgotPasswordBody,
  initiateAccountRecoveryBody,
  resetPasswordBody,
  setRecoveryEmailBody,
  verifyEmailBody,
  verifyRecoveryEmailBody,
  type AuthTokenPurpose,
  type AuthUser,
  type CompleteAccountRecoveryInput,
  type ForgotPasswordInput,
  type InitiateAccountRecoveryInput,
  type ResetPasswordInput,
  type SessionIssuanceResult,
  type SetRecoveryEmailInput,
  type TransactionalEmailPayload,
  type VerifyEmailInput,
  type VerifyRecoveryEmailInput
} from './schema'
import type { AuthSessionEngine, SessionIssuanceOpts } from './session'
import { hashToken } from './utils'

export class AuthRecoveryEngine {
  readonly #corge: Corge
  readonly #session: AuthSessionEngine

  constructor(corgeClient: Corge, session: AuthSessionEngine) {
    this.#corge = corgeClient
    this.#session = session
  }

  #issueAuthToken = async (
    userId: EntryId,
    purpose: AuthTokenPurpose,
    targetEmail: string,
    expiresInMinutes = this.#corge.config.emails.otpTtlMinutes
  ): Promise<TransactionalEmailPayload> => {
    const normalizedTarget = targetEmail.trim().toLowerCase()
    const code = String(randomInt(100_000, 1_000_000))
    const token = randomBytes(32).toString('base64url')
    const tokenHash = hashToken(code)
    const urlTokenHash = hashToken(token)
    const now = new Date()
    const expiresAt = new Date(now.getTime() + expiresInMinutes * 60_000)
    const docId = `${userId}_${purpose}`

    await this.#corge.db
      .firestore()
      .collection('auth_tokens')
      .doc(docId)
      .set({
        id: docId,
        userId,
        purpose,
        targetEmail: normalizedTarget,
        tokenHash,
        urlTokenHash,
        attempts: 0,
        expiresAt,
        consumedAt: null,
        deleted: false,
        createdAt: now,
        updatedAt: now
      })

    const payload: TransactionalEmailPayload = {
      to: normalizedTarget,
      purpose,
      code,
      token,
      expiresInMinutes,
      userId
    }
    await this.#corge.internals.emails.dispatchAuthEmail(payload)
    return payload
  }

  #consumeAuthToken = async (
    userId: EntryId,
    purpose: AuthTokenPurpose,
    expectedTargetEmail: string,
    codeOrToken: string,
    hideDetails = false
  ): Promise<void> => {
    const db = this.#corge.db.firestore()
    const docRef = db.collection('auth_tokens').doc(`${userId}_${purpose}`)
    const maxAttempts = this.#corge.config.emails.maxVerifyAttempts
    const normalizedExpected = expectedTargetEmail.trim().toLowerCase()
    const candidateHash = hashToken(codeOrToken)

    type ConsumeOutcome = 'valid' | 'missing_or_consumed' | 'expired' | 'max_attempts' | 'mismatch'

    const outcome = await db.runTransaction<ConsumeOutcome>(async (tx) => {
      const snap = await tx.get(docRef)
      if (!snap.exists) return 'missing_or_consumed'
      const data = snap.data() as Record<string, unknown> | undefined
      if (!data || data.deleted === true || data.consumedAt != null) return 'missing_or_consumed'

      const attempts = typeof data.attempts === 'number' ? data.attempts : 0
      if (attempts >= maxAttempts) return 'max_attempts'

      const now = new Date()
      if (normalizeDate(data.expiresAt, new Date(0)).getTime() <= now.getTime()) {
        tx.update(docRef, { deleted: true, updatedAt: now })
        return 'expired'
      }

      const targetEmail = String(data.targetEmail ?? '').trim().toLowerCase()
      const tokenHash = String(data.tokenHash ?? '')
      const urlTokenHash = typeof data.urlTokenHash === 'string' ? data.urlTokenHash : ''
      const matches =
        targetEmail === normalizedExpected &&
        (constantTimeEqual(candidateHash, tokenHash) ||
          (Boolean(urlTokenHash) && constantTimeEqual(candidateHash, urlTokenHash)))

      if (!matches) {
        const nextAttempts = attempts + 1
        const exhausted = nextAttempts >= maxAttempts
        tx.update(docRef, {
          attempts: nextAttempts,
          ...(exhausted ? { deleted: true, consumedAt: now } : {}),
          updatedAt: now
        })
        return exhausted ? 'max_attempts' : 'mismatch'
      }

      tx.update(docRef, { consumedAt: now, deleted: true, updatedAt: now })
      return 'valid'
    })

    if (outcome === 'valid') return
    if (hideDetails) {
      this.#corge.errors.httpError(400, 'Invalid or expired verification code', 'INVALID_OR_EXPIRED_TOKEN')
    }
    if (outcome === 'expired') this.#corge.errors.httpError(400, 'Verification token has expired', 'TOKEN_EXPIRED')
    if (outcome === 'max_attempts') {
      this.#corge.errors.httpError(
        400,
        'Maximum verification attempts exceeded; token invalidated',
        'TOKEN_MAX_ATTEMPTS_EXCEEDED'
      )
    }
    this.#corge.errors.httpError(400, 'Invalid or expired verification code', 'INVALID_OR_EXPIRED_TOKEN')
  }

  #unconsumeAuthToken = async (userId: EntryId, purpose: AuthTokenPurpose): Promise<void> => {
    await this.#corge.db
      .firestore()
      .collection('auth_tokens')
      .doc(`${userId}_${purpose}`)
      .update({ consumedAt: null, deleted: false, updatedAt: new Date() })
      .catch(() => {})
  }

  #requireUserByEmail = async (
    email: string,
    rejectDisabled = false
  ): Promise<{ user: UserRecord; normalizedEmail: string }> => {
    const normalizedEmail = email.trim().toLowerCase()
    const user = await this.#session
      .getAuth()
      .getUserByEmail(normalizedEmail)
      .catch(() => undefined)
    if (!user || !user.email || (rejectDisabled && user.disabled)) {
      return this.#corge.errors.httpError(400, 'Invalid or expired verification code', 'INVALID_OR_EXPIRED_TOKEN')
    }
    return { user, normalizedEmail }
  }

  sendVerificationEmail = async (
    userId: EntryId = this.#corge.userId
  ): Promise<{ sent: true; expiresInMinutes: number }> => {
    if (!userId) return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    const user = await this.#session
      .getAuth()
      .getUser(userId)
      .catch(() => undefined)
    if (!user || !user.email) {
      return this.#corge.errors.httpError(400, 'User does not have a primary email address', 'MISSING_EMAIL')
    }
    const expiresInMinutes = this.#corge.config.emails.otpTtlMinutes
    await this.#issueAuthToken(user.uid, 'verify_email', user.email, expiresInMinutes)
    return { sent: true, expiresInMinutes }
  }

  verifyEmail = async (raw: VerifyEmailInput): Promise<{ verified: true; userId: string }> => {
    const { email, codeOrToken } = verifyEmailBody.parse(raw)
    const { user, normalizedEmail } = await this.#requireUserByEmail(email, true)
    await this.#consumeAuthToken(user.uid, 'verify_email', user.email!, codeOrToken, true)
    try {
      await this.#session.getAuth().updateUser(user.uid, { emailVerified: true })
    } catch (err) {
      await this.#unconsumeAuthToken(user.uid, 'verify_email')
      throw err
    }
    await this.#session.upsertUserAuthMeta(
      user.uid,
      { email: normalizedEmail, emailVerified: true },
      this.#corge.env.isDev
    )
    this.#session.evictUserTokens(user.uid)
    return { verified: true, userId: user.uid }
  }

  forgotPassword = async (raw: ForgotPasswordInput): Promise<{ sent: true }> => {
    const { email } = forgotPasswordBody.parse(raw)
    const normalizedEmail = email.trim().toLowerCase()
    const user = await this.#session
      .getAuth()
      .getUserByEmail(normalizedEmail)
      .catch(() => undefined)
    if (user && user.email && !user.disabled) {
      await this.#issueAuthToken(user.uid, 'reset_password', user.email, this.#corge.config.emails.otpTtlMinutes)
    }
    return { sent: true }
  }

  resetPassword = async (raw: ResetPasswordInput): Promise<{ reset: true }> => {
    const { email, codeOrToken, newPassword } = resetPasswordBody.parse(raw)
    const { user } = await this.#requireUserByEmail(email, true)
    await this.#consumeAuthToken(user.uid, 'reset_password', user.email!, codeOrToken, true)
    try {
      await this.#session.getAuth().updateUser(user.uid, { password: newPassword })
    } catch (err) {
      await this.#unconsumeAuthToken(user.uid, 'reset_password')
      throw err
    }
    await this.#session.revokeUserSessions(user.uid, this.#corge.env.isDev, { throwOnAuthError: true })
    return { reset: true }
  }

  setRecoveryEmail = async (
    raw: SetRecoveryEmailInput,
    userId: EntryId = this.#corge.userId
  ): Promise<{ recoveryEmail: string; recoveryEmailVerified: false; sent: true }> => {
    if (!userId) return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    const { recoveryEmail } = setRecoveryEmailBody.parse(raw)
    const normalizedRecovery = recoveryEmail.trim().toLowerCase()
    const user = await this.#session
      .getAuth()
      .getUser(userId)
      .catch(() => undefined)
    if (!user) return this.#corge.errors.httpError(404, 'User not found', 'NOT_FOUND')
    if (!user.emailVerified) {
      return this.#corge.errors.httpError(403, 'Primary email must be verified before setting a recovery email', 'EMAIL_NOT_VERIFIED')
    }

    const primaryEmail = (user.email ?? '').trim().toLowerCase()
    if (primaryEmail && normalizedRecovery === primaryEmail) {
      return this.#corge.errors.httpError(
        400,
        'Recovery email must be different from primary email',
        'INVALID_RECOVERY_EMAIL'
      )
    }

    await this.#session.upsertUserAuthMeta(
      user.uid,
      {
        ...(primaryEmail ? { email: primaryEmail } : {}),
        recoveryEmail: normalizedRecovery,
        recoveryEmailVerified: false
      },
      this.#corge.env.isDev
    )
    await this.#issueAuthToken(
      user.uid,
      'verify_recovery_email',
      normalizedRecovery,
      this.#corge.config.emails.otpTtlMinutes
    )
    return { recoveryEmail: normalizedRecovery, recoveryEmailVerified: false, sent: true }
  }

  verifyRecoveryEmail = async (
    raw: VerifyRecoveryEmailInput,
    userId: EntryId = this.#corge.userId
  ): Promise<{ recoveryEmail: string; recoveryEmailVerified: true; verified: true }> => {
    if (!userId) return this.#corge.errors.httpError(401, 'Unauthorized', 'UNAUTHORIZED')
    const { codeOrToken } = verifyRecoveryEmailBody.parse(raw)
    const isDev = Boolean(this.#corge.env.isDev)
    const user = await this.#session
      .getAuth()
      .getUser(userId)
      .catch(() => undefined)
    if (!user || !user.emailVerified) {
      return this.#corge.errors.httpError(
        403,
        'Primary email must be verified before verifying a recovery email',
        'EMAIL_NOT_VERIFIED'
      )
    }
    const meta = await this.#session.getUserAuthMeta(userId, isDev)
    if (!meta?.recoveryEmail) {
      return this.#corge.errors.httpError(
        400,
        'No recovery email configured for this account',
        'MISSING_RECOVERY_EMAIL'
      )
    }
    const expectedRecovery = meta.recoveryEmail
    await this.#consumeAuthToken(userId, 'verify_recovery_email', expectedRecovery, codeOrToken)
    const db = this.#corge.db.firestore(isDev)
    const metaRef = db.collection('user_auth_meta').doc(userId)
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(metaRef)
      const current = snap.data() as { recoveryEmail?: string } | undefined
      if (current?.recoveryEmail !== expectedRecovery) {
        this.#corge.errors.httpError(409, 'Recovery email changed during verification', 'RECOVERY_EMAIL_CHANGED')
      }
      tx.set(metaRef, { recoveryEmailVerified: true, updatedAt: new Date() }, { merge: true })
    })
    return { recoveryEmail: expectedRecovery, recoveryEmailVerified: true, verified: true }
  }

  initiateAccountRecovery = async (raw: InitiateAccountRecoveryInput): Promise<{ initiated: true }> => {
    const { primaryEmail, recoveryEmail } = initiateAccountRecoveryBody.parse(raw)
    const normPrimary = primaryEmail.trim().toLowerCase()
    const normRecovery = recoveryEmail.trim().toLowerCase()
    const user = await this.#session
      .getAuth()
      .getUserByEmail(normPrimary)
      .catch(() => undefined)
    if (user && !user.disabled && (user.email ?? '').trim().toLowerCase() === normPrimary) {
      const meta = await this.#session.getUserAuthMeta(user.uid, this.#corge.env.isDev)
      if (meta?.recoveryEmail === normRecovery && meta.recoveryEmailVerified === true) {
        await this.#issueAuthToken(
          user.uid,
          'account_recovery',
          normRecovery,
          this.#corge.config.emails.recoveryOtpTtlMinutes
        )
      }
    }
    return { initiated: true }
  }

  completeAccountRecovery = async (
    raw: CompleteAccountRecoveryInput,
    issuanceOpts?: SessionIssuanceOpts
  ): Promise<SessionIssuanceResult> => {
    const { primaryEmail, recoveryEmail, codeOrToken, newPrimaryEmail, newPassword, tokenMode } =
      completeAccountRecoveryBody.parse(raw)
    const normPrimary = primaryEmail.trim().toLowerCase()
    const normRecovery = recoveryEmail.trim().toLowerCase()
    const normNewPrimary = newPrimaryEmail.trim().toLowerCase()

    const { user } = await this.#requireUserByEmail(normPrimary, true)
    if ((user.email ?? '').trim().toLowerCase() !== normPrimary) {
      return this.#corge.errors.httpError(400, 'Invalid or expired verification code', 'INVALID_OR_EXPIRED_TOKEN')
    }

    const meta = await this.#session.getUserAuthMeta(user.uid, this.#corge.env.isDev)
    if (!meta || meta.recoveryEmail !== normRecovery || meta.recoveryEmailVerified !== true) {
      return this.#corge.errors.httpError(400, 'Invalid or expired verification code', 'INVALID_OR_EXPIRED_TOKEN')
    }

    await this.#consumeAuthToken(user.uid, 'account_recovery', normRecovery, codeOrToken, true)
    try {
      await this.#session.getAuth().updateUser(user.uid, {
        email: normNewPrimary,
        emailVerified: false,
        password: newPassword ?? randomBytes(32).toString('base64url')
      })
    } catch (err) {
      await this.#unconsumeAuthToken(user.uid, 'account_recovery')
      if ((err as { code?: string } | undefined)?.code === 'auth/email-already-exists') {
        return this.#corge.errors.httpError(409, 'Email address is already in use', 'EMAIL_EXISTS')
      }
      throw err
    }
    await this.#session.upsertUserAuthMeta(
      user.uid,
      {
        email: normNewPrimary,
        emailVerified: false,
        linkedProviders: [],
        providerKeys: [],
        recoveryEmailVerified: false
      },
      this.#corge.env.isDev
    )
    await this.#session.revokeUserSessions(user.uid, this.#corge.env.isDev, { throwOnAuthError: true })
    await this.#issueAuthToken(user.uid, 'verify_email', normNewPrimary, this.#corge.config.emails.otpTtlMinutes)

    return this.#session.mintSessionForUid(
      user.uid,
      {
        email: normNewPrimary,
        emailVerified: false
      },
      { ...issuanceOpts, ...(tokenMode ? { tokenMode } : {}), acr: 'pwd' }
    )
  }
}
