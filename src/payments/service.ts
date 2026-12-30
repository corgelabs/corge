import type { EntryId } from '../db'
import type { Corge } from '../index'
import { PaymentsBillingEngine } from './billing'
import { createBillingPortalSession } from './portal'
import { PaymentProviderClient } from './providers'
import type {
  CancelSubscriptionInput,
  ChangeTierInput,
  ChargeResult,
  CheckoutSessionResult,
  CreateCheckoutInput,
  CreateInvoiceInput,
  CreatePaymentLinkInput,
  CreatePortalSessionInput,
  CustomerBillingSummary,
  DirectChargeInput,
  InvoiceResult,
  PaymentCallOptions,
  PaymentLinkResult,
  PaymentProvider,
  PaymentWebhookResult,
  PortalSessionResult,
  QuotaCheckResult,
  RecordUsageInput,
  SubscribeInput,
  SubscribeResult,
  SubscriptionRecord,
  UsageStatusResult
} from './schema'
import { PaymentsSubscriptionsEngine } from './subscriptions'
import { PaymentsUsageEngine } from './usage'
import { verifyAndProcessPaymentWebhook } from './webhooks'

export class PaymentsService {
  readonly #corge: Corge
  readonly #providers: PaymentProviderClient
  readonly #subs: PaymentsSubscriptionsEngine
  readonly #billing: PaymentsBillingEngine
  readonly #usage: PaymentsUsageEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#providers = new PaymentProviderClient(corgeClient)
    this.#subs = new PaymentsSubscriptionsEngine(corgeClient, this.#providers)
    this.#billing = new PaymentsBillingEngine(corgeClient, this.#providers, this.#subs)
    this.#usage = new PaymentsUsageEngine(corgeClient, this.#providers, this.#subs.ensureCustomer)
  }

  createCheckout = (input: CreateCheckoutInput, opts?: PaymentCallOptions): Promise<CheckoutSessionResult> =>
    this.#billing.createCheckout(input, opts)

  createPaymentLink = (input: CreatePaymentLinkInput, opts?: PaymentCallOptions): Promise<PaymentLinkResult> =>
    this.#billing.createPaymentLink(input, opts)

  createInvoice = (input: CreateInvoiceInput, opts?: PaymentCallOptions): Promise<InvoiceResult> =>
    this.#billing.createInvoice(input, opts)

  charge = (input: DirectChargeInput, opts?: PaymentCallOptions): Promise<ChargeResult> =>
    this.#billing.charge(input, opts)

  subscribe = (input: SubscribeInput, opts?: PaymentCallOptions): Promise<SubscribeResult> =>
    this.#subs.subscribe(input, opts)

  changeSubscriptionTier = (input: ChangeTierInput, opts?: PaymentCallOptions): Promise<SubscriptionRecord> =>
    this.#subs.changeSubscriptionTier(input, opts)

  cancelSubscription = (input?: CancelSubscriptionInput, opts?: PaymentCallOptions): Promise<SubscriptionRecord> =>
    this.#subs.cancelSubscription(input, opts)

  createPortalSession = (input?: CreatePortalSessionInput, opts?: PaymentCallOptions): Promise<PortalSessionResult> =>
    createBillingPortalSession(this.#corge, this.#providers, input, opts)

  getSubscription = (userId: EntryId = this.#corge.userId): Promise<CustomerBillingSummary> =>
    this.#usage.getSubscription(userId)

  getUsage = (userId: EntryId = this.#corge.userId): Promise<UsageStatusResult> =>
    this.#usage.getUsage(userId)

  checkQuota = (
    metric = 'ai_tokens',
    requiredAmount = 1,
    userId: EntryId = this.#corge.userId,
    throwOnExceeded = true
  ): Promise<QuotaCheckResult> => this.#usage.checkQuota(metric, requiredAmount, userId, throwOnExceeded)

  recordUsage = (rawInput: RecordUsageInput, opts?: PaymentCallOptions): Promise<UsageStatusResult> =>
    this.#usage.recordUsage(rawInput, opts)

  #verifyAndProcessWebhook = (
    provider: PaymentProvider,
    rawBody: string,
    headers: Record<string, string | undefined>
  ): Promise<PaymentWebhookResult> =>
    verifyAndProcessPaymentWebhook(this.#corge, this.#providers, provider, rawBody, headers)

  #isTargetAdmin = (userId: EntryId): boolean =>
    userId === this.#corge.config.auth.adminUserId || (userId === this.#corge.userId && this.#corge.role === 'admin')

  #enforceAiQuota = async (userId: EntryId = this.#corge.userId, estimatedTokens = 1): Promise<void> => {
    const cfg = this.#corge.config.payments
    if (!cfg.enabled || !cfg.autoTrackAiTokens || !userId || this.#isTargetAdmin(userId)) return
    await this.checkQuota('ai_tokens', estimatedTokens, userId, true)
  }

  #trackAiUsage = async (params: {
    userId?: EntryId
    model: string
    inputTokens: number
    outputTokens: number
    totalTokens?: number
    source: 'generate' | 'vision' | 'decide' | 'chat' | 'embed'
  }): Promise<void> => {
    const cfg = this.#corge.config.payments
    const userId = params.userId ?? this.#corge.userId
    if (!cfg.enabled || !cfg.autoTrackAiTokens || !userId || this.#isTargetAdmin(userId)) return
    const total = params.totalTokens ?? params.inputTokens + params.outputTokens
    if (total <= 0) return
    await this.recordUsage(
      {
        metric: 'ai_tokens',
        amount: total,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        model: params.model,
        metadata: { source: params.source }
      },
      { userId }
    )
  }

  get internals() {
    return {
      enforceAiQuota: this.#enforceAiQuota,
      trackAiUsage: this.#trackAiUsage,
      verifyAndProcessWebhook: this.#verifyAndProcessWebhook,
      buildMeterRetryWorkflowEntry: this.#usage.buildMeterRetryWorkflowEntry
    }
  }
}
