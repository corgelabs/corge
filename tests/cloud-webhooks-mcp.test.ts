import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { afterEach, describe, test } from 'node:test'
import { z } from 'zod'
import {
  buildAdvisoryLockKey,
  collectCloudDbSecrets,
  resolveCloudDbPoolConfig,
  resolvePemValue
} from '../src/cloud'
import { corge } from '../src/index'
import { pgCore, sqlOps } from '../src/sql'
import { buildUnifiedToolSchema, splitUnifiedToolInput } from '../src/router/guard'
import {
  matchesEventPattern,
  signHmacRequest,
  verifyHmacRequest
} from '../src/webhooks'

describe('Corge 4.1.0 — Multi-Alias Cloud DB, Webhooks Bus & Scoped MCP', () => {
  afterEach(() => {
    corge.internals.cloud.clearTestDbs()
    corge.internals.webhooks.clearTestTransport()
  })

  test('cloud.db: per-env secret collection strictly isolates prod vs dev secrets', () => {
    assert.deepEqual(collectCloudDbSecrets({}, false), [])
    assert.deepEqual(collectCloudDbSecrets({}, true), [])

    const cfg = {
      club: {
        provider: 'cloud-sql-postgres' as const,
        ssl: { mode: 'auto' as const },
        env: {
          host: 'DB_HOST',
          cloudHost: 'DB_CLOUD',
          user: 'DB_USER',
          password: 'DB_PASSWORD',
          database: { prod: 'DB_NAME', dev: 'DB_NAME_DEV' },
          sslEnabled: 'DB_SSL',
          sslCa: 'DB_SSL_CA',
          sslCert: 'DB_SSL_CERT',
          sslKey: 'DB_SSL_KEY'
        }
      },
      analytics: {
        provider: 'postgres' as const,
        ssl: { mode: 'disable' as const },
        env: {
          connectionString: { prod: 'ANALYTICS_URL', dev: 'ANALYTICS_DEV_URL' }
        }
      },
      disabledDb: {
        enabled: false,
        env: { connectionString: 'SHOULD_NOT_APPEAR' }
      }
    }

    const prodSecrets = collectCloudDbSecrets(cfg, false)
    const devSecrets = collectCloudDbSecrets(cfg, true)

    assert.ok(prodSecrets.includes('DB_NAME'))
    assert.ok(!prodSecrets.includes('DB_NAME_DEV'))
    assert.ok(prodSecrets.includes('ANALYTICS_URL'))
    assert.ok(!prodSecrets.includes('ANALYTICS_DEV_URL'))
    assert.ok(!prodSecrets.includes('SHOULD_NOT_APPEAR'))

    assert.ok(devSecrets.includes('DB_NAME_DEV'))
    assert.ok(!devSecrets.includes('DB_NAME'))
    assert.ok(devSecrets.includes('ANALYTICS_DEV_URL'))
    assert.ok(!devSecrets.includes('ANALYTICS_URL'))
  })

  test('cloud.db: resolveCloudDbPoolConfig handles prod/dev fail-closed isolation, mTLS PEM, and DB_SSL=false', () => {
    const aliasCfg = {
      provider: 'cloud-sql-postgres' as const,
      ssl: { mode: 'auto' as const, rejectUnauthorized: false },
      env: {
        host: 'DB_HOST',
        cloudHost: 'DB_CLOUD',
        user: 'DB_USER',
        password: 'DB_PASSWORD',
        database: { prod: 'DB_NAME', dev: 'DB_NAME_DEV' },
        sslEnabled: 'DB_SSL',
        sslCa: 'DB_SSL_CA'
      }
    }

    const prodOnlyEnv = {
      DB_HOST: '10.0.0.1',
      DB_CLOUD: '/cloudsql/proj:reg:inst',
      DB_USER: 'app',
      DB_PASSWORD: 'secret',
      DB_NAME: 'prod_db',
      DB_SSL: 'true',
      DB_SSL_CA: '-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----'
    }

    const prodPool = resolveCloudDbPoolConfig(aliasCfg, false, prodOnlyEnv)
    assert.equal(prodPool?.host, '10.0.0.1')
    assert.equal(prodPool?.database, 'prod_db')
    assert.deepEqual(prodPool?.ssl, {
      rejectUnauthorized: false,
      ca: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----'
    })

    // Dev fails closed (never falls back to prod DB_NAME!)
    assert.equal(resolveCloudDbPoolConfig(aliasCfg, true, prodOnlyEnv), undefined)

    // DB_SSL=false routes to DB_CLOUD
    const socketPool = resolveCloudDbPoolConfig(aliasCfg, true, {
      ...prodOnlyEnv,
      DB_NAME_DEV: 'dev_db',
      DB_SSL: 'false'
    })
    assert.equal(socketPool?.host, '/cloudsql/proj:reg:inst')
    assert.equal(socketPool?.database, 'dev_db')
    assert.equal(socketPool?.ssl, false)

    assert.equal(
      resolvePemValue('-----BEGIN PRIVATE KEY-----\\nXYZ\\n-----END PRIVATE KEY-----'),
      '-----BEGIN PRIVATE KEY-----\nXYZ\n-----END PRIVATE KEY-----'
    )
    assert.equal(buildAdvisoryLockKey('offer', 789), '5:offer:789')
    assert.equal(buildAdvisoryLockKey('offer\0x', '789\0y').includes('\0'), false)
    assert.notEqual(buildAdvisoryLockKey('a:b', 'c'), buildAdvisoryLockKey('a', 'b:c'))
  })

  test('cloud.db.<alias>: zero-collision multi-alias Proxy, prod/dev test injection & advisoryLock tx', async () => {
    const dummyTable = pgCore.pgTable('items', { id: pgCore.serial('id').primaryKey() })
    const schema = { items: dummyTable }
    corge.internals.cloud.registerCloudDbs(
      {
        club: { schema },
        list: { schema } // deliberately named "list" to verify zero collision with SDK methods
      },
      true
    )

    const executedLocks: unknown[] = []
    const makeFakeDb = (label: string) => ({
      __label: label,
      transaction: async <T>(fn: (tx: any) => Promise<T>) =>
        fn({
          __label: label,
          execute: async (q: unknown) => {
            executedLocks.push(q)
            return []
          }
        })
    })

    corge.internals.cloud.setTestDb('club', makeFakeDb('prod-club') as any, false)
    corge.internals.cloud.setTestDb('club', makeFakeDb('dev-club') as any, true)
    corge.internals.cloud.setTestDb('list', makeFakeDb('list-db') as any)

    assert.equal((corge.cloud.db.club!.drizzle(false) as any).__label, 'prod-club')
    assert.equal((corge.cloud.db.club!.drizzle(true) as any).__label, 'dev-club')
    assert.equal((corge.cloud.db.list!.drizzle() as any).__label, 'list-db')
    assert.ok(corge.cloud.listDbs().includes('club'))
    assert.ok(corge.cloud.listDbs().includes('list'))
    assert.equal(typeof sqlOps.eq, 'function')

    const txResult = await corge.cloud.db.club!.transaction(
      async (tx) => (tx as any).__label,
      { isDev: true, advisoryLock: { namespace: 'offer', key: 42 } }
    )
    assert.equal(txResult, 'dev-club')
    assert.equal(executedLocks.length, 1)

    // Unregistered alias fails closed with 503 CLOUD_DB_NOT_CONFIGURED
    assert.throws(
      () => corge.cloud.db.nonexistent!.drizzle(),
      (err: any) => err?.code === 'CLOUD_DB_NOT_CONFIGURED' && err?.status === 503
    )
  })

  test('webhooks: HMAC canonical-request & timestamp-body presets sign and verify cleanly', () => {
    const secret = 'super-secret-key-123'
    const nowSec = 1_760_000_000
    const body = JSON.stringify({ unitId: 456, offerId: 789 })
    const url = 'https://portal.example/api/bridge/orders/webhook?env=prod'

    // 1. Canonical-request preset
    const portalSpec = {
      preset: 'canonical-request' as const,
      secret,
      timestampHeader: 'X-Webhook-Timestamp',
      signatureHeader: 'X-Webhook-Signature'
    }
    const headers = signHmacRequest({ method: 'POST', url, rawBody: body, secret, spec: portalSpec, timestampSec: nowSec })
    const expectedHex = createHmac('sha256', secret)
      .update(`${nowSec}\nPOST\n/api/bridge/orders/webhook?env=prod\n${body}`)
      .digest('hex')
    assert.equal(headers['X-Webhook-Timestamp'], String(nowSec))
    assert.equal(headers['X-Webhook-Signature'], expectedHex)

    assert.equal(
      verifyHmacRequest({ method: 'POST', url, rawBody: body, headers, secret, spec: portalSpec, nowMs: nowSec * 1000 }).valid,
      true
    )
    // Tampered body fails
    assert.equal(
      verifyHmacRequest({ method: 'POST', url, rawBody: body + ' ', headers, secret, spec: portalSpec, nowMs: nowSec * 1000 }).reason,
      'INVALID_SIGNATURE'
    )
    // Expired timestamp (> 300s) fails
    assert.equal(
      verifyHmacRequest({ method: 'POST', url, rawBody: body, headers, secret, spec: portalSpec, nowMs: (nowSec + 301) * 1000 }).reason,
      'TIMESTAMP_EXPIRED'
    )

    // 2. Timestamp-body preset (Partner Portal & CRM)
    const crmSpec = {
      preset: 'timestamp-body' as const,
      secret,
      timestampHeader: 'X-Bridge-Timestamp',
      signatureHeader: 'X-Bridge-Signature',
      signaturePrefix: 'v1=',
      versionHeader: 'X-Bridge-Version',
      version: 'v1'
    }
    const crmHeaders = signHmacRequest({ method: 'POST', url: 'https://crm.example/hook', rawBody: body, secret, spec: crmSpec, timestampSec: nowSec })
    const expectedCrmHex = createHmac('sha256', secret).update(`${nowSec}.${body}`).digest('hex')
    assert.equal(crmHeaders['X-Bridge-Signature'], `v1=${expectedCrmHex}`)
    assert.equal(crmHeaders['X-Bridge-Version'], 'v1')
    assert.equal(
      verifyHmacRequest({ method: 'POST', url: 'https://crm.example/hook', rawBody: body, headers: crmHeaders, secret, spec: crmSpec, nowMs: nowSec * 1000 }).valid,
      true
    )
  })

  test('webhooks: corge.webhooks.emit matches glob patterns, signs targets, and deduplicates by eventId', async () => {
    assert.equal(matchesEventPattern('orders.offer.confirmed', ['orders.*']), true)
    assert.equal(matchesEventPattern('orders.viewing.updated', ['orders.offer.confirmed']), false)

    const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = []
    corge.internals.webhooks.setTestTransport(async (url, init) => {
      sent.push({ url, headers: init.headers, body: init.body })
      return { ok: true, status: 200, text: async () => '{"ok":true}' }
    })

    corge.internals.webhooks.registerWebhooks(
      {
        portal: {
          url: { prod: 'https://portal.example/api/bridge/orders/webhook', dev: 'https://dev-portal.example/api/bridge/orders/webhook' },
          events: ['orders.*'],
          hmac: {
            preset: 'canonical-request',
            secret: 'portal-secret',
            timestampHeader: 'X-Webhook-Timestamp',
            signatureHeader: 'X-Webhook-Signature'
          }
        },
        crm: {
          url: 'https://crm.example/api/webhooks/orders',
          events: ['orders.offer.confirmed', 'orders.listing.published'],
          hmac: {
            preset: 'timestamp-body',
            secret: 'crm-secret',
            timestampHeader: 'X-Bridge-Timestamp',
            signatureHeader: 'X-Bridge-Signature',
            signaturePrefix: 'v1='
          },
          headers: () => ({ Authorization: 'token k:s' })
        }
      },
      true
    )

    // Viewing event goes ONLY to portal
    const viewingRes = await corge.webhooks.emit('orders.viewing.updated', { unitId: 456 }, { eventId: 'evt_view_1', isDev: true })
    assert.equal(viewingRes.deliveries.length, 1)
    assert.equal(viewingRes.deliveries[0]?.target, 'portal')
    assert.equal(viewingRes.deliveries[0]?.status, 'delivered')
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.url, 'https://dev-portal.example/api/bridge/orders/webhook')
    assert.ok(sent[0]?.headers['X-Webhook-Signature'])

    // Confirmed offer goes to BOTH portal and crm
    const confirmRes = await corge.webhooks.emit('orders.offer.confirmed', { unitId: 456, offerId: 789 }, { eventId: 'evt_conf_1', isDev: false })
    assert.equal(confirmRes.deliveries.length, 2)
    assert.equal(sent.length, 3)
    const crmCall = sent.find((s) => s.url.includes('crm.example'))
    assert.ok(crmCall?.headers['X-Bridge-Signature']?.startsWith('v1='))
    assert.equal(crmCall?.headers.Authorization, 'token k:s')

    // Replaying same eventId deduplicates cleanly
    const replayRes = await corge.webhooks.emit('orders.offer.confirmed', { unitId: 456, offerId: 789 }, { eventId: 'evt_conf_1', isDev: false })
    assert.ok(replayRes.deliveries.every((d) => d.status === 'deduped'))
    assert.equal(sent.length, 3)
  })

  test('router + MCP: unified params/query/input binding, mcpStripFields, multi-auth HMAC, scoped MCP & structured 409', async () => {
    const offerAcceptRoute = corge.define.route({
      method: 'POST',
      path: '/offers/:offerId/accept',
      description: 'Accept an offer.',
      auth: 'user',
      authResolver: ({ c, rawBody }) => {
        const res = verifyHmacRequest({
          method: c.req.method,
          url: c.req.url,
          rawBody: rawBody ?? '',
          headers: c,
          secret: 'gw-secret',
          spec: { preset: 'canonical-request' }
        })
        if (!res.valid) return null
        return { kind: 'service', userId: 'service:portal', role: 'admin', provider: 'client-portal' }
      },
      scopes: ['portal:pmc-landlord', 'club:client'],
      mcp: true,
      tool: true,
      mcpStripFields: ['actor'],
      params: z.object({ offerId: z.coerce.number().int().positive() }),
      query: z.object({ mode: z.string().optional() }),
      input: z.object({
        unitId: z.number().int().positive(),
        actor: z.object({ erpClientId: z.string() }).optional(),
        simulateConflict: z.boolean().optional()
      }),
      handler: ({ params, query, input, callerAuth, signal }) => {
        assert.ok(signal instanceof AbortSignal)
        if (input.simulateConflict) {
          corge.errors.httpError(409, 'Offer already finalized', 'OFFER_ALREADY_FINALIZED', {
            extra: { currentOffer: { id: params.offerId, status: 'confirmed' } }
          })
        }
        return {
          offerId: params.offerId,
          unitId: input.unitId,
          mode: query.mode ?? null,
          callerKind: callerAuth.kind,
          actor: input.actor ?? null
        }
      }
    })

    const brokerOnlyRoute = corge.define.route({
      method: 'POST',
      path: '/viewings',
      description: 'Create a viewing.',
      auth: 'user',
      scopes: ['club:broker'],
      mcp: true,
      tool: true,
      input: z.object({ unitId: z.number().int().positive() }),
      handler: ({ input }) => ({ created: true, unitId: input.unitId })
    })

    // 1. Verify unified schema merging + mcpStripFields
    const unified = buildUnifiedToolSchema(offerAcceptRoute)
    assert.ok(unified.paramKeys.has('offerId'))
    assert.ok(unified.queryKeys.has('mode'))
    const shape = (unified.schema as z.ZodObject<any>).shape
    assert.ok('offerId' in shape)
    assert.ok('mode' in shape)
    assert.ok('unitId' in shape)
    assert.ok(!('actor' in shape))

    const split = splitUnifiedToolInput({ offerId: 789, mode: 'fast', unitId: 456 }, unified.paramKeys, unified.queryKeys)
    assert.deepEqual(split.rawParams, { offerId: 789 })
    assert.deepEqual(split.rawQuery, { mode: 'fast' })
    assert.deepEqual(split.rawBody, { unitId: 456 })

    // 2. Boot app with scoped MCP + SDK_API_KEY
    process.env.SDK_API_KEY = 'test-master-key'
    let activeScopes: string[] = ['club:broker']
    const { app } = corge.createApp({
      routes: { offers_accept: offerAcceptRoute, viewings_create: brokerOnlyRoute },
      resolveCallerScopes: () => activeScopes
    })

    // 3. Test S2S HMAC HTTP call + structured 409 with currentOffer
    const reqPath = '/api/offers/789/accept?mode=fast'
    const okBody = JSON.stringify({ unitId: 456, actor: { erpClientId: 'CL-001' } })
    const okHeaders = signHmacRequest({
      method: 'POST',
      url: `http://localhost${reqPath}`,
      rawBody: okBody,
      secret: 'gw-secret',
      spec: { preset: 'canonical-request' }
    })
    const okRes = await app.request(reqPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...okHeaders },
      body: okBody
    })
    assert.equal(okRes.status, 200)
    const okJson = (await okRes.json()) as Record<string, unknown>
    assert.equal(okJson.offerId, 789)
    assert.equal(okJson.unitId, 456)
    assert.equal(okJson.mode, 'fast')
    assert.equal(okJson.callerKind, 'service')

    const conflictBody = JSON.stringify({ unitId: 456, simulateConflict: true })
    const conflictHeaders = signHmacRequest({
      method: 'POST',
      url: `http://localhost${reqPath}`,
      rawBody: conflictBody,
      secret: 'gw-secret',
      spec: { preset: 'canonical-request' }
    })
    const conflictRes = await app.request(reqPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...conflictHeaders },
      body: conflictBody
    })
    assert.equal(conflictRes.status, 409)
    const conflictJson = (await conflictRes.json()) as Record<string, any>
    assert.equal(conflictJson.code, 'OFFER_ALREADY_FINALIZED')
    assert.equal(conflictJson.message, 'Offer already finalized')
    assert.deepEqual(conflictJson.currentOffer, { id: 789, status: 'confirmed' })

    // 4. Test scoped /api/mcp tools/list & tools/call
    const mcpCall = async (body: unknown) => {
      const res = await app.request('/api/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-master-key',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify(body)
      })
      const text = await res.text()
      if (text.startsWith('event:') || text.includes('\ndata:')) {
        const dataLine = text.split('\n').find((l) => l.startsWith('data:'))
        return JSON.parse((dataLine ?? 'data: {}').slice(5).trim())
      }
      return JSON.parse(text)
    }

    // Broker sees viewings_create, NOT offers_accept
    activeScopes = ['club:broker']
    const brokerTools = await mcpCall({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const brokerNames = (brokerTools.result?.tools ?? []).map((t: any) => t.name)
    assert.ok(brokerNames.includes('viewings_create'))
    assert.ok(!brokerNames.includes('offers_accept'))

    // Portal landlord sees offers_accept (without `actor` property!), NOT viewings_create
    activeScopes = ['portal:pmc-landlord']
    const portalTools = await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const offersTool = (portalTools.result?.tools ?? []).find((t: any) => t.name === 'offers_accept')
    assert.ok(offersTool)
    assert.ok('offerId' in (offersTool.inputSchema?.properties ?? {}))
    assert.ok('unitId' in (offersTool.inputSchema?.properties ?? {}))
    assert.ok(!('actor' in (offersTool.inputSchema?.properties ?? {})))
    assert.ok(!(portalTools.result?.tools ?? []).some((t: any) => t.name === 'viewings_create'))

    // MCP call preserves structured 409 error with currentOffer!
    const mcpConflict = await mcpCall({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'offers_accept', arguments: { offerId: 789, unitId: 456, simulateConflict: true } }
    })
    assert.equal(mcpConflict.result?.isError, true)
    const errPayload = JSON.parse(mcpConflict.result?.content?.[0]?.text ?? '{}')
    assert.equal(errPayload.code, 'OFFER_ALREADY_FINALIZED')
    assert.equal(errPayload.status, 409)
    assert.deepEqual(errPayload.currentOffer, { id: 789, status: 'confirmed' })
  })
})
