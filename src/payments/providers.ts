import { createHash } from 'node:crypto'
import type { Corge } from '../index'
import { isTransientProviderError, resolveEnvScopedKey, runProviderFailover } from '../utils'
import {
  getPlanDefinition,
  type PaymentProvider,
  type PlanDefinition,
  type PlanQuotaSpec,
  type ResolvedPurchaseItem
} from './schema'
import { appendQueryParam, currentPeriodKey } from './utils'

export { currentPeriodKey }

export const paymentUsageDocId = (userId: string, periodKey: string): string => `${userId}_${periodKey}`

export const paymentTxDocId = (provider: PaymentProvider, externalId: string): string =>
  `tx_${createHash('sha256').update(`${provider}:${externalId}`).digest('hex').slice(0, 40)}`

export const paymentIdemDocId = (prefix: 'pay_usage' | 'pay_grant', userId: string, rawKey: string): string =>
  `${prefix}_${createHash('sha256').update(`${userId}\0${rawKey}`).digest('hex').slice(0, 40)}`

export const idempotencyPaymentKey = (prefix: string, rawKey?: string, userId = ''): string | undefined =>
  rawKey ? `${prefix}_${createHash('sha256').update(`${userId}\0${rawKey.trim()}`).digest('hex').slice(0, 32)}` : undefined

export const defaultFallbackPlan = (
  defaultPlanId: string,
  defaultCurrency: string
): PlanDefinition & { id: string; quota: PlanQuotaSpec } => ({
  id: defaultPlanId,
  name: defaultPlanId === 'free' ? 'Free Plan' : defaultPlanId,
  interval: 'free',
  amount: 0,
  currency: defaultCurrency.toLowerCase() as Lowercase<string>,
  quota: { overage: { enabled: false } }
})

export const resolveEffectivePlan = (
  cust: { planId?: unknown; subscriptionStatus?: unknown } | undefined,
  defaultPlanId: string,
  defaultCurrency: string
): { planId: string; plan: PlanDefinition & { id: string; quota: PlanQuotaSpec } } => {
  const rawPlanId = typeof cust?.planId === 'string' && cust.planId ? cust.planId : defaultPlanId
  const candidate = getPlanDefinition(rawPlanId) ?? defaultFallbackPlan(rawPlanId, defaultCurrency)
  const isPaid = candidate.interval !== 'free' && candidate.amount > 0
  const status = typeof cust?.subscriptionStatus === 'string' ? cust.subscriptionStatus : 'none'
  if (isPaid && status !== 'active' && status !== 'trialing') {
    const fallback = getPlanDefinition(defaultPlanId) ?? defaultFallbackPlan(defaultPlanId, defaultCurrency)
    return { planId: defaultPlanId, plan: fallback }
  }
  return { planId: rawPlanId, plan: candidate }
}

const isAmbiguousNetworkTimeout = (err: unknown, depth = 0): boolean => {
  if (!err || typeof err !== 'object' || depth > 4) return false
  const rec = err as Record<string, unknown>
  const status = typeof rec.status === 'number' ? rec.status : typeof rec.statusCode === 'number' ? rec.statusCode : undefined
  if (status === 408 || status === 504) return true
  const name = typeof rec.name === 'string' ? rec.name : ''
  const code = typeof rec.code === 'string' ? rec.code : ''
  if (name === 'TimeoutError' || name === 'AbortError') return true
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return true
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('econnreset')) return true
  return rec.cause ? isAmbiguousNetworkTimeout(rec.cause, depth + 1) : false
}

export const isPaymentFailoverEligible = (err: unknown, allowAmbiguousTimeout = true): boolean => {
  if (!allowAmbiguousTimeout && isAmbiguousNetworkTimeout(err)) return false
  if (isTransientProviderError(err)) return true
  if (!err || typeof err !== 'object') return false
  const rec = err as Record<string, unknown>
  const status = typeof rec.status === 'number' ? rec.status : typeof rec.statusCode === 'number' ? rec.statusCode : undefined
  if (status !== undefined) return status === 408 || status === 429 || status >= 500
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return allowAmbiguousTimeout && (lower.includes('timed out') || lower.includes('timeout') || lower.includes('fetch failed'))
}

export const encodeStripeForm = (
  data: Record<string, unknown>,
  prefix = '',
  out = new URLSearchParams()
): URLSearchParams => {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue
    const formKey = prefix ? `${prefix}[${key}]` : key
    if (Array.isArray(value)) {
      value.forEach((item, idx) => {
        if (item !== null && typeof item === 'object') encodeStripeForm(item as Record<string, unknown>, `${formKey}[${idx}]`, out)
        else if (item !== undefined) out.append(`${formKey}[${idx}]`, String(item))
      })
    } else if (typeof value === 'object') {
      encodeStripeForm(value as Record<string, unknown>, formKey, out)
    } else {
      out.append(formKey, String(value))
    }
  }
  return out
}

const executePaymentFetch = async <T>(
  label: string, url: string, method: string, headers: Record<string, string>, body?: string
): Promise<T> => {
  const res = await fetch(url, { method, headers, ...(body ? { body } : {}), signal: AbortSignal.timeout(15_000) })
  if (!res.ok) {
    const err = new Error(`${label} HTTP ${res.status}: ${await res.text().catch(() => '')}`)
    ;(err as { status?: number }).status = res.status
    throw err
  }
  return (await res.json().catch(() => ({}))) as T
}

export const requestStripeApi = async <T = Record<string, unknown>>(
  baseUrl: string, apiKey: string, apiVersion: string, method: string, path: string,
  formParams?: Record<string, unknown>, idempotencyKey?: string
): Promise<T> => {
  const url = `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`
  const isGet = method.toUpperCase() === 'GET'
  const encoded = formParams ? encodeStripeForm(formParams).toString() : ''
  return executePaymentFetch<T>(
    'Stripe',
    isGet && encoded ? `${url}?${encoded}` : url,
    method.toUpperCase(),
    {
      Authorization: `Bearer ${apiKey}`,
      'Stripe-Version': apiVersion,
      ...(!isGet ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
    },
    !isGet && encoded ? encoded : undefined
  )
}

export const requestDodoApi = async <T = Record<string, unknown>>(
  baseUrl: string, apiKey: string, method: string, path: string, body?: unknown, idempotencyKey?: string
): Promise<T> => {
  const url = `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`
  const isGet = method.toUpperCase() === 'GET'
  return executePaymentFetch<T>(
    'Dodo',
    url,
    method.toUpperCase(),
    { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    !isGet && body !== undefined ? JSON.stringify(body) : undefined
  )
}

export const requestPaddleApi = async <T = Record<string, unknown>>(
  baseUrl: string, apiKey: string, method: string, path: string, body?: unknown, idempotencyKey?: string
): Promise<T> => {
  const url = `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`
  const isGet = method.toUpperCase() === 'GET'
  const raw = await executePaymentFetch<{ data?: T } & Record<string, unknown>>(
    'Paddle',
    url,
    method.toUpperCase(),
    {
      Authorization: `Bearer ${apiKey}`,
      'Paddle-Version': '1',
      Accept: 'application/json',
      ...(!isGet ? { 'Content-Type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
    },
    !isGet && body !== undefined ? JSON.stringify(body) : undefined
  )
  return (raw && typeof raw === 'object' && 'data' in raw && raw.data !== undefined ? raw.data : raw) as T
}

export const buildStripeLineItem = (item: ResolvedPurchaseItem): Record<string, unknown> =>
  item.stripePriceId
    ? { price: item.stripePriceId, quantity: item.quantity }
    : {
        quantity: item.quantity,
        price_data: {
          currency: item.currency,
          unit_amount: item.amount,
          product_data: { name: item.name, ...(item.description ? { description: item.description } : {}) },
          ...(item.kind === 'plan' && item.interval && item.interval !== 'free' ? { recurring: { interval: item.interval } } : {})
        }
      }

export const buildDodoCartOrCustom = (item: ResolvedPurchaseItem): Record<string, unknown> =>
  item.dodoProductId
    ? { product_cart: [{ product_id: item.dodoProductId, quantity: item.quantity }] }
    : {
        billing_currency: item.currency.toUpperCase(),
        custom_item: {
          name: item.name,
          ...(item.description ? { description: item.description } : {}),
          amount: item.amount * item.quantity,
          currency: item.currency.toUpperCase(),
          quantity: item.quantity
        }
      }

export const buildPaddleItem = (
  item: ResolvedPurchaseItem,
  taxCategory: 'saas' | 'digital-goods' | 'standard' = 'saas'
): Record<string, unknown> =>
  item.paddlePriceId
    ? { price_id: item.paddlePriceId, quantity: item.quantity }
    : {
        quantity: item.quantity,
        price: {
          name: item.name,
          description: item.description ?? item.name,
          billing_cycle: item.kind === 'plan' && item.interval && item.interval !== 'free' ? { interval: item.interval, frequency: 1 } : null,
          unit_price: { amount: String(item.amount), currency_code: item.currency.toUpperCase() },
          ...(item.paddleProductId
            ? { product_id: item.paddleProductId }
            : { product: { name: item.name, ...(item.description ? { description: item.description } : {}), tax_category: taxCategory } })
        }
      }

export interface IngestMeterEventParams {
  provider: PaymentProvider
  providerCustomerId: string
  subscriptionId?: string
  plan: PlanDefinition & { id: string; quota: PlanQuotaSpec }
  eventName: string
  overageDelta: number
  overageUnits: number
  idempotencyKey: string
  metadata?: Record<string, string>
}

export class PaymentProviderClient {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  resolveProvider = (override?: PaymentProvider): PaymentProvider => override ?? this.#corge.config.payments.provider

  getCreds = (provider: PaymentProvider) => {
    const isDev = Boolean(this.#corge.env.isDev)
    const cfg = this.#corge.config.payments
    const env = this.#corge.env
    if (provider === 'stripe') {
      const apiKey = (isDev ? env.STRIPE_SANDBOX_API_KEY : env.STRIPE_API_KEY)?.trim() ?? ''
      const webhookSecret = (isDev ? env.STRIPE_SANDBOX_WEBHOOK_SECRET : env.STRIPE_WEBHOOK_SECRET)?.trim() ?? ''
      return { apiKey, webhookSecret, baseUrl: cfg.stripe.baseUrl, isSyntheticDev: isDev && !apiKey }
    }
    if (provider === 'dodo') {
      const apiKey = (isDev ? env.DODO_SANDBOX_API_KEY : env.DODO_API_KEY)?.trim() ?? ''
      const webhookSecret = (isDev ? env.DODO_SANDBOX_WEBHOOK_SECRET : env.DODO_WEBHOOK_SECRET)?.trim() ?? ''
      return { apiKey, webhookSecret, baseUrl: isDev ? cfg.dodo.testBaseUrl : cfg.dodo.liveBaseUrl, isSyntheticDev: isDev && !apiKey }
    }
    const apiKey = (isDev ? env.PADDLE_SANDBOX_API_KEY : env.PADDLE_API_KEY)?.trim() ?? ''
    const webhookSecret = (isDev ? env.PADDLE_SANDBOX_WEBHOOK_SECRET : env.PADDLE_WEBHOOK_SECRET)?.trim() ?? ''
    return { apiKey, webhookSecret, baseUrl: isDev ? cfg.paddle.testBaseUrl : cfg.paddle.liveBaseUrl, isSyntheticDev: isDev && !apiKey }
  }

  resolveProviderChain = (override?: PaymentProvider): PaymentProvider[] => {
    if (override) return [override]
    const cfg = this.#corge.config.payments
    const ordered = [...new Set<PaymentProvider>([cfg.provider, ...(cfg.fallbackProviders ?? []).slice(0, 2)])]
    const ready = ordered.filter((p) => Boolean(this.getCreds(p).apiKey))
    return ready.length > 0 ? ready : [cfg.provider]
  }

  runWithFailover = <T>(
    override: PaymentProvider | undefined,
    fn: (provider: PaymentProvider) => Promise<T>,
    opts?: { allowAmbiguousTimeout?: boolean }
  ): Promise<T> =>
    runProviderFailover(
      this.resolveProviderChain(override),
      (err) => isPaymentFailoverEligible(err, opts?.allowAmbiguousTimeout ?? true),
      fn
    )

  #withBreaker = async <T>(provider: PaymentProvider, cost: number, fn: () => Promise<T>): Promise<T> => {
    await this.#corge.internals.resilience.acquireLimit('payments', cost)
    return this.#corge.internals.resilience.circuitBreaker(`payments-${provider}`, fn, undefined, { isDev: this.#corge.env.isDev })
  }

  stripeCall = <T = Record<string, unknown>>(
    method: string, path: string, form?: Record<string, unknown>, idempotencyKey?: string
  ): Promise<T> => {
    const { baseUrl, apiKey } = this.getCreds('stripe')
    if (!apiKey) return this.#corge.errors.httpError(500, 'Missing STRIPE_API_KEY for production payments', 'CONFIG_ERROR')
    return this.#withBreaker('stripe', 1, () =>
      requestStripeApi<T>(baseUrl, apiKey, this.#corge.config.payments.stripe.apiVersion, method, path, form, idempotencyKey)
    )
  }

  dodoCall = <T = Record<string, unknown>>(
    method: string, path: string, body?: unknown, idempotencyKey?: string
  ): Promise<T> => {
    const { baseUrl, apiKey } = this.getCreds('dodo')
    if (!apiKey) return this.#corge.errors.httpError(500, 'Missing DODO_API_KEY for production payments', 'CONFIG_ERROR')
    return this.#withBreaker('dodo', 1, () => requestDodoApi<T>(baseUrl, apiKey, method, path, body, idempotencyKey))
  }

  paddleCall = <T = Record<string, unknown>>(
    method: string, path: string, body?: unknown, idempotencyKey?: string
  ): Promise<T> => {
    const { baseUrl, apiKey } = this.getCreds('paddle')
    if (!apiKey) return this.#corge.errors.httpError(500, 'Missing PADDLE_API_KEY for production payments', 'CONFIG_ERROR')
    return this.#withBreaker('paddle', 1, () => requestPaddleApi<T>(baseUrl, apiKey, method, path, body, idempotencyKey))
  }

  createPaddleCheckoutTransaction = async (
    providerCustomerId: string, item: ResolvedPurchaseItem, fallbackUrl: string, idemKey?: string
  ): Promise<{ txnId: string; url: string; subscriptionId?: string }> => {
    const pCfg = this.#corge.config.payments.paddle
    const configuredCheckoutUrl = resolveEnvScopedKey(pCfg.checkoutUrl, Boolean(this.#corge.env.isDev))
    const res = await this.paddleCall<{ id?: string; checkout?: { url?: string }; subscription_id?: string }>(
      'POST',
      '/transactions',
      {
        collection_mode: 'automatic',
        customer_id: providerCustomerId,
        items: [buildPaddleItem(item, pCfg.taxCategory)],
        custom_data: item.metadata,
        ...(configuredCheckoutUrl ? { checkout: { url: configuredCheckoutUrl } } : {})
      },
      idemKey
    )
    const txnId = String(res.id ?? `txn_${Date.now()}`)
    const url = String(res.checkout?.url ?? appendQueryParam(fallbackUrl, '_ptxn', txnId))
    const subscriptionId = typeof res.subscription_id === 'string' ? res.subscription_id : undefined
    return { txnId, url, ...(subscriptionId ? { subscriptionId } : {}) }
  }

  ingestMeterEvent = async (params: IngestMeterEventParams): Promise<void> => {
    const { provider, providerCustomerId, subscriptionId, plan, eventName, overageDelta, overageUnits, idempotencyKey, metadata } = params
    if (this.getCreds(provider).isSyntheticDev || overageDelta <= 0) return

    if (provider === 'stripe') {
      await this.stripeCall(
        'POST', '/billing/meter_events',
        { event_name: eventName, identifier: idempotencyKey, payload: { stripe_customer_id: providerCustomerId, value: String(Math.round(overageDelta)) } },
        idempotencyKey
      )
      return
    }
    if (provider === 'dodo') {
      await this.dodoCall(
        'POST', '/events/ingest',
        { events: [{ event_id: idempotencyKey, customer_id: providerCustomerId, event_name: eventName, timestamp: new Date().toISOString(), metadata: { ...metadata, value: String(Math.round(overageDelta)) } }] },
        idempotencyKey
      )
      return
    }
    if (!subscriptionId || subscriptionId.startsWith('sub_dev_') || overageUnits <= 0) return

    const isDev = Boolean(this.#corge.env.isDev)
    const cfg = this.#corge.config.payments
    const overagePriceId = resolveEnvScopedKey(plan.providers?.paddle?.overagePriceId, isDev)
    const paddleProductId = resolveEnvScopedKey(plan.providers?.paddle?.productId, isDev)
    const unitTokens = plan.quota.overage?.unitTokens ?? 1_000_000
    const rateCents = plan.quota.overage?.rateCents ?? 100
    const currency = (plan.currency ?? cfg.defaultCurrency).toUpperCase()
    await this.paddleCall(
      'POST',
      `/subscriptions/${subscriptionId}/charge`,
      {
        effective_from: 'next_billing_period',
        items: [
          overagePriceId
            ? { price_id: overagePriceId, quantity: overageUnits }
            : {
                quantity: overageUnits,
                price: {
                  name: `AI Token Overage (${unitTokens.toLocaleString()} tokens/unit)`,
                  description: `Metered AI token overage for plan ${plan.name}`,
                  billing_cycle: null,
                  unit_price: { amount: String(rateCents), currency_code: currency },
                  ...(paddleProductId
                    ? { product_id: paddleProductId }
                    : { product: { name: `${plan.name} AI Token Overage`, tax_category: cfg.paddle.taxCategory } })
                }
              }
        ]
      },
      idempotencyKey
    )
  }
}
