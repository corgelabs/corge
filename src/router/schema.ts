import type { Context } from 'hono'
import type { z } from 'zod'
import type { AttachmentTypesMap } from '../attachments'
import type { AgentConfig, ContextItemSpec } from '../chat'
import type { CloudDbsMap, CloudTasksMap } from '../cloud'
import type { AppBindings, AppEnv, DbRole, RateLimitConfig } from '../config'
import type { CollectionDefinition, CollectionName, EntryId } from '../db'
import type { EmailTemplatesMap } from '../emails'
import type { Corge } from '../index'
import type { PlansMap, ProductsMap } from '../payments'
import type { RollbackLeg, StepRunner } from '../tasks'
import type { Duration } from '../utils'
import type { WebhookTargetsMap } from '../webhooks'

export { CORGE_ROUTE_DEFAULTS } from './defaults'

export type AuthLevel = 'public' | 'user' | 'strict' | 'admin'

export type RouteMode = 'rest' | 'workflow'

export interface CallerAuthInfo {
  kind: 'user' | 'admin' | 'anon' | 'service'
  userId: EntryId
  role: DbRole
  provider?: string
  scopes?: readonly string[]
  metadata?: Record<string, unknown>
}

export type CallerAuthResolver = (ctx: {
  c: Context<AppEnv>
  rawBody?: string
  corge: Corge
}) => Promise<CallerAuthInfo | null | undefined> | CallerAuthInfo | null | undefined

export type CallerScopesResolver = (ctx: {
  userId: EntryId
  role: DbRole
  c?: Context<AppEnv>
  corge: Corge
  signal: AbortSignal
}) => Promise<readonly string[]> | readonly string[]

export interface ResourceGuardConfig<I = any> {
  checkFileRef?: boolean | ((input: I, c?: Context<AppEnv>) => string | string[] | undefined)
  checkUserId?: boolean | ((input: I, c?: Context<AppEnv>) => string | undefined)
  checkCollectionField?: { collection: CollectionName; param: string }
  requireEmailVerified?: boolean
  custom?: (ctx: {
    userId: EntryId
    role: DbRole
    input: I
    env: AppBindings
    rawBody?: string
    c?: Context<AppEnv>
  }) => boolean | Promise<boolean>
}

export interface RouteExecutionContext<
  I = any,
  P = Record<string, string>,
  Q = Record<string, string>
> {
  corge: Corge
  env: AppBindings
  userId: EntryId
  role: DbRole
  callerAuth: CallerAuthInfo
  signal: AbortSignal
  mode: RouteMode
  step: StepRunner
  allWithRollback: <T extends readonly unknown[]>(legs: { [K in keyof T]: RollbackLeg<T[K]> }) => Promise<T>
  input: I
  params: P
  query: Q
  rawBody?: string
  c: Context<AppEnv>
}

export interface BaseRouteConfig<I = any, O = any, P = any, Q = any> {
  mode?: RouteMode
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'ALL'
  path?: string
  workflowName?: string
  description?: string
  auth?: AuthLevel
  authResolver?: CallerAuthResolver
  scopes?: readonly string[]
  mcpStripFields?: readonly string[]
  rateLimit?: RateLimitConfig
  guard?: ResourceGuardConfig<I>
  params?: z.ZodType<P>
  query?: z.ZodType<Q>
  input?: z.ZodType<I>
  output?: z.ZodType<O>
  rawBody?: boolean
  mcp?: boolean
  tool?: boolean
  codeMode?: boolean
  timeout?: Duration
  hedgeable?: boolean
  idempotencyKey?: (input: I, ctx: { userId: EntryId; params: P; query: Q; callerAuth: CallerAuthInfo }) => string | undefined
}

export interface RouteConfig<I = any, O = any, P = any, Q = any> extends BaseRouteConfig<I, O, P, Q> {
  shortCircuit?: (ctx: RouteExecutionContext<I, P, Q>) => Promise<O | undefined | null> | O | undefined | null
  handler: (ctx: RouteExecutionContext<I, P, Q>) => Response | O | Promise<Response | O>
}

export type CorgeRouteId =
  | 'health'
  | 'auth.custom-token'
  | 'auth.session.create'
  | 'auth.session.get'
  | 'auth.sign-up.email'
  | 'auth.sign-in.email'
  | 'auth.sign-in.social'
  | 'auth.email.send-verification'
  | 'auth.email.verify'
  | 'auth.password.forgot'
  | 'auth.password.reset'
  | 'auth.recovery-email.set'
  | 'auth.recovery-email.verify'
  | 'auth.account-recovery.initiate'
  | 'auth.account-recovery.complete'
  | 'auth.users.list'
  | 'auth.users.block'
  | 'auth.users.delete'
  | 'auth.sign-out'
  | 'files.upload'
  | 'files.list'
  | 'files.get'
  | 'files.delete'
  | 'chat.list'
  | 'chat.get'
  | 'chat.messages'
  | 'chat.save'
  | 'chat.delete'
  | 'chat.stream'
  | 'chat.cancel'
  | 'openai.models'
  | 'openai.completions'
  | 'attachments.scan'
  | 'attachments.process'
  | 'routes.list'
  | 'tasks.status'
  | 'tasks.signal'
  | 'tasks.cancel'
  | 'emails.send'
  | 'emails.batch'
  | 'emails.logs'
  | 'emails.webhook'
  | 'payments.checkout'
  | 'payments.paymentLink'
  | 'payments.invoice'
  | 'payments.charge'
  | 'payments.subscribe'
  | 'payments.changeTier'
  | 'payments.cancelSubscription'
  | 'payments.status'
  | 'payments.webhook'
  | 'cloud.tasks.schedule'
  | 'cloud.tasks.list'
  | 'cloud.tasks.status'
  | 'cloud.tasks.cancel'
  | 'cloud.push.send'
  | 'code.search'
  | 'code.execute'

export type CorgeRouteOverride = Partial<
  Pick<RouteConfig, 'auth' | 'rateLimit' | 'guard' | 'mcp' | 'tool' | 'timeout' | 'hedgeable' | 'description'>
>

export type CorgeRouteOverrides = Partial<Record<CorgeRouteId, CorgeRouteOverride>>

export interface WorkflowRegistryEntry {
  name: string
  description: string
  input: z.ZodType<any>
  output?: z.ZodType<any>
  mode: RouteMode
  deadlineSeconds?: number
  hedgeable?: boolean
  guard?: BaseRouteConfig['guard']
  runTask: (params: any, step: StepRunner) => Promise<unknown>
  invoke: (
    params: any,
    userId: EntryId,
    c?: Context<AppEnv>,
    role?: DbRole,
    opts?: {
      wait?: boolean
      rawBody?: string
      signal?: AbortSignal
      callerAuth?: CallerAuthInfo
      fromTool?: boolean
    }
  ) => Promise<unknown>
}

export interface CorgeAppInit {
  corgeRouteOverrides?: CorgeRouteOverrides
  attachmentTypes?: AttachmentTypesMap
  emailTemplates?: EmailTemplatesMap
  plans?: PlansMap
  products?: ProductsMap
  agents?: Record<string, AgentConfig>
  routes?: Record<string, RouteConfig<any, any, any, any>>
  collections?: Record<string, CollectionDefinition<any>>
  context?: readonly ContextItemSpec[]
  cloudDbs?: CloudDbsMap
  cloudTasks?: CloudTasksMap
  webhooks?: WebhookTargetsMap
  resolveCallerScopes?: CallerScopesResolver
}

export const defineRoute = <C extends RouteConfig<any, any, any, any>>(config: C): C => ({ mcp: false, ...config })

export const defineRoutes = <T extends Record<string, RouteConfig<any, any, any, any>>>(routes: T): T => routes

export const defineRouteOverrides = <T extends CorgeRouteOverrides>(overrides: T): T => overrides
