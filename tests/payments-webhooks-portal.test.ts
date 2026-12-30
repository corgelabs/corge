import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { corge, type Corge } from '../src/index'
import { createBillingPortalSession } from '../src/payments/portal'
import { PaymentProviderClient } from '../src/payments/providers'
import {
  normalizePaddleEvent,
  normalizeStripeEvent,
  verifyAndProcessPaymentWebhook
} from '../src/payments/webhooks'
import { CORGE_ROUTE_DEFAULTS } from '../src/router'

type DocMap = Map<string, Record<string, unknown>>

const createFakeFirestore = (seed: Record<string, Record<string, Record<string, unknown>>> = {}) => {
  const store = new Map<string, DocMap>()
  for (const [col, docs] of Object.entries(seed)) {
    const map: DocMap = new Map()
    for (const [id, data] of Object.entries(docs)) map.set(id, { ...data })
    store.set(col, map)
  }
  const getCol = (name: string): DocMap => {
    let m = store.get(name)
    if (!m) {
      m = new Map()
      store.set(name, m)
    }
    return m
  }
  const makeRef = (col: string, id: string) => ({
    id,
    col,
    async get() {
      const data = getCol(col).get(id)
      return { exists: Boolean(data), id, data: () => (data ? { ...data } : undefined) }
    },
    async set(val: Record<string, unknown>, opts?: { merge?: boolean }) {
      const existing = opts?.merge ? getCol(col).get(id) ?? {} : {}
      getCol(col).set(id, { ...existing, ...val })
    }
  })
  const db = {
    collection(name: string) {
      return {
        doc: (id: string) => makeRef(name, id),
        where(field: string, _op: string, value: unknown) {
          const filters: Array<[string, unknown]> = [[field, value]]
          const q = {
            where(f2: string, _op2: string, v2: unknown) {
              filters.push([f2, v2])
              return q
            },
            limit(_n: number) {
              return q
            },
            async get() {
              const docs = [...getCol(name).entries()]
                .filter(([, d]) => filters.every(([f, v]) => d[f] === v))
                .map(([id, d]) => ({ id, data: () => ({ ...d }) }))
              return { docs }
            }
          }
          return q
        }
      }
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        get: (ref: ReturnType<typeof makeRef>) => ref.get(),
        set: (ref: ReturnType<typeof makeRef>, val: Record<string, unknown>, opts?: { merge?: boolean }) => {
          const existing = opts?.merge ? getCol(ref.col).get(ref.id) ?? {} : {}
          getCol(ref.col).set(ref.id, { ...existing, ...val })
        }
      }
      return fn(tx)
    }
  }
  return { db, store }
}

const signPaddle = (body: string, secret: string, ts = Math.floor(Date.now() / 1000)) =>
  `ts=${ts};h1=${createHmac('sha256', secret).update(`${ts}:${body}`, 'utf8').digest('hex')}`

const signStripe = (body: string, secret: string, ts = Math.floor(Date.now() / 1000)) =>
  `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`, 'utf8').digest('hex')}`

const createMockCorge = (
  fakeDb: ReturnType<typeof createFakeFirestore>['db'],
  overrides?: { isDev?: boolean; env?: Record<string, string> }
) => {
  const env = {
    isDev: overrides?.isDev ?? false,
    STRIPE_API_KEY: 'sk_live_test',
    STRIPE_WEBHOOK_SECRET: 'whsec_stripe_test',
    STRIPE_SANDBOX_API_KEY: '',
    STRIPE_SANDBOX_WEBHOOK_SECRET: '',
    PADDLE_API_KEY: 'pdl_live_test',
    PADDLE_WEBHOOK_SECRET: 'whsec_paddle_test',
    PADDLE_SANDBOX_API_KEY: '',
    PADDLE_SANDBOX_WEBHOOK_SECRET: '',
    DODO_API_KEY: 'dodo_live_test',
    DODO_WEBHOOK_SECRET: 'whsec_dodo_test',
    DODO_SANDBOX_API_KEY: '',
    DODO_SANDBOX_WEBHOOK_SECRET: '',
    ...overrides?.env
  }
  return {
    env,
    userId: 'user_1',
    role: 'user',
    config: corge.config,
    errors: corge.errors,
    db: { firestore: () => fakeDb },
    internals: {
      resilience: {
        acquireLimit: async () => {},
        circuitBreaker: async <T>(_k: string, fn: () => Promise<T>) => fn()
      }
    }
  } as unknown as Corge
}

describe('payments webhooks hooks, refunds & billing portal', () => {
  const originalFetch = globalThis.fetch
  const originalHook = corge.config.payments.onWebhookEvent

  beforeEach(() => {
    corge.config.payments.onWebhookEvent = undefined
    corge.internals.registry.clearPaymentDefinitions()
    corge.internals.registry.registerProducts({
      lifetime: { name: 'Lifetime', amount: 9900, currency: 'usd', grants: { credits: 1 } }
    })
    globalThis.fetch = originalFetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    corge.config.payments.onWebhookEvent = originalHook
    corge.internals.registry.clearPaymentDefinitions()
  })

  test('normalizes Paddle adjustment.created and Stripe charge.refunded events accurately', () => {
    const paddleFull = normalizePaddleEvent({
      event_id: 'evt_p_full',
      event_type: 'adjustment.created',
      data: { action: 'refund', status: 'approved', type: 'full', customer_id: 'ctm_1', custom_data: { userId: 'u1' } }
    })
    assert.equal(paddleFull.txType, 'payment.refunded')
    assert.equal(paddleFull.isFullRefund, true)

    const paddlePartial = normalizePaddleEvent({
      event_id: 'evt_p_part',
      event_type: 'adjustment.created',
      data: { action: 'refund', status: 'approved', type: 'partial', customer_id: 'ctm_1' }
    })
    assert.equal(paddlePartial.txType, 'payment.refunded')
    assert.equal(paddlePartial.isFullRefund, false)

    const paddlePending = normalizePaddleEvent({
      event_id: 'evt_p_pend',
      event_type: 'adjustment.created',
      data: { action: 'refund', status: 'pending_approval', type: 'full' }
    })
    assert.equal(paddlePending.txType, null)

    const paddleNonRefund = normalizePaddleEvent({
      event_id: 'evt_p_credit',
      event_type: 'adjustment.created',
      data: { action: 'credit', status: 'approved', type: 'full' }
    })
    assert.equal(paddleNonRefund.txType, null)

    const stripeFull = normalizeStripeEvent({
      id: 'evt_s_full',
      type: 'charge.refunded',
      data: { object: { amount: 9900, amount_refunded: 9900, refunded: true, customer: 'cus_1' } }
    })
    assert.equal(stripeFull.txType, 'payment.refunded')
    assert.equal(stripeFull.isFullRefund, true)

    const stripePartial = normalizeStripeEvent({
      id: 'evt_s_part',
      type: 'charge.refunded',
      data: { object: { amount: 9900, amount_refunded: 3000, refunded: false, customer: 'cus_1' } }
    })
    assert.equal(stripePartial.txType, 'payment.refunded')
    assert.equal(stripePartial.isFullRefund, false)

    const stripeZero = normalizeStripeEvent({
      id: 'evt_s_zero',
      type: 'charge.refunded',
      data: { object: { amount: 9900, amount_refunded: 0, refunded: false } }
    })
    assert.equal(stripeZero.txType, null)
  })

  test('fires onWebhookEvent with previous/current/raw, dedupes replays, zeroes credits on full refund, skips stale subs, and swallows hook errors', async () => {
    const fake = createFakeFirestore({
      payment_customer: {
        u1: { id: 'u1', userId: 'u1', planId: 'free', credits: 0, subscriptionId: 'sub_active', subscriptionStatus: 'active', deleted: false }
      }
    })
    const mockCorge = createMockCorge(fake.db)
    const providers = new PaymentProviderClient(mockCorge)
    const calls: Array<{ eventId: string; txType: string | null; prevCredits: unknown; curCredits: unknown; rawType: unknown }> = []

    corge.config.payments.onWebhookEvent = async ({ event, previous, current, raw, userId, corge: hookCorge }) => {
      assert.equal(userId, 'u1')
      assert.equal(hookCorge, mockCorge)
      calls.push({
        eventId: event.eventId,
        txType: event.txType,
        prevCredits: previous.credits,
        curCredits: current.credits,
        rawType: raw.event_type ?? raw.type
      })
    }

    const buyBody = JSON.stringify({
      event_id: 'evt_buy_1',
      event_type: 'transaction.completed',
      data: { id: 'txn_1', customer_id: 'ctm_1', custom_data: { userId: 'u1', productId: 'lifetime' } }
    })
    const buyRes = await verifyAndProcessPaymentWebhook(mockCorge, providers, 'paddle', buyBody, {
      'paddle-signature': signPaddle(buyBody, 'whsec_paddle_test')
    })
    assert.equal(buyRes.handled, true)
    assert.equal(buyRes.txType, 'payment.succeeded')
    assert.equal(buyRes.userId, 'u1')
    assert.equal(fake.store.get('payment_customer')?.get('u1')?.credits, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.prevCredits, 0)
    assert.equal(calls[0]?.curCredits, 1)

    // Replay must deduplicate and not re-fire hook
    const replayRes = await verifyAndProcessPaymentWebhook(mockCorge, providers, 'paddle', buyBody, {
      'paddle-signature': signPaddle(buyBody, 'whsec_paddle_test')
    })
    assert.equal(replayRes.deduplicated, true)
    assert.equal(calls.length, 1)

    // Stale subscription cancel event must NOT fire hook
    const staleBody = JSON.stringify({
      id: 'evt_stale_1',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_old', customer: 'cus_1', metadata: { userId: 'u1' } } }
    })
    const staleRes = await verifyAndProcessPaymentWebhook(mockCorge, providers, 'stripe', staleBody, {
      'stripe-signature': signStripe(staleBody, 'whsec_stripe_test')
    })
    assert.equal(staleRes.handled, true)
    assert.equal(calls.length, 1)

    // Full refund zeroes credits and fires hook
    const refundBody = JSON.stringify({
      event_id: 'evt_refund_1',
      event_type: 'adjustment.created',
      data: { action: 'refund', status: 'approved', type: 'full', customer_id: 'ctm_1', custom_data: { userId: 'u1' } }
    })
    const refundRes = await verifyAndProcessPaymentWebhook(mockCorge, providers, 'paddle', refundBody, {
      'paddle-signature': signPaddle(refundBody, 'whsec_paddle_test')
    })
    assert.equal(refundRes.handled, true)
    assert.equal(refundRes.txType, 'payment.refunded')
    assert.equal(fake.store.get('payment_customer')?.get('u1')?.credits, 0)
    assert.equal(calls.length, 2)
    assert.equal(calls[1]?.prevCredits, 1)
    assert.equal(calls[1]?.curCredits, 0)

    // Throwing hook must not fail webhook response
    corge.config.payments.onWebhookEvent = async () => {
      throw new Error('downstream email failure')
    }
    const failHookBody = JSON.stringify({
      event_id: 'evt_hook_err',
      event_type: 'transaction.completed',
      data: { id: 'txn_2', customer_id: 'ctm_1', custom_data: { userId: 'u1' } }
    })
    const failHookRes = await verifyAndProcessPaymentWebhook(mockCorge, providers, 'paddle', failHookBody, {
      'paddle-signature': signPaddle(failHookBody, 'whsec_paddle_test')
    })
    assert.equal(failHookRes.received, true)
    assert.equal(failHookRes.handled, true)
  })

  test('createBillingPortalSession supports Stripe, Paddle, Dodo, synthetic dev, and 404 NO_BILLING_CUSTOMER', async () => {
    assert.ok('payments.portalSession' in CORGE_ROUTE_DEFAULTS)

    // Synthetic dev short-circuits before Firestore
    const devCorge = createMockCorge(createFakeFirestore().db, { isDev: true })
    const devRes = await createBillingPortalSession(devCorge, new PaymentProviderClient(devCorge), {
      provider: 'paddle'
    })
    assert.equal(devRes.provider, 'paddle')
    assert.ok(devRes.url.startsWith('https://billing.example.dev/portal/paddle/'))

    const fake = createFakeFirestore({
      payment_customer: {
        stripe_u: { id: 'stripe_u', activeProvider: 'stripe', stripeCustomerId: 'cus_s1' },
        paddle_u: { id: 'paddle_u', activeProvider: 'paddle', paddleCustomerId: 'ctm_p1', subscriptionId: 'sub_live_1' },
        dodo_u: { id: 'dodo_u', activeProvider: 'dodo', dodoCustomerId: 'cust_d1' },
        empty_u: { id: 'empty_u', activeProvider: 'paddle' }
      }
    })
    const mockCorge = createMockCorge(fake.db)
    const providers = new PaymentProviderClient(mockCorge)
    const seenCalls: Array<{ url: string; body: string }> = []

    globalThis.fetch = (async (input, init) => {
      const url = String(input)
      const body = typeof init?.body === 'string' ? init.body : ''
      seenCalls.push({ url, body })
      if (url.includes('/billing_portal/sessions')) {
        return new Response(JSON.stringify({ url: 'https://billing.stripe.com/p/session/test' }), { status: 200 })
      }
      if (url.includes('/portal-sessions')) {
        return new Response(
          JSON.stringify({ data: { urls: { general: { overview: 'https://customer-portal.paddle.com/cpl_test' } } } }),
          { status: 200 }
        )
      }
      if (url.includes('/customer-portal/session')) {
        return new Response(JSON.stringify({ link: 'https://customer.dodopayments.com/p/test' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const sRes = await createBillingPortalSession(mockCorge, providers, {}, { userId: 'stripe_u' })
    assert.equal(sRes.url, 'https://billing.stripe.com/p/session/test')

    const pRes = await createBillingPortalSession(mockCorge, providers, {}, { userId: 'paddle_u' })
    assert.equal(pRes.url, 'https://customer-portal.paddle.com/cpl_test')
    assert.ok(seenCalls.some((c) => c.url.includes('/customers/ctm_p1/portal-sessions') && c.body.includes('sub_live_1')))

    const dRes = await createBillingPortalSession(mockCorge, providers, {}, { userId: 'dodo_u' })
    assert.equal(dRes.url, 'https://customer.dodopayments.com/p/test')

    await assert.rejects(
      () => createBillingPortalSession(mockCorge, providers, {}, { userId: 'empty_u' }),
      (err: unknown) => (err as { status?: number }).status === 404
    )
  })
})
