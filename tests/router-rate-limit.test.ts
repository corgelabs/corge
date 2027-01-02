import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { corge } from '../src/index'

describe('CF-Connecting-IP, multi-bucket route rateLimit arrays & maxConcurrency', () => {
  test('honors CF-Connecting-IP only when limits.trustCloudflareHeaders is true', async () => {
    corge.define.config({ limits: { trustCloudflareHeaders: false } })
    const { app } = corge.createApp({
      routes: corge.define.routes({
        'cf-probe': corge.define.route({
          mode: 'rest',
          method: 'GET',
          path: '/cf-probe',
          auth: 'public',
          rateLimit: { max: 1, windowMs: 60_000, keyBy: 'ip' },
          handler: () => ({ ok: true })
        })
      })
    })

    // Without trustCloudflareHeaders, distinct CF-Connecting-IP headers share the same XFF bucket.
    assert.equal(
      (await app.request('http://localhost/api/cf-probe', {
        headers: { 'cf-connecting-ip': '203.0.113.1', 'x-forwarded-for': '198.51.100.10' }
      })).status,
      200
    )
    assert.equal(
      (await app.request('http://localhost/api/cf-probe', {
        headers: { 'cf-connecting-ip': '203.0.113.2', 'x-forwarded-for': '198.51.100.10' }
      })).status,
      429
    )

    corge.define.config({ limits: { trustCloudflareHeaders: true } })
    assert.equal(
      (await app.request('http://localhost/api/cf-probe', {
        headers: { 'cf-connecting-ip': '203.0.113.10', 'x-forwarded-for': '198.51.100.10' }
      })).status,
      200
    )
    assert.equal(
      (await app.request('http://localhost/api/cf-probe', {
        headers: { 'cf-connecting-ip': '203.0.113.11', 'x-forwarded-for': '198.51.100.10' }
      })).status,
      200
    )
    corge.define.config({ limits: { trustCloudflareHeaders: false } })
  })

  test('enforces multi-bucket rateLimit arrays for both user and ip', async () => {
    const { app } = corge.createApp({
      authResolver: ({ c }) => {
        const uid = c.req.header('x-uid')
        if (!uid) return null
        return { kind: 'user', userId: uid, role: 'user' }
      },
      routes: corge.define.routes({
        multi: corge.define.route({
          mode: 'rest',
          method: 'POST',
          path: '/multi',
          auth: 'user',
          rateLimit: [
            { max: 2, windowMs: 60_000, keyBy: 'user' },
            { max: 3, windowMs: 60_000, keyBy: 'ip' }
          ],
          handler: () => ({ ok: true })
        })
      })
    })

    const hit = (uid: string, ip: string) =>
      app.request('http://localhost/api/multi', {
        method: 'POST',
        headers: { 'x-uid': uid, 'x-forwarded-for': ip }
      })

    assert.equal((await hit('u1', '10.0.0.1')).status, 200)
    assert.equal((await hit('u1', '10.0.0.2')).status, 200)
    // User bucket (max: 2) trips even from a different IP
    assert.equal((await hit('u1', '10.0.0.3')).status, 429)

    // IP bucket (max: 3) trips across distinct users sharing 10.0.0.9
    assert.equal((await hit('u2', '10.0.0.9')).status, 200)
    assert.equal((await hit('u3', '10.0.0.9')).status, 200)
    assert.equal((await hit('u4', '10.0.0.9')).status, 200)
    assert.equal((await hit('u5', '10.0.0.9')).status, 429)
  })

  test('enforces maxConcurrency with 429 CONCURRENCY_LIMIT_EXCEEDED', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let entered!: () => void
    const started = new Promise<void>((r) => { entered = r })

    const { app } = corge.createApp({
      routes: corge.define.routes({
        slow: corge.define.route({
          mode: 'rest',
          method: 'GET',
          path: '/slow',
          auth: 'public',
          rateLimit: { max: 10, windowMs: 60_000, keyBy: 'ip', maxConcurrency: 1 },
          handler: async () => {
            entered()
            await gate
            return { ok: true }
          }
        })
      })
    })

    const req1 = app.request('http://localhost/api/slow', { headers: { 'x-forwarded-for': '192.0.2.1' } })
    await started
    const req2 = await app.request('http://localhost/api/slow', { headers: { 'x-forwarded-for': '192.0.2.1' } })
    assert.equal(req2.status, 429)
    const body = (await req2.json()) as { code?: string; error?: { code?: string } }
    assert.equal(body.code ?? body.error?.code, 'CONCURRENCY_LIMIT_EXCEEDED')
    release()
    assert.equal((await req1).status, 200)
  })
})
