import { CORGE_CONFIG } from '../config'
import { getRegisteredCollectionNames, type EntryId } from '../db'
import type { Corge } from '../index'
import type { StepRunner } from '../tasks'
import { AuthOidcEngine } from './oidc'
import { AuthRecoveryEngine } from './recovery'
import {
  eraseUserInput,
  eraseUserOutput,
  type AuthUser,
  type CompleteAccountRecoveryInput,
  type EraseUserInput,
  type EraseUserOutput,
  type ForgotPasswordInput,
  type InitiateAccountRecoveryInput,
  type ResetPasswordInput,
  type SetRecoveryEmailInput,
  type SocialSignInInput,
  type VerifyEmailInput,
  type VerifyRecoveryEmailInput
} from './schema'
import { AuthSessionEngine, tokenCache } from './session'
import { hashToken, mapUserRecord, resolveUserRole } from './utils'

export class AuthService {
  readonly #corge: Corge
  readonly #session: AuthSessionEngine
  readonly #oidc: AuthOidcEngine
  readonly #recovery: AuthRecoveryEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#session = new AuthSessionEngine(corgeClient)
    this.#oidc = new AuthOidcEngine(corgeClient, this.#session)
    this.#recovery = new AuthRecoveryEngine(corgeClient, this.#session)
  }

  signInSocial = (raw: SocialSignInInput): Promise<{ user: AuthUser; sessionCookie: string }> =>
    this.#oidc.signInSocial(raw)

  sendVerificationEmail = (userId?: EntryId): Promise<{ sent: true; expiresInMinutes: number }> =>
    this.#recovery.sendVerificationEmail(userId)

  verifyEmail = (raw: VerifyEmailInput): Promise<{ verified: true; userId: string }> =>
    this.#recovery.verifyEmail(raw)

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

  completeAccountRecovery = (raw: CompleteAccountRecoveryInput): Promise<{ user: AuthUser; sessionCookie: string }> =>
    this.#recovery.completeAccountRecovery(raw)

  getUser = async (uid: EntryId): Promise<AuthUser | undefined> => {
    try {
      const [u, meta] = await Promise.all([
        this.#session.getAuth().getUser(uid),
        this.#session.getUserAuthMeta(uid, this.#corge.env.isDev)
      ])
      return mapUserRecord(u, meta)
    } catch {
      return undefined
    }
  }

  setClaims = async (uid: EntryId, claims: Record<string, unknown> | null): Promise<void> => {
    await this.#session.getAuth().setCustomUserClaims(uid, claims)
    this.#session.evictUserTokens(uid)
    await this.#session.recordRevocation(uid, this.#corge.env.isDev)
  }

  listUsersPage = async (opts?: {
    includeDeleted?: boolean
    limit?: number
    pageToken?: string
  }): Promise<{ users: AuthUser[]; nextPageToken?: string }> => {
    const pageLimit = Math.min(1000, Math.max(1, opts?.limit ?? 1000))
    const { users, pageToken } = await this.#session.getAuth().listUsers(pageLimit, opts?.pageToken)
    const includeDeleted = Boolean(opts?.includeDeleted)
    const mapped = users.map((u) => mapUserRecord(u)).filter((u) => includeDeleted || !u.deleted)
    return { users: mapped, ...(pageToken ? { nextPageToken: pageToken } : {}) }
  }

  listUsers = async (
    includeDeletedOrOpts: boolean | { includeDeleted?: boolean; limit?: number; pageToken?: string } = false
  ): Promise<AuthUser[]> => {
    if (
      typeof includeDeletedOrOpts === 'object' &&
      (includeDeletedOrOpts.limit !== undefined || includeDeletedOrOpts.pageToken !== undefined)
    ) {
      return (await this.listUsersPage(includeDeletedOrOpts)).users
    }
    const includeDeleted =
      typeof includeDeletedOrOpts === 'boolean' ? includeDeletedOrOpts : Boolean(includeDeletedOrOpts.includeDeleted)
    const all: AuthUser[] = []
    let pageToken: string | undefined
    do {
      const page = await this.listUsersPage({
        includeDeleted,
        limit: 1000,
        ...(pageToken ? { pageToken } : {})
      })
      all.push(...page.users)
      pageToken = page.nextPageToken
    } while (pageToken)
    return all
  }

  blockUser = async (
    userId: EntryId = this.#corge.userId,
    blocked = true
  ): Promise<{ userId: EntryId; blocked: boolean }> => {
    const callerId = this.#corge.userId
    const isAdmin = this.#corge.role === 'admin' || callerId === CORGE_CONFIG.auth.adminUserId
    if (!isAdmin && (!blocked || userId !== callerId)) {
      return this.#corge.errors.httpError(
        403,
        'Admin privileges required to unblock users or block another user',
        'FORBIDDEN'
      )
    }
    const auth = this.#session.getAuth()
    this.#session.evictUserTokens(userId)
    await Promise.all([
      blocked
        ? this.#session.recordRevocation(userId, this.#corge.env.isDev)
        : this.#session.clearUserRevocation(userId, this.#corge.env.isDev),
      ...(blocked ? [auth.revokeRefreshTokens(userId).catch(() => {})] : []),
      auth.updateUser(userId, { disabled: blocked }).catch(() => {})
    ])
    return { userId, blocked }
  }

  #triggerFirestoreBackup = async (userId: string): Promise<string> => {
    const projectId = this.#corge.config.gcpProject
    const dbId = this.#corge.env.isDev ? this.#corge.config.firestoreDbs.dev : this.#corge.config.firestoreDbs.prod
    const bucketName = this.#corge.env.isDev
      ? this.#corge.config.storageBuckets.dev
      : this.#corge.config.storageBuckets.prod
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
    const backupOperation = backupBeforeErase
      ? await step('backup', () => this.#triggerFirestoreBackup(userId))
      : undefined

    const { erasedFiles, erasedChats, erasedCollections } =
      await this.#corge.internals.registry.cascadeEraseUserCollections(userId, step)

    const erasedUser = await step('erase-user', async () => {
      this.#session.evictUserTokens(userId)
      await Promise.all([
        this.#session.recordRevocation(userId, this.#corge.env.isDev),
        this.#session.getAuth().deleteUser(userId).catch(() => {})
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
    const getAuthWarm = this.#session.getAuthWarm
    return {
      verifyToken: this.#session.verifyToken,
      hashToken,
      resolveUserRole,
      tokenCache,
      setTokenCache: this.#session.setTokenCache,
      recordRevocation: this.#session.recordRevocation,
      syncRevocations: this.#session.syncRevocations,
      registerTestOidcPublicKey: this.#oidc.registerTestOidcPublicKey,
      get sessionCookie() {
        return CORGE_CONFIG.auth.sessionCookie
      },
      get authWarm() {
        return getAuthWarm()
      },
      mintCustomToken: this.#session.mintCustomToken,
      createSession: this.#session.createSession,
      signUpEmail: this.#oidc.signUpEmail,
      signInEmail: this.#oidc.signInEmail,
      revokeSession: this.#session.revokeSession,
      setSessionCookie: this.#session.setSessionCookie
    }
  }
}
