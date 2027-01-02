import type { Context } from 'hono'
import type { CloudDbConfig, CloudPushConfig, CloudTasksConfig } from './cloud'
import type { CodeModeConfig } from './code'
import type { Corge } from './index'
import type { NormalizedPaymentWebhook } from './payments'
import type { CallerAuthInfo } from './router'

export type DbRole = 'admin' | 'user' | 'anon'
export type DbAction = 'read' | 'write' | 'create' | 'delete' | '*'
export type DbAccessScope = 'own' | 'any'

export type RbacRoleScopes = {
  [Scope in DbAccessScope]?: readonly DbAction[]
}

export type RbacConfig = {
  [Role in DbRole]?: RbacRoleScopes
}

export interface AppBindings {
  SDK_API_KEY: string
  DPOP_NONCE_SECRET?: string
  AUTH_SIGNING_KEY?: string
  GEMINI_API_KEY: string
  ANTHROPIC_API_KEY: string
  OPENAI_API_KEY: string
  JINA_API_KEY: string
  WEB_API_KEY: string
  RESEND_API_KEY: string
  RESEND_SANDBOX_API_KEY?: string
  RESEND_WEBHOOK_SECRET: string
  RESEND_SANDBOX_WEBHOOK_SECRET?: string
  POSTMARK_API_KEY: string
  POSTMARK_SANDBOX_API_KEY?: string
  POSTMARK_WEBHOOK_SECRET: string
  POSTMARK_SANDBOX_WEBHOOK_SECRET?: string
  MAILTRAP_API_KEY: string
  MAILTRAP_SANDBOX_API_KEY?: string
  MAILTRAP_WEBHOOK_SECRET: string
  MAILTRAP_SANDBOX_WEBHOOK_SECRET?: string
  STRIPE_API_KEY: string
  STRIPE_SANDBOX_API_KEY: string
  STRIPE_WEBHOOK_SECRET: string
  STRIPE_SANDBOX_WEBHOOK_SECRET: string
  DODO_API_KEY: string
  DODO_SANDBOX_API_KEY: string
  DODO_WEBHOOK_SECRET: string
  DODO_SANDBOX_WEBHOOK_SECRET: string
  PADDLE_API_KEY: string
  PADDLE_SANDBOX_API_KEY: string
  PADDLE_WEBHOOK_SECRET: string
  PADDLE_SANDBOX_WEBHOOK_SECRET: string
  isDev: boolean
  [key: string]: string | boolean | undefined
}

export interface AuthorizationDetail {
  type: string
  locations?: readonly string[]
  actions?: readonly string[]
  datatypes?: readonly string[]
  identifier?: string
  [key: string]: unknown
}

export type DpopSigningAlg = 'ES256' | 'ES384' | 'ES512' | 'EdDSA' | 'PS256' | 'RS256'
export type DpopMode = 'required' | 'optional' | 'off'
export type DpopRoutePolicy = 'required' | 'optional' | 'exempt'
export type DpopNoncePolicy = 'required' | 'issuance-and-strict' | 'optional' | 'off'
export type DpopJtiReplayStore = 'strict-only' | 'all' | 'memory'
export type DpopOidcNonceBinding = 'optional' | 'required' | 'off'
export type DpopTokenTransport = 'cookie' | 'dpop' | 'both'

export interface DpopConfig {
  mode: DpopMode
  noncePolicy: DpopNoncePolicy
  jtiReplayStore: DpopJtiReplayStore
  oidcNonceBinding: DpopOidcNonceBinding
  allowedAlgs: readonly DpopSigningAlg[]
  allowMasterKeyWithoutDpop: boolean
  nonceWindowSeconds: number
  maxProofAgeSeconds: number
  clockSkewSeconds: number
  jtiCacheMaxSize: number
  publicOrigins?: readonly (string | RegExp)[]
  htuPathPrefix?: string
}

export interface CsrfConfig {
  enforceOrigin: boolean
  enforceContentType: boolean
}

export interface StepUpRequirement {
  maxAgeSeconds?: number
  acrValues?: readonly string[]
  singleUseAction?: string
  authorizationDetail?: {
    type: string
    action?: string
    location?: string
    identifier?: string
  }
}

export interface StepUpConfig {
  defaultMaxAgeSeconds: number
  allowedAcrValues: readonly string[]
  ticketTtlSeconds: number
}

export interface OidcProviderConfig {
  issuer: string
  jwksUrl: string
  clientIds: readonly string[]
  allowedAlgs?: readonly ('RS256' | 'ES256' | 'ES384' | 'PS256' | 'EdDSA')[]
}

export interface AppEnv {
  Bindings: AppBindings
  Variables: {
    userId: string
    userRole: DbRole
    callerAuth?: CallerAuthInfo
    dpopJkt?: string
    authTime?: number
    acr?: string
    sid?: string
    familyId?: string
    tokenType?: 'DPoP' | 'Bearer' | 'Cookie' | 'MasterKey'
    authorizationDetails?: readonly AuthorizationDetail[]
  }
}

export interface RateLimitSpec {
  max: number
  windowMs: number
  keyBy?: 'user' | 'ip' | ((c: Context<AppEnv>) => string)
  maxConcurrency?: number
}

export type RateLimitConfig = RateLimitSpec | readonly RateLimitSpec[] | false

export type AiProvider = 'vertex' | 'anthropic' | 'openai'
export type AiModelTier = 'default' | 'expert'
export type McpMode = 'code' | 'tools' | 'hybrid'

export interface McpConfig {
  mode: McpMode
}

export interface AiConfig {
  provider: AiProvider
  fallbackProviders?: readonly AiProvider[]
  defaultAgentMaxSteps: number
  vertex: {
    location: string
    defaultModel: string
    expertModel: string
    extractionModel: string
    decisionsModel: string
    embeddingModel: string
    docAiLocation: string
    docAiProcessorDisplayName: string
    docAiProcessorId: string
  }
  anthropic: {
    baseUrl: string
    defaultModel: string
    expertModel: string
    ocrModel: string
    decisionsModel: string
  }
  openai: {
    baseUrl: string
    defaultModel: string
    expertModel: string
    ocrModel: string
    decisionsModel: string
    embeddingModel: string
  }
  jina: {
    baseUrl: string
    embeddingModel: string
  }
}

export type EmailProvider = 'resend' | 'postmark' | 'mailtrap'

export type AuthTokenPurpose =
  | 'verify_email'
  | 'reset_password'
  | 'verify_recovery_email'
  | 'account_recovery'

export type AuthEmailPurpose =
  | AuthTokenPurpose
  | 'welcome'
  | 'security_alert'

export interface TransactionalEmailPayload {
  to: string
  purpose: AuthEmailPurpose
  code: string
  token: string
  expiresInMinutes: number
  userId: string
}

export interface AuthEmailVariables {
  appName: string
  userId: string
  email: string
  purpose: AuthEmailPurpose
  code: string
  token: string
  actionUrl: string
  expiresInMinutes: number
  [key: string]: unknown
}

export type AuthFlowEmailHook = (
  payload: AuthEmailVariables,
  context: { corge: Corge; env: AppBindings }
) => Promise<boolean | Partial<AuthEmailVariables> | void>

export interface AuthFlowConfigSpec {
  subject?: string
  actionPath?: string
  onSend?: AuthFlowEmailHook
}

export interface EmailsConfig {
  provider: EmailProvider
  fallbackProviders?: readonly EmailProvider[]
  fromEmail: string
  fromName: string
  replyTo?: string
  actionBaseUrl: string
  otpTtlMinutes: number
  recoveryOtpTtlMinutes: number
  maxVerifyAttempts: number
  enforceSuppressionList: boolean
  webhookToleranceSeconds: number
  onAuthEmail?: AuthFlowEmailHook
  authFlows: Record<AuthEmailPurpose, AuthFlowConfigSpec>
  resend: {
    baseUrl: string
  }
  postmark: {
    baseUrl: string
    messageStream: string
  }
  mailtrap: {
    baseUrl: string
    sandboxBaseUrl: string
    sandboxInboxId?: string
  }
}

export type PaymentProvider = 'stripe' | 'dodo' | 'paddle'

export type EnvScopedString = string | { prod: string; dev: string }

export interface PaymentWebhookEventHookContext {
  provider: PaymentProvider
  event: NormalizedPaymentWebhook
  previous: Record<string, unknown>
  current: Record<string, unknown>
  raw: Record<string, unknown>
  userId: string
  corge: Corge
}

export type PaymentWebhookEventHook = (ctx: PaymentWebhookEventHookContext) => Promise<void> | void

export interface PaymentsConfig {
  enabled: boolean
  provider: PaymentProvider
  fallbackProviders?: readonly PaymentProvider[]
  defaultCurrency: Lowercase<string>
  defaultPlanId: string
  autoTrackAiTokens: boolean
  aiTokenMeterName: string
  webhookToleranceSeconds: number
  onWebhookEvent?: PaymentWebhookEventHook
  urls: {
    successUrl: EnvScopedString
    cancelUrl: EnvScopedString
    returnUrl: EnvScopedString
  }
  dodo: {
    liveBaseUrl: string
    testBaseUrl: string
  }
  stripe: {
    baseUrl: string
    apiVersion: string
  }
  paddle: {
    liveBaseUrl: string
    testBaseUrl: string
    taxCategory: 'saas' | 'digital-goods' | 'standard'
    checkoutUrl?: EnvScopedString
  }
}

export interface RateBucketConfig {
  windowMs: number
  max: number
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly (infer U)[]
    ? readonly U[]
    : T[K] extends object
      ? T[K] extends (...args: never[]) => unknown
        ? T[K]
        : DeepPartial<T[K]>
      : T[K]
}

export interface CorgeConfig {
  appName: string
  gcpProject: string
  region: string
  secrets: readonly string[]
  firestoreDbs: { prod: string; dev: string }
  storageBuckets: { prod: string; dev: string }
  db: {
    rbac: RbacConfig
  }
  context: {
    dir: string
    maxSources: number
    userContextTimeoutMs: number
  }
  serviceAccount: string
  computeAccount: string
  workerUris: { prod: string; dev: string }
  queueBaseNames: { prod: string; dev: string }
  cloudRun: {
    memory: '1GiB' | '2GiB' | '4GiB' | '8GiB'
    cpu: number
    http: { timeoutSeconds: number; concurrency: number; maxInstances: number; invoker: 'public' | 'private' }
    worker: { timeoutSeconds: number; concurrency: number; maxInstances: number }
  }
  tasks: {
    useCloudTasks: boolean
    inMemory?: boolean
    defaultShardsCount: number
    batchCreateSize: number
    maxAttempts: number
    hedgeAfterMs: number
    heartbeatIntervalMs: number
    heartbeatStaleMs: number
    timeoutMs: number
    ttlMs: number
    scanDeadlineSeconds: number
    defaultDeadlineSeconds: number
    claimCheckThresholdBytes: number
    yieldBudgetRatio: number
  }
  ai: AiConfig
  limits: {
    maxAttachments: number
    maxChatAttachments: number
    chatMessagesLimit: number
    defaultListLimit: number
    maxFileBytes: number
    maxBodyBytes: number
    maxWaitMs: number
    trustedProxyHops: number
    trustCloudflareHeaders: boolean
    httpUser: RateLimitSpec
    httpIp: RateLimitSpec
    buckets: {
      docai: RateBucketConfig
      decisions: RateBucketConfig
      ai: RateBucketConfig
      workflows: RateBucketConfig
      firestore: RateBucketConfig
      storage: RateBucketConfig
      emails: RateBucketConfig
      payments: RateBucketConfig
      webhooks: RateBucketConfig
      cloudDb: RateBucketConfig
      codeMode: RateBucketConfig
    }
  }
  cloud: {
    db: CloudDbConfig
    tasks: CloudTasksConfig
    push: CloudPushConfig
  }
  codeMode: CodeModeConfig
  mcp: McpConfig
  auth: {
    sessionCookie: string
    refreshCookie: string
    accessTokenTtlMs: number
    refreshTokenTtlMs: number
    refreshGracePeriodMs: number
    sessionExpiresInMs: number
    tokenCacheTtlMs: number
    tokenCacheMaxSize: number
    adminUserId: string
    allowedOrigins: (string | RegExp)[]
    oauth?: {
      googleClientIds?: string[]
      appleClientIds?: string[]
      autoLinkVerifiedEmail?: boolean
      providers?: Record<string, OidcProviderConfig>
    }
    dpop: DpopConfig
    csrf: CsrfConfig
    stepUp: StepUpConfig
  }
  emails: EmailsConfig
  payments: PaymentsConfig
}
