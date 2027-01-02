import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, describe, test } from 'node:test'
import { Corge, corge } from '../src/index'
import { registerPlans } from '../src/payments/schema'

interface CapturedRequest {
  method: string
  url: string
  body: string
}

const createNoFirestoreClient = (env: Record<string, string>, userId: string) =>
  new Corge({
    env: { ...corge.env, ...env, isDev: true },
    userId,
    role: 'user'
  })

describe('payments customer identity override and in-memory fallback', () => {
  let server: Server
  let mockUrl = ''
  const captured: CapturedRequest[] = []
  let prevGcpProject = ''

  before(async () => {
    prevGcpProject = corge.config.gcpProject
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const body = Buffer.concat(chunks).toString('utf8')
      const url = req.url ?? '/'
      captured.push({ method: req.method ?? 'GET', url, body })

      res.setHeader('content-type', 'application/json')
      if (url === '/paddle/customers') {
        res.end(JSON.stringify({ data: { id: 'ctm_pdl_override' } }))
        return
      }
      if (url === '/paddle/transactions') {
        res.end(
          JSON.stringify({
            data: { id: 'txn_pdl_override', checkout: { url: 'https://pay.paddle.test/checkout?_ptxn=txn_pdl_override' } }
          })
        )
        return
      }
      if (url === '/stripe/customers') {
        res.end(JSON.stringify({ id: 'cus_stripe_override' }))
        return
      }
      if (url === '/stripe/checkout/sessions') {
        res.end(JSON.stringify({ id: 'cs_stripe_override', url: 'https://pay.stripe.test/cs_stripe_override' }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'unexpected route' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    mockUrl = `http://127.0.0.1:${addr.port}`

    corge.define.config({
      gcpProject: '',
      payments: {
        enabled: true,
        provider: 'paddle',
        fallbackProviders: [],
        stripe: { baseUrl: `${mockUrl}/stripe` },
        dodo: { liveBaseUrl: `${mockUrl}/dodo`, testBaseUrl: `${mockUrl}/dodo` },
        paddle: { liveBaseUrl: `${mockUrl}/paddle`, testBaseUrl: `${mockUrl}/paddle`, taxCategory: 'saas' }
      }
    })
    registerPlans({ pro: { name: 'Pro', interval: 'month', amount: 1200, currency: 'usd' } }, true)
  })

  after(async () => {
    corge.config.gcpProject = prevGcpProject
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  test('forwards customer email, name, and customData to Paddle without Firestore', async () => {
    captured.length = 0
    const client = createNoFirestoreClient({ PADDLE_SANDBOX_API_KEY: 'pdl_test_key' }, 'user_ov_paddle')
    const res = await client.payments.createCheckout(
      { plan: 'pro' },
      {
        provider: 'paddle',
        customer: {
          email: 'owner@example.com',
          name: 'Alex Owner',
          customData: { workspaceId: 'ws_42', userId: 'spoofed' }
        }
      }
    )

    assert.equal(res.provider, 'paddle')
    const custReq = captured.find((r) => r.url === '/paddle/customers')
    assert.ok(custReq)
    const payload = JSON.parse(custReq.body)
    assert.equal(payload.email, 'owner@example.com')
    assert.equal(payload.name, 'Alex Owner')
    assert.deepEqual(payload.custom_data, { workspaceId: 'ws_42', userId: 'user_ov_paddle' })

    // Reuses in-memory customer on subsequent call without recreating at provider
    captured.length = 0
    await client.payments.createCheckout({ plan: 'pro' }, { provider: 'paddle' })
    assert.equal(captured.find((r) => r.url === '/paddle/customers'), undefined)
  })

  test('forwards customer email, name, and metadata to Stripe without Firestore', async () => {
    captured.length = 0
    const client = createNoFirestoreClient({ STRIPE_SANDBOX_API_KEY: 'sk_test_key' }, 'user_ov_stripe')
    const res = await client.payments.createCheckout(
      { plan: 'pro' },
      {
        provider: 'stripe',
        customer: {
          email: 'stripe-user@example.com',
          name: 'Sam Stripe',
          customData: { org: 'acme', userId: 'spoofed' }
        }
      }
    )

    assert.equal(res.provider, 'stripe')
    const custReq = captured.find((r) => r.url === '/stripe/customers')
    assert.ok(custReq)
    const params = new URLSearchParams(custReq.body)
    assert.equal(params.get('email'), 'stripe-user@example.com')
    assert.equal(params.get('name'), 'Sam Stripe')
    assert.equal(params.get('metadata[org]'), 'acme')
    assert.equal(params.get('metadata[userId]'), 'user_ov_stripe')
  })

  test('persists overridden email and name when Firestore is enabled', async () => {
    captured.length = 0
    const store = new Map<string, Record<string, unknown>>()
    const makeRef = (id: string) => ({
      id,
      get: async () => {
        const d = store.get(id)
        return { exists: Boolean(d), id, data: () => (d ? { ...d } : undefined) }
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        store.set(id, { ...(opts?.merge ? (store.get(id) ?? {}) : {}), ...data })
      }
    })
    const fakeFirestore = {
      collection: () => ({ doc: (id: string) => makeRef(id) }),
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        fn({
          get: (ref: { get: () => Promise<unknown> }) => ref.get(),
          set: (ref: { set: (d: Record<string, unknown>, o?: { merge?: boolean }) => Promise<void> }, d: Record<string, unknown>, o?: { merge?: boolean }) =>
            void ref.set(d, o)
        })
    }
    const client = createNoFirestoreClient({ PADDLE_SANDBOX_API_KEY: 'pdl_test_key' }, 'user_ov_fs')
    const savedProj = corge.config.gcpProject
    corge.config.gcpProject = 'proj-override-test'
    client.db.firestore = (() => fakeFirestore) as unknown as typeof client.db.firestore
    client.db.read = (async (_col: string, id: string) => {
      const d = store.get(id)
      return d ? { ...d } : undefined
    }) as unknown as typeof client.db.read
    client.auth.getUser = (async () => undefined) as unknown as typeof client.auth.getUser

    try {
      await client.payments.subscribe(
        { plan: 'pro' },
        { provider: 'paddle', customer: { email: 'fs@example.com', name: 'FS User' } }
      )
      const stored = store.get('user_ov_fs')
      assert.ok(stored)
      assert.equal(stored.email, 'fs@example.com')
      assert.equal(stored.name, 'FS User')
      assert.equal(stored.paddleCustomerId, 'ctm_pdl_override')
    } finally {
      corge.config.gcpProject = savedProj
    }
  })
})
