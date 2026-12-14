import { z } from 'zod'
import {
  CORGE_CONFIG,
  type AuthEmailPurpose,
  type AuthTokenPurpose,
  type AuthorizationDetail,
  type DbRole,
  type DpopSigningAlg,
  type DpopTokenTransport,
  type StepUpRequirement,
  type TransactionalEmailPayload
} from '../config'
import { entryId, type BaseEntryFields, type EntryId } from '../db'

export {
  type AuthEmailPurpose,
  type AuthTokenPurpose,
  type AuthorizationDetail,
  type DpopSigningAlg,
  type DpopTokenTransport,
  type StepUpRequirement,
  type TransactionalEmailPayload
}

export type OAuthProvider = 'google' | 'apple'

export interface LinkedProvider {
  provider: OAuthProvider
  providerUserId: string
  email?: string | null
  linkedAt: Date
}

export interface CachedTokenEntry {
  uid: EntryId
  role: DbRole
  exp: number
  cachedAt: number
  authTimeMs?: number
  /** Raw authentication timestamp in epoch seconds (strictly distinct from `iat`, used for RFC 9470 step-up). */
  authTime?: number
  acr?: string
  sid?: string
  familyId?: string
  dpopJkt?: string | null
  dpopTransport?: DpopTokenTransport | null
  authorizationDetails?: readonly AuthorizationDetail[]
  strictVerified: boolean
  emailVerified?: boolean
}

export interface VerifiedSessionToken {
  uid: EntryId
  role: DbRole
  emailVerified: boolean
  dpopJkt: string | null
  dpopTransport: DpopTokenTransport | null
  /** Raw authentication timestamp in epoch seconds (strictly distinct from `iat`). */
  authTime?: number
  acr?: string
  sid?: string
  familyId?: string
  authorizationDetails?: readonly AuthorizationDetail[]
}

export interface DpopBindingRecord {
  jkt: string
  transport: DpopTokenTransport
  userId?: EntryId
  expiresAtMs?: number
}

export interface SessionIssuanceResult {
  user: AuthUser
  sessionCookie: string
  accessToken?: string
  refreshToken?: string
  expiresInSeconds?: number
  dpopJkt?: string
  tokenMode?: DpopTokenTransport
}

export interface DpopProofHeader {
  typ: 'dpop+jwt'
  alg: DpopSigningAlg
  jwk: OidcTestJwk
}

export interface DpopProofClaims {
  jti: string
  htm: string
  htu: string
  iat: number
  ath?: string
  nonce?: string
}

export interface VerifiedDpopProof {
  jkt: string
  jti: string
  htm: string
  htu: string
  iat: number
  alg: DpopSigningAlg
  jwk: OidcTestJwk
  ath?: string
  nonce?: string
}

export interface VerifyDpopProofOptions {
  proof: string
  method: string
  url: string
  accessToken?: string
  /** Optional cookie credential: `ath` is optional (HttpOnly cookies are unreadable to JS) but verified if present. */
  cookieToken?: string
  expectedJkt?: string
  requireNonce?: boolean
  strictReplay?: boolean
  isTokenEndpoint?: boolean
  isDev?: boolean
  origin?: string
  nowMs?: number
}

export interface VerifyDpopJwtOptions {
  authorizationHeader?: string
  dpopHeader?: string
  method: string
  url: string
  issuer: string | readonly string[]
  audience: string | readonly string[]
  jwksUrl?: string
  publicKeys?: readonly OidcTestJwk[]
  allowedJwtAlgs?: readonly ('RS256' | 'ES256' | 'ES384' | 'PS256' | 'EdDSA')[]
  requireNonce?: boolean
  strictReplay?: boolean
  isDev?: boolean
  nowMs?: number
}

export interface VerifiedDpopJwt {
  payload: Record<string, unknown>
  header: Record<string, unknown>
  proof: VerifiedDpopProof
  jkt: string
  sub: string
  authTime?: number
  acr?: string
  authorizationDetails?: readonly AuthorizationDetail[]
}

export interface CreateDpopProofOptions {
  privateKey: import('node:crypto').KeyObject
  publicJwk: OidcTestJwk
  alg: DpopSigningAlg
  method: string
  url: string
  accessToken?: string
  nonce?: string
  jti?: string
  iat?: number
}

export interface DpopNonceIssueResult {
  nonce: string
  algs: readonly DpopSigningAlg[]
  expiresInSeconds: number
}

export interface RefreshTokenResult {
  accessToken: string
  refreshToken: string
  tokenType: 'DPoP' | 'Bearer'
  expiresIn: number
  userId: EntryId
  role: DbRole
  dpopJkt?: string
  transport: DpopTokenTransport
  authTime?: number
  acr?: string
  sid: string
  familyId: string
}

export interface StepUpTicketResult {
  ticket: string
  action: string
  expiresInSeconds: number
}

export interface BackchannelLogoutResult {
  ok: true
  iss: string
  sub?: string
  sid?: string
  uid?: EntryId
}

export interface UserAuthMetaRecord {
  email?: string | null
  emailVerified?: boolean
  name?: string | null
  avatarUrl?: string | null
  recoveryEmail?: string | null
  recoveryEmailVerified?: boolean
  linkedProviders?: LinkedProvider[]
  providerKeys?: string[]
  createdAt?: Date
  updatedAt?: Date
}

export interface VerifiedOidcClaims {
  sub: string
  email: string | null
  emailVerified: boolean
  name?: string
  picture?: string
}

export interface AuthUser {
  id: EntryId
  email: string | null
  emailVerified: boolean
  name: string | null
  avatarUrl?: string | null
  /** Secondary recovery email (stored normalized/lowercase) */
  recoveryEmail?: string | null
  /** True only after the user verifies ownership of `recoveryEmail` via OTP */
  recoveryEmailVerified?: boolean
  linkedProviders?: LinkedProvider[]
  customClaims?: Record<string, unknown>
  deleted: boolean
  createdAt: Date
  updatedAt: Date
}

export interface AuthTokenDoc extends BaseEntryFields {
  userId: EntryId
  purpose: AuthTokenPurpose
  /** Target email address (primary email or recovery email) */
  targetEmail: string
  /** SHA-256 hex digest of the 6-digit OTP code or 32-byte URL token */
  tokenHash: string
  urlTokenHash?: string
  /** Max 5 failed verification attempts before automatic invalidation */
  attempts: number
  expiresAt: Date
  consumedAt?: Date | null
}

export const eraseUserInput = z.object({
  userId: entryId,
  backupBeforeErase: z.boolean().default(false)
})
export const eraseUserOutput = z.object({
  userId: entryId,
  backupOperation: z.string().optional(),
  erasedFiles: z.number(),
  erasedChats: z.number(),
  erasedCollections: z.record(z.string(), z.number()).optional(),
  erasedUser: z.boolean()
})
export type EraseUserInput = z.input<typeof eraseUserInput>
export type EraseUserOutput = z.infer<typeof eraseUserOutput>

export const tokenModeSchema = z.enum(['cookie', 'dpop', 'both'])

export const customTokenBody = z
  .object({
    uid: entryId.refine((id) => id !== CORGE_CONFIG.auth.adminUserId, 'Reserved UID').optional(),
    role: z.enum(['user', 'admin']).optional(),
    exchangeToken: z.boolean().optional(),
    dpopJkt: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
    tokenMode: tokenModeSchema.optional()
  })
  .default({})
export const sessionBody = z.object({ idToken: z.string().min(1), tokenMode: tokenModeSchema.optional() })
export const emailSignUpBody = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(120).optional(),
  tokenMode: tokenModeSchema.optional()
})
export const emailSignInBody = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(128),
  tokenMode: tokenModeSchema.optional()
})

export const socialSignInInput = z.object({
  provider: z.enum(['google', 'apple']),
  /** OIDC ID token returned by Apple Sign-In (iOS/Capacitor/Web) or Google Sign-In */
  idToken: z.string().min(20),
  /** Optional raw nonce for Apple/Google Sign-In replay & DPoP jkt binding */
  nonce: z.string().optional(),
  /** Optional token delivery mode ('cookie' default; 'dpop' | 'both' for non-cookie clients) */
  tokenMode: tokenModeSchema.optional(),
  /**
   * Apple iOS/Capacitor quirk: Apple ONLY sends the user's `name` on the VERY FIRST authorization.
   * Accept optional first-time profile data from the client and persist it immediately.
   */
  profile: z
    .object({
      name: z.string().min(1).max(128).optional(),
      avatarUrl: z.string().url().optional()
    })
    .optional()
})
export type SocialSignInInput = z.infer<typeof socialSignInInput>

export const socialLinkInput = z.object({
  provider: z.enum(['google', 'apple']),
  idToken: z.string().min(20),
  nonce: z.string().optional()
})
export type SocialLinkInput = z.infer<typeof socialLinkInput>

export const refreshBody = z
  .object({
    refreshToken: z.string().min(16).max(512).optional(),
    tokenMode: tokenModeSchema.optional()
  })
  .default({})
export type RefreshInput = z.infer<typeof refreshBody>

export const stepUpTicketBody = z.object({
  action: z.string().min(1).max(128),
  resource: z.string().min(1).max(256).optional()
})
export type StepUpTicketInput = z.infer<typeof stepUpTicketBody>

export const backchannelLogoutBody = z
  .object({
    logout_token: z.string().min(20).optional(),
    provider: z.string().min(1).max(64).optional()
  })
  .default({})
export type BackchannelLogoutInput = z.infer<typeof backchannelLogoutBody>

export const sendVerificationEmailBody = z.object({}).default({})
export const verifyEmailBody = z.object({
  email: z.string().email(),
  codeOrToken: z.string().min(4).max(512)
})
export type VerifyEmailInput = z.infer<typeof verifyEmailBody>

export const forgotPasswordBody = z.object({
  email: z.string().email()
})
export type ForgotPasswordInput = z.infer<typeof forgotPasswordBody>

export const resetPasswordBody = z.object({
  email: z.string().email(),
  codeOrToken: z.string().min(4).max(512),
  newPassword: z.string().min(8).max(128)
})
export type ResetPasswordInput = z.infer<typeof resetPasswordBody>

export const setRecoveryEmailBody = z.object({
  recoveryEmail: z.string().email()
})
export type SetRecoveryEmailInput = z.infer<typeof setRecoveryEmailBody>

export const verifyRecoveryEmailBody = z.object({
  codeOrToken: z.string().min(4).max(512)
})
export type VerifyRecoveryEmailInput = z.infer<typeof verifyRecoveryEmailBody>

export const initiateAccountRecoveryBody = z.object({
  primaryEmail: z.string().email(),
  recoveryEmail: z.string().email()
})
export type InitiateAccountRecoveryInput = z.infer<typeof initiateAccountRecoveryBody>

export const completeAccountRecoveryBody = z.object({
  primaryEmail: z.string().email(),
  recoveryEmail: z.string().email(),
  codeOrToken: z.string().min(4).max(512),
  newPrimaryEmail: z.string().email(),
  newPassword: z.string().min(8).max(128).optional(),
  tokenMode: tokenModeSchema.optional()
})
export type CompleteAccountRecoveryInput = z.infer<typeof completeAccountRecoveryBody>

export const blockUserBody = z
  .object({ userId: entryId.optional(), blocked: z.boolean().default(true) })
  .default({ blocked: true })
export const signOutBody = z.object({}).default({})

export interface OidcTestJwk {
  kty?: string
  kid?: string
  alg?: string
  use?: string
  n?: string
  e?: string
  crv?: string
  x?: string
  y?: string
  [key: string]: unknown
}
