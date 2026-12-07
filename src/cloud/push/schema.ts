import { z } from 'zod'
import type { EnvScopedString } from '../../config'

export interface CloudPushConfig {
  enabled: boolean
  projectId?: EnvScopedString
  projectIdEnv?: EnvScopedString
  defaultTitle?: string
  defaultIconUrl?: string
  defaultBadgeUrl?: string
  webBaseUrl?: EnvScopedString
  ignoredTokenSubstrings?: readonly string[]
  timeoutMs: number
}

export const sendPushInput = z.object({
  token: z.string().trim().min(1),
  title: z.string().max(256).optional(),
  body: z.string().max(4000).optional(),
  link: z.string().max(1024).optional(),
  webLink: z.string().max(1024).optional(),
  badge: z.coerce.number().int().nonnegative().optional(),
  silent: z.boolean().optional(),
  data: z.record(z.string(), z.string()).optional(),
  ttlSeconds: z.coerce.number().int().positive().max(2_419_200).optional(),
  projectId: z.string().trim().min(1).optional()
})

export type SendPushInput = z.infer<typeof sendPushInput>

export interface SendPushOptions {
  isDev?: boolean
  signal?: AbortSignal
}

export interface SendPushResult {
  delivered: boolean
  messageId?: string
  permanentTokenError: boolean
  skipped?: boolean
  reason?: string
  status: number
  errorCode?: string
  errorMessage?: string
}

export interface SendBatchPushResult {
  total: number
  delivered: number
  failed: number
  permanentTokenErrors: number
  results: SendPushResult[]
}

export interface FcmApiResponse {
  name?: string
  error?: {
    code?: number
    message?: string
    status?: string
    details?: Array<{ errorCode?: string }>
  }
}

export type CloudPushTestTransport = (req: {
  url: string
  projectId: string
  payload: Record<string, unknown>
}) => Promise<{ status: number; data: FcmApiResponse }>
