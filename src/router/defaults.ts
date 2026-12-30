import { processAttachmentsInput, scanAttachmentInput } from '../attachments'
import {
  backchannelLogoutBody, blockUserBody, completeAccountRecoveryBody, customTokenBody, emailSignInBody, emailSignUpBody,
  eraseUserInput, eraseUserOutput, forgotPasswordBody, initiateAccountRecoveryBody, refreshBody, resetPasswordBody,
  sendVerificationEmailBody, sessionBody, setRecoveryEmailBody, signOutBody, socialLinkInput, socialSignInInput,
  stepUpTicketBody, verifyEmailBody, verifyRecoveryEmailBody
} from '../auth'
import { openaiCompletionsBody, saveChatBody, streamChatBody } from '../chat'
import { cloudTaskIdParams, listCloudTasksQuery, scheduleCloudTaskInput, sendPushInput } from '../cloud'
import { codeExecuteInput, codeSearchInput } from '../code'
import { fileScan } from '../db'
import {
  emailLogsQuerySchema, emailWebhookParamsSchema, sendBatchEmailInputSchema, sendBatchEmailResultSchema,
  sendEmailInputSchema, sendEmailResultSchema, type SendEmailInput
} from '../emails'
import {
  cancelSubscriptionInput, changeTierInput, chargeResultSchema, checkoutSessionResultSchema,
  createCheckoutInput, createInvoiceInput, createPaymentLinkInput, createPortalSessionInput, directChargeInput,
  invoiceResultSchema, paymentLinkResultSchema, paymentWebhookParamsSchema, portalSessionResultSchema, subscribeInput,
  subscribeResultSchema, subscriptionRecordSchema, type CancelSubscriptionInput, type ChangeTierInput,
  type CreateCheckoutInput, type CreateInvoiceInput, type CreatePaymentLinkInput, type DirectChargeInput, type SubscribeInput
} from '../payments'
import type { BaseRouteConfig, CorgeRouteId } from './schema'

export const CORGE_ROUTE_DEFAULTS: Record<CorgeRouteId, BaseRouteConfig> = {
  health: { mode: 'rest', method: 'GET', path: '/health', auth: 'public', dpop: 'exempt', tool: false, description: 'Public service health check endpoint.' },
  'auth.dpop.nonce': {
    mode: 'rest', method: 'GET', path: '/auth/dpop/nonce', auth: 'public', dpop: 'exempt', tool: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'ip' },
    description: 'Issue a fresh stateless HMAC DPoP-Nonce and advertise supported RFC 9449 signing algorithms.'
  },
  'auth.jwks': {
    mode: 'rest', method: 'GET', path: '/.well-known/jwks.json', auth: 'public', dpop: 'exempt', tool: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'ip' },
    description: 'Publish active EdDSA (Ed25519) public keys (JWKS) for verifying Corge short-lived at+jwt access tokens.'
  },
  'auth.oauth-protected-resource': {
    mode: 'rest', method: 'GET', path: '/.well-known/oauth-protected-resource', auth: 'public', dpop: 'exempt', tool: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'ip' },
    description: 'Publish RFC 9728 OAuth 2.0 Protected Resource Metadata (DPoP algorithms, JWKS URI & MCP endpoint).'
  },
  'auth.custom-token': { mode: 'rest', method: 'POST', path: '/auth/custom-token', auth: 'admin', tool: false, input: customTokenBody },
  'auth.session.create': { mode: 'rest', method: 'POST', path: '/auth/session', auth: 'public', tool: false, input: sessionBody },
  'auth.session.get': { mode: 'rest', method: 'GET', path: '/auth/session', auth: 'strict', tool: false },
  'auth.refresh': {
    mode: 'rest', method: 'POST', path: '/auth/refresh', auth: 'public', dpop: 'optional', tool: false,
    rateLimit: { max: 30, windowMs: 60_000, keyBy: 'ip' }, input: refreshBody,
    description: 'Rotate a hashed refresh token with 10s AES-GCM grace-period lock and family-wide reuse revocation.'
  },
  'auth.sign-up.email': { mode: 'rest', method: 'POST', path: '/auth/sign-up/email', auth: 'public', tool: false, rateLimit: { max: 10, windowMs: 60_000, keyBy: 'ip' }, input: emailSignUpBody },
  'auth.sign-in.email': { mode: 'rest', method: 'POST', path: '/auth/sign-in/email', auth: 'public', tool: false, rateLimit: { max: 20, windowMs: 60_000, keyBy: 'ip' }, input: emailSignInBody },
  'auth.sign-in.social': {
    mode: 'rest', method: 'POST', path: '/auth/sign-in/social', auth: 'public', tool: false, rateLimit: { max: 20, windowMs: 60_000, keyBy: 'ip' }, input: socialSignInInput,
    description: 'Sign in or link user account using Google or Apple OIDC ID token (Web & iOS/Capacitor).'
  },
  'auth.social.link': {
    mode: 'rest', method: 'POST', path: '/auth/social/link', auth: 'strict', stepUp: { maxAgeSeconds: 300 }, tool: false,
    rateLimit: { max: 10, windowMs: 60_000, keyBy: 'user' }, input: socialLinkInput,
    description: 'Explicitly link a verified Google or Apple OIDC identity to the authenticated caller account.'
  },
  'auth.step-up.ticket': {
    mode: 'rest', method: 'POST', path: '/auth/step-up/ticket', auth: 'strict', stepUp: { maxAgeSeconds: 300 }, tool: false,
    rateLimit: { max: 15, windowMs: 60_000, keyBy: 'user' }, input: stepUpTicketBody,
    description: 'Issue an atomic single-use, action-bound RFC 9470 step-up ticket for ultra-sensitive operations.'
  },
  'auth.backchannel-logout': {
    mode: 'rest', method: 'POST', path: '/auth/backchannel-logout', auth: 'public', dpop: 'exempt', rawBody: true, tool: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'ip' }, input: backchannelLogoutBody,
    description: 'Receive and cryptographically verify OIDC Back-Channel Logout 1.0 logout_token JWTs and revoke active sessions immediately.'
  },
  'auth.email.send-verification': {
    mode: 'rest', method: 'POST', path: '/auth/email/send-verification', auth: 'user', tool: false, rateLimit: { max: 5, windowMs: 60_000, keyBy: 'user' }, input: sendVerificationEmailBody,
    description: 'Generate and send a 6-digit OTP and magic token to verify the caller primary email.'
  },
  'auth.email.verify': {
    mode: 'rest', method: 'POST', path: '/auth/email/verify', auth: 'public', tool: false, rateLimit: { max: 15, windowMs: 60_000, keyBy: 'ip' }, input: verifyEmailBody,
    description: 'Verify primary email ownership via OTP code or magic token and evict stale token cache entries.'
  },
  'auth.password.forgot': {
    mode: 'rest', method: 'POST', path: '/auth/password/forgot', auth: 'public', tool: false, rateLimit: { max: 10, windowMs: 60_000, keyBy: 'ip' }, input: forgotPasswordBody,
    description: 'Request a password reset OTP/token without revealing account existence.'
  },
  'auth.password.reset': {
    mode: 'rest', method: 'POST', path: '/auth/password/reset', auth: 'public', tool: false, rateLimit: { max: 10, windowMs: 60_000, keyBy: 'ip' }, input: resetPasswordBody,
    description: 'Reset user password using a valid OTP/token and revoke all active sessions.'
  },
  'auth.recovery-email.set': {
    mode: 'rest', method: 'POST', path: '/auth/recovery-email/set', auth: 'strict', stepUp: { maxAgeSeconds: 300 }, guard: { requireEmailVerified: true }, rateLimit: { max: 5, windowMs: 60_000, keyBy: 'user' }, input: setRecoveryEmailBody, tool: false,
    description: 'Bind a secondary recovery email address and send a verification OTP.'
  },
  'auth.recovery-email.verify': {
    mode: 'rest', method: 'POST', path: '/auth/recovery-email/verify', auth: 'strict', stepUp: { maxAgeSeconds: 300 }, guard: { requireEmailVerified: true }, rateLimit: { max: 10, windowMs: 60_000, keyBy: 'user' }, input: verifyRecoveryEmailBody, tool: false,
    description: 'Verify ownership of the secondary recovery email via OTP code or token.'
  },
  'auth.account-recovery.initiate': {
    mode: 'rest', method: 'POST', path: '/auth/account-recovery/initiate', auth: 'public', tool: false, rateLimit: { max: 10, windowMs: 60_000, keyBy: 'ip' }, input: initiateAccountRecoveryBody,
    description: 'Initiate full account recovery by sending a recovery OTP to a verified secondary recovery email.'
  },
  'auth.account-recovery.complete': {
    mode: 'rest', method: 'POST', path: '/auth/account-recovery/complete', auth: 'public', tool: false, rateLimit: { max: 10, windowMs: 60_000, keyBy: 'ip' }, input: completeAccountRecoveryBody,
    description: 'Complete account recovery, update primary email (and optional password), revoke old sessions, and mint a fresh session.'
  },
  'auth.users.list': { mode: 'rest', method: 'GET', path: '/auth/users', auth: 'admin', tool: false },
  'auth.users.block': { mode: 'rest', method: 'POST', path: '/auth/users/block', auth: 'strict', stepUp: { maxAgeSeconds: 300 }, tool: false, guard: { checkUserId: true }, input: blockUserBody },
  'auth.users.delete': {
    mode: 'workflow', method: 'POST', path: '/erase-user', workflowName: 'erase-user', auth: 'strict', stepUp: { maxAgeSeconds: 300 },
    guard: { checkUserId: true }, mcp: false, tool: false, input: eraseUserInput, output: eraseUserOutput,
    description: 'Cascade-erase a user across Storage, Firestore collections, and Firebase Auth.'
  },
  'auth.sign-out': { mode: 'rest', method: 'POST', path: '/auth/sign-out', auth: 'public', dpop: 'exempt', tool: false, input: signOutBody },
  'files.upload': { mode: 'rest', method: 'POST', path: '/files', auth: 'user', tool: false },
  'files.list': { mode: 'rest', method: 'GET', path: '/files', auth: 'user', tool: false },
  'files.get': { mode: 'rest', method: 'GET', path: '/files/:ref', auth: 'user', tool: false, guard: { checkFileRef: true } },
  'files.delete': { mode: 'rest', method: 'DELETE', path: '/files/:ref', auth: 'user', tool: false, guard: { checkFileRef: true } },
  'chat.list': { mode: 'rest', method: 'GET', path: '/chats', auth: 'user', tool: false },
  'chat.get': { mode: 'rest', method: 'GET', path: '/chats/:chatId', auth: 'user', tool: false, guard: { checkCollectionField: { collection: 'chat', param: 'chatId' } } },
  'chat.messages': { mode: 'rest', method: 'GET', path: '/chats/:chatId/messages', auth: 'user', tool: false, guard: { checkCollectionField: { collection: 'chat', param: 'chatId' } } },
  'chat.save': { mode: 'rest', method: 'POST', path: '/chats', auth: 'user', tool: false, input: saveChatBody },
  'chat.delete': { mode: 'rest', method: 'DELETE', path: '/chats/:chatId', auth: 'user', tool: false, guard: { checkCollectionField: { collection: 'chat', param: 'chatId' } } },
  'chat.stream': { mode: 'rest', method: 'POST', path: '/chats/:chatId', auth: 'user', tool: false, input: streamChatBody },
  'chat.cancel': { mode: 'rest', method: 'POST', path: '/chats/:chatId/cancel', auth: 'user', tool: false, guard: { checkCollectionField: { collection: 'chat', param: 'chatId', action: 'read' } } },
  'openai.models': { mode: 'rest', method: 'GET', path: '/v1/models', auth: 'user', tool: false },
  'openai.completions': { mode: 'rest', method: 'POST', path: '/v1/chat/completions', auth: 'user', tool: false, input: openaiCompletionsBody },
  'attachments.scan': {
    mode: 'workflow', method: 'POST', path: '/scan-attachment', workflowName: 'scan-attachment', auth: 'user',
    guard: { checkFileRef: true }, mcp: true, tool: true, hedgeable: true, input: scanAttachmentInput, output: fileScan,
    description: 'OCR + classify + extract structured fields for a single attachment ref.'
  },
  'attachments.process': {
    mode: 'workflow', method: 'POST', path: '/process-attachments', workflowName: 'process-attachments', auth: 'user',
    guard: { checkFileRef: true }, mcp: true, tool: true, input: processAttachmentsInput,
    description: 'Fan out scan-attachment across 1..N file refs with cache short-circuit and sharded parallelism.'
  },
  'routes.list': { mode: 'rest', method: 'GET', path: '/routes', auth: 'admin', tool: false },
  'tasks.status': { mode: 'rest', method: 'GET', path: '/tasks/:taskId', auth: 'user', tool: false },
  'tasks.signal': { mode: 'rest', method: 'POST', path: '/tasks/:taskId/signal', auth: 'user', tool: false },
  'tasks.cancel': { mode: 'rest', method: 'DELETE', path: '/tasks/:taskId', auth: 'user', tool: false },
  'emails.send': {
    mode: 'rest', method: 'POST', path: '/emails/send', auth: 'admin', tool: false,
    rateLimit: { max: 60, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: SendEmailInput | undefined) => inp?.idempotencyKey,
    description: 'Send a transactional email via Resend, Postmark, or Mailtrap with template resolution and audit logging.',
    input: sendEmailInputSchema, output: sendEmailResultSchema
  },
  'emails.batch': {
    mode: 'rest', method: 'POST', path: '/emails/batch', auth: 'admin', tool: false,
    rateLimit: { max: 20, windowMs: 60_000, keyBy: 'user' },
    description: 'Send up to 100 transactional emails in a single batch.',
    input: sendBatchEmailInputSchema, output: sendBatchEmailResultSchema
  },
  'emails.logs': {
    mode: 'rest', method: 'GET', path: '/emails/logs', auth: 'admin', tool: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'user' },
    description: 'List email delivery audit logs with filtering by recipient, template, purpose, and status.',
    query: emailLogsQuerySchema
  },
  'emails.webhook': {
    mode: 'rest', method: 'POST', path: '/emails/webhooks/:provider', auth: 'public', dpop: 'exempt', tool: false, rawBody: true,
    rateLimit: { max: 600, windowMs: 60_000, keyBy: 'ip' },
    description: 'Receive and verify HMAC-SHA256 delivery/bounce/complaint webhooks from Resend, Postmark, or Mailtrap.',
    params: emailWebhookParamsSchema
  },
  'payments.checkout': {
    mode: 'rest', method: 'POST', path: '/payments/checkout', auth: 'user', tool: false,
    rateLimit: { max: 30, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: CreateCheckoutInput | undefined) => inp?.idempotencyKey,
    description: 'Create a hosted checkout session for a predefined plan, product, or custom ad-hoc amount.',
    input: createCheckoutInput, output: checkoutSessionResultSchema
  },
  'payments.paymentLink': {
    mode: 'rest', method: 'POST', path: '/payments/payment-link', auth: 'user', tool: false,
    rateLimit: { max: 30, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: CreatePaymentLinkInput | undefined) => inp?.idempotencyKey,
    description: 'Generate a shareable payment link for a predefined plan, product, or custom ad-hoc amount.',
    input: createPaymentLinkInput, output: paymentLinkResultSchema
  },
  'payments.invoice': {
    mode: 'rest', method: 'POST', path: '/payments/invoice', auth: 'user', tool: false,
    rateLimit: { max: 20, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: CreateInvoiceInput | undefined) => inp?.idempotencyKey,
    description: 'Generate a finalized invoice with hosted payment URL and PDF link.',
    input: createInvoiceInput, output: invoiceResultSchema
  },
  'payments.charge': {
    mode: 'rest', method: 'POST', path: '/payments/charge', auth: 'user', tool: false,
    rateLimit: { max: 20, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: DirectChargeInput | undefined) => inp?.idempotencyKey,
    description: 'Execute a direct one-time charge for a predefined product or custom amount.',
    input: directChargeInput, output: chargeResultSchema
  },
  'payments.subscribe': {
    mode: 'rest', method: 'POST', path: '/payments/subscribe', auth: 'user', tool: false,
    rateLimit: { max: 15, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: SubscribeInput | undefined) => inp?.idempotencyKey,
    description: 'Subscribe the caller to a defined recurring or free plan tier.',
    input: subscribeInput, output: subscribeResultSchema
  },
  'payments.changeTier': {
    mode: 'rest', method: 'POST', path: '/payments/subscription/change-tier', auth: 'user', tool: false,
    rateLimit: { max: 15, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: ChangeTierInput | undefined) => inp?.idempotencyKey,
    description: 'Upgrade or downgrade the caller active subscription tier with proration.',
    input: changeTierInput, output: subscriptionRecordSchema
  },
  'payments.cancelSubscription': {
    mode: 'rest', method: 'POST', path: '/payments/subscription/cancel', auth: 'user', tool: false,
    rateLimit: { max: 15, windowMs: 60_000, keyBy: 'user' },
    idempotencyKey: (inp: CancelSubscriptionInput | undefined) => inp?.idempotencyKey,
    description: 'Cancel the caller active subscription immediately or at period end.',
    input: cancelSubscriptionInput, output: subscriptionRecordSchema
  },
  'payments.portalSession': {
    mode: 'rest', method: 'POST', path: '/payments/portal-session', auth: 'user', tool: false,
    rateLimit: { max: 15, windowMs: 60_000, keyBy: 'user' },
    description: 'Create a provider-hosted billing portal session URL for invoices, VAT ID, and payment method updates.',
    input: createPortalSessionInput, output: portalSessionResultSchema
  },
  'payments.status': {
    mode: 'rest', method: 'GET', path: '/payments/status', auth: 'user', tool: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'user' },
    description: 'Get the caller current subscription tier, billing status, and AI token/metric usage summary.'
  },
  'payments.webhook': {
    mode: 'rest', method: 'POST', path: '/payments/webhooks/:provider', auth: 'public', dpop: 'exempt', tool: false, rawBody: true,
    rateLimit: { max: 600, windowMs: 60_000, keyBy: 'ip' },
    description: 'Receive and verify HMAC-SHA256 webhooks from Stripe, Dodo Payments, or Paddle with idempotent state reconciliation.',
    params: paymentWebhookParamsSchema
  },
  'cloud.tasks.schedule': {
    mode: 'rest', method: 'POST', path: '/cloud/tasks/schedule', auth: 'user', mcp: true, tool: true, codeMode: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'user' }, input: scheduleCloudTaskInput,
    description: 'Schedule a delayed execution (up to 5 years via 28-day Cloud Tasks hop-chaining) targeting a Corge route, registered cloud task handler, sandboxed Code Mode script, or signed HTTP endpoint.'
  },
  'cloud.tasks.list': {
    mode: 'rest', method: 'GET', path: '/cloud/tasks', auth: 'user', mcp: true, tool: true,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'user' }, query: listCloudTasksQuery,
    description: 'List scheduled cloud tasks owned by the caller (or all tasks for admins).'
  },
  'cloud.tasks.status': {
    mode: 'rest', method: 'GET', path: '/cloud/tasks/:taskId', auth: 'user', mcp: true, tool: true,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'user' }, params: cloudTaskIdParams,
    description: 'Get status, schedule time, remaining hops, and result/error of a scheduled cloud task.'
  },
  'cloud.tasks.cancel': {
    mode: 'rest', method: 'DELETE', path: '/cloud/tasks/:taskId', auth: 'user', mcp: true, tool: true,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'user' }, params: cloudTaskIdParams,
    description: 'Cancel a pending or hopping scheduled cloud task before it executes.'
  },
  'cloud.push.send': {
    mode: 'rest', method: 'POST', path: '/cloud/push/send', auth: 'admin', mcp: false, tool: false,
    rateLimit: { max: 300, windowMs: 60_000, keyBy: 'user' }, input: sendPushInput,
    description: 'Send a push notification directly via Firebase Cloud Messaging HTTP v1 (Android, APNs, WebPush).'
  },
  'code.search': {
    mode: 'rest', method: 'POST', path: '/code/search', auth: 'user', mcp: false, tool: false, codeMode: false,
    rateLimit: { max: 120, windowMs: 60_000, keyBy: 'user' }, input: codeSearchInput,
    description: 'Discover permitted Corge routes and SDK primitives with compact TypeScript (.d.ts) signatures for Code Mode.'
  },
  'code.execute': {
    mode: 'rest', method: 'POST', path: '/code/execute', auth: 'user', mcp: false, tool: false, codeMode: false,
    rateLimit: { max: 60, windowMs: 60_000, keyBy: 'user' }, input: codeExecuteInput,
    description: 'Execute a JavaScript snippet inside a WASM QuickJS sandbox against the caller-scoped Corge RPC bridge.'
  }
}
