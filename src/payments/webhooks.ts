import { createHmac } from 'node:crypto'
import type { Corge } from '../index'
import { constantTimeEqual, readRequestHeader, verifyStandardWebhookHmac } from '../utils'
import { currentPeriodKey, paymentIdemDocId, paymentTxDocId, paymentUsageDocId, type PaymentProviderClient } from './providers'
import {
  getProductDefinition, getRegisteredPlans, type NormalizedPaymentWebhook, type PaymentProvider,
  type PaymentTransactionType, type PaymentWebhookResult, type SubscriptionStatus
} from './schema'
import { scaleProductGrants } from './utils'

const STRIPE_EVENT_TX_MAP: Record<string, PaymentTransactionType> = {
  'checkout.session.completed': 'checkout.completed',
  'payment_intent.succeeded': 'payment.succeeded',
  'payment_intent.payment_failed': 'payment.failed',
  'invoice.created': 'invoice.created',
  'invoice.paid': 'invoice.paid',
  'invoice.payment_failed': 'subscription.past_due',
  'customer.subscription.created': 'subscription.active',
  'customer.subscription.updated': 'subscription.tier_changed',
  'customer.subscription.deleted': 'subscription.cancelled'
}

const DODO_EVENT_TX_MAP: Record<string, PaymentTransactionType> = {
  'payment.succeeded': 'payment.succeeded',
  'payment.failed': 'payment.failed',
  'subscription.active': 'subscription.active',
  'subscription.renewed': 'subscription.renewed',
  'subscription.plan_changed': 'subscription.tier_changed',
  'subscription.on_hold': 'subscription.past_due',
  'subscription.cancelled': 'subscription.cancelled',
  'subscription.expired': 'subscription.cancelled'
}

const PADDLE_EVENT_TX_MAP: Record<string, PaymentTransactionType> = {
  'transaction.completed': 'payment.succeeded',
  'transaction.paid': 'payment.succeeded',
  'transaction.payment_failed': 'payment.failed',
  'transaction.billed': 'invoice.created',
  'subscription.created': 'subscription.active',
  'subscription.activated': 'subscription.active',
  'subscription.updated': 'subscription.tier_changed',
  'subscription.past_due': 'subscription.past_due',
  'subscription.paused': 'subscription.past_due',
  'subscription.canceled': 'subscription.cancelled'
}

const GRANT_IDEM_TTL_MS = 30 * 86_400_000
const GRANT_ELIGIBLE_TX_TYPES = new Set<PaymentTransactionType>(['payment.succeeded', 'checkout.completed', 'invoice.paid'])
const PLAN_UPGRADE_TX_TYPES = new Set<PaymentTransactionType>([
  'checkout.completed', 'subscription.active', 'subscription.renewed', 'subscription.tier_changed', 'invoice.paid'
])

const asRec = (val: unknown): Record<string, unknown> =>
  val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {}

const asStrRec = (val: unknown): Record<string, string | undefined> => {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(asRec(val))) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

export const verifyStripeWebhookHmac = (
  rawBody: string, headers: Record<string, string | undefined>, secret: string, toleranceSeconds: number
): Record<string, unknown> => {
  const sigHeader = readRequestHeader(headers, 'stripe-signature')?.trim()
  if (!sigHeader || !secret) throw new Error('Missing Stripe-Signature header or webhook secret')
  const parts = sigHeader.split(',').map((p) => p.trim())
  const tsPart = parts.find((p) => p.startsWith('t='))?.slice(2)
  const v1Sigs = parts.filter((p) => p.startsWith('v1=')).map((p) => p.slice(3))
  if (!tsPart || v1Sigs.length === 0) throw new Error('Malformed Stripe-Signature header')
  const tsSeconds = Number(tsPart)
  if (!Number.isFinite(tsSeconds) || Math.abs(Math.floor(Date.now() / 1000) - tsSeconds) > toleranceSeconds) {
    throw new Error('Stripe webhook timestamp outside tolerance window')
  }
  const expectedHex = createHmac('sha256', secret).update(`${tsPart}.${rawBody}`, 'utf8').digest('hex')
  if (!v1Sigs.some((sig) => constantTimeEqual(sig, expectedHex))) throw new Error('Invalid Stripe webhook HMAC signature')
  return asRec(JSON.parse(rawBody))
}

export const verifyDodoWebhookHmac = (
  rawBody: string, headers: Record<string, string | undefined>, secret: string, toleranceSeconds: number
): Record<string, unknown> => {
  const msgId = (readRequestHeader(headers, 'webhook-id') ?? readRequestHeader(headers, 'svix-id'))?.trim()
  const timestamp = (readRequestHeader(headers, 'webhook-timestamp') ?? readRequestHeader(headers, 'svix-timestamp'))?.trim()
  const signatureHeader = (readRequestHeader(headers, 'webhook-signature') ?? readRequestHeader(headers, 'svix-signature'))?.trim()
  verifyStandardWebhookHmac({ rawBody, msgId, timestamp, signatureHeader, secret, toleranceSeconds, providerLabel: 'Dodo' })
  return { ...asRec(JSON.parse(rawBody)), _webhookId: msgId }
}

export const verifyPaddleWebhookHmac = (
  rawBody: string, headers: Record<string, string | undefined>, secret: string, toleranceSeconds: number
): Record<string, unknown> => {
  const sigHeader = readRequestHeader(headers, 'paddle-signature')?.trim()
  if (!sigHeader || !secret) throw new Error('Missing Paddle-Signature header or webhook secret')
  const parts = sigHeader.split(/[;,]/).map((p) => p.trim())
  const tsPart = parts.find((p) => p.startsWith('ts='))?.slice(3)
  const h1Sigs = parts.filter((p) => p.startsWith('h1=')).map((p) => p.slice(3))
  if (!tsPart || h1Sigs.length === 0) throw new Error('Malformed Paddle-Signature header')
  const tsSeconds = Number(tsPart)
  if (!Number.isFinite(tsSeconds) || Math.abs(Math.floor(Date.now() / 1000) - tsSeconds) > toleranceSeconds) {
    throw new Error('Paddle webhook timestamp outside tolerance window')
  }
  const expectedHex = createHmac('sha256', secret).update(`${tsPart}:${rawBody}`, 'utf8').digest('hex')
  if (!h1Sigs.some((sig) => constantTimeEqual(sig, expectedHex))) throw new Error('Invalid Paddle webhook HMAC signature')
  return asRec(JSON.parse(rawBody))
}

const mapSubStatus = (rawStatus?: string): SubscriptionStatus | 'incomplete' | undefined => {
  if (!rawStatus) return undefined
  const s = rawStatus.toLowerCase()
  if (s === 'incomplete') return 'incomplete'
  if (s === 'active' || s === 'trialing') return s
  if (s === 'past_due' || s === 'unpaid') return 'past_due'
  if (s === 'on_hold' || s === 'paused') return 'on_hold'
  if (s === 'canceled' || s === 'cancelled') return 'cancelled'
  if (s === 'expired' || s === 'incomplete_expired') return 'expired'
  return undefined
}

const toIsoIfEpochOrString = (val: unknown): string | undefined => {
  if (typeof val === 'number' && Number.isFinite(val)) return new Date(val > 1e11 ? val : val * 1000).toISOString()
  if (typeof val === 'string' && val.trim()) {
    const d = new Date(val)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  return undefined
}

const parseNumericAmount = (val: unknown): number | undefined => {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.round(val)
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) return Number(val.trim())
  return undefined
}

const extractStripeParentSubId = (obj: Record<string, unknown>): string | undefined => {
  const s = asRec(asRec(obj.parent).subscription_details).subscription
  return typeof s === 'string' && s ? s : undefined
}

const extractWebhookIds = (obj: Record<string, unknown>, rawEventType: string, txType: PaymentTransactionType | null) => {
  const custObj = asRec(obj.customer)
  const paymentId =
    typeof obj.payment_intent === 'string' ? obj.payment_intent
      : typeof obj.payment_id === 'string' ? obj.payment_id
        : (txType === 'payment.succeeded' || txType === 'subscription.renewed') && typeof obj.id === 'string' ? obj.id : undefined
  const customerId =
    typeof obj.customer === 'string' ? obj.customer
      : typeof custObj.customer_id === 'string' ? custObj.customer_id
        : typeof obj.customer_id === 'string' ? obj.customer_id : undefined
  const subscriptionId =
    typeof obj.subscription === 'string' ? obj.subscription
      : typeof obj.subscription_id === 'string' ? obj.subscription_id
        : extractStripeParentSubId(obj) ?? (rawEventType.includes('subscription') && typeof obj.id === 'string' ? obj.id : undefined)
  return { paymentId, customerId, subscriptionId }
}

const extractWebhookPeriod = (
  obj: Record<string, unknown>, rawEventType: string, subscriptionId: string | undefined, effectiveTxType: PaymentTransactionType | null
) => {
  const allow =
    Boolean(subscriptionId || rawEventType.includes('subscription')) &&
    effectiveTxType !== null && effectiveTxType !== 'invoice.created' &&
    effectiveTxType !== 'payment.failed' && effectiveTxType !== 'subscription.past_due'
  if (!allow) return { currentPeriodStart: undefined, currentPeriodEnd: undefined }
  const curBp = asRec(obj.current_billing_period)
  const bp = asRec(obj.billing_period)
  const lines = Array.isArray(asRec(obj.lines).data) ? (asRec(obj.lines).data as unknown[]).map(asRec) : []
  const bestLine = lines.reduce<Record<string, unknown>>((best, cur) => (Number(asRec(cur.period).end ?? 0) > Number(asRec(best.period).end ?? 0) ? cur : best), lines[0] ?? {})
  const firstLinePeriod = asRec(bestLine.period)
  const firstSubItem = asRec((Array.isArray(asRec(obj.items).data) ? (asRec(obj.items).data as unknown[]) : [])[0])
  return {
    currentPeriodStart: toIsoIfEpochOrString(
      obj.current_period_start ?? firstSubItem.current_period_start ?? firstLinePeriod.start ?? obj.period_start ?? obj.previous_billing_date ?? curBp.starts_at ?? bp.starts_at
    ),
    currentPeriodEnd: toIsoIfEpochOrString(
      obj.current_period_end ?? firstSubItem.current_period_end ?? firstLinePeriod.end ?? obj.period_end ?? obj.next_billing_date ?? curBp.ends_at ?? bp.ends_at
    )
  }
}

const buildNormalizedEvent = (
  provider: PaymentProvider, raw: Record<string, unknown>, obj: Record<string, unknown>,
  rawEventType: string, txType: PaymentTransactionType | null
): NormalizedPaymentWebhook => {
  const meta = asStrRec(obj.custom_data ?? obj.metadata ?? raw.custom_data ?? raw.metadata)
  const eventId = String(raw.id ?? raw.event_id ?? raw._webhookId ?? obj.id ?? `evt_${Date.now()}`)
  const { paymentId, customerId, subscriptionId } = extractWebhookIds(obj, rawEventType, txType)
  const rawStatusStr = typeof obj.status === 'string' ? obj.status : undefined
  const rawMappedStatus = rawEventType.includes('subscription') ? mapSubStatus(rawStatusStr) : undefined
  const isIncompleteSub = rawMappedStatus === 'incomplete'
  const effectiveTxType = isIncompleteSub ? null : txType
  const subStatus: SubscriptionStatus | undefined = isIncompleteSub
    ? undefined
    : rawMappedStatus ??
      (rawEventType.includes('subscription') && rawStatusStr !== undefined
        ? undefined
        : effectiveTxType === 'subscription.active' || effectiveTxType === 'subscription.renewed'
          ? 'active'
          : effectiveTxType === 'subscription.cancelled'
            ? 'cancelled'
            : effectiveTxType === 'subscription.past_due'
              ? 'past_due'
              : undefined)
  const detailsTotals = asRec(asRec(obj.details).totals)
  const amount = parseNumericAmount(obj.amount_total ?? obj.amount_paid ?? obj.amount ?? obj.total_amount ?? detailsTotals.total)
  const rawCurrency = obj.currency ?? obj.currency_code
  const currency = typeof rawCurrency === 'string' ? rawCurrency.toLowerCase() : undefined
  const { currentPeriodStart, currentPeriodEnd } = extractWebhookPeriod(obj, rawEventType, subscriptionId, effectiveTxType)
  const schedChange = asRec(obj.scheduled_change)
  const cancelAtPeriodEnd =
    typeof obj.cancel_at_period_end === 'boolean' ? obj.cancel_at_period_end
      : typeof obj.cancel_at_next_billing_date === 'boolean' ? obj.cancel_at_next_billing_date
        : schedChange.action === 'cancel' ? true
          : provider === 'paddle' && rawEventType.startsWith('subscription.') && obj.scheduled_change === null ? false : undefined
  const isStripeCycleReset = provider === 'stripe' && rawEventType === 'invoice.paid' && obj.billing_reason === 'subscription_cycle'
  const rawQty = meta.quantity ? Number(meta.quantity) : undefined
  const quantity = rawQty && Number.isFinite(rawQty) && rawQty >= 1 ? Math.floor(rawQty) : undefined
  return {
    eventId, ...(paymentId ? { paymentId } : {}), rawEventType, txType: effectiveTxType,
    ...(meta.userId ? { userId: meta.userId } : {}), ...(customerId ? { customerId } : {}),
    ...(subscriptionId ? { subscriptionId } : {}), ...(subStatus ? { subscriptionStatus: subStatus } : {}),
    ...(meta.planId ? { planId: meta.planId } : {}), ...(meta.productId ? { productId: meta.productId } : {}),
    ...(quantity !== undefined ? { quantity } : {}), ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}), ...(currentPeriodStart ? { currentPeriodStart } : {}),
    ...(currentPeriodEnd ? { currentPeriodEnd } : {}), ...(cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd } : {}),
    resetPeriodUsage: effectiveTxType === 'subscription.renewed' || isStripeCycleReset
  }
}

export const normalizeStripeEvent = (raw: Record<string, unknown>): NormalizedPaymentWebhook => {
  const rawEventType = String(raw.type ?? '')
  const dataRec = asRec(raw.data)
  const obj = asRec(dataRec.object ?? raw.data ?? raw)
  let txType: PaymentTransactionType | null = STRIPE_EVENT_TX_MAP[rawEventType] ?? null
  if (
    rawEventType === 'checkout.session.completed' &&
    obj.payment_status &&
    obj.payment_status !== 'paid' &&
    obj.payment_status !== 'no_payment_required'
  ) {
    txType = null
  }
  if (rawEventType === 'invoice.payment_failed' && typeof obj.subscription !== 'string' && !extractStripeParentSubId(obj)) {
    txType = 'payment.failed'
  }
  return buildNormalizedEvent('stripe', raw, obj, rawEventType, txType)
}

const resolveDodoPlanId = (rawProductId: unknown): string | undefined => {
  if (typeof rawProductId !== 'string' || !rawProductId) return undefined
  const plans = getRegisteredPlans()
  if (rawProductId in plans) return rawProductId
  for (const [id, plan] of Object.entries(plans)) {
    const pid = plan.providers?.dodo?.productId
    if (pid === rawProductId || (pid && typeof pid === 'object' && (pid.prod === rawProductId || pid.dev === rawProductId))) return id
  }
  return undefined
}

export const normalizeDodoEvent = (raw: Record<string, unknown>): NormalizedPaymentWebhook => {
  const rawEventType = String(raw.type ?? raw.event_type ?? '')
  const obj = asRec(raw.data ?? raw)
  const ev = buildNormalizedEvent('dodo', raw, obj, rawEventType, DODO_EVENT_TX_MAP[rawEventType] ?? null)
  const planId = resolveDodoPlanId(obj.product_id)
  return planId ? { ...ev, planId } : ev
}

export const normalizePaddleEvent = (raw: Record<string, unknown>): NormalizedPaymentWebhook => {
  const rawEventType = String(raw.event_type ?? raw.type ?? '')
  const obj = asRec(raw.data ?? raw)
  let txType: PaymentTransactionType | null = PADDLE_EVENT_TX_MAP[rawEventType] ?? null
  if (
    rawEventType === 'transaction.completed' &&
    typeof obj.subscription_id === 'string' &&
    obj.origin === 'subscription_recurring'
  ) {
    txType = 'subscription.renewed'
  }
  return buildNormalizedEvent('paddle', raw, obj, rawEventType, txType)
}

export const normalizePaymentWebhook = (
  provider: PaymentProvider, rawBody: string, headers: Record<string, string | undefined>,
  secret: string, toleranceSeconds: number
): NormalizedPaymentWebhook => {
  if (provider === 'stripe') return normalizeStripeEvent(verifyStripeWebhookHmac(rawBody, headers, secret, toleranceSeconds))
  if (provider === 'dodo') return normalizeDodoEvent(verifyDodoWebhookHmac(rawBody, headers, secret, toleranceSeconds))
  return normalizePaddleEvent(verifyPaddleWebhookHmac(rawBody, headers, secret, toleranceSeconds))
}

const resolveWebhookUserId = async (
  db: ReturnType<Corge['db']['firestore']>, provider: PaymentProvider, ev: NormalizedPaymentWebhook
): Promise<string | undefined> => {
  if (ev.userId) return ev.userId
  if (!ev.customerId) return undefined
  const field = provider === 'stripe' ? 'stripeCustomerId' : provider === 'dodo' ? 'dodoCustomerId' : 'paddleCustomerId'
  const snap = await db.collection('payment_customer').where(field, '==', ev.customerId).where('deleted', '==', false).limit(1).get()
  return snap.docs[0]?.id
}

const buildCustomerWebhookDoc = (
  userId: string, provider: PaymentProvider, ev: NormalizedPaymentWebhook, custData: Record<string, unknown>,
  nextPlanId: string, bonusMetrics: Record<string, number>,
  grants: { aiTokens?: number; credits?: number } | undefined, now: Date
) => {
  const customerIdPatch = ev.customerId
    ? provider === 'stripe'
      ? { stripeCustomerId: ev.customerId }
      : provider === 'dodo'
        ? { dodoCustomerId: ev.customerId }
        : { paddleCustomerId: ev.customerId }
    : {}
  const isCancelled = ev.txType === 'subscription.cancelled'
  const hasOtherActiveSub =
    Boolean(custData.activeProvider) &&
    custData.activeProvider !== provider &&
    (custData.subscriptionStatus === 'active' || custData.subscriptionStatus === 'trialing' ||
      custData.subscriptionStatus === 'past_due' || custData.subscriptionStatus === 'on_hold')
  const isSubEvent = Boolean(ev.subscriptionId || ev.subscriptionStatus || ev.txType?.startsWith('subscription.'))
  const activeProvider = hasOtherActiveSub && !isSubEvent ? (custData.activeProvider as PaymentProvider) : provider
  return {
    id: userId, userId, activeProvider, ...customerIdPatch, planId: nextPlanId,
    ...(ev.subscriptionId ? { subscriptionId: ev.subscriptionId } : {}),
    ...(ev.subscriptionStatus ? { subscriptionStatus: ev.subscriptionStatus } : {}),
    ...(isCancelled
      ? { currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false }
      : {
          ...(ev.currentPeriodStart ? { currentPeriodStart: ev.currentPeriodStart } : {}),
          ...(ev.currentPeriodEnd ? { currentPeriodEnd: ev.currentPeriodEnd } : {}),
          ...(ev.cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd: ev.cancelAtPeriodEnd } : {})
        }),
    bonusAiTokens: Number(custData.bonusAiTokens ?? 0) + (grants?.aiTokens ?? 0),
    credits: Number(custData.credits ?? 0) + (grants?.credits ?? 0),
    bonusMetrics, deleted: false, createdAt: custData.createdAt ?? now, updatedAt: now
  }
}

const resolveWebhookPlanTransition = (
  custData: Record<string, unknown>,
  ev: NormalizedPaymentWebhook,
  defaultPlanId: string
): { isStaleSubEvent: boolean; nextPlanId: string } => {
  const existingSubId = typeof custData.subscriptionId === 'string' ? custData.subscriptionId : undefined
  const existingSubStatus = typeof custData.subscriptionStatus === 'string' ? custData.subscriptionStatus : undefined
  const isStaleSubEvent = Boolean(
    existingSubId &&
      ev.subscriptionId &&
      existingSubId !== ev.subscriptionId &&
      (existingSubStatus === 'active' || existingSubStatus === 'trialing' || existingSubStatus === 'none') &&
      (ev.txType === 'subscription.cancelled' ||
        ev.txType === 'subscription.past_due' ||
        ev.txType === 'subscription.tier_changed')
  )
  const existingPlanId = typeof custData.planId === 'string' && custData.planId ? custData.planId : defaultPlanId
  const statusAllowsUpgrade =
    ev.txType === 'checkout.completed' || ev.txType === 'invoice.paid'
      ? !ev.subscriptionStatus || ev.subscriptionStatus === 'active' || ev.subscriptionStatus === 'trialing'
      : ev.subscriptionStatus === 'active' || ev.subscriptionStatus === 'trialing'
  const nextPlanId =
    ev.txType === 'subscription.cancelled'
      ? defaultPlanId
      : ev.planId && PLAN_UPGRADE_TX_TYPES.has(ev.txType!) && statusAllowsUpgrade
        ? ev.planId
        : existingPlanId
  return { isStaleSubEvent, nextPlanId }
}

export const applyPaymentWebhookStateUpdate = async (
  corge: Corge, provider: PaymentProvider, ev: NormalizedPaymentWebhook
): Promise<{ handled: boolean; deduplicated?: boolean }> => {
  const db = corge.db.firestore()
  const userId = await resolveWebhookUserId(db, provider, ev)
  if (!userId || !ev.txType) return { handled: false }

  const txId = paymentTxDocId(provider, ev.eventId)
  const txRef = db.collection('payment_transaction').doc(txId)
  const custRef = db.collection('payment_customer').doc(userId)
  const prod = ev.productId ? getProductDefinition(ev.productId) : undefined
  const canGrant = GRANT_ELIGIBLE_TX_TYPES.has(ev.txType) && Boolean(prod?.grants)
  const grantRef = canGrant ? db.collection('_idempotency').doc(paymentIdemDocId('pay_grant', userId, ev.paymentId ?? ev.eventId)) : undefined
  const periodKey = ev.resetPeriodUsage ? currentPeriodKey(ev.currentPeriodStart) : undefined
  const usageId = periodKey ? paymentUsageDocId(userId, periodKey) : undefined
  const usageRef = usageId ? db.collection('payment_usage').doc(usageId) : undefined

  await corge.internals.resilience.acquireLimit('firestore')
  const { deduplicated } = await db.runTransaction(async (tx) => {
    const [txSnap, custSnap, grantSnap, usageSnap] = await Promise.all([
      tx.get(txRef), tx.get(custRef),
      grantRef ? tx.get(grantRef) : Promise.resolve(undefined),
      usageRef ? tx.get(usageRef) : Promise.resolve(undefined)
    ])
    if (txSnap.exists) return { deduplicated: true }

    const custData = custSnap.data() ?? {}
    const now = new Date()
    const applyGrants = Boolean(canGrant && !grantSnap?.exists)
    if (applyGrants && grantRef) {
      tx.set(grantRef, { key: grantRef.id, userId, productId: ev.productId, createdAt: now, expiresAt: new Date(now.getTime() + GRANT_IDEM_TTL_MS) })
    }
    const scaledGrants = applyGrants ? scaleProductGrants(prod?.grants, ev.quantity ?? 1) : undefined
    const bonusMetrics: Record<string, number> = { ...(custData.bonusMetrics ?? {}) }
    if (scaledGrants) {
      for (const [m, delta] of Object.entries(scaledGrants.metrics)) bonusMetrics[m] = (bonusMetrics[m] ?? 0) + delta
    }

    const { isStaleSubEvent, nextPlanId } = resolveWebhookPlanTransition(custData, ev, corge.config.payments.defaultPlanId)
    tx.set(txRef, {
      id: txId, userId, provider, externalId: ev.eventId, type: ev.txType,
      ...(ev.amount !== undefined ? { amount: ev.amount } : {}),
      ...(ev.currency ? { currency: ev.currency } : {}),
      ...(ev.productId || ev.planId ? { productOrPlanId: ev.productId ?? ev.planId } : {}),
      rawEventType: ev.rawEventType, processedAt: now.toISOString(), deleted: false, createdAt: now, updatedAt: now
    })
    if (isStaleSubEvent) return { deduplicated: false }

    tx.set(custRef, buildCustomerWebhookDoc(userId, provider, ev, custData, nextPlanId, bonusMetrics, scaledGrants, now), { merge: true })
    if (ev.resetPeriodUsage && usageRef && usageId && periodKey) {
      tx.set(usageRef, {
        id: usageId, userId, periodKey, planId: nextPlanId,
        aiTokensUsed: 0, aiInputTokens: 0, aiOutputTokens: 0,
        overageTokensReported: 0, overageCarryTokens: 0, metricsUsed: {},
        lastUpdatedAt: now.toISOString(), deleted: false, createdAt: usageSnap?.data()?.createdAt ?? now, updatedAt: now
      })
    }
    return { deduplicated: false }
  })

  return { handled: true, ...(deduplicated ? { deduplicated: true } : {}) }
}

export const verifyAndProcessPaymentWebhook = async (
  corge: Corge, providers: PaymentProviderClient, provider: PaymentProvider,
  rawBody: string, headers: Record<string, string | undefined>
): Promise<PaymentWebhookResult> => {
  const { webhookSecret } = providers.getCreds(provider)
  let normalized: NormalizedPaymentWebhook
  try {
    normalized = normalizePaymentWebhook(provider, rawBody, headers, webhookSecret, corge.config.payments.webhookToleranceSeconds)
  } catch (err) {
    return corge.errors.httpError(401, err instanceof Error ? err.message : `Invalid ${provider} webhook signature`, 'INVALID_WEBHOOK_SIGNATURE')
  }
  const { handled, deduplicated } = await applyPaymentWebhookStateUpdate(corge, provider, normalized)
  return { received: true, eventId: normalized.eventId, handled, ...(deduplicated ? { deduplicated: true } : {}) }
}
