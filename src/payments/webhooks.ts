import type { Corge } from '../index'
import { currentPeriodKey, paymentIdemDocId, paymentTxDocId, paymentUsageDocId, type PaymentProviderClient } from './providers'
import {
  getProductDefinition,
  type NormalizedPaymentWebhook,
  type PaymentProvider,
  type PaymentTransactionType,
  type PaymentWebhookResult
} from './schema'
import { scaleProductGrants } from './utils'
import {
  normalizeDodoEvent,
  normalizePaddleEvent,
  normalizePaymentWebhook,
  normalizeStripeEvent,
  verifyAndNormalizePaymentWebhook,
  verifyDodoWebhookHmac,
  verifyPaddleWebhookHmac,
  verifyStripeWebhookHmac
} from './webhook-normalizers'

export {
  normalizeDodoEvent,
  normalizePaddleEvent,
  normalizePaymentWebhook,
  normalizeStripeEvent,
  verifyDodoWebhookHmac,
  verifyPaddleWebhookHmac,
  verifyStripeWebhookHmac
}

const GRANT_IDEM_TTL_MS = 30 * 86_400_000
const GRANT_ELIGIBLE_TX_TYPES = new Set<PaymentTransactionType>(['payment.succeeded', 'checkout.completed', 'invoice.paid'])
const PLAN_UPGRADE_TX_TYPES = new Set<PaymentTransactionType>([
  'checkout.completed', 'subscription.active', 'subscription.renewed', 'subscription.tier_changed', 'invoice.paid'
])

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
): Record<string, unknown> => {
  const customerIdPatch = ev.customerId
    ? provider === 'stripe'
      ? { stripeCustomerId: ev.customerId }
      : provider === 'dodo'
        ? { dodoCustomerId: ev.customerId }
        : { paddleCustomerId: ev.customerId }
    : {}
  const isCancelled = ev.txType === 'subscription.cancelled'
  const isFullRefund = ev.txType === 'payment.refunded' && Boolean(ev.isFullRefund)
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
    credits: isFullRefund ? 0 : Number(custData.credits ?? 0) + (grants?.credits ?? 0),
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

const buildTxRecord = (
  txId: string,
  userId: string,
  provider: PaymentProvider,
  ev: NormalizedPaymentWebhook,
  now: Date
): Record<string, unknown> => ({
  id: txId, userId, provider, externalId: ev.eventId, type: ev.txType,
  ...(ev.amount !== undefined ? { amount: ev.amount } : {}),
  ...(ev.currency ? { currency: ev.currency } : {}),
  ...(ev.productId || ev.planId ? { productOrPlanId: ev.productId ?? ev.planId } : {}),
  rawEventType: ev.rawEventType, processedAt: now.toISOString(), deleted: false, createdAt: now, updatedAt: now
})

const buildUsageResetDoc = (
  usageId: string,
  userId: string,
  periodKey: string,
  nextPlanId: string,
  createdAt: unknown,
  now: Date
): Record<string, unknown> => ({
  id: usageId, userId, periodKey, planId: nextPlanId,
  aiTokensUsed: 0, aiInputTokens: 0, aiOutputTokens: 0,
  overageTokensReported: 0, overageCarryTokens: 0, metricsUsed: {},
  lastUpdatedAt: now.toISOString(), deleted: false, createdAt: createdAt ?? now, updatedAt: now
})

export interface WebhookApplyOutcome {
  handled: boolean
  deduplicated?: boolean
  stale?: boolean
  userId?: string
  previous?: Record<string, unknown>
  current?: Record<string, unknown>
}

export const applyPaymentWebhookStateUpdate = async (
  corge: Corge, provider: PaymentProvider, ev: NormalizedPaymentWebhook
): Promise<WebhookApplyOutcome> => {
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
  const outcome = await db.runTransaction(async (tx) => {
    const [txSnap, custSnap, grantSnap, usageSnap] = await Promise.all([
      tx.get(txRef), tx.get(custRef),
      grantRef ? tx.get(grantRef) : Promise.resolve(undefined),
      usageRef ? tx.get(usageRef) : Promise.resolve(undefined)
    ])
    if (txSnap.exists) return { deduplicated: true, stale: false, previous: {} as Record<string, unknown>, current: {} as Record<string, unknown> }

    const custData = (custSnap.data() ?? {}) as Record<string, unknown>
    const now = new Date()
    const applyGrants = Boolean(canGrant && !grantSnap?.exists)
    if (applyGrants && grantRef) {
      tx.set(grantRef, { key: grantRef.id, userId, productId: ev.productId, createdAt: now, expiresAt: new Date(now.getTime() + GRANT_IDEM_TTL_MS) })
    }
    const scaledGrants = applyGrants ? scaleProductGrants(prod?.grants, ev.quantity ?? 1) : undefined
    const bonusMetrics: Record<string, number> = { ...((custData.bonusMetrics as Record<string, number> | undefined) ?? {}) }
    if (scaledGrants) {
      for (const [m, delta] of Object.entries(scaledGrants.metrics)) bonusMetrics[m] = (bonusMetrics[m] ?? 0) + delta
    }

    const { isStaleSubEvent, nextPlanId } = resolveWebhookPlanTransition(custData, ev, corge.config.payments.defaultPlanId)
    tx.set(txRef, buildTxRecord(txId, userId, provider, ev, now))
    if (isStaleSubEvent) return { deduplicated: false, stale: true, previous: custData, current: custData }

    const nextDoc = buildCustomerWebhookDoc(userId, provider, ev, custData, nextPlanId, bonusMetrics, scaledGrants, now)
    tx.set(custRef, nextDoc, { merge: true })
    if (ev.resetPeriodUsage && usageRef && usageId && periodKey) {
      tx.set(usageRef, buildUsageResetDoc(usageId, userId, periodKey, nextPlanId, usageSnap?.data()?.createdAt, now))
    }
    return { deduplicated: false, stale: false, previous: custData, current: { ...custData, ...nextDoc } }
  })

  return {
    handled: true,
    userId,
    ...(outcome.deduplicated ? { deduplicated: true } : outcome.stale ? { stale: true } : { previous: outcome.previous, current: outcome.current })
  }
}

export const verifyAndProcessPaymentWebhook = async (
  corge: Corge, providers: PaymentProviderClient, provider: PaymentProvider,
  rawBody: string, headers: Record<string, string | undefined>
): Promise<PaymentWebhookResult> => {
  const { webhookSecret } = providers.getCreds(provider)
  let verified: { normalized: NormalizedPaymentWebhook; raw: Record<string, unknown> }
  try {
    verified = verifyAndNormalizePaymentWebhook(provider, rawBody, headers, webhookSecret, corge.config.payments.webhookToleranceSeconds)
  } catch (err) {
    return corge.errors.httpError(401, err instanceof Error ? err.message : `Invalid ${provider} webhook signature`, 'INVALID_WEBHOOK_SIGNATURE')
  }
  const { normalized, raw } = verified
  const outcome = await applyPaymentWebhookStateUpdate(corge, provider, normalized)
  const hook = corge.config.payments.onWebhookEvent
  if (outcome.handled && !outcome.deduplicated && !outcome.stale && outcome.userId && hook) {
    try {
      await hook({
        provider,
        event: normalized,
        previous: outcome.previous ?? {},
        current: outcome.current ?? {},
        raw,
        userId: outcome.userId,
        corge
      })
    } catch (err) {
      console.error(`[payments:webhook] onWebhookEvent hook failed for ${provider}/${normalized.eventId}:`, err instanceof Error ? err.message : err)
    }
  }
  return {
    received: true,
    eventId: normalized.eventId,
    handled: outcome.handled,
    txType: normalized.txType,
    ...(outcome.userId ? { userId: outcome.userId } : {}),
    ...(outcome.deduplicated ? { deduplicated: true } : {})
  }
}
