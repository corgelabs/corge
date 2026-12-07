import { createHmac } from 'node:crypto'
import type { Corge } from '../index'
import { constantTimeEqual, readRequestHeader, verifyStandardWebhookHmac } from '../utils'
import { currentPeriodKey, paymentTxDocId, paymentUsageDocId, type PaymentProviderClient } from './providers'
import {
  getProductDefinition,
  type NormalizedPaymentWebhook,
  type PaymentProvider,
  type PaymentTransactionType,
  type PaymentWebhookResult,
  type SubscriptionStatus
} from './schema'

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

const GRANT_ELIGIBLE_TX_TYPES = new Set<PaymentTransactionType>(['payment.succeeded', 'checkout.completed', 'invoice.paid'])
const PLAN_UPGRADE_TX_TYPES = new Set<PaymentTransactionType>([
  'checkout.completed', 'subscription.active', 'subscription.renewed', 'subscription.tier_changed', 'invoice.paid'
])

export const verifyStripeWebhookHmac = (
  rawBody: string, headers: Record<string, string | undefined>, secret: string, toleranceSeconds: number
): Record<string, any> => {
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
  return JSON.parse(rawBody) as Record<string, any>
}

export const verifyDodoWebhookHmac = (
  rawBody: string, headers: Record<string, string | undefined>, secret: string, toleranceSeconds: number
): Record<string, any> => {
  const msgId = (readRequestHeader(headers, 'webhook-id') ?? readRequestHeader(headers, 'svix-id'))?.trim()
  const timestamp = (readRequestHeader(headers, 'webhook-timestamp') ?? readRequestHeader(headers, 'svix-timestamp'))?.trim()
  const signatureHeader = (readRequestHeader(headers, 'webhook-signature') ?? readRequestHeader(headers, 'svix-signature'))?.trim()
  verifyStandardWebhookHmac({ rawBody, msgId, timestamp, signatureHeader, secret, toleranceSeconds, providerLabel: 'Dodo' })
  return { ...(JSON.parse(rawBody) as Record<string, any>), _webhookId: msgId }
}

export const verifyPaddleWebhookHmac = (
  rawBody: string, headers: Record<string, string | undefined>, secret: string, toleranceSeconds: number
): Record<string, any> => {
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
  return JSON.parse(rawBody) as Record<string, any>
}

const mapSubStatus = (rawStatus?: string): SubscriptionStatus | undefined => {
  if (!rawStatus) return undefined
  const s = rawStatus.toLowerCase()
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

const extractWebhookIds = (obj: Record<string, any>, rawEventType: string, txType: PaymentTransactionType | null) => ({
  paymentId:
    typeof obj.payment_intent === 'string'
      ? obj.payment_intent
      : typeof obj.payment_id === 'string'
        ? obj.payment_id
        : (txType === 'payment.succeeded' || txType === 'subscription.renewed') && typeof obj.id === 'string'
          ? obj.id
          : undefined,
  customerId:
    typeof obj.customer === 'string'
      ? obj.customer
      : typeof obj.customer?.customer_id === 'string'
        ? obj.customer.customer_id
        : typeof obj.customer_id === 'string'
          ? obj.customer_id
          : undefined,
  subscriptionId:
    typeof obj.subscription === 'string'
      ? obj.subscription
      : typeof obj.subscription_id === 'string'
        ? obj.subscription_id
        : rawEventType.includes('subscription') && typeof obj.id === 'string'
          ? obj.id
          : undefined
})

const buildNormalizedEvent = (
  provider: PaymentProvider, raw: Record<string, any>, obj: Record<string, any>,
  rawEventType: string, txType: PaymentTransactionType | null
): NormalizedPaymentWebhook => {
  const meta = (obj.custom_data ?? obj.metadata ?? raw.custom_data ?? raw.metadata ?? {}) as Record<string, string | undefined>
  const eventId = String(raw.id ?? raw.event_id ?? raw._webhookId ?? obj.id ?? `evt_${Date.now()}`)
  const { paymentId, customerId, subscriptionId } = extractWebhookIds(obj, rawEventType, txType)
  const subStatus =
    (rawEventType.includes('subscription') ? mapSubStatus(obj.status) : undefined) ??
    (txType === 'subscription.active' || txType === 'subscription.renewed'
      ? 'active'
      : txType === 'subscription.cancelled'
        ? 'cancelled'
        : txType === 'subscription.past_due'
          ? 'past_due'
          : undefined)
  const amount = parseNumericAmount(obj.amount_total ?? obj.amount_paid ?? obj.amount ?? obj.total_amount ?? obj.details?.totals?.total)
  const rawCurrency = obj.currency ?? obj.currency_code
  const currency = typeof rawCurrency === 'string' ? rawCurrency.toLowerCase() : undefined
  const currentPeriodStart = toIsoIfEpochOrString(
    obj.current_period_start ?? obj.previous_billing_date ?? obj.current_billing_period?.starts_at ?? obj.billing_period?.starts_at
  )
  const currentPeriodEnd = toIsoIfEpochOrString(
    obj.current_period_end ?? obj.next_billing_date ?? obj.current_billing_period?.ends_at ?? obj.billing_period?.ends_at
  )
  const cancelAtPeriodEnd =
    typeof obj.cancel_at_period_end === 'boolean'
      ? obj.cancel_at_period_end
      : typeof obj.cancel_at_next_billing_date === 'boolean'
        ? obj.cancel_at_next_billing_date
        : obj.scheduled_change?.action === 'cancel'
          ? true
          : provider === 'paddle' && rawEventType.startsWith('subscription.') && obj.scheduled_change === null
            ? false
            : undefined

  return {
    eventId,
    ...(paymentId ? { paymentId } : {}),
    rawEventType,
    txType,
    ...(meta.userId ? { userId: meta.userId } : {}),
    ...(customerId ? { customerId } : {}),
    ...(subscriptionId ? { subscriptionId } : {}),
    ...(subStatus ? { subscriptionStatus: subStatus } : {}),
    ...(meta.planId ? { planId: meta.planId } : {}),
    ...(meta.productId ? { productId: meta.productId } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
    ...(currentPeriodStart ? { currentPeriodStart } : {}),
    ...(currentPeriodEnd ? { currentPeriodEnd } : {}),
    ...(cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd } : {}),
    resetPeriodUsage: txType === 'subscription.renewed' || rawEventType === 'invoice.paid'
  }
}

export const normalizeStripeEvent = (raw: Record<string, any>): NormalizedPaymentWebhook => {
  const rawEventType = String(raw.type ?? '')
  return buildNormalizedEvent('stripe', raw, (raw.data?.object ?? raw.data ?? raw) as Record<string, any>, rawEventType, STRIPE_EVENT_TX_MAP[rawEventType] ?? null)
}

export const normalizeDodoEvent = (raw: Record<string, any>): NormalizedPaymentWebhook => {
  const rawEventType = String(raw.type ?? raw.event_type ?? '')
  return buildNormalizedEvent('dodo', raw, (raw.data ?? raw) as Record<string, any>, rawEventType, DODO_EVENT_TX_MAP[rawEventType] ?? null)
}

export const normalizePaddleEvent = (raw: Record<string, any>): NormalizedPaymentWebhook => {
  const rawEventType = String(raw.event_type ?? raw.type ?? '')
  const obj = (raw.data ?? raw) as Record<string, any>
  let txType: PaymentTransactionType | null = PADDLE_EVENT_TX_MAP[rawEventType] ?? null
  if (
    (rawEventType === 'transaction.completed' || rawEventType === 'transaction.paid') &&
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
  userId: string, provider: PaymentProvider, ev: NormalizedPaymentWebhook, custData: Record<string, any>,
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
  return {
    id: userId, userId, activeProvider: provider, ...customerIdPatch, planId: nextPlanId,
    ...(ev.subscriptionId ? { subscriptionId: ev.subscriptionId } : {}),
    ...(ev.subscriptionStatus ? { subscriptionStatus: ev.subscriptionStatus } : {}),
    ...(ev.currentPeriodStart ? { currentPeriodStart: ev.currentPeriodStart } : {}),
    ...(ev.currentPeriodEnd ? { currentPeriodEnd: ev.currentPeriodEnd } : {}),
    ...(ev.cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd: ev.cancelAtPeriodEnd } : {}),
    bonusAiTokens: Number(custData.bonusAiTokens ?? 0) + (grants?.aiTokens ?? 0),
    credits: Number(custData.credits ?? 0) + (grants?.credits ?? 0),
    bonusMetrics, deleted: false, createdAt: custData.createdAt ?? now, updatedAt: now
  }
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
  const grantKey = canGrant ? (ev.paymentId ?? ev.eventId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96) : undefined
  const grantRef = grantKey ? db.collection('_idempotency').doc(`pay_grant_${userId}_${grantKey}`) : undefined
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
      tx.set(grantRef, { key: grantRef.id, userId, productId: ev.productId, createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000) })
    }
    const bonusMetrics: Record<string, number> = { ...(custData.bonusMetrics ?? {}) }
    if (applyGrants) {
      for (const [m, delta] of Object.entries(prod?.grants?.metrics ?? {})) bonusMetrics[m] = (bonusMetrics[m] ?? 0) + delta
    }

    const defaultPlanId = corge.config.payments.defaultPlanId
    const existingPlanId = typeof custData.planId === 'string' && custData.planId ? custData.planId : defaultPlanId
    const statusAllowsUpgrade = !ev.subscriptionStatus || ev.subscriptionStatus === 'active' || ev.subscriptionStatus === 'trialing'
    const nextPlanId =
      ev.txType === 'subscription.cancelled'
        ? defaultPlanId
        : ev.planId && PLAN_UPGRADE_TX_TYPES.has(ev.txType!) && statusAllowsUpgrade
          ? ev.planId
          : existingPlanId

    tx.set(txRef, {
      id: txId, userId, provider, externalId: ev.eventId, type: ev.txType,
      ...(ev.amount !== undefined ? { amount: ev.amount } : {}),
      ...(ev.currency ? { currency: ev.currency } : {}),
      ...(ev.productId || ev.planId ? { productOrPlanId: ev.productId ?? ev.planId } : {}),
      rawEventType: ev.rawEventType, processedAt: now.toISOString(), deleted: false, createdAt: now, updatedAt: now
    })
    tx.set(custRef, buildCustomerWebhookDoc(userId, provider, ev, custData, nextPlanId, bonusMetrics, applyGrants ? prod?.grants : undefined, now), { merge: true })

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
