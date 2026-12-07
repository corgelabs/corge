import type { EntryId, SelectModel } from '../db'
import type { Corge } from '../index'
import {
  buildPaddleItem,
  buildStripeLineItem,
  currentPeriodKey,
  idempotencyPaymentKey,
  paymentUsageDocId,
  resolveEnvScopedValue,
  type PaymentProviderClient
} from './providers'
import {
  cancelSubscriptionInput,
  changeTierInput,
  getPlanDefinition,
  getProductDefinition,
  subscribeInput,
  type CancelSubscriptionInput,
  type ChangeTierInput,
  type PaymentCallOptions,
  type PaymentProvider,
  type PlanDefinition,
  type PlanQuotaSpec,
  type ResolvedPurchaseItem,
  type SubscribeInput,
  type SubscribeResult,
  type SubscriptionRecord
} from './schema'
import { resolveAllowedPaymentUrl, resolvePurchaseItem } from './utils'

export class PaymentsSubscriptionsEngine {
  readonly #corge: Corge
  readonly #providers: PaymentProviderClient

  constructor(corgeClient: Corge, providers: PaymentProviderClient) {
    this.#corge = corgeClient
    this.#providers = providers
  }

  #resolveItem = (rawInput: Parameters<typeof resolvePurchaseItem>[0], userId: string): ResolvedPurchaseItem => {
    const res = resolvePurchaseItem(rawInput, userId, Boolean(this.#corge.env.isDev), this.#corge.config.payments.defaultCurrency)
    if ('error' in res) return this.#corge.errors.httpError(400, res.error, 'INVALID_PAYMENT_ITEM')
    return res
  }

  #createProviderCustomer = async (
    userId: EntryId, provider: PaymentProvider, doc: SelectModel<'payment_customer'>
  ): Promise<string> => {
    let providerCustomerId = `cus_dev_${provider}_${userId}`
    if (this.#providers.getCreds(provider).isSyntheticDev) return providerCustomerId

    const authUser = !doc.email || !doc.name ? await this.#corge.auth.getUser(userId).catch(() => undefined) : undefined
    const resolvedEmail = doc.email ?? authUser?.email ?? undefined
    const resolvedName = doc.name ?? authUser?.name ?? undefined
    const fallbackEmail = resolvedEmail ?? `${userId}@customer.local`
    const fallbackName = resolvedName ?? userId
    const custIdemKey = `cust_${provider}_${userId}`

    if (provider === 'stripe') {
      const created = await this.#providers.stripeCall(
        'POST', '/customers',
        { ...(resolvedEmail ? { email: resolvedEmail } : {}), ...(resolvedName ? { name: resolvedName } : {}), metadata: { userId } },
        custIdemKey
      )
      return String(created.id ?? providerCustomerId)
    }
    if (provider === 'dodo') {
      const created = await this.#providers.dodoCall(
        'POST', '/customers', { email: fallbackEmail, name: fallbackName, metadata: { userId } }, custIdemKey
      )
      return String(created.customer_id ?? created.id ?? providerCustomerId)
    }
    try {
      const created = await this.#providers.paddleCall(
        'POST', '/customers', { email: fallbackEmail, name: fallbackName, custom_data: { userId } }, custIdemKey
      )
      return String(created.id ?? providerCustomerId)
    } catch (err) {
      if ((typeof err === 'object' && err ? (err as { status?: number }).status : undefined) !== 409) throw err
      const existingList = await this.#providers.paddleCall<Record<string, any>[]>('GET', `/customers?email=${encodeURIComponent(fallbackEmail)}`)
      const firstId = Array.isArray(existingList) ? existingList[0]?.id : undefined
      if (!firstId) throw err
      return String(firstId)
    }
  }

  ensureCustomer = async (
    userId: EntryId, provider: PaymentProvider
  ): Promise<{ doc: SelectModel<'payment_customer'>; providerCustomerId: string }> =>
    this.#corge.internals.resilience.singleflight(
      `pay_cust:${provider}:${userId}`,
      async () => {
        let doc = await this.#corge.db.read('payment_customer', userId, false, { bypassRbac: true })
        if (!doc) {
          doc = await this.#corge.db.create(
            'payment_customer',
            {
              id: userId, userId, planId: this.#corge.config.payments.defaultPlanId,
              subscriptionStatus: 'none', cancelAtPeriodEnd: false, bonusAiTokens: 0, credits: 0, bonusMetrics: {}
            },
            { bypassRbac: true }
          )
        }
        const existingCusId =
          provider === 'stripe' ? doc.stripeCustomerId : provider === 'dodo' ? doc.dodoCustomerId : doc.paddleCustomerId
        if (existingCusId) return { doc, providerCustomerId: existingCusId }

        const providerCustomerId = await this.#createProviderCustomer(userId, provider, doc)
        const patch =
          provider === 'stripe'
            ? { stripeCustomerId: providerCustomerId, activeProvider: provider }
            : provider === 'dodo'
              ? { dodoCustomerId: providerCustomerId, activeProvider: provider }
              : { paddleCustomerId: providerCustomerId, activeProvider: provider }
        await this.#corge.db.update('payment_customer', userId, patch, { bypassRbac: true })
        return { doc: { ...doc, ...patch }, providerCustomerId }
      },
      { scope: 'tenant' }
    )

  applyProductGrants = async (userId: EntryId, productId?: string, grantKey?: string): Promise<void> => {
    const prod = productId ? getProductDefinition(productId) : undefined
    if (!prod?.grants) return
    const db = this.#corge.db.firestore()
    const custRef = db.collection('payment_customer').doc(userId)
    const grantRef = grantKey
      ? db.collection('_idempotency').doc(`pay_grant_${userId}_${grantKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96)}`)
      : undefined
    await this.#corge.internals.resilience.acquireLimit('firestore')
    await db.runTransaction(async (tx) => {
      const [custSnap, grantSnap] = await Promise.all([tx.get(custRef), grantRef ? tx.get(grantRef) : Promise.resolve(undefined)])
      if (grantSnap?.exists) return
      const data = custSnap.data() ?? {}
      const bonusMetrics: Record<string, number> = { ...(data.bonusMetrics ?? {}) }
      for (const [m, delta] of Object.entries(prod.grants?.metrics ?? {})) bonusMetrics[m] = (bonusMetrics[m] ?? 0) + delta
      const now = new Date()
      if (grantRef) tx.set(grantRef, { key: grantRef.id, userId, productId, createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000) })
      tx.set(
        custRef,
        {
          id: userId, userId,
          planId: data.planId ?? this.#corge.config.payments.defaultPlanId,
          subscriptionStatus: data.subscriptionStatus ?? 'none',
          cancelAtPeriodEnd: Boolean(data.cancelAtPeriodEnd),
          bonusAiTokens: Number(data.bonusAiTokens ?? 0) + (prod.grants?.aiTokens ?? 0),
          credits: Number(data.credits ?? 0) + (prod.grants?.credits ?? 0),
          bonusMetrics, deleted: false, createdAt: data.createdAt ?? now, updatedAt: now
        },
        { merge: true }
      )
    })
  }

  #createProviderSubscription = async (
    provider: PaymentProvider, userId: EntryId, providerCustomerId: string,
    plan: PlanDefinition & { id: string; quota: PlanQuotaSpec },
    item: ResolvedPurchaseItem, returnUrl: string, idemKey?: string
  ): Promise<SubscribeResult> => {
    if (provider === 'paddle') {
      const { txnId, url, subscriptionId: pSubId } = await this.#providers.createPaddleCheckoutTransaction(providerCustomerId, item, returnUrl, idemKey)
      const subscriptionId = pSubId ?? txnId
      await this.#corge.db.update('payment_customer', userId, { subscriptionId, subscriptionStatus: 'none', activeProvider: 'paddle' }, { bypassRbac: true })
      return { subscriptionId, planId: plan.id, status: 'requires_action', provider: 'paddle', checkoutUrl: url }
    }
    const res =
      provider === 'stripe'
        ? await this.#providers.stripeCall(
            'POST', '/subscriptions',
            { customer: providerCustomerId, items: [{ ...(item.stripePriceId ? { price: item.stripePriceId } : buildStripeLineItem(item)) }], payment_behavior: 'default_incomplete', metadata: item.metadata },
            idemKey
          )
        : await this.#providers.dodoCall(
            'POST', '/subscriptions',
            { customer: { customer_id: providerCustomerId }, product_id: item.dodoProductId ?? plan.id, quantity: 1, payment_link: true, return_url: returnUrl, metadata: item.metadata },
            idemKey
          )
    const subscriptionId = String(res.subscription_id ?? res.id ?? `sub_${Date.now()}`)
    const status = res.status === 'active' ? 'active' : res.status === 'trialing' ? 'trialing' : 'requires_action'
    const checkoutUrl = res.payment_link ?? res.checkout_url
    await this.#corge.db.update(
      'payment_customer', userId,
      { ...(status === 'requires_action' ? {} : { planId: plan.id }), subscriptionId, subscriptionStatus: status === 'requires_action' ? 'none' : status, activeProvider: provider },
      { bypassRbac: true }
    )
    return { subscriptionId, planId: plan.id, status, provider, ...(checkoutUrl ? { checkoutUrl: String(checkoutUrl) } : {}) }
  }

  subscribe = async (rawInput: SubscribeInput, opts?: PaymentCallOptions): Promise<SubscribeResult> => {
    const parsed = subscribeInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const plan = getPlanDefinition(parsed.plan)
    if (!plan) return this.#corge.errors.httpError(400, `Unknown plan alias: ${parsed.plan}`, 'INVALID_PLAN')

    const returnUrl = resolveAllowedPaymentUrl(this.#corge, parsed.returnUrl, this.#corge.config.payments.urls.returnUrl, 'https://localhost/billing')
    const idemKey = idempotencyPaymentKey('sub', parsed.idempotencyKey)

    return this.#providers.runWithFailover(opts?.provider, async (provider) => {
      const { providerCustomerId } = await this.ensureCustomer(userId, provider)
      if (plan.interval === 'free' || plan.amount === 0 || this.#providers.getCreds(provider).isSyntheticDev) {
        const subscriptionId = `sub_dev_${plan.id}_${userId}`
        await this.#corge.db.update(
          'payment_customer', userId,
          { planId: plan.id, subscriptionId, subscriptionStatus: 'active', activeProvider: provider, cancelAtPeriodEnd: false },
          { bypassRbac: true }
        )
        return { subscriptionId, planId: plan.id, status: 'active', provider }
      }
      const item = this.#resolveItem({ plan: plan.id, metadata: parsed.metadata }, userId)
      return this.#createProviderSubscription(provider, userId, providerCustomerId, plan, item, returnUrl, idemKey)
    })
  }

  #updateProviderSubscriptionTier = async (
    provider: PaymentProvider, subscriptionId: string, userId: EntryId,
    plan: PlanDefinition & { id: string; quota: PlanQuotaSpec },
    proration: 'prorated_immediately' | 'next_cycle' | 'none', idemKey?: string
  ): Promise<void> => {
    const isDev = Boolean(this.#corge.env.isDev)
    if (provider === 'stripe') {
      const sub = await this.#providers.stripeCall('GET', `/subscriptions/${subscriptionId}`)
      const itemId = sub.items?.data?.[0]?.id
      const priceId = resolveEnvScopedValue(plan.providers?.stripe?.priceId, isDev) ?? plan.id
      const prorationBehavior = proration === 'prorated_immediately' ? 'always_invoice' : proration === 'next_cycle' ? 'create_prorations' : 'none'
      await this.#providers.stripeCall(
        'POST', `/subscriptions/${subscriptionId}`,
        { items: [{ ...(itemId ? { id: itemId } : {}), price: priceId }], proration_behavior: prorationBehavior, metadata: { userId, planId: plan.id } },
        idemKey
      )
      return
    }
    if (provider === 'dodo') {
      const productId = resolveEnvScopedValue(plan.providers?.dodo?.productId, isDev) ?? plan.id
      await this.#providers.dodoCall(
        'POST', `/subscriptions/${subscriptionId}/change-plan`,
        { product_id: productId, proration_billing_mode: proration, quantity: 1 },
        idemKey
      )
      return
    }
    const item = this.#resolveItem({ plan: plan.id }, userId)
    const prorationMode = proration === 'prorated_immediately' ? 'prorated_immediately' : proration === 'next_cycle' ? 'prorated_next_billing_period' : 'do_not_bill'
    await this.#providers.paddleCall(
      'PATCH', `/subscriptions/${subscriptionId}`,
      { items: [buildPaddleItem(item, this.#corge.config.payments.paddle.taxCategory)], proration_billing_mode: prorationMode, custom_data: { userId, planId: plan.id } },
      idemKey
    )
  }

  changeSubscriptionTier = async (rawInput: ChangeTierInput, opts?: PaymentCallOptions): Promise<SubscriptionRecord> => {
    const parsed = changeTierInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const plan = getPlanDefinition(parsed.plan)
    if (!plan) return this.#corge.errors.httpError(400, `Unknown plan alias: ${parsed.plan}`, 'INVALID_PLAN')

    const cust = await this.#corge.db.read('payment_customer', userId, false, { bypassRbac: true })
    if (!cust?.subscriptionId) return this.#corge.errors.httpError(400, 'No active subscription to change tier', 'NO_ACTIVE_SUBSCRIPTION')
    const provider = this.#providers.resolveProvider(opts?.provider ?? cust.activeProvider)
    const isSyntheticDev = this.#providers.getCreds(provider).isSyntheticDev
    const isFreePlan = plan.interval === 'free' || plan.amount === 0
    const isActiveSub = cust.subscriptionStatus === 'active' || cust.subscriptionStatus === 'trialing'
    if (!isActiveSub && !isFreePlan && !isSyntheticDev) {
      return this.#corge.errors.httpError(400, `Cannot change tier while subscription status is "${cust.subscriptionStatus}"`, 'NO_ACTIVE_SUBSCRIPTION')
    }

    const idemKey = idempotencyPaymentKey('tier', parsed.idempotencyKey)
    if (!isSyntheticDev) {
      await this.#updateProviderSubscriptionTier(provider, cust.subscriptionId, userId, plan, parsed.proration, idemKey)
    }

    await this.#corge.db.update('payment_customer', userId, { planId: plan.id, subscriptionStatus: 'active', cancelAtPeriodEnd: false }, { bypassRbac: true })
    const usageId = paymentUsageDocId(userId, currentPeriodKey(cust.currentPeriodStart))
    const usageDoc = await this.#corge.db.read('payment_usage', usageId, false, { bypassRbac: true })
    if (usageDoc) await this.#corge.db.update('payment_usage', usageId, { planId: plan.id }, { bypassRbac: true })

    return {
      subscriptionId: cust.subscriptionId, planId: plan.id, status: 'active', provider, cancelAtPeriodEnd: false,
      ...(cust.currentPeriodStart ? { currentPeriodStart: cust.currentPeriodStart } : {}),
      ...(cust.currentPeriodEnd ? { currentPeriodEnd: cust.currentPeriodEnd } : {})
    }
  }

  cancelSubscription = async (rawInput: CancelSubscriptionInput = {}, opts?: PaymentCallOptions): Promise<SubscriptionRecord> => {
    const parsed = cancelSubscriptionInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const cust = await this.#corge.db.read('payment_customer', userId, false, { bypassRbac: true })
    if (!cust?.subscriptionId) return this.#corge.errors.httpError(400, 'No active subscription to cancel', 'NO_ACTIVE_SUBSCRIPTION')
    const provider = this.#providers.resolveProvider(opts?.provider ?? cust.activeProvider)
    const idemKey = idempotencyPaymentKey('can', parsed.idempotencyKey)

    if (!this.#providers.getCreds(provider).isSyntheticDev) {
      if (provider === 'stripe') {
        await (parsed.immediately
          ? this.#providers.stripeCall('DELETE', `/subscriptions/${cust.subscriptionId}`, undefined, idemKey)
          : this.#providers.stripeCall('POST', `/subscriptions/${cust.subscriptionId}`, { cancel_at_period_end: true }, idemKey))
      } else if (provider === 'dodo') {
        await this.#providers.dodoCall(
          'PATCH', `/subscriptions/${cust.subscriptionId}`,
          parsed.immediately ? { status: 'cancelled' } : { cancel_at_next_billing_date: true }, idemKey
        )
      } else {
        await this.#providers.paddleCall(
          'POST', `/subscriptions/${cust.subscriptionId}/cancel`,
          { effective_from: parsed.immediately ? 'immediately' : 'next_billing_period' }, idemKey
        )
      }
    }

    const newStatus = parsed.immediately ? 'cancelled' : cust.subscriptionStatus === 'none' ? 'active' : cust.subscriptionStatus
    const newPlanId = parsed.immediately ? this.#corge.config.payments.defaultPlanId : cust.planId
    await this.#corge.db.update(
      'payment_customer', userId,
      { planId: newPlanId, subscriptionStatus: newStatus, cancelAtPeriodEnd: !parsed.immediately },
      { bypassRbac: true }
    )
    return {
      subscriptionId: cust.subscriptionId, planId: newPlanId, status: newStatus, provider, cancelAtPeriodEnd: !parsed.immediately,
      ...(cust.currentPeriodStart ? { currentPeriodStart: cust.currentPeriodStart } : {}),
      ...(cust.currentPeriodEnd ? { currentPeriodEnd: cust.currentPeriodEnd } : {})
    }
  }
}
