import { createHmac } from 'node:crypto'
import { constantTimeEqual, readRequestHeader, verifyStandardWebhookHmac } from '../utils'
import {
  getRegisteredPlans,
  type NormalizedPaymentWebhook,
  type PaymentProvider,
  type PaymentTransactionType,
  type SubscriptionStatus
} from './schema'

const STRIPE_EVENT_TX_MAP: Record<string, PaymentTransactionType> = {
  'checkout.session.completed': 'checkout.completed',
  'payment_intent.succeeded': 'payment.succeeded',
  'payment_intent.payment_failed': 'payment.failed',
  'charge.refunded': 'payment.refunded',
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
  'adjustment.created': 'payment.refunded',
  'subscription.created': 'subscription.active',
  'subscription.activated': 'subscription.active',
  'subscription.updated': 'subscription.tier_changed',
  'subscription.past_due': 'subscription.past_due',
  'subscription.paused': 'subscription.past_due',
  'subscription.canceled': 'subscription.cancelled'
}

export const asRec = (val: unknown): Record<string, unknown> =>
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

const resolveCancelAtPeriodEnd = (
  provider: PaymentProvider, rawEventType: string, obj: Record<string, unknown>
): boolean | undefined => {
  if (typeof obj.cancel_at_period_end === 'boolean') return obj.cancel_at_period_end
  if (typeof obj.cancel_at_next_billing_date === 'boolean') return obj.cancel_at_next_billing_date
  const schedChange = asRec(obj.scheduled_change)
  if (schedChange.action === 'cancel') return true
  if (provider === 'paddle' && rawEventType.startsWith('subscription.') && obj.scheduled_change === null) return false
  return undefined
}

const buildNormalizedEvent = (
  provider: PaymentProvider, raw: Record<string, unknown>, obj: Record<string, unknown>,
  rawEventType: string, txType: PaymentTransactionType | null, isFullRefund?: boolean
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
  const cancelAtPeriodEnd = resolveCancelAtPeriodEnd(provider, rawEventType, obj)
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
    ...(isFullRefund !== undefined ? { isFullRefund } : {}),
    resetPeriodUsage: effectiveTxType === 'subscription.renewed' || isStripeCycleReset
  }
}

export const normalizeStripeEvent = (raw: Record<string, unknown>): NormalizedPaymentWebhook => {
  const rawEventType = String(raw.type ?? '')
  const obj = asRec(asRec(raw.data).object ?? raw.data ?? raw)
  let txType: PaymentTransactionType | null = STRIPE_EVENT_TX_MAP[rawEventType] ?? null
  let isFullRefund: boolean | undefined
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
  if (rawEventType === 'charge.refunded') {
    const amount = parseNumericAmount(obj.amount) ?? 0
    const refunded = parseNumericAmount(obj.amount_refunded) ?? 0
    if (refunded <= 0) {
      txType = null
    } else {
      isFullRefund = Boolean(obj.refunded === true || (amount > 0 && refunded >= amount))
    }
  }
  return buildNormalizedEvent('stripe', raw, obj, rawEventType, txType, isFullRefund)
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
  let isFullRefund: boolean | undefined
  if (
    rawEventType === 'transaction.completed' &&
    typeof obj.subscription_id === 'string' &&
    obj.origin === 'subscription_recurring'
  ) {
    txType = 'subscription.renewed'
  }
  if (rawEventType === 'adjustment.created') {
    const action = typeof obj.action === 'string' ? obj.action.toLowerCase() : ''
    const status = typeof obj.status === 'string' ? obj.status.toLowerCase() : ''
    if (action !== 'refund' || (status && status !== 'approved')) {
      txType = null
    } else {
      isFullRefund = obj.type === 'full'
    }
  }
  return buildNormalizedEvent('paddle', raw, obj, rawEventType, txType, isFullRefund)
}

export const verifyAndNormalizePaymentWebhook = (
  provider: PaymentProvider, rawBody: string, headers: Record<string, string | undefined>,
  secret: string, toleranceSeconds: number
): { normalized: NormalizedPaymentWebhook; raw: Record<string, unknown> } => {
  if (provider === 'stripe') {
    const raw = verifyStripeWebhookHmac(rawBody, headers, secret, toleranceSeconds)
    return { normalized: normalizeStripeEvent(raw), raw }
  }
  if (provider === 'dodo') {
    const raw = verifyDodoWebhookHmac(rawBody, headers, secret, toleranceSeconds)
    return { normalized: normalizeDodoEvent(raw), raw }
  }
  const raw = verifyPaddleWebhookHmac(rawBody, headers, secret, toleranceSeconds)
  return { normalized: normalizePaddleEvent(raw), raw }
}

export const normalizePaymentWebhook = (
  provider: PaymentProvider, rawBody: string, headers: Record<string, string | undefined>,
  secret: string, toleranceSeconds: number
): NormalizedPaymentWebhook => verifyAndNormalizePaymentWebhook(provider, rawBody, headers, secret, toleranceSeconds).normalized
