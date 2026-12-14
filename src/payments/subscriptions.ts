import type { EntryId, SelectModel } from '../db'
import type { Corge } from '../index'
import { resolveEnvScopedKey } from '../utils'
import {
  buildPaddleItem,
  buildStripeLineItem,
  idempotencyPaymentKey,
  paymentIdemDocId,
  paymentUsageDocId,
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
import {
  applyProductGrantsTx,
  isPlanUpgrade,
  resolveActivePeriodKey,
  resolveAllowedPaymentUrl,
  resolvePurchaseItem
} from './utils'

const ACTIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due', 'on_hold'])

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

    const authUser =
      (!doc.email || !doc.name) && this.#corge.config.gcpProject
        ? await this.#corge.auth.getUser(userId).catch(() => undefined)
        : undefined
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
      const existingList = await this.#providers.paddleCall<Record<string, unknown>[]>(
        'GET',
        `/customers?email=${encodeURIComponent(fallbackEmail)}`
      )
      const matched = Array.isArray(existingList)
        ? existingList.find((c) => {
            const cd = c?.custom_data as Record<string, unknown> | undefined
            return typeof cd?.userId === 'string' && cd.userId === userId
          })
        : undefined
      if (!matched?.id) throw err
      return String(matched.id)
    }
  }

  ensureCustomer = async (
    userId: EntryId, provider: PaymentProvider
  ): Promise<{ doc: SelectModel<'payment_customer'>; providerCustomerId: string }> =>
    this.#corge.internals.resilience.singleflight(
      `pay_cust:${provider}:${userId}`,
      async () => {
        const db = this.#corge.db.firestore()
        const custRef = db.collection('payment_customer').doc(userId)
        const custField =
          provider === 'stripe' ? 'stripeCustomerId' : provider === 'dodo' ? 'dodoCustomerId' : 'paddleCustomerId'
        const readOrInitDoc = async (): Promise<SelectModel<'payment_customer'>> => {
          const existing = await this.#corge.db.read('payment_customer', userId, false, { bypassRbac: true })
          if (existing) return existing
          const now = new Date()
          const defaults = {
            id: userId, userId, planId: this.#corge.config.payments.defaultPlanId,
            subscriptionStatus: 'none' as const, cancelAtPeriodEnd: false,
            bonusAiTokens: 0, credits: 0, bonusMetrics: {}, deleted: false, createdAt: now, updatedAt: now
          }
          await this.#corge.internals.resilience.acquireLimit('firestore')
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(custRef)
            if (!snap.exists || snap.data()?.deleted === true) tx.set(custRef, defaults)
          })
          return (await this.#corge.db.read('payment_customer', userId, false, { bypassRbac: true })) ?? defaults
        }

        const doc = await readOrInitDoc()
        const existingCusId = doc[custField]
        if (existingCusId) return { doc, providerCustomerId: existingCusId }

        const providerCustomerId = await this.#createProviderCustomer(userId, provider, doc)
        await this.#corge.internals.resilience.acquireLimit('firestore')
        const updated = await db.runTransaction(async (tx) => {
          const snap = await tx.get(custRef)
          const cur = (snap.exists ? snap.data() : doc) as Record<string, unknown>
          const keepProvider = Boolean(
            typeof cur.activeProvider === 'string' &&
              typeof cur.subscriptionId === 'string' &&
              !cur.subscriptionId.startsWith('sub_dev_') &&
              ACTIVE_SUB_STATUSES.has(String(cur.subscriptionStatus ?? ''))
          )
          const patch: Record<string, unknown> = {
            [custField]: providerCustomerId,
            ...(keepProvider ? {} : { activeProvider: provider }),
            updatedAt: new Date()
          }
          tx.set(custRef, patch, { merge: true })
          return { ...doc, ...patch } as SelectModel<'payment_customer'>
        })
        return { doc: updated, providerCustomerId }
      },
      { scope: 'tenant' }
    )

  applyProductGrants = async (userId: EntryId, productId?: string, grantKey?: string, quantity = 1): Promise<void> => {
    const prod = productId ? getProductDefinition(productId) : undefined
    if (!prod?.grants) return
    const db = this.#corge.db.firestore()
    const custRef = db.collection('payment_customer').doc(userId)
    const grantRef = grantKey ? db.collection('_idempotency').doc(paymentIdemDocId('pay_grant', userId, grantKey)) : undefined
    await this.#corge.internals.resilience.acquireLimit('firestore')
    await db.runTransaction(async (tx) => {
      const [custSnap, grantSnap] = await Promise.all([tx.get(custRef), grantRef ? tx.get(grantRef) : Promise.resolve(undefined)])
      if (grantSnap?.exists) return
      applyProductGrantsTx({
        tx, custRef, custData: custSnap.data() ?? {}, grantRef, userId, productId: prod.id,
        grants: prod.grants!, quantity, defaultPlanId: this.#corge.config.payments.defaultPlanId, now: new Date()
      })
    })
  }

  #createProviderSubscription = async (
    provider: PaymentProvider, userId: EntryId, providerCustomerId: string,
    existingDoc: SelectModel<'payment_customer'>,
    plan: PlanDefinition & { id: string; quota: PlanQuotaSpec },
    item: ResolvedPurchaseItem, returnUrl: string, idemKey?: string
  ): Promise<SubscribeResult> => {
    const keepExistingActive = existingDoc.subscriptionStatus === 'active' || existingDoc.subscriptionStatus === 'trialing'
    if (provider === 'paddle') {
      const { txnId, url, subscriptionId: pSubId } = await this.#providers.createPaddleCheckoutTransaction(providerCustomerId, item, returnUrl, idemKey)
      if (!keepExistingActive && pSubId) {
        await this.#corge.db.update('payment_customer', userId, { subscriptionId: pSubId, subscriptionStatus: 'none', activeProvider: 'paddle' }, { bypassRbac: true })
      }
      return { subscriptionId: pSubId ?? txnId, planId: plan.id, status: 'requires_action', provider: 'paddle', checkoutUrl: url }
    }
    if (provider === 'stripe' && !item.stripePriceId) {
      const session = await this.#providers.stripeCall(
        'POST', '/checkout/sessions',
        {
          mode: 'subscription', customer: providerCustomerId, success_url: returnUrl, cancel_url: returnUrl,
          line_items: [buildStripeLineItem(item)], metadata: item.metadata, subscription_data: { metadata: item.metadata }
        },
        idemKey
      )
      return {
        subscriptionId: String(session.id ?? `cs_${Date.now()}`), planId: plan.id, status: 'requires_action',
        provider: 'stripe', ...(session.url ? { checkoutUrl: String(session.url) } : {})
      }
    }
    const res =
      provider === 'stripe'
        ? await this.#providers.stripeCall(
            'POST', '/subscriptions',
            {
              customer: providerCustomerId, items: [{ price: item.stripePriceId }],
              payment_behavior: 'default_incomplete', expand: ['latest_invoice.payment_intent'], metadata: item.metadata
            },
            idemKey
          )
        : await this.#providers.dodoCall(
            'POST', '/subscriptions',
            { customer: { customer_id: providerCustomerId }, product_id: item.dodoProductId ?? plan.id, quantity: 1, payment_link: true, return_url: returnUrl, metadata: item.metadata },
            idemKey
          )
    const subscriptionId = String(res.subscription_id ?? res.id ?? `sub_${Date.now()}`)
    const status = res.status === 'active' ? 'active' : res.status === 'trialing' ? 'trialing' : 'requires_action'
    const latestInv = res.latest_invoice && typeof res.latest_invoice === 'object' ? (res.latest_invoice as Record<string, unknown>) : undefined
    const latestPi = latestInv?.payment_intent && typeof latestInv.payment_intent === 'object' ? (latestInv.payment_intent as Record<string, unknown>) : undefined
    const checkoutUrl = res.payment_link ?? res.checkout_url ?? latestInv?.hosted_invoice_url
    const clientSecret = typeof latestPi?.client_secret === 'string' ? latestPi.client_secret : undefined
    if (status !== 'requires_action' || !keepExistingActive) {
      await this.#corge.db.update(
        'payment_customer', userId,
        { ...(status === 'requires_action' ? {} : { planId: plan.id }), subscriptionId, subscriptionStatus: status === 'requires_action' ? 'none' : status, activeProvider: provider },
        { bypassRbac: true }
      )
    }
    return {
      subscriptionId, planId: plan.id, status, provider,
      ...(checkoutUrl ? { checkoutUrl: String(checkoutUrl) } : {}),
      ...(clientSecret ? { clientSecret } : {})
    }
  }

  subscribe = async (rawInput: SubscribeInput, opts?: PaymentCallOptions): Promise<SubscribeResult> => {
    const parsed = subscribeInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const plan = getPlanDefinition(parsed.plan)
    if (!plan) return this.#corge.errors.httpError(400, `Unknown plan alias: ${parsed.plan}`, 'INVALID_PLAN')

    const returnUrl = resolveAllowedPaymentUrl(this.#corge, parsed.returnUrl, this.#corge.config.payments.urls.returnUrl, 'https://localhost/billing')
    const idemKey = idempotencyPaymentKey('sub', parsed.idempotencyKey, userId)

    return this.#providers.runWithFailover(
      opts?.provider,
      async (provider) => {
        const { doc: existingDoc, providerCustomerId } = await this.ensureCustomer(userId, provider)
        const existingPlan = existingDoc.planId ? getPlanDefinition(existingDoc.planId) : undefined
        const hasActivePaidSub = Boolean(
          existingDoc.subscriptionId &&
            !existingDoc.subscriptionId.startsWith('sub_dev_') &&
            ACTIVE_SUB_STATUSES.has(existingDoc.subscriptionStatus) &&
            (!existingPlan || (existingPlan.interval !== 'free' && existingPlan.amount > 0))
        )
        if (hasActivePaidSub) {
          return this.#corge.errors.httpError(
            409,
            'Customer already has an active paid subscription; use changeSubscriptionTier or cancelSubscription',
            'ALREADY_SUBSCRIBED'
          )
        }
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
        return this.#createProviderSubscription(provider, userId, providerCustomerId, existingDoc, plan, item, returnUrl, idemKey)
      },
      { allowAmbiguousTimeout: false }
    )
  }

  #updateProviderSubscriptionTier = async (
    provider: PaymentProvider, subscriptionId: string, userId: EntryId,
    plan: PlanDefinition & { id: string; quota: PlanQuotaSpec },
    proration: 'prorated_immediately' | 'none', idemKey?: string
  ): Promise<void> => {
    const isDev = Boolean(this.#corge.env.isDev)
    if (provider === 'stripe') {
      const sub = await this.#providers.stripeCall<{ items?: { data?: Array<{ id?: string }> } }>('GET', `/subscriptions/${subscriptionId}`)
      const itemId = sub.items?.data?.[0]?.id
      const priceId = resolveEnvScopedKey(plan.providers?.stripe?.priceId, isDev) ?? plan.id
      const prorationBehavior = proration === 'prorated_immediately' ? 'always_invoice' : 'none'
      await this.#providers.stripeCall(
        'POST',
        `/subscriptions/${subscriptionId}`,
        {
          items: [{ ...(itemId ? { id: itemId } : {}), price: priceId }],
          proration_behavior: prorationBehavior,
          cancel_at_period_end: false,
          ...(proration === 'prorated_immediately' ? { payment_behavior: 'error_if_incomplete' } : {}),
          metadata: { userId, planId: plan.id }
        },
        idemKey
      )
      return
    }
    if (provider === 'dodo') {
      const productId = resolveEnvScopedKey(plan.providers?.dodo?.productId, isDev) ?? plan.id
      const dodoProration = proration === 'none' ? 'do_not_bill' : 'prorated_immediately'
      await this.#providers.dodoCall(
        'POST', `/subscriptions/${subscriptionId}/change-plan`,
        {
          product_id: productId,
          proration_billing_mode: dodoProration,
          quantity: 1,
          ...(proration === 'prorated_immediately' ? { on_payment_failure: 'prevent_change' } : {}),
          metadata: { userId, planId: plan.id }
        },
        idemKey
      )
      await this.#providers.dodoCall(
        'PATCH', `/subscriptions/${subscriptionId}`,
        { cancel_at_next_billing_date: false, metadata: { userId, planId: plan.id } },
        idemKey ? `${idemKey}:meta` : undefined
      )
      return
    }
    const item = this.#resolveItem({ plan: plan.id }, userId)
    const prorationMode = proration === 'prorated_immediately' ? 'prorated_immediately' : 'do_not_bill'
    await this.#providers.paddleCall(
      'PATCH', `/subscriptions/${subscriptionId}`,
      {
        items: [buildPaddleItem(item, this.#corge.config.payments.paddle.taxCategory)],
        proration_billing_mode: prorationMode,
        scheduled_change: null,
        ...(proration === 'prorated_immediately' ? { on_payment_failure: 'prevent_change' } : {}),
        custom_data: { userId, planId: plan.id }
      },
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
    if (!isSyntheticDev && cust.subscriptionId.startsWith('sub_dev_') && !isFreePlan) {
      return this.#corge.errors.httpError(400, 'Cannot upgrade a free or synthetic subscription via changeSubscriptionTier; use subscribe()', 'NO_ACTIVE_SUBSCRIPTION')
    }
    if (!isActiveSub && !isFreePlan && !isSyntheticDev) {
      return this.#corge.errors.httpError(400, `Cannot change tier while subscription status is "${cust.subscriptionStatus}"`, 'NO_ACTIVE_SUBSCRIPTION')
    }

    const isAdmin = this.#corge.role === 'admin' || this.#corge.userId === this.#corge.config.auth.adminUserId
    const currentPlan = cust.planId ? getPlanDefinition(cust.planId) : undefined
    const isUpgrade = isPlanUpgrade(plan, currentPlan, this.#corge.config.payments.defaultCurrency)
    if (!isAdmin && (parsed.proration === 'none' || (parsed.proration === 'next_cycle' && isUpgrade))) {
      return this.#corge.errors.httpError(403, 'Admin privileges required to skip immediate proration on plan changes', 'FORBIDDEN')
    }
    const effectiveProration = !isAdmin && isUpgrade ? 'prorated_immediately' : parsed.proration
    const isSyntheticSub = isSyntheticDev || cust.subscriptionId.startsWith('sub_dev_')
    if (!isSyntheticSub && isFreePlan) {
      return this.cancelSubscription(
        { immediately: effectiveProration !== 'next_cycle', ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}) },
        opts
      )
    }
    if (effectiveProration === 'next_cycle') {
      return this.#corge.errors.httpError(
        400,
        'Deferred next_cycle tier changes are not supported for paid plans; use prorated_immediately, none, or downgrade to free',
        'UNSUPPORTED_PRORATION'
      )
    }

    const idemKey = idempotencyPaymentKey('tier', parsed.idempotencyKey, userId)
    if (!isSyntheticSub) {
      await this.#updateProviderSubscriptionTier(provider, cust.subscriptionId, userId, plan, effectiveProration, idemKey)
    }

    const nextStatus = cust.subscriptionStatus === 'trialing' ? 'trialing' : 'active'
    await this.#corge.db.update('payment_customer', userId, { planId: plan.id, subscriptionStatus: nextStatus, cancelAtPeriodEnd: false }, { bypassRbac: true })
    const usageId = paymentUsageDocId(userId, resolveActivePeriodKey(cust))
    const usageDoc = await this.#corge.db.read('payment_usage', usageId, false, { bypassRbac: true })
    if (usageDoc) await this.#corge.db.update('payment_usage', usageId, { planId: plan.id }, { bypassRbac: true })

    return {
      subscriptionId: cust.subscriptionId, planId: plan.id, status: nextStatus, provider, cancelAtPeriodEnd: false,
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
    const idemKey = idempotencyPaymentKey('can', parsed.idempotencyKey, userId)

    if (!this.#providers.getCreds(provider).isSyntheticDev && !cust.subscriptionId.startsWith('sub_dev_')) {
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

    const newStatus = parsed.immediately ? 'cancelled' : cust.subscriptionStatus
    const newPlanId = parsed.immediately ? this.#corge.config.payments.defaultPlanId : cust.planId
    await this.#corge.db.update(
      'payment_customer', userId,
      {
        planId: newPlanId, subscriptionStatus: newStatus, cancelAtPeriodEnd: !parsed.immediately,
        ...(parsed.immediately ? { currentPeriodStart: null, currentPeriodEnd: null } : {})
      },
      { bypassRbac: true }
    )
    return {
      subscriptionId: cust.subscriptionId, planId: newPlanId, status: newStatus, provider, cancelAtPeriodEnd: !parsed.immediately,
      ...(!parsed.immediately && cust.currentPeriodStart ? { currentPeriodStart: cust.currentPeriodStart } : {}),
      ...(!parsed.immediately && cust.currentPeriodEnd ? { currentPeriodEnd: cust.currentPeriodEnd } : {})
    }
  }
}
