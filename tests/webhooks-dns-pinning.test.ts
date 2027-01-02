import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, describe, test } from 'node:test'
import { corge } from '../src/index'
import { isPrivateOrReservedIp } from '../src/utils'
import { createPinnedHttpTransport } from '../src/webhooks'

describe('webhooks DNS pinning and deliverTo', () => {
  let server: Server
  let port = 0
  let lastHost = ''
  let lastBody = ''

  before(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      lastHost = req.headers.host ?? ''
      lastBody = Buffer.concat(chunks).toString('utf8')

      if (req.url === '/redirect') {
        res.statusCode = 302
        res.setHeader('Location', 'http://169.254.169.254/latest/meta-data/')
        res.end('redirect')
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as { port: number }).port
  })

  after(async () => {
    corge.internals.webhooks.clearTestTransport()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  test('blocks IPv4 private/metadata, SIIT, IPv4-compatible, and NAT64 reserved ranges', () => {
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true)
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true)
    assert.equal(isPrivateOrReservedIp('10.0.0.5'), true)
    assert.equal(isPrivateOrReservedIp('::ffff:0:127.0.0.1'), true) // SIIT ::ffff:0:0:0/96
    assert.equal(isPrivateOrReservedIp('::127.0.0.1'), true) // IPv4-compatible ::/96
    assert.equal(isPrivateOrReservedIp('64:ff9b::127.0.0.1'), true) // NAT64 64:ff9b::/96
    assert.equal(isPrivateOrReservedIp('64:ff9b:1::1'), true) // local NAT64 64:ff9b:1::/48
    assert.equal(isPrivateOrReservedIp('1.1.1.1'), false)
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false)
  })

  test('createPinnedHttpTransport connects to pinned IP with original Host header and blocks redirects', async () => {
    const transport = createPinnedHttpTransport(['127.0.0.1'])
    const okRes = await transport(`http://webhook.example.test:${port}/hook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'ping' }),
      signal: AbortSignal.timeout(5000)
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.status, 200)
    assert.equal(lastHost, `webhook.example.test:${port}`)
    assert.deepEqual(JSON.parse(lastBody), { event: 'ping' })

    await assert.rejects(
      () =>
        transport(`http://webhook.example.test:${port}/redirect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(5000)
        }),
      /redirect blocked/i
    )
  })

  test('deliverTo signs HMAC, retries transient 5xx, fails fast on 4xx, and rejects private URLs', async () => {
    const blocked = await corge.webhooks.deliverTo({
      url: 'http://127.0.0.1/internal',
      payload: { hello: 'world' }
    })
    assert.equal(blocked.delivered, false)
    assert.equal(blocked.attempts, 0)
    assert.match(blocked.error ?? '', /Unsafe or non-public/)

    let calls = 0
    let seenSig = ''
    corge.internals.webhooks.setTestTransport(async (_url, init) => {
      calls++
      seenSig = init.headers['X-Signature'] ?? ''
      if (calls === 1) return { ok: false, status: 503, text: async () => 'temporary' }
      return { ok: true, status: 204, text: async () => '' }
    })

    const retried = await corge.webhooks.deliverTo({
      url: 'https://hooks.example.com/receive',
      payload: { ok: true },
      headers: { 'X-Signature': 'forged', 'X-App': 'demo' },
      hmac: { preset: 'timestamp-body', secret: 'whsec_test_secret' },
      maxAttempts: 3,
      backoffMs: [10, 10]
    })
    assert.equal(retried.delivered, true)
    assert.equal(retried.attempts, 2)
    assert.equal(retried.httpStatus, 204)
    assert.match(seenSig, /^[a-f0-9]{64}$/)

    calls = 0
    corge.internals.webhooks.setTestTransport(async () => {
      calls++
      return { ok: false, status: 400, text: async () => 'bad payload' }
    })
    const badReq = await corge.webhooks.deliverTo({
      url: 'https://hooks.example.com/receive',
      payload: { ok: false },
      maxAttempts: 3,
      backoffMs: [10, 10]
    })
    assert.equal(badReq.delivered, false)
    assert.equal(badReq.attempts, 1)
    assert.equal(badReq.httpStatus, 400)
    assert.equal(calls, 1)
  })
})
