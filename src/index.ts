import { AsyncLocalStorage } from 'node:async_hooks'
import { AiService } from './ai'
import { AttachmentsService } from './attachments'
import { AuthService } from './auth'
import { ChatService } from './chat'
import { CloudService } from './cloud'
import { CodeModeService } from './code'
import { CORGE_CONFIG, type AppBindings, type DbRole } from './config'
import { DbService, type EntryId } from './db'
import { EmailsService } from './emails'
import { FilesService } from './files'
import { PaymentsService } from './payments'
import { CORGE_ROUTE_DEFAULTS, RouterService, type CallerAuthInfo, type CorgeAppInit } from './router'
import { buildDefaultEnvBindings, CORGE_DEFINE, CORGE_SCHEMAS, STATIC_REGISTRY_INTERNALS } from './runtime'
import { TasksService, type StepRunner } from './tasks'
import type * as T from './types'
import { ErrorsService, ResilienceService } from './utils'
import { WebhooksService } from './webhooks'

/**
 * Augmentable registry interface for consumer Firestore collections:
 * ```ts
 * declare module '@corgelabs/corge' {
 *   interface Register {
 *     collections: typeof collections
 *   }
 * }
 * ```
 */
export interface Register {}

/**
 * Augmentable registry interface for typed PostgreSQL / Cloud SQL aliases (`corge.cloud.db.<alias>`):
 * ```ts
 * declare module '@corgelabs/corge' {
 *   interface CloudDbRegistry {
 *     club: typeof pgSchema
 *   }
 * }
 * ```
 */
export interface CloudDbRegistry {}

export interface CorgeRuntimeState {
  env: AppBindings
  userId: EntryId
  role: DbRole
  callerAuth?: CallerAuthInfo
  step?: StepRunner
  taskChainDepth?: number
}

interface InternalCorgeState extends CorgeRuntimeState {
  readonly __parent?: InternalCorgeState
  readonly __owner?: Corge
}

const corgeStorage = new AsyncLocalStorage<InternalCorgeState>()

const pickPublicState = (state: CorgeRuntimeState): CorgeRuntimeState => ({
  env: state.env,
  userId: state.userId,
  role: state.role,
  ...(state.callerAuth !== undefined ? { callerAuth: state.callerAuth } : {}),
  ...(state.step !== undefined ? { step: state.step } : {}),
  ...(state.taskChainDepth !== undefined ? { taskChainDepth: state.taskChainDepth } : {})
})

const findOwnerOverride = (active: InternalCorgeState, self: Corge): InternalCorgeState | undefined => {
  let cur: InternalCorgeState | undefined = active
  while (cur) {
    if (cur.__owner === self) return cur
    cur = cur.__parent
  }
  return undefined
}

const runWithCorge = <TResult>(
  state: CorgeRuntimeState,
  fn: () => Promise<TResult>,
  owner?: Corge
): Promise<TResult> => {
  const parent = corgeStorage.getStore()
  const prevDepth = parent?.taskChainDepth
  const effectiveDepth =
    state.taskChainDepth !== undefined
      ? prevDepth !== undefined
        ? Math.max(state.taskChainDepth, prevDepth)
        : state.taskChainDepth
      : prevDepth
  const next: InternalCorgeState = {
    ...pickPublicState(state),
    ...(effectiveDepth !== undefined ? { taskChainDepth: effectiveDepth } : {}),
    ...(parent ? { __parent: parent } : {}),
    ...(owner ? { __owner: owner } : {})
  }
  return corgeStorage.run(next, fn)
}

const getActiveCorgeState = (): CorgeRuntimeState | undefined => {
  const active = corgeStorage.getStore()
  return active ? pickPublicState(active) : undefined
}

export class Corge {
  readonly #explicitState?: CorgeRuntimeState
  readonly #resilience: ResilienceService
  readonly #router: RouterService
  readonly #db: DbService
  readonly #ai: AiService
  readonly #attachments: AttachmentsService
  readonly #auth: AuthService
  readonly #chat: ChatService
  readonly #tasks: TasksService
  readonly #emails: EmailsService
  readonly #payments: PaymentsService
  readonly #cloud: CloudService
  readonly #code: CodeModeService
  readonly #webhooks: WebhooksService

  readonly errors: ErrorsService
  readonly db: Omit<DbService, 'internals'>
  readonly files: FilesService
  readonly ai: Omit<AiService, 'internals'>
  readonly attachments: Omit<AttachmentsService, 'internals'>
  readonly auth: Omit<AuthService, 'internals'>
  readonly chat: Omit<ChatService, 'internals'>
  readonly tasks: Omit<TasksService, 'internals'>
  readonly emails: Omit<EmailsService, 'internals'>
  readonly payments: Omit<PaymentsService, 'internals'>
  readonly cloud: Omit<CloudService, 'internals'>
  readonly code: Omit<CodeModeService, 'internals'>
  readonly webhooks: Omit<WebhooksService, 'internals'>

  constructor(state?: CorgeRuntimeState) {
    this.#explicitState = state ? pickPublicState(state) : undefined
    this.errors = new ErrorsService()
    this.#resilience = new ResilienceService(this)
    this.#db = new DbService(this)
    this.db = this.#db
    this.files = new FilesService(this)
    this.#ai = new AiService(this)
    this.ai = this.#ai
    this.#attachments = new AttachmentsService(this)
    this.attachments = this.#attachments
    this.#auth = new AuthService(this)
    this.auth = this.#auth
    this.#chat = new ChatService(this)
    this.chat = this.#chat
    this.#tasks = new TasksService(this)
    this.tasks = this.#tasks
    this.#emails = new EmailsService(this)
    this.emails = this.#emails
    this.#payments = new PaymentsService(this)
    this.payments = this.#payments
    this.#cloud = new CloudService(this)
    this.cloud = this.#cloud
    this.#code = new CodeModeService(this)
    this.code = this.#code
    this.#webhooks = new WebhooksService(this)
    this.webhooks = this.#webhooks
    this.#router = new RouterService(this)
  }

  readonly withState = (state: CorgeRuntimeState): Corge => new Corge(state)

  get #state(): CorgeRuntimeState {
    const active = corgeStorage.getStore()
    if (this.#explicitState) {
      return (active ? findOwnerOverride(active, this) : undefined) ?? this.#explicitState
    }
    if (active) return active
    const wfStore = this.#tasks.internals.getActiveWorkflowStore()
    const isDevDefault =
      !process.env.K_SERVICE ||
      process.env.K_SERVICE.endsWith('-dev') ||
      process.env.NODE_ENV === 'development' ||
      process.env.NODE_ENV === 'test'
    return {
      env: wfStore?.env ?? buildDefaultEnvBindings(isDevDefault),
      userId: CORGE_CONFIG.auth.adminUserId,
      role: 'admin',
      ...(wfStore?.step ? { step: wfStore.step } : {})
    }
  }

  get env(): AppBindings {
    return this.#state.env
  }
  get userId(): EntryId {
    return this.#state.userId
  }
  get role(): DbRole {
    return this.#state.role
  }
  get caller(): { userId: EntryId; role: DbRole } {
    return { userId: this.userId, role: this.role }
  }
  get step(): StepRunner {
    return this.#state.step ?? this.#tasks.internals.useStep()
  }

  readonly config = CORGE_CONFIG
  readonly createApp = (opts?: CorgeAppInit) => this.#router.createApp(opts)
  readonly define = CORGE_DEFINE
  readonly schemas = CORGE_SCHEMAS

  get internals() {
    return {
      resilience: this.#resilience,
      context: {
        run: <TResult>(state: CorgeRuntimeState, fn: () => Promise<TResult>) => runWithCorge(state, fn, this),
        getState: getActiveCorgeState,
        routeDefaults: CORGE_ROUTE_DEFAULTS,
        getMcpTools: this.#chat.internals.getMcpTools,
        authenticateRequest: this.#router.authenticateRequest,
        applyRateLimit: this.#router.applyRateLimit,
        enforceCookieCsrf: this.#router.enforceCookieCsrf,
        enforceAgentAccess: this.#chat.internals.enforceAgentAccess,
        stageAndScanAttachments: this.#chat.internals.stageAndScanAttachments,
        startChatStreamTurn: this.#chat.internals.startChatStreamTurn,
        saveChat: this.#chat.internals.saveChat,
        streamChatSse: this.#chat.internals.streamChatSse,
        scanShortCircuit: this.#attachments.internals.scanShortCircuit,
        processShortCircuit: this.#attachments.internals.processShortCircuit,
        aiLanguageModel: this.#ai.internals.languageModel
      },
      registry: {
        ...STATIC_REGISTRY_INTERNALS,
        ensureFirebaseApp: this.#db.internals.ensureFirebaseApp,
        getGcpAccessToken: this.#db.internals.getGcpAccessToken,
        cascadeEraseUserCollections: this.#db.internals.cascadeEraseUserCollections,
        registerAgents: this.#chat.internals.registerAgents,
        getRegisteredAgents: this.#chat.internals.getRegisteredAgents,
        getAgentRegistry: this.#chat.internals.getAgentRegistry,
        registerWorkflowTool: this.#chat.internals.registerWorkflowTool,
        clearWorkflowTools: this.#chat.internals.clearWorkflowTools,
        registerContextCatalog: this.#chat.internals.registerContextCatalog
      },
      workflows: this.#tasks.internals,
      auth: this.#auth.internals,
      emails: this.#emails.internals,
      payments: this.#payments.internals,
      cloud: this.#cloud.internals,
      code: this.#code.internals,
      webhooks: this.#webhooks.internals
    }
  }
}

export type CorgeInternals = Corge['internals']

export const corge = new Corge()

export namespace corge {
  export namespace types {
    export type AppBindings = T.AppBindings
    export type CorgeConfig = T.CorgeConfig
    export type DbAction = T.DbAction
    export type DbRole = T.DbRole
    export type CorgeAppInit = T.CorgeAppInit
    export type CorgeInternals = T.CorgeInternals
    export type CorgeRuntimeState = T.CorgeRuntimeState
    export type CorgeRouteOverrides = T.CorgeRouteOverrides
    export type RouteConfig<I = unknown, O = unknown, P = Record<string, string>, Q = Record<string, string>> =
      T.RouteConfig<I, O, P, Q>
    export type RouteExecutionContext<I = unknown, P = Record<string, string>, Q = Record<string, string>> =
      T.RouteExecutionContext<I, P, Q>
    export type RouteMode = T.RouteMode
    export type CallerAuthInfo = T.CallerAuthInfo
    export type CallerAuthResolver = T.CallerAuthResolver
    export type CallerScopesResolver = T.CallerScopesResolver
    export type CloudDbProvider = T.CloudDbProvider
    export type CloudDbSslMode = T.CloudDbSslMode
    export type CloudDbEnvKeys = T.CloudDbEnvKeys
    export type CloudDbPoolConfig = T.CloudDbPoolConfig
    export type CloudDbAliasConfig = T.CloudDbAliasConfig
    export type CloudDbConfig = T.CloudDbConfig
    export type CloudDbDefinition<TSchema extends Record<string, unknown> = Record<string, unknown>> =
      T.CloudDbDefinition<TSchema>
    export type CloudDbsMap = T.CloudDbsMap
    export type CloudDbHandle<TSchema extends Record<string, unknown> = Record<string, unknown>> =
      T.CloudDbHandle<TSchema>
    export type CloudDbTx<TSchema extends Record<string, unknown> = Record<string, unknown>> = T.CloudDbTx<TSchema>
    export type CloudDbHealthResult = T.CloudDbHealthResult
    export type CloudTasksConfig = T.CloudTasksConfig
    export type CloudTaskHandlerContext<I = unknown> = T.CloudTaskHandlerContext<I>
    export type CloudTaskHandlerDefinition<I = unknown, O = unknown> = T.CloudTaskHandlerDefinition<I, O>
    export type CloudTasksMap = T.CloudTasksMap
    export type ScheduleCloudTaskInput = T.ScheduleCloudTaskInput
    export type ScheduleCloudTaskOptions = T.ScheduleCloudTaskOptions
    export type ScheduleCloudTaskResult = T.ScheduleCloudTaskResult
    export type CloudTaskRecord = T.CloudTaskRecord
    export type CloudTaskStatus = T.CloudTaskStatus
    export type CloudPushConfig = T.CloudPushConfig
    export type SendPushInput = T.SendPushInput
    export type SendPushResult = T.SendPushResult
    export type SendBatchPushResult = T.SendBatchPushResult
    export type CodeModeConfig = T.CodeModeConfig
    export type CodeSearchInput = T.CodeSearchInput
    export type CodeSearchResult = T.CodeSearchResult
    export type CodeExecuteInput = T.CodeExecuteInput
    export type CodeExecuteOptions = T.CodeExecuteOptions
    export type CodeExecuteResult<R = unknown> = T.CodeExecuteResult<R>
    export type McpMode = T.McpMode
    export type McpConfig = T.McpConfig
    export type HmacSigningPreset = T.HmacSigningPreset
    export type WebhookHmacSpec = T.WebhookHmacSpec
    export type WebhookTargetDefinition = T.WebhookTargetDefinition
    export type WebhookTargetsMap = T.WebhookTargetsMap
    export type EmitWebhookOptions = T.EmitWebhookOptions
    export type EmitWebhookResult = T.EmitWebhookResult
    export type DeliverWebhookOptions = T.DeliverWebhookOptions
    export type DeliverWebhookResult = T.DeliverWebhookResult
    export type HmacVerifyResult = T.HmacVerifyResult
    export type HttpErrorOptions = T.HttpErrorOptions
    export type RoutesIntrospectionResponse = T.RoutesIntrospectionResponse
    export type CollectionDefinition<S extends import('zod').ZodObject<any> = import('zod').ZodObject<any>> = T.CollectionDefinition<S>
    export type CollectionName = T.CollectionName
    export type DbListOptions<M = Record<string, unknown>> = T.DbListOptions<M>
    export type DbListPage<M> = T.DbListPage<M>
    export type EntryId = T.EntryId
    export type FileRef = T.FileRef
    export type FileScan = T.FileScan
    export type InsertData<N extends T.CollectionName> = T.InsertData<N>
    export type SelectModel<N extends T.CollectionName> = T.SelectModel<N>
    export type UpdateData<N extends T.CollectionName> = T.UpdateData<N>
    export type AttachmentTypesMap = T.AttachmentTypesMap
    export type ProcessAttachmentsInput = T.ProcessAttachmentsInput
    export type ProcessAttachmentsOutput = T.ProcessAttachmentsOutput
    export type ProcessedAttachment = T.ProcessedAttachment
    export type ScanAttachmentInput = T.ScanAttachmentInput
    export type ScanAttachmentOutput = T.ScanAttachmentOutput
    export type FileBody = T.FileBody
    export type FileType = T.FileType
    export type SignedDownloadUrlResult = T.SignedDownloadUrlResult
    export type SignedUploadInput = T.SignedUploadInput
    export type SignedUploadUrlResult = T.SignedUploadUrlResult
    export type AuthUser = T.AuthUser
    export type AuthorizationDetail = T.AuthorizationDetail
    export type DpopConfig = T.DpopConfig
    export type DpopMode = T.DpopMode
    export type DpopRoutePolicy = T.DpopRoutePolicy
    export type DpopSigningAlg = T.DpopSigningAlg
    export type DpopTokenTransport = T.DpopTokenTransport
    export type CsrfConfig = T.CsrfConfig
    export type StepUpConfig = T.StepUpConfig
    export type StepUpRequirement = T.StepUpRequirement
    export type OidcProviderConfig = T.OidcProviderConfig
    export type VerifiedDpopProof = T.VerifiedDpopProof
    export type VerifyDpopProofOptions = T.VerifyDpopProofOptions
    export type VerifiedDpopJwt = T.VerifiedDpopJwt
    export type VerifyDpopJwtOptions = T.VerifyDpopJwtOptions
    export type CreateDpopProofOptions = T.CreateDpopProofOptions
    export type DpopNonceIssueResult = T.DpopNonceIssueResult
    export type RefreshTokenResult = T.RefreshTokenResult
    export type SessionIssuanceResult = T.SessionIssuanceResult
    export type StepUpTicketResult = T.StepUpTicketResult
    export type BackchannelLogoutResult = T.BackchannelLogoutResult
    export type AgentConfig = T.AgentConfig
    export type AskAgentOptions = T.AskAgentOptions
    export type RunAgentOptions = T.RunAgentOptions
    export type GetContextOptions = T.GetContextOptions
    export type HybridRetrievalOptions = T.HybridRetrievalOptions
    export type HybridRetrievalResult = T.HybridRetrievalResult
    export type ChatMessagePublic = T.ChatMessagePublic
    export type ContextEntry = T.ContextEntry
    export type ContextItemSpec = T.ContextItemSpec
    export type UserContext = T.UserContext
    export type UserContextResolver = T.UserContextResolver
    export type StepRunner = T.StepRunner
    export type TaskStatus = T.TaskStatus
    export type TaskStatusRecord<O = unknown> = T.TaskStatusRecord<O>
    export type WorkflowContext = T.WorkflowContext
    export type WorkflowRuntimeEntry = T.WorkflowRuntimeEntry
    export type AiProvider = T.AiProvider
    export type AiModelTier = T.AiModelTier
    export type AiConfig = T.AiConfig
    export type AiUsageSummary = T.AiUsageSummary
    export type DecideResult = T.DecideResult
    export type DecisionQuestion = T.DecisionQuestion
    export type DecisionAnswer = T.DecisionAnswer
    export type AiGenerateOptions<O = string> = T.AiGenerateOptions<O>
    export type AiGenerateResult<O = string> = T.AiGenerateResult<O>
    export type VisionOptions = T.VisionOptions
    export type VisionResult = T.VisionResult
    export type ErrorBody = T.ErrorBody
    export type HeaderSource = T.HeaderSource
    export type CircuitBreakerKey = T.CircuitBreakerKey
    export type CircuitBreakerRecord = T.CircuitBreakerRecord
    export type CircuitBreakerStateName = T.CircuitBreakerStateName
    export type SingleflightOptions = T.SingleflightOptions
    export type EmailProvider = T.EmailProvider
    export type AuthEmailPurpose = T.AuthEmailPurpose
    export type AuthEmailVariables = T.AuthEmailVariables
    export type AuthFlowEmailHook = T.AuthFlowEmailHook
    export type AuthFlowConfigSpec = T.AuthFlowConfigSpec
    export type EmailsConfig = T.EmailsConfig
    export type EmailTemplateDefinition<S extends import('zod').ZodObject<any> = import('zod').ZodObject<any>> = T.EmailTemplateDefinition<S>
    export type EmailTemplatesMap = T.EmailTemplatesMap
    export type EmailAttachmentInput = T.EmailAttachmentInput
    export type EmailCallOptions = T.EmailCallOptions
    export type SendEmailInput = T.SendEmailInput
    export type SendBatchEmailInput = T.SendBatchEmailInput
    export type SendEmailResult = T.SendEmailResult
    export type SendBatchEmailResult = T.SendBatchEmailResult
    export type EmailLogStatus = T.EmailLogStatus
    export type EmailLogsQuery = T.EmailLogsQuery
    export type PaymentProvider = T.PaymentProvider
    export type PaymentsConfig = T.PaymentsConfig
    export type PaymentWebhookEventHook = T.PaymentWebhookEventHook
    export type PaymentWebhookEventHookContext = T.PaymentWebhookEventHookContext
    export type PaymentTransactionType = T.PaymentTransactionType
    export type NormalizedPaymentWebhook = T.NormalizedPaymentWebhook
    export type PaymentWebhookResult = T.PaymentWebhookResult
    export type PlanDefinition = T.PlanDefinition
    export type PlansMap = T.PlansMap
    export type ProductDefinition = T.ProductDefinition
    export type ProductsMap = T.ProductsMap
    export type PaymentCallOptions = T.PaymentCallOptions
    export type CreateCheckoutInput = T.CreateCheckoutInput
    export type CheckoutSessionResult = T.CheckoutSessionResult
    export type CreatePaymentLinkInput = T.CreatePaymentLinkInput
    export type PaymentLinkResult = T.PaymentLinkResult
    export type CreateInvoiceInput = T.CreateInvoiceInput
    export type InvoiceResult = T.InvoiceResult
    export type DirectChargeInput = T.DirectChargeInput
    export type ChargeResult = T.ChargeResult
    export type SubscribeInput = T.SubscribeInput
    export type SubscribeResult = T.SubscribeResult
    export type ChangeTierInput = T.ChangeTierInput
    export type CancelSubscriptionInput = T.CancelSubscriptionInput
    export type CreatePortalSessionInput = T.CreatePortalSessionInput
    export type PortalSessionResult = T.PortalSessionResult
    export type SubscriptionRecord = T.SubscriptionRecord
    export type CustomerBillingSummary = T.CustomerBillingSummary
    export type UsageStatusResult = T.UsageStatusResult
    export type QuotaCheckResult = T.QuotaCheckResult
    export type RecordUsageInput = T.RecordUsageInput
  }
}

export { z } from 'zod'

export const useCorge = (): Corge => {
  const active = corgeStorage.getStore()
  return active ? new Corge(pickPublicState(active)) : corge
}
