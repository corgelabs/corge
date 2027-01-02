import type { Context } from 'hono'
import { CORGE_CONFIG, type AppEnv, type DpopTokenTransport } from '../config'
import { getRegisteredCollectionNames, type EntryId } from '../db'
import type { Corge } from '../index'
import type { StepRunner } from '../tasks'
import { AuthDpopEngine, computeJwkThumbprint, createDpopProof } from './dpop'
import { AuthOidcEngine } from './oidc'
import { AuthRecoveryEngine } from './recovery'
import { resetRevocationWatermarksForTest } from './revocations'
import {
  eraseUserInput,
  eraseUserOutput,
  type AuthUser,
  type BackchannelLogoutResult,
  type CompleteAccountRecoveryInput,
  type CreateDpopProofOptions,
  type DpopNonceIssueResult,
  type EraseUserInput,
  type EraseUserOutput,
  type ForgotPasswordInput,
  type InitiateAccountRecoveryInput,
  type OidcTestJwk,
  type RefreshTokenResult,
  type ResetPasswordInput,
  type SessionIssuanceResult,
  type SetRecoveryEmailInput,
  type SocialLinkInput,
  type SocialSignInInput,
  type StepUpTicketResult,
  type VerifiedDpopJwt,
  type VerifiedDpopProof,
  type VerifyDpopJwtOptions,
  type VerifyDpopProofOptions,
  type VerifyEmailInput,
  type VerifyRecoveryEmailInput
} from './schema'
import { AuthSessionEngine, tokenCache, type SessionIssuanceOpts } from './session'
import { AuthStepUpEngine } from './step-up'
import { AuthTokenEngine } from './tokens'
import { hashToken, mapUserRecord, resolveUserRole } from './utils'

export class AuthService {
  readonly #corge: Corge
  readonly #tokens: AuthTokenEngine
  readonly #dpop: AuthDpopEngine
  readonly #session: AuthSessionEngine
  readonly #oidc: AuthOidcEngine
  readonly #recovery: AuthRecoveryEngine
  readonly #stepUp: AuthStepUpEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#tokens = new AuthTokenEngine(corgeClient)
    this.#dpop = new AuthDpopEngine(corgeClient)
    this.#session = new AuthSessionEngine(corgeClient, this.#tokens)
    this.#oidc = new AuthOidcEngine(corgeClient, this.#session)
    this.#recovery = new AuthRecoveryEngine(corgeClient, this.#session)
    this.#stepUp = new AuthStepUpEngine(corgeClient, this.#dpop, this.#session, this.#oidc)
  }

  signInSocial = (raw: SocialSignInInput, issuanceOpts?: SessionIssuanceOpts): Promise<SessionIssuanceResult> =>
    this.#oidc.signInSocial(raw, issuanceOpts)

  linkSocialProvider = (
    raw: SocialLinkInput,
    userId: EntryId = this.#corge.userId,
    dpopJkt?: string
  ): Promise<{ linked: true; provider: 'google' | 'apple'; providerUserId: string }> =>
    this.#oidc.linkSocialProvider(userId, raw, dpopJkt)

  refreshSession = (rawRefreshToken: string, dpopJkt?: string, isDev?: boolean): Promise<RefreshTokenResult> =>
    this.#session.refreshSession(rawRefreshToken, dpopJkt, isDev)

  verifyDpopProof = (opts: VerifyDpopProofOptions): Promise<VerifiedDpopProof> => this.#dpop.verifyDpopProof(opts)

  verifyDpopJwt = (opts: VerifyDpopJwtOptions): Promise<VerifiedDpopJwt> => this.#dpop.verifyDpopJwt(opts)

  computeJwkThumbprint = (jwk: OidcTestJwk): string => computeJwkThumbprint(jwk)

  createDpopProof = (opts: CreateDpopProofOptions): string => createDpopProof(opts)

  issueDpopNonce = (origin?: string, isDev?: boolean): DpopNonceIssueResult => this.#dpop.issueNonce(origin, isDev)

  getPublicJwks = (isDev?: boolean): { keys: OidcTestJwk[] } => this.#tokens.getPublicJwks(isDev)

  issueStepUpTicket = (opts: {
    userId?: EntryId
    action: string
    resource?: string
    dpopJkt?: string
    isDev?: boolean
  }): Promise<StepUpTicketResult> =>
    this.#stepUp.issueStepUpTicket({ ...opts, userId: opts.userId ?? this.#corge.userId })

  verifyLogoutToken = (logoutToken: string, provider?: string, isDev?: boolean): Promise<BackchannelLogoutResult> =>
    this.#stepUp.verifyLogoutToken(logoutToken, provider, isDev)

  enforceCookieCsrf = (c: Context<AppEnv>): void =>
    this.#corge.internals.context.enforceCookieCsrf(c)

  sendVerificationEmail = (userId?: EntryId): Promise<{ sent: true; expiresInMinutes: number }> =>
    this.#recovery.sendVerificationEmail(userId)

  verifyEmail = (raw: VerifyEmailInput): Promise<{ verified: true; userId: string }> => this.#recovery.verifyEmail(raw)

  forgotPassword = (raw: ForgotPasswordInput): Promise<{ sent: true }> => this.#recovery.forgotPassword(raw)

  resetPassword = (raw: ResetPasswordInput): Promise<{ reset: true }> => this.#recovery.resetPassword(raw)

  setRecoveryEmail = (
    raw: SetRecoveryEmailInput,
    userId?: EntryId
  ): Promise<{ recoveryEmail: string; recoveryEmailVerified: false; sent: true }> =>
    this.#recovery.setRecoveryEmail(raw, userId)

  verifyRecoveryEmail = (
    raw: VerifyRecoveryEmailInput,
    userId?: EntryId
  ): Promise<{ recoveryEmail: string; recoveryEmailVerified: true; verified: true }> =>
    this.#recovery.verifyRecoveryEmail(raw, userId)

  initiateAccountRecovery = (raw: InitiateAccountRecoveryInput): Promise<{ initiated: true }> =>
    this.#recovery.initiateAccountRecovery(raw)

  completeAccountRecovery = (
    raw: CompleteAccountRecoveryInput,
    issuanceOpts?: SessionIssuanceOpts
  ): Promise<SessionIssuanceResult> => this.#recovery.completeAccountRecovery(raw, issuanceOpts)

  getUser = async (uid: EntryId): Promise<AuthUser | undefined> => {
    try {
      const [u, meta] = await Promise.all([
        this.#session.getAuth().getUser(uid),
        this.#session.getUserAuthMeta(uid, this.#corge.env.isDev)
      ])
      return mapUserRecord(u, meta)
    } catch (err) {
      if ((err as { code?: unknown } | undefined)?.code === 'auth/user-not-found') return undefined
      throw err
    }
  }

  #assertAdmin = (action: string): void => {
    const isAdmin = this.#corge.role === 'admin' || this.#corge.userId === CORGE_CONFIG.auth.adminUserId
    if (!isAdmin) this.#corge.errors.httpError(403, `Admin privileges required for ${action}`, 'FORBIDDEN')
  }

  setClaims = async (uid: EntryId, claims: Record<string, unknown> | null): Promise<void> => {
    this.#assertAdmin('auth.setClaims')
    await this.#session.getAuth().setCustomUserClaims(uid, claims)
    await this.#session.revokeUserSessions(uid, this.#corge.env.isDev, { throwOnAuthError: true })
  }

  listUsersPage = async (opts?: {
    includeDeleted?: boolean
    limit?: number
    pageToken?: string
  }): Promise<{ users: AuthUser[]; nextPageToken?: string }> => {
    this.#assertAdmin('auth.listUsersPage')
    const pageLimit = Math.min(1000, Math.max(1, opts?.limit ?? 1000))
    const { users, pageToken } = await this.#session.getAuth().listUsers(pageLimit, opts?.pageToken)
    const includeDeleted = Boolean(opts?.includeDeleted)
    const mapped = users.map((u) => mapUserRecord(u)).filter((u) => includeDeleted || !u.deleted)
    return { users: mapped, ...(pageToken ? { nextPageToken: pageToken } : {}) }
  }

  listUsers = async (
    includeDeletedOrOpts: boolean | { includeDeleted?: boolean; limit?: number; pageToken?: string } = false
  ): Promise<AuthUser[]> => {
    if (typeof includeDeletedOrOpts === 'object' && (includeDeletedOrOpts.limit !== undefined || includeDeletedOrOpts.pageToken !== undefined)) {
      return (await this.listUsersPage(includeDeletedOrOpts)).users
    }
    const includeDeleted = typeof includeDeletedOrOpts === 'boolean' ? includeDeletedOrOpts : Boolean(includeDeletedOrOpts.includeDeleted)
    const all: AuthUser[] = []
    let pageToken: string | undefined
    do {
      const page = await this.listUsersPage({ includeDeleted, limit: 1000, ...(pageToken ? { pageToken } : {}) })
      all.push(...page.users)
      pageToken = page.nextPageToken
    } while (pageToken)
    return all
  }

  blockUser = async (userId: EntryId = this.#corge.userId, blocked = true): Promise<{ userId: EntryId; blocked: boolean }> => {
    const callerId = this.#corge.userId
    const isAdmin = this.#corge.role === 'admin' || callerId === CORGE_CONFIG.auth.adminUserId
    if (!isAdmin && (!blocked || userId !== callerId)) {
      return this.#corge.errors.httpError(403, 'Admin privileges required to unblock users or block another user', 'FORBIDDEN')
    }
    await this.#session.getAuth().updateUser(userId, { disabled: blocked })
    if (blocked) {
      await this.#session.revokeUserSessions(userId, this.#corge.env.isDev, { throwOnAuthError: true })
    } else {
      this.#session.evictUserTokens(userId)
      await this.#session.clearUserRevocation(userId, this.#corge.env.isDev)
    }
    return { userId, blocked }
  }

  #triggerFirestoreBackup = async (userId: string): Promise<string> => {
    const projectId = this.#corge.config.gcpProject
    const dbId = this.#corge.env.isDev ? this.#corge.config.firestoreDbs.dev : this.#corge.config.firestoreDbs.prod
    const bucketName = this.#corge.env.isDev ? this.#corge.config.storageBuckets.dev : this.#corge.config.storageBuckets.prod
    const outputUriPrefix = `gs://${bucketName}/backups/${dbId}-${userId}-${Date.now()}`
    const accessToken = await this.#corge.internals.registry.getGcpAccessToken()
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}:exportDocuments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ outputUriPrefix, collectionIds: getRegisteredCollectionNames() }),
        signal: AbortSignal.timeout(15_000)
      }
    )
    if (!res.ok) throw new Error(`Firestore exportDocuments failed (${res.status}): ${await res.text()}`)
    const data = (await res.json()) as { name?: string }
    return data.name ?? outputUriPrefix
  }

  eraseUser = async (raw: EraseUserInput, step: StepRunner = this.#corge.step): Promise<EraseUserOutput> => {
    const { userId, backupBeforeErase } = eraseUserInput.parse(raw)
    const isAdmin = this.#corge.role === 'admin' || this.#corge.userId === CORGE_CONFIG.auth.adminUserId
    if (!isAdmin && (userId !== this.#corge.userId || backupBeforeErase)) {
      return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    await step('disable-user', async () => {
      await this.#session.getAuth().updateUser(userId, { disabled: true }).catch((err: unknown) => {
        if ((err as { code?: unknown } | undefined)?.code !== 'auth/user-not-found') throw err
      })
      await this.#session.revokeUserSessions(userId, this.#corge.env.isDev, { throwOnAuthError: true }).catch((err: unknown) => {
        if ((err as { code?: unknown } | undefined)?.code !== 'auth/user-not-found') throw err
      })
    })
    const backupOperation = backupBeforeErase ? await step('backup', () => this.#triggerFirestoreBackup(userId)) : undefined
    const { erasedFiles, erasedChats, erasedCollections } = await this.#corge.internals.registry.cascadeEraseUserCollections(userId, step)
    const erasedUser = await step('erase-user', async () => {
      this.#session.evictUserTokens(userId)
      await Promise.all([
        this.#session.recordRevocation(userId, this.#corge.env.isDev),
        this.#session.getAuth().deleteUser(userId).catch((err: unknown) => {
          if ((err as { code?: unknown } | undefined)?.code !== 'auth/user-not-found') throw err
        })
      ])
      return true
    })
    return eraseUserOutput.parse({
      userId,
      ...(backupOperation ? { backupOperation } : {}),
      erasedFiles,
      erasedChats,
      ...(Object.keys(erasedCollections).length ? { erasedCollections } : {}),
      erasedUser
    })
  }

  get internals() {
    return {
      verifyToken: this.#session.verifyToken,
      hashToken,
      resolveUserRole,
      tokenCache,
      setTokenCache: this.#session.setTokenCache,
      recordRevocation: this.#session.recordRevocation,
      syncRevocations: this.#session.syncRevocations,
      registerTestOidcPublicKey: this.#oidc.registerTestOidcPublicKey,
      get sessionCookie() { return CORGE_CONFIG.auth.sessionCookie },
      get refreshCookie() { return CORGE_CONFIG.auth.refreshCookie },
      warmAuth: this.#session.getAuthWarm,
      mintCustomToken: this.#session.mintCustomToken,
      createSession: this.#session.createSession,
      signUpEmail: this.#oidc.signUpEmail,
      signInEmail: this.#oidc.signInEmail,
      revokeSession: this.#session.revokeSession,
      setSessionCookie: this.#session.setSessionCookie,
      setRefreshCookie: this.#tokens.setRefreshCookie,
      verifyRequestDpop: this.#dpop.verifyRequestProof,
      dpopChallengeError: this.#dpop.dpopChallengeError,
      issueDpopNonce: this.#dpop.issueNonce,
      evaluateStepUp: this.#stepUp.evaluateStepUp,
      signAccessToken: this.#tokens.signAccessToken,
      issueTokenPair: this.#tokens.issueTokenPair,
      clearAuthCaches: () => {
        this.#dpop.clearCaches()
        resetRevocationWatermarksForTest()
      }
    }
  }
}

export type { DpopTokenTransport }
