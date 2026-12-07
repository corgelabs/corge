import { CORGE_CONFIG, type EnvScopedString } from '../config'
import type { Corge } from '../index'
import { assertAllowedRedirectUrl } from '../utils'
import { resolveEnvScopedValue } from './providers'
import { getPlanDefinition, getProductDefinition, type CustomLineItem, type ResolvedPurchaseItem } from './schema'

export {
  buildDodoCartOrCustom,
  buildPaddleItem,
  buildStripeLineItem,
  currentPeriodKey,
  defaultFallbackPlan,
  encodeStripeForm,
  idempotencyPaymentKey,
  isPaymentFailoverEligible,
  paymentTxDocId,
  paymentUsageDocId,
  requestDodoApi,
  requestPaddleApi,
  requestStripeApi,
  resolveEffectivePlan,
  resolveEnvScopedValue
} from './providers'

export { computeUsageDelta } from './usage'

export {
  normalizeDodoEvent,
  normalizePaddleEvent,
  normalizePaymentWebhook,
  normalizeStripeEvent,
  verifyDodoWebhookHmac,
  verifyPaddleWebhookHmac,
  verifyStripeWebhookHmac
} from './webhooks'

export type { ResolvedPurchaseItem }

const RESERVED_META = new Set(['userId', 'planId', 'productId', 'kind'])

const sanitizeUserMetadata = (meta?: Record<string, string>): Record<string, string> => {
  if (!meta) return {}
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(meta)) {
    if (!RESERVED_META.has(k)) clean[k] = v
  }
  return clean
}

export const resolveAllowedPaymentUrl = (
  corge: Corge,
  requested: string | undefined,
  configuredFallback: EnvScopedString,
  hardFallback: string
): string => {
  const fallback = resolveEnvScopedValue(configuredFallback, Boolean(corge.env.isDev)) ?? hardFallback
  try {
    return assertAllowedRedirectUrl(requested, fallback, CORGE_CONFIG.auth.allowedOrigins)
  } catch (err) {
    return corge.errors.httpError(400, err instanceof Error ? err.message : 'Invalid redirect URL', 'VALIDATION_ERROR')
  }
}

export const resolvePurchaseItem = (
  input: {
    product?: string
    plan?: string
    custom?: CustomLineItem
    quantity?: number
    metadata?: Record<string, string>
  },
  userId: string,
  isDev: boolean,
  defaultCurrency: string
): ResolvedPurchaseItem | { error: string } => {
  const quantity = input.quantity ?? input.custom?.quantity ?? 1
  const safeUserMeta = sanitizeUserMetadata(input.metadata)

  if (input.product) {
    const prod = getProductDefinition(input.product)
    if (!prod) return { error: `Unknown product alias: ${input.product}` }
    const stripePriceId = resolveEnvScopedValue(prod.providers?.stripe?.priceId, isDev)
    const dodoProductId = resolveEnvScopedValue(prod.providers?.dodo?.productId, isDev)
    const paddlePriceId = resolveEnvScopedValue(prod.providers?.paddle?.priceId, isDev)
    const paddleProductId = resolveEnvScopedValue(prod.providers?.paddle?.productId, isDev)
    return {
      kind: 'product',
      id: prod.id,
      name: prod.name,
      ...(prod.description ? { description: prod.description } : {}),
      amount: prod.amount,
      currency: (prod.currency ?? defaultCurrency).toLowerCase(),
      quantity,
      ...(stripePriceId ? { stripePriceId } : {}),
      ...(dodoProductId ? { dodoProductId } : {}),
      ...(paddlePriceId ? { paddlePriceId } : {}),
      ...(paddleProductId ? { paddleProductId } : {}),
      metadata: { ...prod.metadata, ...safeUserMeta, userId, productId: prod.id, kind: 'product' }
    }
  }

  if (input.plan) {
    const plan = getPlanDefinition(input.plan)
    if (!plan) return { error: `Unknown plan alias: ${input.plan}` }
    const stripePriceId = resolveEnvScopedValue(plan.providers?.stripe?.priceId, isDev)
    const dodoProductId = resolveEnvScopedValue(plan.providers?.dodo?.productId, isDev)
    const paddlePriceId = resolveEnvScopedValue(plan.providers?.paddle?.priceId, isDev)
    const paddleProductId = resolveEnvScopedValue(plan.providers?.paddle?.productId, isDev)
    return {
      kind: 'plan',
      id: plan.id,
      name: plan.name,
      ...(plan.description ? { description: plan.description } : {}),
      amount: plan.amount,
      currency: (plan.currency ?? defaultCurrency).toLowerCase(),
      quantity,
      interval: plan.interval,
      ...(stripePriceId ? { stripePriceId } : {}),
      ...(dodoProductId ? { dodoProductId } : {}),
      ...(paddlePriceId ? { paddlePriceId } : {}),
      ...(paddleProductId ? { paddleProductId } : {}),
      metadata: { ...plan.metadata, ...safeUserMeta, userId, planId: plan.id, kind: 'plan' }
    }
  }

  const c = input.custom!
  return {
    kind: 'custom',
    name: c.name,
    ...(c.description ? { description: c.description } : {}),
    amount: c.amount,
    currency: (c.currency ?? defaultCurrency).toLowerCase(),
    quantity,
    metadata: { ...safeUserMeta, userId, kind: 'custom' }
  }
}
