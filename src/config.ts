import type { CorgeConfig, DeepPartial } from './config-types'

export * from './config-types'

try {
  process.loadEnvFile()
} catch {}

export const SECRET_NAMES = [
  'SDK_API_KEY',
  'JINA_API_KEY',
  'WEB_API_KEY',
  'DPOP_NONCE_SECRET',
  'AUTH_SIGNING_KEY'
] as const

const resolveGcpProject = (): string => {
  if (process.env.GCP_PROJECT) return process.env.GCP_PROJECT
  if (process.env.GCLOUD_PROJECT) return process.env.GCLOUD_PROJECT
  if (process.env.GOOGLE_CLOUD_PROJECT) return process.env.GOOGLE_CLOUD_PROJECT
  if (process.env.FIREBASE_CONFIG) {
    try {
      const parsed = JSON.parse(process.env.FIREBASE_CONFIG) as { projectId?: string }
      if (parsed.projectId) return parsed.projectId
    } catch {}
  }
  return ''
}

export const buildDefaultAllowedOrigins = (project: string, includeLocalhost = false): (string | RegExp)[] => [
  ...(includeLocalhost ? [/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i] : []),
  ...(project ? [`https://${project}.web.app`, `https://${project}.firebaseapp.com`] : [])
]

const gcpProject = resolveGcpProject()
const region = 'me-central1'
const defaultWebBaseUrl = `https://${gcpProject || 'app'}.web.app`

export const CORGE_CONFIG: CorgeConfig = {
  appName: gcpProject,
  gcpProject,
  region,
  secrets: [],
  firestoreDbs: { prod: gcpProject, dev: `${gcpProject}-dev` },
  storageBuckets: { prod: `${gcpProject}.firebasestorage.app`, dev: `${gcpProject}-dev` },
  db: {
    rbac: {
      admin: { any: ['*'] },
      user: { own: ['*'] },
      anon: {}
    }
  },
  context: {
    dir: 'src/context',
    maxSources: 5,
    userContextTimeoutMs: 3_500
  },
  serviceAccount: `firebase-adminsdk-fbsvc@${gcpProject}.iam.gserviceaccount.com`,
  computeAccount: '',
  workerUris: {
    prod: `https://${region}-${gcpProject}.cloudfunctions.net/${gcpProject}-tasks`,
    dev: `https://${region}-${gcpProject}.cloudfunctions.net/${gcpProject}-tasks-dev`
  },
  queueBaseNames: {
    prod: `${gcpProject}-tasks`,
    dev: `${gcpProject}-tasks-dev`
  },
  cloudRun: {
    memory: '4GiB',
    cpu: 2,
    http: { timeoutSeconds: 180, concurrency: 80, maxInstances: 50, invoker: 'public' },
    worker: { timeoutSeconds: 540, concurrency: 20, maxInstances: 20 }
  },
  tasks: {
    useCloudTasks: Boolean(process.env.K_SERVICE),
    inMemory: false,
    defaultShardsCount: 20,
    batchCreateSize: 100,
    maxAttempts: 3,
    hedgeAfterMs: 65_000,
    heartbeatIntervalMs: 20_000,
    heartbeatStaleMs: 30_000,
    timeoutMs: 510_000,
    ttlMs: 3_600_000,
    scanDeadlineSeconds: 120,
    defaultDeadlineSeconds: 540,
    claimCheckThresholdBytes: 204_800,
    yieldBudgetRatio: 0.75
  },
  ai: {
    provider: 'vertex',
    fallbackProviders: [],
    defaultAgentMaxSteps: 8,
    vertex: {
      location: 'global',
      defaultModel: 'claude-haiku-5-5',
      expertModel: 'claude-sonnet-5-5',
      extractionModel: 'gemini-3.5-flash-lite',
      decisionsModel: 'gemini-decision-1',
      embeddingModel: 'text-embedding-005',
      docAiLocation: 'eu',
      docAiProcessorDisplayName: 'corge-ocr',
      docAiProcessorId: ''
    },
    anthropic: {
      baseUrl: 'https://api.anthropic.com/v1',
      defaultModel: 'claude-haiku-5-5',
      expertModel: 'claude-sonnet-5-5',
      ocrModel: 'claude-haiku-5-5',
      decisionsModel: 'claude-haiku-5-5'
    },
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-6-luna',
      expertModel: 'gpt-6.2-sol',
      ocrModel: 'gpt-6-luna',
      decisionsModel: 'gpt-6-luna',
      embeddingModel: 'text-embedding-3-small'
    },
    jina: {
      baseUrl: 'https://api.jina.ai/v1',
      embeddingModel: 'jina-embeddings-v3'
    }
  },
  limits: {
    maxAttachments: 500,
    maxChatAttachments: 20,
    chatMessagesLimit: 15,
    defaultListLimit: 100,
    maxFileBytes: 20 * 1024 * 1024,
    maxBodyBytes: 25 * 1024 * 1024,
    maxWaitMs: 60_000,
    trustedProxyHops: 1,
    trustCloudflareHeaders: false,
    httpUser: { max: 300, windowMs: 60_000, keyBy: 'user' },
    httpIp: { max: 60, windowMs: 60_000, keyBy: 'ip' },
    buckets: {
      docai: { windowMs: 60_000, max: 1800 },
      decisions: { windowMs: 60_000, max: 2000 },
      ai: { windowMs: 60_000, max: 2000 },
      workflows: { windowMs: 1_000, max: 500 },
      firestore: { windowMs: 1_000, max: 500 },
      storage: { windowMs: 1_000, max: 1000 },
      emails: { windowMs: 1_000, max: 50 },
      payments: { windowMs: 1_000, max: 100 },
      webhooks: { windowMs: 1_000, max: 200 },
      cloudDb: { windowMs: 1_000, max: 500 },
      codeMode: { windowMs: 60_000, max: 60 }
    }
  },
  cloud: {
    db: {},
    tasks: {
      enabled: true,
      defaultDelaySeconds: 0,
      maxHorizonDays: 1825,
      maxChainDepth: 5,
      maxAttempts: 5,
      maxDispatchesPerSecond: 100,
      maxConcurrentDispatches: 200
    },
    push: {
      enabled: true,
      timeoutMs: 10_000
    }
  },
  codeMode: {
    enabled: true,
    memoryLimitBytes: 16 * 1024 * 1024,
    timeoutMs: 30_000,
    cpuTimeoutMs: 5_000,
    maxRpcCalls: 25,
    maxInFlightRpcCalls: 10,
    maxCodeBytes: 32_768,
    maxResultBytes: 256_000,
    maxLogs: 50,
    maxConcurrentExecutions: 8,
    allowDbAccess: false,
    allowUserFiles: true,
    allowUserTasks: true,
    allowUserCloudTasks: true,
    allowAdminSdk: true
  },
  mcp: {
    mode: 'hybrid'
  },
  auth: {
    sessionCookie: 'session',
    refreshCookie: 'refresh_session',
    accessTokenTtlMs: 15 * 60_000,
    refreshTokenTtlMs: 14 * 24 * 60 * 60 * 1000,
    refreshGracePeriodMs: 10_000,
    sessionExpiresInMs: 14 * 24 * 60 * 60 * 1000,
    tokenCacheTtlMs: 5 * 60_000,
    tokenCacheMaxSize: 2000,
    adminUserId: 'admin',
    allowedOrigins: buildDefaultAllowedOrigins(gcpProject),
    oauth: {
      autoLinkVerifiedEmail: false
    },
    dpop: {
      mode: 'required',
      noncePolicy: 'required',
      jtiReplayStore: 'strict-only',
      oidcNonceBinding: 'optional',
      allowedAlgs: ['ES256', 'EdDSA', 'ES384', 'PS256', 'RS256'],
      allowMasterKeyWithoutDpop: true,
      nonceWindowSeconds: 60,
      maxProofAgeSeconds: 60,
      clockSkewSeconds: 60,
      jtiCacheMaxSize: 10_000
    },
    csrf: {
      enforceOrigin: true,
      enforceContentType: true
    },
    stepUp: {
      defaultMaxAgeSeconds: 300,
      allowedAcrValues: ['pwd', 'oidc:google', 'oidc:apple', 'mfa', 'urn:ietf:params:oauth:acr:phrh'],
      ticketTtlSeconds: 120
    }
  },
  emails: {
    provider: 'resend',
    fallbackProviders: [],
    fromEmail: `no-reply@${gcpProject || 'app'}.firebaseapp.com`,
    fromName: gcpProject || 'App',
    actionBaseUrl: `https://${gcpProject || 'app'}.web.app`,
    otpTtlMinutes: 15,
    recoveryOtpTtlMinutes: 10,
    maxVerifyAttempts: 5,
    enforceSuppressionList: true,
    webhookToleranceSeconds: 300,
    authFlows: {
      verify_email: { actionPath: '/auth/verify-email', subject: 'Verify your email address' },
      reset_password: { actionPath: '/auth/reset-password', subject: 'Reset your password' },
      verify_recovery_email: { actionPath: '/auth/verify-recovery', subject: 'Verify your recovery email' },
      account_recovery: { actionPath: '/auth/account-recovery', subject: 'Recover your account' },
      welcome: { actionPath: '/dashboard', subject: 'Welcome!' },
      security_alert: { actionPath: '/settings/security', subject: 'Security alert on your account' }
    },
    resend: {
      baseUrl: 'https://api.resend.com'
    },
    postmark: {
      baseUrl: 'https://api.postmarkapp.com',
      messageStream: 'outbound'
    },
    mailtrap: {
      baseUrl: 'https://send.api.mailtrap.io',
      sandboxBaseUrl: 'https://sandbox.api.mailtrap.io'
    }
  },
  payments: {
    enabled: false,
    provider: 'dodo',
    fallbackProviders: [],
    defaultCurrency: 'usd',
    defaultPlanId: 'free',
    autoTrackAiTokens: true,
    aiTokenMeterName: 'ai_tokens',
    webhookToleranceSeconds: 300,
    urls: {
      successUrl: `${defaultWebBaseUrl}/billing/success`,
      cancelUrl: `${defaultWebBaseUrl}/billing/cancel`,
      returnUrl: `${defaultWebBaseUrl}/billing`
    },
    dodo: {
      liveBaseUrl: 'https://live.dodopayments.com',
      testBaseUrl: 'https://test.dodopayments.com'
    },
    stripe: {
      baseUrl: 'https://api.stripe.com/v1',
      apiVersion: '2025-02-24.acacia'
    },
    paddle: {
      liveBaseUrl: 'https://api.paddle.com',
      testBaseUrl: 'https://sandbox-api.paddle.com',
      taxCategory: 'saas'
    }
  }
}

const mergeDeep = <T extends object>(target: T, source?: DeepPartial<T>): T => {
  if (!source) return target
  const t = target as Record<string, unknown>
  for (const [k, v] of Object.entries(source)) {
    const existing = t[k]
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      !(v instanceof RegExp) &&
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing)
    ) {
      mergeDeep(existing, v as DeepPartial<typeof existing>)
    } else if (v !== undefined) {
      t[k] = v
    }
  }
  return target
}

export const defineConfig = (overrides?: DeepPartial<CorgeConfig>): CorgeConfig => {
  const projectChanged = Boolean(overrides?.gcpProject && overrides.gcpProject !== CORGE_CONFIG.gcpProject)
  const regionChanged = Boolean(overrides?.region && overrides.region !== CORGE_CONFIG.region)
  const p = overrides?.gcpProject ?? CORGE_CONFIG.gcpProject
  const r = overrides?.region ?? CORGE_CONFIG.region

  if (projectChanged) {
    CORGE_CONFIG.appName = p
    CORGE_CONFIG.firestoreDbs = { prod: p, dev: `${p}-dev` }
    CORGE_CONFIG.storageBuckets = { prod: `${p}.firebasestorage.app`, dev: `${p}-dev` }
    CORGE_CONFIG.serviceAccount = `firebase-adminsdk-fbsvc@${p}.iam.gserviceaccount.com`
    CORGE_CONFIG.queueBaseNames = { prod: `${p}-tasks`, dev: `${p}-tasks-dev` }
    CORGE_CONFIG.emails.fromEmail = `no-reply@${p}.firebaseapp.com`
    CORGE_CONFIG.emails.fromName = p
    CORGE_CONFIG.emails.actionBaseUrl = `https://${p}.web.app`
    CORGE_CONFIG.payments.urls = {
      successUrl: `https://${p}.web.app/billing/success`,
      cancelUrl: `https://${p}.web.app/billing/cancel`,
      returnUrl: `https://${p}.web.app/billing`
    }
    if (!overrides?.auth?.allowedOrigins) {
      CORGE_CONFIG.auth.allowedOrigins = buildDefaultAllowedOrigins(p)
    }
  }

  if (projectChanged || regionChanged) {
    CORGE_CONFIG.workerUris = {
      prod: `https://${r}-${p}.cloudfunctions.net/${p}-tasks`,
      dev: `https://${r}-${p}.cloudfunctions.net/${p}-tasks-dev`
    }
  }

  return mergeDeep(CORGE_CONFIG, overrides)
}
