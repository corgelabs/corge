import { z } from 'zod'
import type { DbRole, EnvScopedString } from '../../config'
import { isSafeFirestoreDocId, type EntryId } from '../../db'
import type { Corge } from '../../index'

export const MAX_CLOUD_TASK_DELAY_SECONDS = 28 * 24 * 60 * 60
export const MAX_SCHEDULE_HORIZON_DAYS = 1825
export const HOP_GRACE_SECONDS = 60
export const CLOUD_TASK_EXECUTE_WORKFLOW = '_corge.cloud.task.execute'

export interface CloudTasksConfig {
  enabled: boolean
  queue?: EnvScopedString
  defaultDelaySeconds: number
  maxHorizonDays: number
  maxChainDepth: number
  maxAttempts: number
  maxDispatchesPerSecond: number
  maxConcurrentDispatches: number
}

export interface CloudTaskHandlerContext<I = unknown> {
  input: I
  taskId: string
  userId: EntryId
  role: DbRole
  scopes: readonly string[]
  isDev: boolean
  chainDepth: number
  corge: Corge
  signal: AbortSignal
}

export interface CloudTaskHandlerDefinition<I = any, O = any> {
  description?: string
  input: z.ZodType<I>
  scopes?: readonly string[]
  auth?: 'user' | 'admin'
  handler: (ctx: CloudTaskHandlerContext<I>) => Promise<O> | O
}

export type CloudTasksMap = Record<string, CloudTaskHandlerDefinition<any, any>>

export const defineCloudTask = <I, O>(def: CloudTaskHandlerDefinition<I, O>): CloudTaskHandlerDefinition<I, O> => def
export const defineCloudTasks = <T extends CloudTasksMap>(defs: T): T => defs

const executeAtField = z.union([z.string().min(1), z.number().finite()])

const scheduleBaseFields = {
  executeAt: executeAtField.optional(),
  delaySeconds: z.coerce.number().int().nonnegative().optional(),
  dedupeTaskId: z.string().trim().min(1).max(120).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional()
}

export const scheduleRouteCloudTaskSchema = z.object({
  kind: z.literal('route'),
  route: z.string().trim().min(1).max(128),
  params: z.record(z.string(), z.unknown()).optional(),
  query: z.record(z.string(), z.unknown()).optional(),
  input: z.unknown().optional(),
  ...scheduleBaseFields
})

export const scheduleHandlerCloudTaskSchema = z.object({
  kind: z.literal('handler'),
  handler: z.string().trim().min(1).max(128),
  input: z.unknown().optional(),
  ...scheduleBaseFields
})

export const scheduleCodeCloudTaskSchema = z.object({
  kind: z.literal('code'),
  code: z.string().min(1).max(65_536),
  input: z.unknown().optional(),
  timeoutMs: z.coerce.number().int().min(100).max(60_000).optional(),
  ...scheduleBaseFields
})

export const scheduleHttpCloudTaskSchema = z.object({
  kind: z.literal('http'),
  url: z.url(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  webhookTarget: z.string().trim().min(1).max(128).optional(),
  timeoutMs: z.coerce.number().int().min(500).max(30_000).optional(),
  ...scheduleBaseFields
})

export const scheduleCloudTaskInput = z.discriminatedUnion('kind', [
  scheduleRouteCloudTaskSchema,
  scheduleHandlerCloudTaskSchema,
  scheduleCodeCloudTaskSchema,
  scheduleHttpCloudTaskSchema
])

export type ScheduleCloudTaskInput = z.infer<typeof scheduleCloudTaskInput>

export const cloudTaskStatusSchema = z.enum([
  'scheduled',
  'hopping',
  'running',
  'completed',
  'failed',
  'cancelled'
])

export type CloudTaskStatus = z.infer<typeof cloudTaskStatusSchema>

export const cloudTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  userId: z.string(),
  userRole: z.enum(['admin', 'user', 'anon']),
  kind: z.enum(['route', 'handler', 'code', 'http']),
  target: z.string().min(1),
  status: cloudTaskStatusSchema,
  executeAt: z.string(),
  scheduledFor: z.string(),
  hopsRemaining: z.number().int().nonnegative().default(0),
  chainDepth: z.number().int().nonnegative().default(0),
  queue: z.string(),
  cloudTaskName: z.string().optional(),
  dedupeKey: z.string().optional(),
  callerScopes: z.array(z.string()).optional(),
  payload: z.record(z.string(), z.unknown()),
  result: z.unknown().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  executedAt: z.string().optional(),
  leaseId: z.string().optional(),
  leaseUntilMs: z.number().int().nonnegative().optional()
})

export type CloudTaskRecord = z.infer<typeof cloudTaskRecordSchema>

export const cloudTaskIdParams = z.object({
  taskId: z.string().trim().min(1).max(128).refine(isSafeFirestoreDocId, 'Invalid taskId')
})

export const listCloudTasksQuery = z.object({
  status: cloudTaskStatusSchema.optional(),
  kind: z.enum(['route', 'handler', 'code', 'http']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
})

export interface ScheduleCloudTaskOptions {
  userId?: EntryId
  role?: DbRole
  callerScopes?: readonly string[]
  chainDepth?: number
  isDev?: boolean
  nowMs?: number
}

export interface ScheduleCloudTaskResult {
  taskId: string
  status: CloudTaskStatus
  executeAt: string
  scheduledFor: string
  hopsRemaining: number
  queue: string
  deduplicated?: boolean
}

export interface CloudTaskExecutionJob {
  taskId: string
  isDev?: boolean
}

export interface CloudTaskExecuteResult {
  taskId: string
  status: CloudTaskStatus
  hopped?: boolean
  skipped?: boolean
  nextScheduledFor?: string
  result?: unknown
  error?: string
  errorCode?: string
}

export type CloudTaskTestDispatcher = (job: {
  taskId: string
  queue: string
  scheduleTimeIso: string
  payload: CloudTaskExecutionJob
  dedupeName?: string
}) => Promise<{ cloudTaskName?: string; deduplicated?: boolean } | void>

export type CloudTaskCallerActiveChecker = (userId: EntryId, isDev: boolean) => Promise<boolean>
