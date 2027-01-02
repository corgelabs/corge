import { z } from 'zod'
import type { AppBindings, EnvScopedString } from '../config'
import type { CircuitBreakerKey } from '../utils'

export type HmacSigningPreset = 'canonical-request' | 'timestamp-body'

export interface WebhookHmacSpec {
  preset: HmacSigningPreset
  secretEnv?: EnvScopedString
  secret?: string
  timestampHeader?: string
  signatureHeader?: string
  signaturePrefix?: string
  versionHeader?: string
  version?: string
  toleranceSeconds?: number
}

export interface WebhookTargetDefinition {
  url?: EnvScopedString
  urlEnv?: EnvScopedString
  path?: string
  events: readonly string[]
  hmac?: WebhookHmacSpec
  headers?: (ctx: {
    env: AppBindings
    isDev: boolean
    eventType: string
    eventId: string
  }) => Record<string, string>
  timeoutMs?: number
  breakerKey?: CircuitBreakerKey
  enabled?: boolean | ((ctx: { env: AppBindings; isDev: boolean }) => boolean)
}

export type WebhookTargetsMap = Record<string, WebhookTargetDefinition>

export interface EmitWebhookOptions {
  eventId?: string
  targets?: readonly string[]
  dedupe?: boolean
  wait?: boolean
  isDev?: boolean
}

export interface EmitWebhookTargetResult {
  target: string
  status: 'queued' | 'delivered' | 'deduped' | 'skipped' | 'failed'
  deliveryId: string
  taskId?: string
  httpStatus?: number
  reason?: string
}

export interface EmitWebhookResult {
  eventId: string
  eventType: string
  deliveries: EmitWebhookTargetResult[]
}

export interface HmacVerifyResult {
  valid: boolean
  reason?:
    | 'MISSING_SECRET'
    | 'MISSING_REQUEST_META'
    | 'MISSING_HEADERS'
    | 'INVALID_TIMESTAMP'
    | 'TIMESTAMP_EXPIRED'
    | 'INVALID_SIGNATURE'
  timestampSec?: number
}

export const webhookDeliveryJobSchema = z.object({
  deliveryId: z.string().min(1),
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  target: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  isDev: z.boolean().optional(),
  leaseId: z.string().optional()
})

export type WebhookDeliveryJob = z.infer<typeof webhookDeliveryJobSchema>

export type WebhookHttpTransport = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>

export interface DeliverWebhookOptions {
  url: string
  payload: Record<string, unknown> | string
  headers?: Record<string, string>
  hmac?: WebhookHmacSpec
  timeoutMs?: number
  maxAttempts?: number
  backoffMs?: readonly number[]
  allowHttp?: boolean
  isDev?: boolean
}

export interface DeliverWebhookResult {
  delivered: boolean
  attempts: number
  httpStatus?: number
  error?: string
}

export const WEBHOOK_DELIVER_WORKFLOW = '_corge.webhook.deliver'

export const defineWebhooks = <T extends WebhookTargetsMap>(targets: T): T => targets
