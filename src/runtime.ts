import {
  defineAttachmentTypes,
  getRegisteredAttachmentTypes,
  processAttachmentsInput,
  processAttachmentsOutput,
  processedAttachment,
  registerAttachmentTypes,
  scanAttachmentInput,
  scanAttachmentOutput
} from './attachments'
import {
  defineAgent,
  defineAgents,
  defineContext,
  openaiCompletionsBody,
  saveChatBody,
  streamChatBody
} from './chat'
import {
  cloudTaskIdParams,
  cloudTaskRecordSchema,
  cloudTaskStatusSchema,
  defineCloudDb,
  defineCloudDbs,
  defineCloudTask,
  defineCloudTasks,
  listCloudTasksQuery,
  scheduleCloudTaskInput,
  sendPushInput
} from './cloud'
import { codeExecuteInput, codeSearchInput } from './code'
import { defineConfig, type AppBindings } from './config'
import {
  defineCollection,
  defineCollections,
  entryId,
  fileRef,
  fileScan,
  fileScanError,
  registerCollections,
  unregisterCollections
} from './db'
import {
  clearEmailTemplates,
  defineEmailTemplates,
  emailAttachmentInputSchema,
  emailLogStatusSchema,
  emailLogsQuerySchema,
  emailWebhookParamsSchema,
  getEmailTemplate,
  getRegisteredEmailTemplates,
  registerEmailTemplates,
  sendBatchEmailInputSchema,
  sendBatchEmailResultSchema,
  sendEmailInputSchema,
  sendEmailResultSchema
} from './emails'
import { fileBody, fileType, signedUploadInput } from './files'
import {
  cancelSubscriptionInput,
  changeTierInput,
  chargeResultSchema,
  checkoutSessionResultSchema,
  clearPaymentDefinitions,
  createCheckoutInput,
  createInvoiceInput,
  createPaymentLinkInput,
  createPortalSessionInput,
  customerBillingSummarySchema,
  definePlans,
  defineProducts,
  directChargeInput,
  getPlanDefinition,
  getProductDefinition,
  getRegisteredPlans,
  getRegisteredProducts,
  invoiceResultSchema,
  paymentLinkResultSchema,
  paymentWebhookParamsSchema,
  portalSessionResultSchema,
  quotaCheckResultSchema,
  recordUsageInput,
  registerPlans,
  registerProducts,
  subscribeInput,
  subscribeResultSchema,
  subscriptionRecordSchema,
  usageStatusResultSchema
} from './payments'
import { defineRoute, defineRouteOverrides, defineRoutes } from './router'
import { errorBodySchema } from './utils'
import { defineWebhooks } from './webhooks'

export const DEFAULT_ENV_BINDINGS_MARKER = Symbol.for('corge.defaultEnvBindings')

export const buildDefaultEnvBindings = (isDev = false): AppBindings => {
  const bindings: AppBindings = {
    SDK_API_KEY: process.env.SDK_API_KEY ?? '',
    ...(process.env.DPOP_NONCE_SECRET ? { DPOP_NONCE_SECRET: process.env.DPOP_NONCE_SECRET } : {}),
    ...(process.env.AUTH_SIGNING_KEY ? { AUTH_SIGNING_KEY: process.env.AUTH_SIGNING_KEY } : {}),
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? '',
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '',
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? '',
    JINA_API_KEY: process.env.JINA_API_KEY ?? '',
    WEB_API_KEY: process.env.WEB_API_KEY ?? '',
    RESEND_API_KEY: process.env.RESEND_API_KEY ?? '',
    ...(process.env.RESEND_SANDBOX_API_KEY ? { RESEND_SANDBOX_API_KEY: process.env.RESEND_SANDBOX_API_KEY } : {}),
    RESEND_WEBHOOK_SECRET: process.env.RESEND_WEBHOOK_SECRET ?? '',
    ...(process.env.RESEND_SANDBOX_WEBHOOK_SECRET
      ? { RESEND_SANDBOX_WEBHOOK_SECRET: process.env.RESEND_SANDBOX_WEBHOOK_SECRET }
      : {}),
    POSTMARK_API_KEY: process.env.POSTMARK_API_KEY ?? '',
    ...(process.env.POSTMARK_SANDBOX_API_KEY ? { POSTMARK_SANDBOX_API_KEY: process.env.POSTMARK_SANDBOX_API_KEY } : {}),
    POSTMARK_WEBHOOK_SECRET: process.env.POSTMARK_WEBHOOK_SECRET ?? '',
    ...(process.env.POSTMARK_SANDBOX_WEBHOOK_SECRET
      ? { POSTMARK_SANDBOX_WEBHOOK_SECRET: process.env.POSTMARK_SANDBOX_WEBHOOK_SECRET }
      : {}),
    MAILTRAP_API_KEY: process.env.MAILTRAP_API_KEY ?? '',
    ...(process.env.MAILTRAP_SANDBOX_API_KEY ? { MAILTRAP_SANDBOX_API_KEY: process.env.MAILTRAP_SANDBOX_API_KEY } : {}),
    MAILTRAP_WEBHOOK_SECRET: process.env.MAILTRAP_WEBHOOK_SECRET ?? '',
    ...(process.env.MAILTRAP_SANDBOX_WEBHOOK_SECRET
      ? { MAILTRAP_SANDBOX_WEBHOOK_SECRET: process.env.MAILTRAP_SANDBOX_WEBHOOK_SECRET }
      : {}),
    STRIPE_API_KEY: process.env.STRIPE_API_KEY ?? '',
    STRIPE_SANDBOX_API_KEY: process.env.STRIPE_SANDBOX_API_KEY ?? '',
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET ?? '',
    STRIPE_SANDBOX_WEBHOOK_SECRET: process.env.STRIPE_SANDBOX_WEBHOOK_SECRET ?? '',
    DODO_API_KEY: process.env.DODO_API_KEY ?? '',
    DODO_SANDBOX_API_KEY: process.env.DODO_SANDBOX_API_KEY ?? '',
    DODO_WEBHOOK_SECRET: process.env.DODO_WEBHOOK_SECRET ?? '',
    DODO_SANDBOX_WEBHOOK_SECRET: process.env.DODO_SANDBOX_WEBHOOK_SECRET ?? '',
    PADDLE_API_KEY: process.env.PADDLE_API_KEY ?? '',
    PADDLE_SANDBOX_API_KEY: process.env.PADDLE_SANDBOX_API_KEY ?? '',
    PADDLE_WEBHOOK_SECRET: process.env.PADDLE_WEBHOOK_SECRET ?? '',
    PADDLE_SANDBOX_WEBHOOK_SECRET: process.env.PADDLE_SANDBOX_WEBHOOK_SECRET ?? '',
    isDev
  }
  Object.defineProperty(bindings, DEFAULT_ENV_BINDINGS_MARKER, { value: true, enumerable: false })
  return bindings
}

export const CORGE_DEFINE = {
  config: defineConfig,
  route: defineRoute,
  routes: defineRoutes,
  routeOverrides: defineRouteOverrides,
  collection: defineCollection,
  collections: defineCollections,
  agent: defineAgent,
  agents: defineAgents,
  context: defineContext,
  attachmentTypes: defineAttachmentTypes,
  emailTemplates: defineEmailTemplates,
  plans: definePlans,
  products: defineProducts,
  cloudDb: defineCloudDb,
  cloudDbs: defineCloudDbs,
  cloudTask: defineCloudTask,
  cloudTasks: defineCloudTasks,
  webhooks: defineWebhooks
}

export const CORGE_SCHEMAS = {
  entryId,
  fileRef,
  fileScan,
  fileScanError,
  fileBody,
  fileType,
  signedUploadInput,
  processedAttachment,
  scanAttachmentInput,
  scanAttachmentOutput,
  processAttachmentsInput,
  processAttachmentsOutput,
  saveChatBody,
  streamChatBody,
  openaiCompletionsBody,
  errorBodySchema,
  emailLogStatusSchema,
  emailAttachmentInputSchema,
  sendEmailInputSchema,
  sendBatchEmailInputSchema,
  emailLogsQuerySchema,
  emailWebhookParamsSchema,
  sendEmailResultSchema,
  sendBatchEmailResultSchema,
  createCheckoutInput,
  createPaymentLinkInput,
  createInvoiceInput,
  directChargeInput,
  subscribeInput,
  changeTierInput,
  cancelSubscriptionInput,
  createPortalSessionInput,
  recordUsageInput,
  paymentWebhookParamsSchema,
  checkoutSessionResultSchema,
  paymentLinkResultSchema,
  invoiceResultSchema,
  chargeResultSchema,
  subscribeResultSchema,
  subscriptionRecordSchema,
  portalSessionResultSchema,
  customerBillingSummarySchema,
  usageStatusResultSchema,
  quotaCheckResultSchema,
  scheduleCloudTaskInput,
  cloudTaskStatusSchema,
  cloudTaskRecordSchema,
  cloudTaskIdParams,
  listCloudTasksQuery,
  sendPushInput,
  codeSearchInput,
  codeExecuteInput
}

export const STATIC_REGISTRY_INTERNALS = {
  registerCollections,
  unregisterCollections,
  getAttachmentTypes: getRegisteredAttachmentTypes,
  registerAttachmentTypes,
  registerEmailTemplates,
  clearEmailTemplates,
  getEmailTemplate,
  getRegisteredEmailTemplates,
  registerPlans,
  registerProducts,
  clearPaymentDefinitions,
  getPlanDefinition,
  getProductDefinition,
  getRegisteredPlans,
  getRegisteredProducts
}
