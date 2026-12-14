import type { DocumentReference, Transaction } from 'firebase-admin/firestore'
import { CORGE_CONFIG, type EnvScopedString } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { assertAllowedRedirectUrl, resolveEnvScopedKey } from '../utils'
import { getPlanDefinition, getProductDefinition, type CustomLineItem, type PlanDefinition, type ResolvedPurchaseItem } from './schema'

export type { ResolvedPurchaseItem }

const RESERVED_META = new Set(['userId', 'planId', 'productId', 'kind', 'quantity'])
const GRANT_IDEM_TTL_MS = 30 * 86_400_000

const monthlyEquivalentRate = (plan: PlanDefinition): number =>
  plan.interval === 'free' || plan.amount <= 0 ? 0 : plan.interval === 'year' ? plan.amount / 12 : plan.amount

export const isPlanUpgrade = (
  nextPlan: PlanDefinition,
  currentPlan: PlanDefinition | undefined,
  defaultCurrency: string
): boolean => {
  if (monthlyEquivalentRate(nextPlan) === 0) return false
  if (!currentPlan) return true
  const nextCur = (nextPlan.currency ?? defaultCurrency).toLowerCase()
  const curCur = (currentPlan.currency ?? defaultCurrency).toLowerCase()
  if (nextCur !== curCur) return true
  return monthlyEquivalentRate(nextPlan) > monthlyEquivalentRate(currentPlan)
}

export const appendQueryParam = (url: string, key: string, value: string): string =>
  `${url}${url.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`

export const currentPeriodKey = (periodStartIso?: string | null): string =>
  periodStartIso && /^\d{4}-\d{2}/.test(periodStartIso)
    ? periodStartIso.slice(0, 7)
    : new Date().toISOString().slice(0, 7)

export const resolveActivePeriodKey = (
  cust: { subscriptionStatus?: unknown; currentPeriodStart?: unknown; currentPeriodEnd?: unknown } | undefined
): string => {
  const status = typeof cust?.subscriptionStatus === 'string' ? cust.subscriptionStatus : 'none'
  const isActive = status === 'active' || status === 'trialing'
  const endIso = typeof cust?.currentPeriodEnd === 'string' ? cust.currentPeriodEnd : undefined
  const endMs = endIso ? Date.parse(endIso) : Number.NaN
  const expired = Number.isFinite(endMs) && endMs <= Date.now()
  if (isActive && !expired && typeof cust?.currentPeriodStart === 'string') {
    return currentPeriodKey(cust.currentPeriodStart)
  }
  return currentPeriodKey(undefined)
}

export const scaleProductGrants = (
  grants: { aiTokens?: number; credits?: number; metrics?: Record<string, number> } | undefined,
  quantity = 1
): { aiTokens: number; credits: number; metrics: Record<string, number> } => {
  const mult = Math.max(1, Math.floor(Number.isFinite(quantity) ? quantity : 1))
  const metrics: Record<string, number> = {}
  for (const [m, delta] of Object.entries(grants?.metrics ?? {})) {
    metrics[m] = delta * mult
  }
  return {
    aiTokens: (grants?.aiTokens ?? 0) * mult,
    credits: (grants?.credits ?? 0) * mult,
    metrics
  }
}

export const applyProductGrantsTx = (opts: {
  tx: Transaction
  custRef: DocumentReference
  custData: Record<string, unknown>
  grantRef?: DocumentReference
  userId: EntryId
  productId: string
  grants: { aiTokens?: number; credits?: number; metrics?: Record<string, number> }
  quantity: number
  defaultPlanId: string
  now: Date
}): void => {
  const scaled = scaleProductGrants(opts.grants, opts.quantity)
  const bonusMetrics: Record<string, number> = {
    ...((opts.custData.bonusMetrics as Record<string, number> | undefined) ?? {})
  }
  for (const [m, delta] of Object.entries(scaled.metrics)) {
    bonusMetrics[m] = (bonusMetrics[m] ?? 0) + delta
  }
  if (opts.grantRef) {
    opts.tx.set(opts.grantRef, {
      key: opts.grantRef.id,
      userId: opts.userId,
      productId: opts.productId,
      quantity: opts.quantity,
      createdAt: opts.now,
      expiresAt: new Date(opts.now.getTime() + GRANT_IDEM_TTL_MS)
    })
  }
  opts.tx.set(
    opts.custRef,
    {
      id: opts.userId,
      userId: opts.userId,
      planId: opts.custData.planId ?? opts.defaultPlanId,
      subscriptionStatus: opts.custData.subscriptionStatus ?? 'none',
      cancelAtPeriodEnd: Boolean(opts.custData.cancelAtPeriodEnd),
      bonusAiTokens: Number(opts.custData.bonusAiTokens ?? 0) + scaled.aiTokens,
      credits: Number(opts.custData.credits ?? 0) + scaled.credits,
      bonusMetrics,
      deleted: false,
      createdAt: opts.custData.createdAt ?? opts.now,
      updatedAt: opts.now
    },
    { merge: true }
  )
}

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
  const fallback = resolveEnvScopedKey(configuredFallback, Boolean(corge.env.isDev)) ?? hardFallback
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
    const stripePriceId = resolveEnvScopedKey(prod.providers?.stripe?.priceId, isDev)
    const dodoProductId = resolveEnvScopedKey(prod.providers?.dodo?.productId, isDev)
    const paddlePriceId = resolveEnvScopedKey(prod.providers?.paddle?.priceId, isDev)
    const paddleProductId = resolveEnvScopedKey(prod.providers?.paddle?.productId, isDev)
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
      metadata: { ...safeUserMeta, ...prod.metadata, userId, productId: prod.id, kind: 'product', ...(quantity > 1 ? { quantity: String(quantity) } : {}) }
    }
  }

  if (input.plan) {
    const plan = getPlanDefinition(input.plan)
    if (!plan) return { error: `Unknown plan alias: ${input.plan}` }
    const stripePriceId = resolveEnvScopedKey(plan.providers?.stripe?.priceId, isDev)
    const dodoProductId = resolveEnvScopedKey(plan.providers?.dodo?.productId, isDev)
    const paddlePriceId = resolveEnvScopedKey(plan.providers?.paddle?.priceId, isDev)
    const paddleProductId = resolveEnvScopedKey(plan.providers?.paddle?.productId, isDev)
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
      metadata: { ...safeUserMeta, ...plan.metadata, userId, planId: plan.id, kind: 'plan', ...(quantity > 1 ? { quantity: String(quantity) } : {}) }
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
    metadata: { ...safeUserMeta, userId, kind: 'custom', ...(quantity > 1 ? { quantity: String(quantity) } : {}) }
  }
}
