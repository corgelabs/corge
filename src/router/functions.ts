import { getRequestListener } from '@hono/node-server'
import { defineSecret } from 'firebase-functions/params'
import { HttpsError, onRequest } from 'firebase-functions/v2/https'
import { onTaskDispatched } from 'firebase-functions/v2/tasks'
import type { Hono } from 'hono'
import { collectCloudDbSecrets, collectCloudPushSecrets } from '../cloud'
import {
  CORGE_CONFIG,
  SECRET_NAMES,
  type AiProvider,
  type AppEnv,
  type EmailProvider,
  type PaymentProvider
} from '../config'
import type { Corge } from '../index'
import type { WorkflowRuntimeEntry, WorkflowTaskPayload } from '../tasks'
import { collectWebhookSecrets, getRegisteredWebhooks } from '../webhooks'

const AI_PROVIDER_SECRETS: Record<AiProvider, readonly string[]> = {
  vertex: ['GEMINI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY']
}

const EMAIL_PROVIDER_SECRETS: Record<EmailProvider, { prod: readonly string[]; dev: readonly string[] }> = {
  resend: {
    prod: ['RESEND_API_KEY', 'RESEND_WEBHOOK_SECRET'],
    dev: ['RESEND_SANDBOX_API_KEY', 'RESEND_SANDBOX_WEBHOOK_SECRET']
  },
  postmark: {
    prod: ['POSTMARK_API_KEY', 'POSTMARK_WEBHOOK_SECRET'],
    dev: ['POSTMARK_SANDBOX_API_KEY', 'POSTMARK_SANDBOX_WEBHOOK_SECRET']
  },
  mailtrap: {
    prod: ['MAILTRAP_API_KEY', 'MAILTRAP_WEBHOOK_SECRET'],
    dev: ['MAILTRAP_SANDBOX_API_KEY', 'MAILTRAP_SANDBOX_WEBHOOK_SECRET']
  }
}

const PAYMENT_PROVIDER_SECRETS: Record<PaymentProvider, { prod: readonly string[]; dev: readonly string[] }> = {
  stripe: {
    prod: ['STRIPE_API_KEY', 'STRIPE_WEBHOOK_SECRET'],
    dev: ['STRIPE_SANDBOX_API_KEY', 'STRIPE_SANDBOX_WEBHOOK_SECRET']
  },
  dodo: {
    prod: ['DODO_API_KEY', 'DODO_WEBHOOK_SECRET'],
    dev: ['DODO_SANDBOX_API_KEY', 'DODO_SANDBOX_WEBHOOK_SECRET']
  },
  paddle: {
    prod: ['PADDLE_API_KEY', 'PADDLE_WEBHOOK_SECRET'],
    dev: ['PADDLE_SANDBOX_API_KEY', 'PADDLE_SANDBOX_WEBHOOK_SECRET']
  }
}

const collectUniqueProviders = <T extends string>(primary: T, fallbacks?: readonly T[]): T[] => [
  ...new Set([primary, ...(fallbacks ?? []).slice(0, 2)])
]

export const collectCloudFunctionSecrets = (isDev: boolean): string[] => {
  const aiSecrets = collectUniqueProviders(CORGE_CONFIG.ai.provider, CORGE_CONFIG.ai.fallbackProviders).flatMap(
    (p) => AI_PROVIDER_SECRETS[p]
  )
  const emailSecrets = collectUniqueProviders(
    CORGE_CONFIG.emails.provider,
    CORGE_CONFIG.emails.fallbackProviders
  ).flatMap((p) => EMAIL_PROVIDER_SECRETS[p][isDev ? 'dev' : 'prod'])
  const paymentSecrets = CORGE_CONFIG.payments.enabled
    ? collectUniqueProviders(CORGE_CONFIG.payments.provider, CORGE_CONFIG.payments.fallbackProviders).flatMap(
        (p) => PAYMENT_PROVIDER_SECRETS[p][isDev ? 'dev' : 'prod']
      )
    : []
  const registeredWebhooks = getRegisteredWebhooks()
  return [
    ...new Set<string>([
      ...SECRET_NAMES,
      ...aiSecrets,
      ...emailSecrets,
      ...paymentSecrets,
      ...CORGE_CONFIG.secrets,
      ...collectCloudDbSecrets(CORGE_CONFIG.cloud.db, isDev),
      ...collectCloudPushSecrets(CORGE_CONFIG.cloud.push, isDev),
      ...collectWebhookSecrets(registeredWebhooks, isDev)
    ])
  ]
}

export const assignDashedExport = (
  functions: Record<string, unknown>,
  dashedName: string,
  handler: unknown
): void => {
  if (!dashedName) return
  functions[dashedName] = handler
  const parts = dashedName.split('-')
  if (parts.length <= 1) return
  let cursor: Record<string, unknown> = functions
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!
    const existing = cursor[seg]
    if (
      existing === undefined ||
      existing === null ||
      (typeof existing !== 'object' && typeof existing !== 'function')
    ) {
      cursor[seg] = {}
    }
    cursor = cursor[seg] as Record<string, unknown>
  }
  const leaf = parts[parts.length - 1]!
  const prev = cursor[leaf]
  cursor[leaf] =
    prev && (typeof prev === 'object' || typeof prev === 'function')
      ? Object.assign(handler as object, prev)
      : handler
}

export const createCloudFunctions = (
  corge: Corge,
  app: Hono<AppEnv>,
  devApp: Hono<AppEnv>,
  workflowRegistry: Record<string, WorkflowRuntimeEntry>
): Record<string, unknown> => {
  const buildSharedOpts = (isDev: boolean) => ({
    region: CORGE_CONFIG.region,
    memory: CORGE_CONFIG.cloudRun.memory,
    cpu: CORGE_CONFIG.cloudRun.cpu,
    secrets: collectCloudFunctionSecrets(isDev).map((name) => defineSecret(name))
  })
  const workerBase = {
    invoker: [CORGE_CONFIG.serviceAccount, ...(CORGE_CONFIG.computeAccount ? [CORGE_CONFIG.computeAccount] : [])],
    retryConfig: { maxAttempts: Math.max(CORGE_CONFIG.tasks.maxAttempts, 5), minBackoffSeconds: 5, maxBackoffSeconds: 30 },
    rateLimits: { maxConcurrentDispatches: 1000, maxDispatchesPerSecond: 500 }
  }
  const allowedInvokers = new Set(workerBase.invoker.filter(Boolean))
  const makeWorker = (isDev: boolean) =>
    onTaskDispatched<WorkflowTaskPayload>({ ...buildSharedOpts(isDev), ...CORGE_CONFIG.cloudRun.worker, ...workerBase }, async (req) => {
      const tokenEmail = (req as { auth?: { token?: { email?: string } } }).auth?.token?.email
      const isEmulator = process.env.FUNCTIONS_EMULATOR === 'true'
      if (!isEmulator && allowedInvokers.size > 0 && (!tokenEmail || !allowedInvokers.has(tokenEmail))) {
        throw new HttpsError('permission-denied', 'Unauthorized Cloud Tasks invoker')
      }
      try {
        await corge.internals.workflows.execute({ ...req.data, isDev }, workflowRegistry)
      } catch (err) {
        if (!corge.errors.isStaleWorkerEpochError(err)) throw err
      }
    })

  const httpHandler = onRequest({ ...buildSharedOpts(false), ...CORGE_CONFIG.cloudRun.http }, getRequestListener((req) => app.fetch(req)))
  const devHttpHandler = onRequest({ ...buildSharedOpts(true), ...CORGE_CONFIG.cloudRun.http }, getRequestListener((req) => devApp.fetch(req)))
  const tasksHandler = makeWorker(false)
  const devTasksHandler = makeWorker(true)

  const fnName = CORGE_CONFIG.gcpProject
  const deployTarget = process.env.CORGE_DEPLOY_TARGET
  const entries: readonly (readonly [string, unknown])[] = [
    ...(deployTarget !== 'dev' ? ([[fnName, httpHandler], [`${fnName}-tasks`, tasksHandler]] as const) : []),
    ...(deployTarget !== 'prod' ? ([[`${fnName}-dev`, devHttpHandler], [`${fnName}-tasks-dev`, devTasksHandler]] as const) : [])
  ]
  const functions: Record<string, unknown> = {}
  for (const [dashedName, handler] of entries) assignDashedExport(functions, dashedName, handler)
  return functions
}
