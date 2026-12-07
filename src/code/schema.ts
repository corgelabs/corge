import { z } from 'zod'
import type { DbRole } from '../config'
import type { EntryId } from '../db'
import type { CallerScopesResolver, RouteConfig, WorkflowRegistryEntry } from '../router'

export interface CodeModeConfig {
  enabled: boolean
  memoryLimitBytes: number
  timeoutMs: number
  maxRpcCalls: number
  maxCodeBytes: number
  maxResultBytes: number
  maxLogs: number
  maxConcurrentExecutions: number
  allowDbAccess: boolean
  allowUserFiles: boolean
  allowUserTasks: boolean
  allowUserCloudTasks: boolean
  allowAdminSdk: boolean
}

export const codeSearchInput = z.object({
  query: z.string().max(200).optional(),
  namespace: z.enum(['all', 'routes', 'db', 'files', 'tasks', 'cloud', 'admin']).optional(),
  includeDts: z.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
})

export type CodeSearchInput = z.infer<typeof codeSearchInput>

export const codeExecuteInput = z.object({
  code: z.string().min(1).max(65_536),
  input: z.unknown().optional(),
  dryRun: z.boolean().optional(),
  timeoutMs: z.coerce.number().int().min(100).max(60_000).optional()
})

export type CodeExecuteInput = z.infer<typeof codeExecuteInput>

export interface CodeSearchRouteItem {
  name: string
  method: string
  path: string
  description: string
  scopes?: readonly string[]
  signature: string
}

export interface CodeSearchResult {
  role: DbRole
  scopes: readonly string[]
  routes: CodeSearchRouteItem[]
  sdkNamespaces: string[]
  dts: string
}

export interface CodeExecuteResult<T = unknown> {
  result: T
  logs: string[]
  callsUsed: number
  durationMs: number
  truncated?: boolean
}

export interface CodeExecuteOptions {
  userId?: EntryId
  role?: DbRole
  callerScopes?: readonly string[]
  isDev?: boolean
  signal?: AbortSignal
  taskId?: string
  chainDepth?: number
  dryRun?: boolean
  timeoutMs?: number
}

export interface RegisteredRouteRuntime {
  key: string
  cfg: RouteConfig
  invoke: WorkflowRegistryEntry['invoke']
}

export interface RouteRuntimeState {
  routes: Map<string, RegisteredRouteRuntime>
  resolveCallerScopes?: CallerScopesResolver
}

export interface CodeSandboxContext {
  userId: EntryId
  role: DbRole
  scopes: readonly string[]
  isDev: boolean
  input: unknown
  dryRun: boolean
  chainDepth: number
  taskId?: string
  now: string
}
