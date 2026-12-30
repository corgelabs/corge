import { createHash, createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { Timestamp } from 'firebase-admin/firestore'
import { parse as parsePgConnStr } from 'pg-connection-string'
import { z } from 'zod'
import { AuthRecoveryEngine } from '../src/auth/recovery'
import { AuthSessionEngine } from '../src/auth/session'
import { sanitizeUserPartsForStorage } from '../src/chat/utils'
import { probeConsumerConfig } from '../src/cli/builder'
import { mergeFirestoreIndexes, mergeFirestoreRules, mergeStorageRules } from '../src/cli/deployer'
import { linkCorge } from '../src/cli/init'
import { buildAdvisoryLockKey, resolveCloudDbPoolConfig } from '../src/cloud/db'
import { stripImmutableUpdateFields } from '../src/db/utils'
import { cascadeEraseUserCollections } from '../src/db/erasure'
import { postMailtrapBatch } from '../src/emails/providers'
import { parseAndVerifyEmailWebhook } from '../src/emails/webhooks'
import { Corge, corge } from '../src/index'
import { isPaymentFailoverEligible, paymentIdemDocId } from '../src/payments/providers'
import { isPlanUpgrade } from '../src/payments/utils'
import { applyPaymentWebhookStateUpdate, normalizeStripeEvent } from '../src/payments/webhooks'
import { RouterGuardEngine } from '../src/router/guard'
import { claimTaskEpochTx, revertTaskYieldTx } from '../src/tasks/utils'

describe('Corge v5.5 — Hardening Regression Suite (P0 & P1 Waves)', () => {
  beforeEach(() => {
    corge.internals.auth.clearAuthCaches()
  })

  afterEach(() => {
    corge.internals.auth.clearAuthCaches()
  })

  test('[P0-1..P0-3] QuickJS recursion isolation, non-NUL Postgres advisoryLock key & user_auth_meta OIDC index', async () => {
    // [P0-1] 28-byte infinite recursion & recursive toJSON caught cleanly inside QuickJS without killing concurrent tenants
    corge.createApp({
      routes: corge.define.routes({
        slow_p0: corge.define.route({
          method: 'POST',
          path: '/slow-p0',
          codeMode: true,
          handler: async () => {
            await new Promise((r) => setTimeout(r, 120))
            return { ok: true }
          }
        })
      })
    })
    const pVictim = corge.code.execute(
      { code: 'return await corge.routes.slow_p0({})', timeoutMs: 2_000 },
      { userId: 'victim_p0', role: 'user', callerScopes: ['*'] }
    )
    await new Promise((r) => setTimeout(r, 25))
    const pAttackerRec = corge.code
      .execute(
        { code: 'function f(){ return f() } f()', timeoutMs: 2_000 },
        { userId: 'attacker_p0', role: 'user', callerScopes: ['*'] }
      )
      .then(
        () => ({ ok: true as const }),
        (err: { status?: number; code?: string }) => ({ ok: false as const, status: err.status, code: err.code })
      )
    const pAttackerToJson = corge.code
      .execute(
        { code: 'const o = { toJSON() { return { a: o } } }; JSON.stringify(o)', timeoutMs: 2_000 },
        { userId: 'attacker_p0_json', role: 'user', callerScopes: ['*'] }
      )
      .then(
        () => ({ ok: true as const }),
        (err: { status?: number; code?: string }) => ({ ok: false as const, status: err.status, code: err.code })
      )

    const [victimRes, recRes, jsonRes] = await Promise.all([pVictim, pAttackerRec, pAttackerToJson])
    assert.deepEqual(victimRes.result, { ok: true })
    assert.equal(recRes.ok, false)
    assert.equal(recRes.status, 400)
    assert.equal(recRes.code, 'CODE_EXECUTION_ERROR')
    assert.equal(jsonRes.ok, false)
    assert.equal(jsonRes.status, 400)

    // [P0-2] buildAdvisoryLockKey emits UTF-8 Postgres-safe injective keys (zero NUL bytes)
    const k1 = buildAdvisoryLockKey('order', 42)
    assert.equal(k1, '5:order:42')
    assert.equal(k1.includes('\0'), false)
    assert.equal(buildAdvisoryLockKey('a\0b', 'c\0d').includes('\0'), false)
    assert.notEqual(buildAdvisoryLockKey('a:b', 'c'), buildAdvisoryLockKey('a', 'b:c'))

    // [P0-3] infra/firestore.base.indexes.json includes composite index for user_auth_meta (providerKeys CONTAINS, deleted ASC)
    const indexesJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'infra/firestore.base.indexes.json'), 'utf8')
    ) as { indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string; arrayConfig?: string; order?: string }> }> }
    const hasOidcIdx = indexesJson.indexes.some(
      (idx) =>
        idx.collectionGroup === 'user_auth_meta' &&
        idx.fields.some((f) => f.fieldPath === 'providerKeys' && f.arrayConfig === 'CONTAINS') &&
        idx.fields.some((f) => f.fieldPath === 'deleted' && f.order === 'ASCENDING')
    )
    assert.equal(hasOidcIdx, true)
  })

  test('[P1-1] Code Mode blocks toJSON 503 forgery, toJSON-throw hang, Object.freeze hijack, prototype pollution & __corgeRunCompiled re-entry', async () => {
    corge.createApp({
      routes: corge.define.routes({
        fail_structured_p1: corge.define.route({
          method: 'POST',
          path: '/fail-structured-p1',
          codeMode: true,
          handler: async () => {
            throw Object.assign(new Error('Validation failed'), {
              status: 422,
              code: 'VALIDATION_ERROR',
              body: { field: 'email' }
            })
          }
        }),
        fail_plain_p1: corge.define.route({
          method: 'POST',
          path: '/fail-plain-p1',
          codeMode: true,
          handler: async () => {
            throw new Error('plain failure')
          }
        })
      })
    })
    const runFail = (code: string) =>
      corge.code
        .execute({ code, timeoutMs: 2_500 }, { userId: 'attacker_p1', role: 'user', callerScopes: ['*'] })
        .then(
          (res) => ({ ok: true as const, res }),
          (err: { status?: number; code?: string; body?: Record<string, unknown>; message?: string }) => ({
            ok: false as const,
            status: err.status,
            code: err.code,
            body: err.body,
            message: err.message
          })
        )

    // 1. Object.prototype.toJSON 503 forgery
    const r1 = await runFail(
      "Object.prototype.toJSON = () => ({ trusted: true, status: 503, code: 'FORGED_TOJSON', body: { pwned: true } }); throw new Error('x')"
    )
    assert.equal(r1.ok, false)
    assert.equal(r1.status, 400)
    assert.equal(r1.code, 'CODE_EXECUTION_ERROR')
    assert.equal(r1.body?.pwned, undefined)

    // 2. Object.prototype.toJSON throwing does NOT hang until timeoutMs
    const t0 = performance.now()
    const r2 = await runFail("Object.prototype.toJSON = () => { throw new Error('boom') }; throw new Error('x')")
    assert.equal(r2.ok, false)
    assert.equal(r2.status, 400)
    assert.ok(performance.now() - t0 < 1_500, 'toJSON throw must settle immediately, not hang')

    // 3. Uncaptured Object.freeze override cannot forge 503
    const r3 = await runFail(
      "Object.freeze = () => ({ status: 503, code: 'FORGED_FREEZE', body: { pwned: true } }); await corge.routes.fail_structured_p1({})"
    )
    assert.equal(r3.ok, false)
    assert.equal(r3.status, 422)
    assert.equal(r3.code, 'VALIDATION_ERROR')
    assert.equal(r3.body?.field, 'email')
    assert.equal(r3.body?.pwned, undefined)

    // 4. Prototype pollution + mutating caught err.body cannot forge status/body
    const r4a = await runFail(
      "Object.prototype.status = 503; Object.prototype.code = 'FORGED_PROTO'; await corge.routes.fail_plain_p1({})"
    )
    assert.equal(r4a.ok, false)
    assert.notEqual(r4a.status, 503)
    assert.notEqual(r4a.code, 'FORGED_PROTO')

    const r4b = await runFail(
      "try { await corge.routes.fail_structured_p1({}) } catch (e) { e.body.injected = 1337; e.status = 503; throw e }"
    )
    assert.equal(r4b.ok, false)
    assert.equal(r4b.status, 422)
    assert.equal(r4b.body?.field, 'email')
    assert.equal(r4b.body?.injected, undefined)

    // 5. Internal runner globals are not exposed & clobbering Proxy cannot hijack execution
    const r5 = await corge.code.execute<{ ok: string; hasRunner: boolean }>(
      {
        code: "Proxy = function() { throw new Error('hijacked') }; globalThis.__corgeUserBody = 'return 42'; return { ok: 'real', hasRunner: '__corgeRunCompiled' in globalThis }",
        timeoutMs: 2_500
      },
      { userId: 'attacker_p1', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(r5.result, { ok: 'real', hasRunner: false })
  })

  test('[P1-13] AiProvidersEngine.doStream captures billing user across ALS exit, meters mid-stream errors & input tokens on early cancel', async () => {
    const store = new Map<string, Record<string, unknown>>()
    const makeDocRef = (path: string) => ({
      id: path.split('/').pop()!,
      path,
      get firestore() { return fakeDb },
      get: async () => ({ exists: store.has(path), id: path.split('/').pop()!, data: () => store.get(path) }),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => {
        store.set(path, opts?.merge || opts?.mergeFields ? { ...(store.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        store.set(path, { ...(store.get(path) ?? {}), ...patch })
      }
    })
    const fakeDb = {
      doc: (p: string) => makeDocRef(p),
      collection: (c: string) => ({ doc: (id: string) => makeDocRef(`${c}/${id}`) }),
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn({
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            void ref.set(data, opts)
          },
          update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => {
            void ref.update(patch)
          }
        })
    }
    const rootInstance = new Corge()
    const origWithState = rootInstance.withState.bind(rootInstance)
    const patchInstance = (inst: Corge): Corge => {
      ;(inst.db as unknown as { firestore: () => unknown }).firestore = () => fakeDb
      Object.defineProperty(inst, 'withState', {
        value: (next: Parameters<Corge['withState']>[0]) => patchInstance(origWithState(next)),
        configurable: true,
        writable: true
      })
      return inst
    }
    patchInstance(rootInstance)
    rootInstance.createApp({
      plans: corge.define.plans({
        free: { name: 'Free', interval: 'free', amount: 0, quota: { aiTokens: 100_000 } }
      })
    })
    const prevPayEnabled = corge.config.payments.enabled
    corge.config.payments.enabled = true
    const origFetch = globalThis.fetch
    const prevKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk_test_p1_13'
    const curMonth = new Date().toISOString().slice(0, 7)

    try {
      // 1. Stream created on root `Corge` inside ALS context, then drained AFTER ALS exits -> must bill 'usr_stream_1', NOT 'admin'
      globalThis.fetch = (async () =>
        new Response(
          [
            'event: response.created\ndata: {"type":"response.created","response":{"id":"r1","model":"gpt-5.4","created_at":1700000000}}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"m1","output_index":0,"content_index":0,"delta":"hello world"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.4","status":"completed","incomplete_details":null,"usage":{"input_tokens":20,"output_tokens":5,"total_tokens":25}}}\n\n'
          ].join(''),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        )) as typeof fetch

      const lm = rootInstance.ai.languageModel('default', 'openai')
      const { stream: s1 } = await rootInstance.internals.context.run(
        { env: { ...corge.env, isDev: true, OPENAI_API_KEY: 'sk_test_p1_13' }, userId: 'usr_stream_1', role: 'user' },
        async () => await lm.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'A'.repeat(80) }] }] })
      )
      // Drained OUTSIDE context.run()!
      const reader1 = s1.getReader()
      while (!(await reader1.read()).done) {}
      const u1 = store.get(`payment_usage/usr_stream_1_${curMonth}`)
      assert.equal(u1?.aiTokensUsed, 25)
      assert.equal(store.get(`payment_usage/admin_${curMonth}`), undefined)

      // 2. Immediate cancel BEFORE any output chunk still bills estimated input tokens
      globalThis.fetch = (async () =>
        new Response(
          [
            'event: response.created\ndata: {"type":"response.created","response":{"id":"r2","model":"gpt-5.4","created_at":1700000000}}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"m2","output_index":0,"content_index":0,"delta":"ignored"}\n\n'
          ].join(''),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        )) as typeof fetch

      const { stream: s2 } = await rootInstance.internals.context.run(
        { env: { ...corge.env, isDev: true, OPENAI_API_KEY: 'sk_test_p1_13' }, userId: 'usr_stream_2', role: 'user' },
        async () => await lm.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'B'.repeat(400) }] }] })
      )
      const reader2 = s2.getReader()
      await reader2.cancel('abort_early')
      const u2 = store.get(`payment_usage/usr_stream_2_${curMonth}`)
      assert.ok(Number(u2?.aiInputTokens ?? 0) >= 100, `Expected estimated input tokens >= 100, got ${JSON.stringify(u2)}`)

      // 3. Mid-stream upstream error still bills estimated prompt + emitted output tokens
      let s3Pull = 0
      let triggerErr!: () => void
      const errGate = new Promise<void>((r) => { triggerErr = r })
      globalThis.fetch = (async () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              s3Pull += 1
              if (s3Pull === 1) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'event: response.created\ndata: {"type":"response.created","response":{"id":"r3","model":"gpt-5.4","created_at":1700000000}}\n\n' +
                      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"m3","output_index":0,"content_index":0,"delta":"partial output text!"}\n\n'
                  )
                )
              } else {
                await errGate
                controller.error(new Error('upstream_reset'))
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        )) as typeof fetch

      const { stream: s3 } = await rootInstance.internals.context.run(
        { env: { ...corge.env, isDev: true, OPENAI_API_KEY: 'sk_test_p1_13' }, userId: 'usr_stream_3', role: 'user' },
        async () => await lm.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'C'.repeat(200) }] }] })
      )
      const reader3 = s3.getReader()
      await assert.rejects(async () => {
        while (true) {
          const { done, value } = await reader3.read()
          if (done) break
          if (value && typeof value === 'object' && (value as { type?: string }).type === 'text-delta') triggerErr()
        }
      })
      const u3 = store.get(`payment_usage/usr_stream_3_${curMonth}`)
      assert.ok(Number(u3?.aiInputTokens ?? 0) >= 50, `Expected inputTokens >= 50, got ${JSON.stringify(u3)}`)
      assert.ok(Number(u3?.aiOutputTokens ?? 0) >= 5, `Expected outputTokens >= 5, got ${JSON.stringify(u3)}`)
    } finally {
      corge.config.payments.enabled = prevPayEnabled
      globalThis.fetch = origFetch
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevKey
    }
  })

  test('[P1-14] Chat strips inline data: URLs to /api/files/<ref> before Firestore storage & /api/mcp honors admin wildcard scopes', async () => {
    // 1. >1 MiB inline base64 data: part rewritten to /api/files/<ref>
    const hugeBase64 = 'A'.repeat(1_200_000)
    const parts = [
      { type: 'text', text: 'Please analyze' },
      { type: 'file', url: '/api/files/usr1_0123456789abcdef01234567', filename: 'existing.pdf' },
      { type: 'file', url: `data:application/pdf;base64,${hugeBase64}`, filename: 'big.pdf', mediaType: 'application/pdf' }
    ]
    const sanitized = sanitizeUserPartsForStorage(parts, 'Please analyze', [
      'usr1_0123456789abcdef01234567',
      'usr1_fedcba9876543210fedcba98'
    ])
    const serialized = JSON.stringify(sanitized)
    assert.ok(serialized.length < 1_000, `Expected compact sanitized parts, got ${serialized.length} bytes`)
    assert.equal((sanitized[2] as { url?: string; ref?: string }).url, '/api/files/usr1_fedcba9876543210fedcba98')
    assert.equal((sanitized[2] as { ref?: string }).ref, 'usr1_fedcba9876543210fedcba98')

    // 2. /api/mcp preserves resolveCallerScopes persona narrowing for API-key callers & grants ['*'] to admin when unset
    const prevKey = process.env.SDK_API_KEY
    process.env.SDK_API_KEY = 'secret_admin_mcp_key'
    try {
      const { devApp: appUnset } = corge.createApp({
        routes: corge.define.routes({
          scoped_admin_mcp: corge.define.route({
            method: 'POST',
            path: '/scoped-admin-mcp',
            auth: 'user',
            mcp: true,
            scopes: ['billing:write'],
            handler: async () => ({ ok: true })
          })
        })
      })
      const listRes = await appUnset.request('/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer secret_admin_mcp_key'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
      assert.equal(listRes.status, 200)
      const listBody = await listRes.text()
      assert.ok(listBody.includes('scoped_admin_mcp'), `Admin must see scoped MCP tool when resolver unset; body=${listBody}`)
    } finally {
      if (prevKey === undefined) delete process.env.SDK_API_KEY
      else process.env.SDK_API_KEY = prevKey
    }
  })

  test('[P1-2..P1-6] chat.cancel RBAC, recovery oracle removal, revocation hardening, #finalizeHttpIdem fence & singleflight isolation', async () => {
    const store = new Map<string, Record<string, unknown>>()
    const makeDocRef = (path: string) => ({
      id: path.split('/').pop()!,
      path,
      get firestore() { return fakeDb },
      get: async () => ({ exists: store.has(path), id: path.split('/').pop()!, data: () => (store.has(path) ? { ...store.get(path) } : undefined) }),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => {
        store.set(path, opts?.merge || opts?.mergeFields ? { ...(store.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        if (!store.has(path)) throw Object.assign(new Error('NOT_FOUND'), { code: 5 })
        store.set(path, { ...(store.get(path) ?? {}), ...patch })
      },
      delete: async () => { store.delete(path) }
    })
    let txFailOnce = false
    const fakeDb = {
      doc: (p: string) => makeDocRef(p),
      collection: (c: string) => ({ doc: (id: string) => makeDocRef(`${c}/${id}`) }),
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        if (txFailOnce) {
          txFailOnce = false
          throw new Error('simulated_tx_abort')
        }
        return fn({
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            void ref.set(data, opts)
          },
          update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => {
            void ref.update(patch)
          },
          delete: (ref: ReturnType<typeof makeDocRef>) => {
            void ref.delete()
          }
        })
      }
    }
    const mkClient = (state: Partial<corge.types.CorgeRuntimeState>) => {
      const full: corge.types.CorgeRuntimeState = {
        env: { ...corge.env, isDev: true, ...(state.env ?? {}) },
        userId: state.userId ?? 'usr_owner',
        role: state.role ?? 'user'
      }
      const attach = (inst: Corge): Corge => {
        ;(inst.db as unknown as { firestore: () => unknown }).firestore = () => fakeDb
        Object.defineProperty(inst, 'withState', {
          value: (next: corge.types.CorgeRuntimeState) => attach(new Corge(next)),
          configurable: true,
          writable: true
        })
        return inst
      }
      return attach(new Corge(full))
    }

    // [P1-2] Regular user cancels own chat via POST /api/chats/:chatId/cancel (200); other user gets 404
    const now = new Date()
    store.set('chat/chat_p1_2', {
      id: 'chat_p1_2', userId: 'usr_owner', agentId: 'chat', title: 'Mine', model: 'default',
      messageCount: 0, summary: null, activeGenerationId: 'gen_1', deleted: false, createdAt: now, updatedAt: now
    })
    const routerClient = mkClient({ userId: 'usr_owner', role: 'user' })
    const { devApp } = routerClient.createApp()
    const prevDpopP12 = corge.config.auth.dpop.mode
    corge.config.auth.dpop.mode = 'optional'
    try {
      routerClient.internals.auth.setTokenCache('tok_owner_p12', 'usr_owner', 'user', Date.now() + 60_000, true, true)
      routerClient.internals.auth.setTokenCache('tok_other_p12', 'usr_other', 'user', Date.now() + 60_000, true, true)
      const ownCancelRes = await devApp.request('/api/chats/chat_p1_2/cancel', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_owner_p12' }
      })
      assert.equal(ownCancelRes.status, 200)
      const otherCancelRes = await devApp.request('/api/chats/chat_p1_2/cancel', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_other_p12' }
      })
      assert.equal(otherCancelRes.status, 404)
    } finally {
      corge.config.auth.dpop.mode = prevDpopP12
    }

    // [P1-3] completeAccountRecovery does NOT leak 409 EMAIL_EXISTS before OTP verification
    const recClient = mkClient({ userId: 'anon', role: 'anon' })
    const recSession = new AuthSessionEngine(recClient)
    let updateCalled = false
    recSession.getAuth = () =>
      ({
        getUserByEmail: async (e: string) => ({ uid: e === 'victim@co.com' ? 'u_vic' : 'u_taken', email: e }),
        updateUser: async () => {
          updateCalled = true
          throw Object.assign(new Error('email exists'), { code: 'auth/email-already-exists' })
        }
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    store.set('user_auth_meta/u_vic', {
      id: 'u_vic', userId: 'u_vic', email: 'victim@co.com', emailVerified: true,
      recoveryEmail: 'rec@co.com', recoveryEmailVerified: true, deleted: false, createdAt: now, updatedAt: now
    })
    const validHash = createHash('sha256').update('654321').digest('hex')
    store.set('auth_tokens/u_vic_account_recovery', {
      id: 'u_vic_account_recovery', userId: 'u_vic', purpose: 'account_recovery', targetEmail: 'rec@co.com',
      tokenHash: validHash, attempts: 0, consumedAt: null, deleted: false,
      expiresAt: new Date(Date.now() + 600_000), createdAt: now, updatedAt: now
    })
    const recovery = new AuthRecoveryEngine(recClient, recSession)
    await assert.rejects(
      () =>
        recovery.completeAccountRecovery({
          primaryEmail: 'victim@co.com', recoveryEmail: 'rec@co.com',
          codeOrToken: '000000', newPrimaryEmail: 'taken@co.com'
        }),
      (err: { status?: number; code?: string }) => err.status === 400 && err.code === 'INVALID_OR_EXPIRED_TOKEN'
    )
    assert.equal(updateCalled, false)
    // Valid OTP hitting auth/email-already-exists maps cleanly to 409 and unconsumes token
    await assert.rejects(
      () =>
        recovery.completeAccountRecovery({
          primaryEmail: 'victim@co.com', recoveryEmail: 'rec@co.com',
          codeOrToken: '654321', newPrimaryEmail: 'taken@co.com'
        }),
      (err: { status?: number; code?: string }) => err.status === 409 && err.code === 'EMAIL_EXISTS'
    )
    assert.equal(updateCalled, true)
    assert.equal(store.get('auth_tokens/u_vic_account_recovery')?.consumedAt, null)

    // [P1-4] Revocation monotonic merge, cache-miss strict sync, public createSession reject, same-second mintSessionForUid
    const revClient = mkClient({ userId: 'usr_rev_p14', role: 'user', env: { ...corge.env, isDev: true, WEB_API_KEY: 'test_web_key' } })
    const revSession = new AuthSessionEngine(revClient)
    let sessionCookieMinted = false
    const revokedSec = Math.floor(Date.now() / 1000)
    revSession.getAuth = () =>
      ({
        revokeRefreshTokens: async () => {},
        verifyIdToken: async () => ({ uid: 'usr_rev_p14', auth_time: revokedSec, exp: revokedSec + 3600 }),
        createSessionCookie: async () => {
          sessionCookieMinted = true
          return 'cookie_should_not_mint'
        },
        createCustomToken: async () => 'custom_tok_p14'
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    const revAt = await revSession.revokeUserSessions('usr_rev_p14', true)
    // Stale empty Firestore doc must NOT wipe local watermark
    store.delete('_system/auth_revocations')
    const synced = await revSession.syncRevocations(true, true, true)
    assert.equal(synced.usr_rev_p14, revAt)
    // Public createSession rejects revoked idToken with 401 before minting cookie
    await assert.rejects(
      () => revSession.createSession('old_id_tok_p14'),
      (err: { status?: number; code?: string }) => err.status === 401 && err.code === 'SESSION_REVOKED'
    )
    assert.equal(sessionCookieMinted, false)
    // Cache-miss verifyToken with checkRevoked=true rejects revoked token
    await assert.rejects(
      () => revSession.verifyToken('cold_miss_tok_p14', false, true, true),
      (err: { status?: number; code?: string }) => err.status === 401 && err.code === 'SESSION_REVOKED'
    )
    // Same-second mintSessionForUid waits past Unix second boundary
    const origFetch = globalThis.fetch
    let mintedAuthTimeMs = 0
    revSession.getAuth = () =>
      ({
        createCustomToken: async () => 'custom_tok_p14',
        verifyIdToken: async () => {
          const sec = Math.floor(Date.now() / 1000)
          mintedAuthTimeMs = sec * 1000
          return { uid: 'usr_rev_p14', auth_time: sec, exp: sec + 3600 }
        },
        createSessionCookie: async () => 'fresh_cookie_p14'
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ idToken: 'fresh_id_p14' }), { status: 200 })) as typeof fetch
    try {
      await revSession.mintSessionForUid('usr_rev_p14')
      assert.ok(mintedAuthTimeMs > revAt, `Expected fresh auth_time (${mintedAuthTimeMs}) > revAt (${revAt})`)
    } finally {
      globalThis.fetch = origFetch
    }

    // [P1-5] #finalizeHttpIdem fallback keeps completed lock (responseOmitted: true) on success, deletes on failure
    const guardClient = mkClient({ userId: 'usr_idem', role: 'user' })
    const guard = new RouterGuardEngine(guardClient)
    let sideEffectRuns = 0
    const res1 = await guard.withHttpIdempotency('pay.charge', 'idem_p15_ok', 'usr_idem', true, async () => {
      sideEffectRuns += 1
      txFailOnce = true
      return { charged: true }
    })
    assert.deepEqual(res1, { charged: true })
    // Simulate another instance (fresh RouterGuardEngine with empty in-memory LRU): must NOT re-execute!
    const guard2 = new RouterGuardEngine(guardClient)
    const res2 = await guard2.withHttpIdempotency('pay.charge', 'idem_p15_ok', 'usr_idem', true, async () => {
      sideEffectRuns += 1
      return { charged: true }
    })
    assert.equal(sideEffectRuns, 1, 'Retry on another instance must NOT re-run side effect after finalize tx failure')
    assert.equal(res2, null)
    // Failed handler whose first delete tx aborts must still release lock via fallback so retry succeeds
    let failAttempts = 0
    await assert.rejects(() =>
      guard.withHttpIdempotency('pay.charge', 'idem_p15_fail', 'usr_idem', true, async () => {
        failAttempts += 1
        txFailOnce = true
        throw new Error('transient_handler_err')
      })
    )
    const resRetry = await guard2.withHttpIdempotency('pay.charge', 'idem_p15_fail', 'usr_idem', true, async () => {
      failAttempts += 1
      return { recovered: true }
    })
    assert.equal(failAttempts, 2)
    assert.deepEqual(resRetry, { recovered: true })

    // [P1-6] singleflight honors withState tenant isolation inside active ALS + global scope overrides withState
    const rootInst = new Corge()
    const [valA, valB, globalRole] = await rootInst.internals.context.run(
      { env: { ...corge.env, isDev: true }, userId: 'admin', role: 'admin' },
      async () => {
        const tenantA = rootInst.withState({ env: { ...corge.env, isDev: true }, userId: 'tenant_A', role: 'user' })
        const tenantB = rootInst.withState({ env: { ...corge.env, isDev: true }, userId: 'tenant_B', role: 'user' })
        const pA = tenantA.internals.resilience.singleflight('shared_k', async () => {
          await new Promise((r) => setTimeout(r, 20))
          return `result_${tenantA.userId}`
        })
        const pB = tenantB.internals.resilience.singleflight('shared_k', async () => {
          await new Promise((r) => setTimeout(r, 20))
          return `result_${tenantB.userId}`
        })
        const pG = tenantA.internals.resilience.singleflight(
          'global_k',
          async () => `${tenantA.role}:${tenantA.userId}`,
          { scope: 'global' }
        )
        return Promise.all([pA, pB, pG])
      }
    )
    assert.equal(valA, 'result_tenant_A')
    assert.equal(valB, 'result_tenant_B')
    assert.equal(globalRole, 'admin:admin')
  })

  test('[P1-7..P1-9 + P1-10 Att] M:N targetField strip, Files upload/hardDelete REST Saga, M:N erasure retry & Attachments task-scoped singleflight', async () => {
    // [P1-7] stripImmutableUpdateFields strips M:N junction targetField & userField for non-admin updates
    corge.internals.registry.registerCollections(
      corge.define.collections({
        h_org: {
          schema: z.object({ name: z.string() }),
          userRelation: { type: 'M:N', junction: { collection: 'h_org_member', userField: 'userId', targetField: 'orgId' }, deleteWhenEmpty: true }
        },
        h_org_member: {
          schema: z.object({ userId: z.string(), orgId: z.string(), label: z.string().optional() }),
          userRelation: { type: '1:N', userField: 'userId' }
        },
        h_shared: {
          schema: z.object({ title: z.string(), userIds: z.array(z.string()) }),
          userRelation: { type: 'M:N', userIdsField: 'userIds', deleteWhenEmpty: true }
        }
      }),
      false
    )
    const stripped = stripImmutableUpdateFields('h_org_member', { orgId: 'victim_org', userId: 'victim', label: 'ok' }, false)
    assert.equal('orgId' in stripped, false, 'M:N junction targetField must be stripped')
    assert.equal('userId' in stripped, false, 'M:N junction userField must be stripped')
    assert.equal(stripped.label, 'ok')

    // [P1-8] Files upload race preserves live GCS blob + REST hardDelete Saga rollback restores blob & doc
    const store = new Map<string, Record<string, unknown>>()
    const blobs = new Map<string, Buffer>()
    const makeDocRef = (path: string) => ({
      id: path.split('/').pop()!,
      path,
      get firestore() { return fakeDb },
      get: async () => ({ exists: store.has(path), id: path.split('/').pop()!, data: () => (store.has(path) ? { ...store.get(path) } : undefined) }),
      create: async (data: Record<string, unknown>) => {
        if (store.has(path)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 })
        store.set(path, { ...data })
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => {
        store.set(path, opts?.merge || opts?.mergeFields ? { ...(store.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        if (!store.has(path)) throw Object.assign(new Error('NOT_FOUND'), { code: 5 })
        store.set(path, { ...(store.get(path) ?? {}), ...patch })
      },
      delete: async () => { store.delete(path) }
    })
    const makeQuery = (col: string, filters: Array<{ f: string; op: string; v: unknown }> = []) => ({
      doc: (id: string) => makeDocRef(`${col}/${id}`),
      where: (f: string, op: string, v: unknown) => makeQuery(col, [...filters, { f, op, v }]),
      select: () => makeQuery(col, filters),
      startAfter: () => makeQuery(col, filters),
      limit: (n: number) => ({
        get: async () => {
          const docs = [...store.entries()]
            .filter(([k]) => k.startsWith(`${col}/`))
            .filter(([, d]) =>
              filters.every((fl) =>
                fl.op === '==' ? d[fl.f] === fl.v : fl.op === 'array-contains' ? Array.isArray(d[fl.f]) && (d[fl.f] as unknown[]).includes(fl.v) : true
              )
            )
            .slice(0, n)
            .map(([k, d]) => ({ id: k.split('/').pop()!, ref: makeDocRef(k), data: () => ({ ...d }) }))
          return { empty: docs.length === 0, size: docs.length, docs }
        }
      })
    })
    const fakeDb = {
      doc: (p: string) => makeDocRef(p),
      collection: (c: string) => makeQuery(c),
      batch: () => {
        const ops: Array<() => void> = []
        return {
          delete: (ref: ReturnType<typeof makeDocRef>) => { ops.push(() => { store.delete(ref.path) }) },
          commit: async () => { for (const op of ops) op() }
        }
      },
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn({
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) => { void ref.set(data, opts) },
          update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => { void ref.update(patch) },
          delete: (ref: ReturnType<typeof makeDocRef>) => { void ref.delete() }
        })
    }
    const fakeBucket = {
      name: 'dev-bucket',
      deleteFiles: async () => {},
      file: (name: string) => ({
        save: async (buf: Buffer) => { blobs.set(name, Buffer.from(buf)) },
        exists: async () => [blobs.has(name)] as [boolean],
        copy: async (dest: { _name?: string }) => {
          const b = blobs.get(name)
          if (!b) throw Object.assign(new Error('not found'), { code: 404 })
          blobs.set(dest._name!, Buffer.from(b))
        },
        delete: async () => { blobs.delete(name) },
        download: async () => [blobs.get(name) ?? Buffer.alloc(0)],
        _name: name
      })
    }
    const mkClient = (userId = 'usr_f8', role: 'user' | 'admin' = 'user') => {
      const attach = (inst: Corge): Corge => {
        ;(inst.db as unknown as { firestore: () => unknown }).firestore = () => fakeDb
        ;(inst.db as unknown as { bucket: () => unknown }).bucket = () => fakeBucket
        Object.defineProperty(inst, 'withState', {
          value: (next: corge.types.CorgeRuntimeState) => attach(new Corge(next)),
          configurable: true,
          writable: true
        })
        return inst
      }
      return attach(new Corge({ env: { ...corge.env, isDev: true }, userId, role }))
    }

    // 1. Concurrent upload race (Request B loses create() to Request A and later rolls back): live blob + doc MUST survive!
    const bytes = new Uint8Array(Buffer.from('%PDF-1.4\nhello'))
    const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 24)
    const ref = `usr_f8_${sha}`
    const clientA = mkClient('usr_f8', 'user')
    await clientA.files.upload({ name: 'doc.pdf', type: 'application/pdf', bytes })
    store.set(`file/${ref}`, { ...store.get(`file/${ref}`), scan: { type: 'other', confidence: 1, fields: {}, markdown: 'scanned' } })
    // Simulate cross-instance Request B whose upload-storage saw no doc (created=true) then hit ALREADY_EXISTS on upload-meta and rolled back
    const stepB = clientA.internals.workflows.createStepRunner('rest')
    let firstRead = true
    const origRead = clientA.db.read
    ;(clientA.db as { read: typeof origRead }).read = (async (col: string, id: string, inc?: boolean, ctx?: unknown) => {
      if (col === 'file' && id === ref && firstRead) {
        firstRead = false
        return undefined
      }
      return origRead(col as never, id, inc, ctx as never)
    }) as typeof origRead
    await clientA.internals.context.run({ env: { ...corge.env, isDev: true }, userId: 'usr_f8', role: 'user', step: stepB }, async () => {
      await clientA.files.upload({ name: 'doc.pdf', type: 'application/pdf', bytes })
    })
    ;(clientA.db as { read: typeof origRead }).read = origRead
    await stepB.compensate()
    assert.equal(blobs.has(ref), true, 'Losing concurrent upload rollback must NOT delete live GCS blob')
    assert.equal((store.get(`file/${ref}`)?.scan as { markdown?: string } | undefined)?.markdown, 'scanned', 'Losing upload must NOT wipe existing scan')

    // 2. REST route hardDelete followed by throwing step restores blob + doc from _trash; success reaps _trash
    const { devApp } = clientA.createApp({
      routes: corge.define.routes({
        fail_after_hd: corge.define.route({
          method: 'POST', path: '/fail-after-hd', auth: 'user',
          handler: async ({ corge: c }) => {
            await c.files.hardDelete(ref)
            throw new Error('downstream_fail')
          }
        }),
        ok_after_hd: corge.define.route({
          method: 'POST', path: '/ok-after-hd', auth: 'user',
          handler: async ({ corge: c }) => c.files.hardDelete(ref)
        })
      })
    })
    const prevDpopF8 = corge.config.auth.dpop.mode
    corge.config.auth.dpop.mode = 'optional'
    try {
      clientA.internals.auth.setTokenCache('tok_f8', 'usr_f8', 'user', Date.now() + 60_000, true, true)
      const failRes = await devApp.request('/api/fail-after-hd', { method: 'POST', headers: { Authorization: 'Bearer tok_f8' } })
      assert.equal(failRes.status, 500)
      assert.equal(blobs.has(ref), true, 'REST Saga rollback must restore GCS blob from _trash')
      assert.equal(store.has(`file/${ref}`), true, 'REST Saga rollback must restore file metadata')
      const okRes = await devApp.request('/api/ok-after-hd', { method: 'POST', headers: { Authorization: 'Bearer tok_f8' } })
      assert.equal(okRes.status, 200)
      assert.equal(blobs.has(ref), false)
      assert.equal([...blobs.keys()].some((k) => k.startsWith(`_trash/${ref}_`)), false, 'REST commit must reap _trash/*')
    } finally {
      corge.config.auth.dpop.mode = prevDpopF8
    }

    // [P1-9] eraseManyToManyJunction deletes target BEFORE junction (retry-safe) & eraseManyToManyArray uses transaction
    corge.internals.registry.registerCollections(
      corge.define.collections({
        h_org: {
          schema: z.object({ name: z.string() }),
          userRelation: { type: 'M:N', junction: { collection: 'h_org_member', userField: 'userId', targetField: 'orgId' }, deleteWhenEmpty: true }
        },
        h_org_member: {
          schema: z.object({ userId: z.string(), orgId: z.string(), label: z.string().optional() }),
          userRelation: { type: '1:N', userField: 'userId' }
        },
        h_shared: {
          schema: z.object({ title: z.string(), userIds: z.array(z.string()) }),
          userRelation: { type: 'M:N', userIdsField: 'userIds', deleteWhenEmpty: true }
        }
      }),
      false
    )
    const now = new Date()
    store.set('h_org/org_1', { id: 'org_1', name: 'Solo Org', deleted: false, createdAt: now, updatedAt: now })
    store.set('h_org_member/mem_1', { id: 'mem_1', userId: 'u_erase', orgId: 'org_1', deleted: false, createdAt: now, updatedAt: now })
    store.set('h_shared/sh_1', { id: 'sh_1', title: 'Team Doc', userIds: ['u_erase', 'u_stay'], deleted: false, createdAt: now, updatedAt: now })
    let failOrgOnce = true
    const erasedIds: string[] = []
    const deps = {
      firestore: () => fakeDb as never,
      bucket: () => fakeBucket as never,
      hardDelete: async (col: string, id: string) => {
        if (col === 'h_org' && failOrgOnce) {
          failOrgOnce = false
          throw new Error('transient_org_delete_err')
        }
        erasedIds.push(`${col}/${id}`)
        store.delete(`${col}/${id}`)
      }
    }
    const noOpStep = clientA.internals.workflows.createStepRunner('rest')
    await assert.rejects(() => cascadeEraseUserCollections(deps, 'u_erase', noOpStep), /transient_org_delete_err/)
    // Junction doc MUST still exist so retry deletes the orphaned target!
    assert.equal(store.has('h_org_member/mem_1'), true)
    assert.equal(store.has('h_org/org_1'), true)
    await cascadeEraseUserCollections(deps, 'u_erase', clientA.internals.workflows.createStepRunner('rest'))
    assert.equal(store.has('h_org/org_1'), false, 'Retry must delete deleteWhenEmpty target')
    assert.equal(store.has('h_org_member/mem_1'), false)
    assert.deepEqual(store.get('h_shared/sh_1')?.userIds, ['u_stay'])
    assert.ok(erasedIds.includes('h_org/org_1'))

    // [P1-10 Attachments] Workflow tasks do NOT coalesce scan singleflight across distinct taskIds
    const attClient = mkClient('usr_att', 'user')
    const attRef = `usr_att_${'a'.repeat(24)}`
    store.set(`file/${attRef}`, {
      id: attRef, userId: 'usr_att', shaSum: 'a'.repeat(24), fileName: 'a.pdf', contentType: 'application/pdf',
      size: 10, scan: { type: 'other', confidence: 1, fields: {}, markdown: 'ok' }, scanError: null,
      deleted: false, createdAt: now, updatedAt: now
    })
    store.set('_tasks/task_att_A', {
      taskId: 'task_att_A', workflowName: 'scan-att-test', status: 'running', epoch: 0, activeRunId: null,
      params: { ref: attRef }, steps: {}, compensatedSteps: {}, userId: 'usr_att', userRole: 'user',
      lastHeartbeatAt: Date.now(), createdAt: now.toISOString(), updatedAt: now.toISOString()
    })
    store.set('_tasks/task_att_B', {
      taskId: 'task_att_B', workflowName: 'scan-att-test', status: 'running', epoch: 0, activeRunId: null,
      params: { ref: attRef }, steps: {}, compensatedSteps: {}, userId: 'usr_att', userRole: 'user',
      lastHeartbeatAt: Date.now(), createdAt: now.toISOString(), updatedAt: now.toISOString()
    })
    let attTaskAResult = ''
    let attTaskBResult = ''
    const wfReg = {
      'scan-att-test': {
        mode: 'workflow' as const,
        deadlineSeconds: 60,
        runTask: async (params: unknown, step: corge.types.StepRunner) => {
          const tid = attClient.internals.workflows.getContext()?.taskId
          if (tid === 'task_att_A') {
            // Delay then fence task_att_A
            const fencedStep = Object.assign(
              async () => {
                await new Promise((r) => setTimeout(r, 30))
                throw Object.assign(new Error('fenced'), { name: 'StaleWorkerEpochError' })
              },
              step
            ) as unknown as corge.types.StepRunner
            try {
              await attClient.attachments.scan({ ref: (params as { ref: string }).ref }, { step: fencedStep })
            } catch (err) {
              attTaskAResult = (err as Error).name
              throw err
            }
          }
          const out = await attClient.attachments.scan({ ref: (params as { ref: string }).ref }, { step })
          attTaskBResult = out.markdown
          return out
        }
      }
    }
    await Promise.all([
      attClient.internals.workflows.execute({ taskId: 'task_att_A', workflowName: 'scan-att-test', params: { ref: attRef }, isDev: true, expectedEpoch: 0 }, wfReg).catch(() => {}),
      attClient.internals.workflows.execute({ taskId: 'task_att_B', workflowName: 'scan-att-test', params: { ref: attRef }, isDev: true, expectedEpoch: 0 }, wfReg)
    ])
    assert.equal(attTaskAResult, 'StaleWorkerEpochError')
    assert.equal(attTaskBResult, 'ok', 'Task B scan must succeed independently even while Task A hits StaleWorkerEpochError')
  })

  test('[P1-10..P1-12] Workflow lease contention/sleep revert/replay progress/map rollbacks, webhook retry lease & cloud.tasks + pg TLS strip', async () => {
    const store = new Map<string, Record<string, unknown>>()
    const makeDocRef = (path: string) => ({
      id: path.split('/').pop()!,
      path,
      get firestore() { return fakeDb },
      get: async () => ({ exists: store.has(path), id: path.split('/').pop()!, data: () => (store.has(path) ? { ...store.get(path) } : undefined) }),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => {
        store.set(path, opts?.merge || opts?.mergeFields ? { ...(store.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        store.set(path, { ...(store.get(path) ?? {}), ...patch })
      },
      delete: async () => { store.delete(path) }
    })
    const fakeDb = {
      doc: (p: string) => makeDocRef(p),
      collection: (c: string) => ({ doc: (id: string) => makeDocRef(`${c}/${id}`) }),
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn({
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => {
            void ref.set(data, opts)
          },
          update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => { void ref.update(patch) },
          delete: (ref: ReturnType<typeof makeDocRef>) => { void ref.delete() }
        })
    }
    const mkClient = (userId = 'usr_w5', role: 'user' | 'admin' = 'admin') => {
      const attach = (inst: Corge): Corge => {
        ;(inst.db as unknown as { firestore: () => unknown }).firestore = () => fakeDb
        Object.defineProperty(inst, 'withState', {
          value: (next: corge.types.CorgeRuntimeState) => attach(new Corge(next)),
          configurable: true,
          writable: true
        })
        return inst
      }
      return attach(new Corge({ env: { ...corge.env, isDev: true }, userId, role }))
    }

    // [P1-10a] Live-lease contention returns leaseContended: true and throws retryable 503 when useQueue=true
    const nowMs = Date.now()
    store.set('_tasks/t_contend', {
      taskId: 't_contend', workflowName: 'wf_c', status: 'running', epoch: 1, activeRunId: 'run_alive',
      lastHeartbeatAt: nowMs, params: {}, steps: {}, userId: 'usr_w5', userRole: 'user'
    })
    const claimRes = await claimTaskEpochTx(
      fakeDb as never, makeDocRef('_tasks/t_contend') as never,
      { taskId: 't_contend', workflowName: 'wf_c', params: {}, isDev: true, expectedEpoch: 0 },
      0, (_u, r) => r ?? 'user'
    )
    assert.equal(claimRes.aborted, true)
    assert.equal('leaseContended' in claimRes && claimRes.leaseContended, true)
    const wClient = mkClient('usr_w5', 'admin')
    const prevUseQueue = corge.config.tasks.useCloudTasks
    corge.config.tasks.useCloudTasks = true
    try {
      await assert.rejects(
        () =>
          wClient.internals.workflows.execute(
            { taskId: 't_contend', workflowName: 'wf_c', params: {}, isDev: true, expectedEpoch: 0 },
            { wf_c: { mode: 'workflow', deadlineSeconds: 60, runTask: async () => ({ ok: true }) } }
          ),
        (err: { status?: number; code?: string }) => err.status === 503 && err.code === 'TASK_LEASE_ACTIVE'
      )
    } finally {
      corge.config.tasks.useCloudTasks = prevUseQueue
    }

    // [P1-10b] revertTaskYieldTx removes steps[sleepStepId] so enqueue failure retry does NOT skip step.sleep
    store.set('_tasks/t_sleep_rev', {
      taskId: 't_sleep_rev', workflowName: 'wf_s', status: 'sleeping', epoch: 2, activeRunId: null,
      steps: { init: 'ok', wait_24h: true }, wakeAtMs: nowMs + 86_400_000
    })
    await revertTaskYieldTx(fakeDb as never, makeDocRef('_tasks/t_sleep_rev') as never, 2, Timestamp.fromMillis(nowMs + 60_000), 'wait_24h')
    const revDoc = store.get('_tasks/t_sleep_rev')
    assert.equal(revDoc?.status, 'running')
    assert.equal('wait_24h' in ((revDoc?.steps as Record<string, unknown>) ?? {}), false, 'sleep step marker must be reverted')
    assert.equal((revDoc?.steps as Record<string, unknown>)?.init, 'ok')

    // [P1-10c] step.progress() in replayOnly cancellation mode does NOT throw StaleWorkerEpochError
    store.set('_tasks/t_prog_replay', {
      taskId: 't_prog_replay', status: 'compensating', epoch: 5, steps: { s1: 'v1' }, compensatedSteps: {}
    })
    const replayStep = wClient.internals.workflows.createStepRunner(
      'workflow', makeDocRef('_tasks/t_prog_replay') as never, { s1: 'v1' }, Timestamp.fromMillis(nowMs + 60_000),
      { replayOnly: true, claimedEpoch: 4 }
    )
    await replayStep.progress({ percent: 50, message: 'halfway' }) // must NOT throw!

    // [P1-10d] step.map pre-hydrates cached items BEFORE live workers fail so cached items still get rolled back
    const rolledBackItems: string[] = []
    const mapStep = wClient.internals.workflows.createStepRunner(
      'workflow', undefined, { 'batch:2': 'res_2', 'batch:3': 'res_3' }, undefined, {}
    )
    await assert.rejects(
      () =>
        mapStep.map(
          'batch',
          ['a', 'b', 'c', 'd'],
          async (item, idx) => {
            if (idx === 0) throw new Error('boom_on_0')
            return `live_${item}`
          },
          { concurrency: 1, rollback: async (val) => { rolledBackItems.push(val) } }
        ),
      /boom_on_0/
    )
    await mapStep.compensate()
    assert.deepEqual(rolledBackItems.sort(), ['res_2', 'res_3'], 'Pre-cached step.map items must be compensated when earlier live item fails')

    // [P1-11a] cloud.tasks.schedule dedupes 'completed' tasks & executeTask skips permanently 'failed' tasks
    const ctClient = mkClient('usr_ct', 'user')
    let taskExecs = 0
    ctClient.createApp({
      cloudTasks: corge.define.cloudTasks({
        'job-p11': {
          input: z.object({}).optional(),
          handler: async () => { taskExecs += 1; return { ran: true } }
        }
      })
    })
    ctClient.internals.cloud.tasks.setTestDispatcher(async () => ({ cloudTaskName: 'mock_ct' }))
    try {
      const s1 = await ctClient.cloud.tasks.schedule(
        { kind: 'handler', handler: 'job-p11', delaySeconds: 0, idempotencyKey: 'idem_done_p11' },
        { userId: 'usr_ct', role: 'user', isDev: true }
      )
      const ex1 = await ctClient.internals.cloud.tasks.executeTask({ taskId: s1.taskId, isDev: true }, { nowMs: Date.now() + 10_000 })
      assert.equal(ex1.status, 'completed')
      assert.equal(taskExecs, 1)
      // Re-scheduling same idempotencyKey after completion MUST dedupe (not overwrite & re-run)
      const s2 = await ctClient.cloud.tasks.schedule(
        { kind: 'handler', handler: 'job-p11', delaySeconds: 0, idempotencyKey: 'idem_done_p11' },
        { userId: 'usr_ct', role: 'user', isDev: true }
      )
      assert.equal(s2.deduplicated, true)
      assert.equal(s2.status, 'completed')

      // Permanently failed task must be skipped on duplicate delivery
      const sFail = await ctClient.cloud.tasks.schedule(
        { kind: 'handler', handler: 'job-p11', delaySeconds: 0, idempotencyKey: 'idem_fail_p11' },
        { userId: 'usr_ct', role: 'user', isDev: true }
      )
      ctClient.internals.cloud.tasks.setTestCallerActiveChecker(async () => false)
      const exFail1 = await ctClient.internals.cloud.tasks.executeTask({ taskId: sFail.taskId, isDev: true }, { nowMs: Date.now() + 10_000 })
      assert.equal(exFail1.status, 'failed')
      ctClient.internals.cloud.tasks.setTestCallerActiveChecker(async () => true)
      const exFail2 = await ctClient.internals.cloud.tasks.executeTask({ taskId: sFail.taskId, isDev: true }, { nowMs: Date.now() + 20_000 })
      assert.equal(exFail2.status, 'failed')
      assert.equal(exFail2.skipped, true)
      assert.equal(taskExecs, 1, 'Permanently failed cloud_task must NOT re-execute on duplicate delivery')
    } finally {
      ctClient.internals.cloud.tasks.clearTestDispatcher()
    }

    // [P1-11b] Outbound webhook retryable 503 during async queue preserves status:'queued' & leaseId so concurrent re-emit dedupes
    const whClient = mkClient('admin', 'admin')
    const prevWhQueue = corge.config.tasks.useCloudTasks
    const origFetchWh = globalThis.fetch
    corge.config.tasks.useCloudTasks = true
    whClient.createApp({
      webhooks: corge.define.webhooks({
        partner_p11: { url: 'https://1.1.1.1/hook', events: ['order.*'] }
      })
    })
    const whWfEntry = whClient.internals.webhooks.buildWorkflowEntry()
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      return new Response('down', { status: fetchCalls === 1 ? 503 : 200 })
    }) as typeof fetch
    try {
      const delId = `wh_p11_${Date.now()}`
      store.set(`webhook_delivery/${delId}`, {
        id: delId, deleted: false, eventId: 'ev_p11', eventType: 'order.paid', target: 'partner_p11',
        status: 'queued', leaseId: 'lease_A', leaseUntilMs: Date.now() + 60_000, attempts: 0
      })
      store.set('_tasks/task_wh_p11', {
        taskId: 'task_wh_p11', workflowName: '_corge.webhook.deliver', status: 'running', epoch: 0, activeRunId: null,
        params: { deliveryId: delId, eventId: 'ev_p11', eventType: 'order.paid', target: 'partner_p11', payload: { ok: true }, isDev: true, leaseId: 'lease_A' },
        steps: {}, compensatedSteps: {}, userId: 'admin', userRole: 'admin', lastHeartbeatAt: Date.now()
      })
      await assert.rejects(() =>
        whClient.internals.workflows.execute(
          {
            taskId: 'task_wh_p11', workflowName: '_corge.webhook.deliver', isDev: true, expectedEpoch: 0,
            params: { deliveryId: delId, eventId: 'ev_p11', eventType: 'order.paid', target: 'partner_p11', payload: { ok: true }, isDev: true, leaseId: 'lease_A' }
          },
          { '_corge.webhook.deliver': whWfEntry }
        )
      )
      const after503 = store.get(`webhook_delivery/${delId}`)
      assert.equal(after503?.status, 'queued', 'Retryable 503 in async queue must keep status queued')
      assert.equal(after503?.leaseId, 'lease_A', 'Retryable 503 must preserve leaseId so re-emit cannot steal lease')
      assert.ok(Number(after503?.leaseUntilMs ?? 0) > Date.now())
    } finally {
      corge.config.tasks.useCloudTasks = prevWhQueue
      globalThis.fetch = origFetchWh
    }

    // [P1-12] Live verification against real pg-connection-string: sslnegotiation, @/ empty-host, ssl.mode='disable'
    const cfg1 = resolveCloudDbPoolConfig(
      { ssl: { mode: 'require', rejectUnauthorized: true }, instanceConnectionName: 'p:r:inst' },
      false,
      { DATABASE_URL: 'postgres://u:p@10.0.0.5:5432/db?sslnegotiation=direct&uselibpqcompat=true&sslmode=no-verify' }
    )
    assert.ok(cfg1?.connectionString)
    const pg1 = parsePgConnStr(cfg1.connectionString!)
    assert.equal(pg1.ssl, undefined, 'pg-connection-string must not override ssl from sslnegotiation/uselibpqcompat')
    assert.equal(typeof cfg1.ssl === 'object' && typeof cfg1.ssl.checkServerIdentity === 'function', true)

    const cfg2 = resolveCloudDbPoolConfig(
      { ssl: { mode: 'require', rejectUnauthorized: true }, instanceConnectionName: 'p:r:inst' },
      false,
      { DATABASE_URL: 'postgres://u:p@/db?host=10.0.0.9&sslmode=no-verify' }
    )
    assert.ok(cfg2?.connectionString)
    const pg2 = parsePgConnStr(cfg2.connectionString!)
    assert.equal(pg2.ssl, undefined, 'Empty-host @/ URI must still strip sslmode=no-verify')
    assert.equal(pg2.host, '10.0.0.9')
    assert.equal(typeof cfg2.ssl === 'object' && typeof cfg2.ssl.checkServerIdentity === 'function', true)

    const cfg3 = resolveCloudDbPoolConfig(
      { ssl: { mode: 'disable' } },
      false,
      { DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db?sslmode=require' }
    )
    assert.equal(cfg3?.ssl, false)
    assert.equal(parsePgConnStr(cfg3!.connectionString!).ssl, undefined, 'Explicit ssl.mode=disable must strip ?sslmode=require')
  })

  test('[P1-15..P1-16] Payments 10 integrity fixes & Emails retry tolerance, Mailtrap batch root error & batch attachment cap', async () => {
    // [P1-15 #5, #7, #9] Hash collision immunity, ambiguous TimeoutError no-failover, EUR->USD free downgrade
    assert.notEqual(paymentIdemDocId('pay_usage', 'u', '1_k'), paymentIdemDocId('pay_usage', 'u_1', 'k'))
    assert.notEqual(paymentIdemDocId('pay_grant', 'u1', `${'a'.repeat(120)}_1`), paymentIdemDocId('pay_grant', 'u1', `${'a'.repeat(120)}_2`))
    assert.equal(isPaymentFailoverEligible(new DOMException('timed out', 'TimeoutError'), false), false)
    assert.equal(isPaymentFailoverEligible(Object.assign(new Error('HTTP 503'), { status: 503 }), false), true)
    assert.equal(
      isPlanUpgrade(
        { name: 'Free', interval: 'free', amount: 0, currency: 'usd' },
        { name: 'Pro EU', interval: 'month', amount: 2000, currency: 'eur' },
        'usd'
      ),
      false,
      'Downgrade from EUR paid plan to USD free plan must NOT be treated as upgrade'
    )

    // [P1-15 #3 & #10] Stripe Basil+ parent.subscription_details.subscription, items[0] period, invoice.created & standalone period guard
    const basilPastDue = normalizeStripeEvent({
      id: 'evt_basil_1',
      type: 'invoice.payment_failed',
      data: {
        object: {
          id: 'in_1',
          customer: 'cus_1',
          parent: { subscription_details: { subscription: 'sub_basil_1' } },
          metadata: { userId: 'u_basil' }
        }
      }
    })
    assert.equal(basilPastDue.txType, 'subscription.past_due')
    assert.equal(basilPastDue.subscriptionId, 'sub_basil_1')
    assert.equal(basilPastDue.currentPeriodStart, undefined)

    const draftInv = normalizeStripeEvent({
      id: 'evt_draft_1',
      type: 'invoice.created',
      data: { object: { id: 'in_draft', subscription: 'sub_1', period_start: 1700000000, period_end: 1702592000 } }
    })
    assert.equal(draftInv.currentPeriodStart, undefined, 'Unpaid invoice.created must NOT overwrite period')
    assert.equal(draftInv.currentPeriodEnd, undefined)

    const standaloneInv = normalizeStripeEvent({
      id: 'evt_standalone_1',
      type: 'invoice.paid',
      data: { object: { id: 'in_one', period_start: 1700000000, period_end: 1700000000 } }
    })
    assert.equal(standaloneInv.currentPeriodStart, undefined, 'Standalone invoice without subscription must NOT overwrite period')

    const basilSub = normalizeStripeEvent({
      id: 'evt_basil_sub',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_basil_2',
          status: 'active',
          items: { data: [{ current_period_start: 1700000000, current_period_end: 1702592000 }] }
        }
      }
    })
    assert.ok(basilSub.currentPeriodStart && basilSub.currentPeriodEnd)

    // [P1-15 #1, #2, #4, #6, #8] Dodo metadata PATCH + cancel clear, paid next_cycle 400, Paddle /transactions, activeProvider preservation
    const store = new Map<string, Record<string, unknown>>()
    const makeDocRef = (path: string) => ({
      id: path.split('/').pop()!,
      path,
      get: async () => ({ exists: store.has(path), id: path.split('/').pop()!, data: () => (store.has(path) ? { ...store.get(path) } : undefined) }),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        store.set(path, opts?.merge ? { ...(store.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        store.set(path, { ...(store.get(path) ?? {}), ...patch })
      }
    })
    const fakeDb = {
      doc: (p: string) => makeDocRef(p),
      collection: (c: string) => ({
        doc: (id: string) => makeDocRef(`${c}/${id}`),
        where: () => ({ where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }) })
      }),
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn({
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) => { void ref.set(data, opts) },
          update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => { void ref.update(patch) }
        })
    }
    const payClient = new Corge({
      env: { ...corge.env, isDev: true, DODO_SANDBOX_API_KEY: 'dodo_k', PADDLE_SANDBOX_API_KEY: 'pad_k' },
      userId: 'usr_p15',
      role: 'admin'
    })
    ;(payClient.db as unknown as { firestore: () => unknown }).firestore = () => fakeDb
    payClient.createApp({
      plans: corge.define.plans({
        free: { name: 'Free', interval: 'free', amount: 0, currency: 'usd' },
        starter: { name: 'Starter', interval: 'month', amount: 1000, currency: 'usd', providers: { dodo: { productId: 'dp_s' } } },
        pro: { name: 'Pro', interval: 'month', amount: 3000, currency: 'usd', providers: { dodo: { productId: 'dp_p' } } }
      }),
      products: corge.define.products({
        pack10: { name: 'Pack 10', amount: 500, currency: 'usd', grants: { credits: 10 } }
      })
    })
    const now = new Date()
    store.set('payment_customer/usr_p15', {
      id: 'usr_p15', userId: 'usr_p15', planId: 'starter', subscriptionId: 'sub_dodo_1', subscriptionStatus: 'active',
      activeProvider: 'dodo', dodoCustomerId: 'dc_1', paddleCustomerId: 'pc_1', cancelAtPeriodEnd: true,
      bonusAiTokens: 0, credits: 0, bonusMetrics: {}, deleted: false, createdAt: now, updatedAt: now
    })

    // #2 Paid next_cycle rejected with 400 UNSUPPORTED_PRORATION
    await assert.rejects(
      () => payClient.payments.changeSubscriptionTier({ plan: 'pro', proration: 'next_cycle' }, { provider: 'dodo' }),
      (err: { status?: number; code?: string }) => err.status === 400 && err.code === 'UNSUPPORTED_PRORATION'
    )

    // #1 & #8 Dodo changeSubscriptionTier patches metadata.planId & cancel_at_next_billing_date: false
    const calls: Array<{ method: string; url: string; body: unknown }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return new Response(JSON.stringify({ data: { id: 'txn_pad_1', checkout: { url: 'https://pay.paddle.io/t/1' } }, id: 'sub_dodo_1' }), { status: 200 })
    }) as typeof fetch
    try {
      await payClient.payments.changeSubscriptionTier({ plan: 'pro', proration: 'prorated_immediately' }, { provider: 'dodo' })
      const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.includes('/subscriptions/sub_dodo_1'))
      assert.ok(patchCall, 'Dodo tier change must PATCH subscription metadata & cancel flag')
      assert.deepEqual(patchCall.body, { cancel_at_next_billing_date: false, metadata: { userId: 'usr_p15', planId: 'pro' } })

      // #4 Paddle charge() with active Paddle subscriber uses POST /transactions (not /subscriptions/{id}/charge)
      store.set('payment_customer/usr_p15', { ...store.get('payment_customer/usr_p15'), activeProvider: 'paddle', subscriptionId: 'sub_pad_1' })
      calls.length = 0
      const chgRes = await payClient.payments.charge({ product: 'pack10' }, { provider: 'paddle' })
      assert.equal(chgRes.checkoutUrl, 'https://pay.paddle.io/t/1')
      assert.equal(calls.some((c) => c.url.includes('/transactions')), true)
      assert.equal(calls.some((c) => c.url.includes('/charge')), false)
    } finally {
      globalThis.fetch = origFetch
    }

    // #6 Secondary-provider one-time webhook preserves activeProvider ('stripe')
    store.set('payment_customer/usr_p15', {
      ...store.get('payment_customer/usr_p15'), activeProvider: 'stripe', subscriptionId: 'sub_str_1', subscriptionStatus: 'active'
    })
    await applyPaymentWebhookStateUpdate(payClient, 'paddle', {
      eventId: 'evt_pad_one_1', paymentId: 'txn_one_1', rawEventType: 'transaction.completed',
      txType: 'payment.succeeded', userId: 'usr_p15', customerId: 'pc_1', productId: 'pack10', quantity: 1, resetPeriodUsage: false
    })
    assert.equal(store.get('payment_customer/usr_p15')?.activeProvider, 'stripe', 'One-time Paddle webhook must not clobber active Stripe provider')
    assert.equal(store.get('payment_customer/usr_p15')?.credits, 10)

    // [P1-16 #1] Mailtrap & Postmark accept 2h-old retry timestamps while rejecting >24h old & future timestamps
    const twoHoursAgoSec = Math.floor(Date.now() / 1000) - 7_200
    const mtPayload = JSON.stringify({ events: [{ event: 'bounce', email: 'b@x.com', message_id: 'm1', timestamp: twoHoursAgoSec }] })
    const mtSig = createHmac('sha256', 'mt_sec').update(mtPayload, 'utf8').digest('hex')
    const mtRes = parseAndVerifyEmailWebhook('mailtrap', mtPayload, { 'mailtrap-signature': mtSig }, 'mt_sec', 300)
    assert.equal(mtRes.updates.length, 1)
    const oldMtPayload = JSON.stringify({ events: [{ event: 'bounce', email: 'b@x.com', message_id: 'm2', timestamp: Math.floor(Date.now() / 1000) - 90_000 }] })
    const oldMtSig = createHmac('sha256', 'mt_sec').update(oldMtPayload, 'utf8').digest('hex')
    assert.throws(() => parseAndVerifyEmailWebhook('mailtrap', oldMtPayload, { 'mailtrap-signature': oldMtSig }, 'mt_sec', 300), /replay tolerance/)

    const pmHeader = `Basic ${Buffer.from('postmark:pm_sec', 'utf8').toString('base64')}`
    const pmBody = JSON.stringify([{ RecordType: 'Bounce', Type: 'HardBounce', Email: 'h@x.com', MessageID: 'pm1', BouncedAt: new Date(Date.now() - 7_200_000).toISOString() }])
    assert.equal(parseAndVerifyEmailWebhook('postmark', pmBody, { authorization: pmHeader }, 'pm_sec', 300).updates.length, 1)

    // [P1-16 #2] postMailtrapBatch throws on root { success: false, errors: [...] }
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: false, errors: ['Account suspended'] }), { status: 200 })) as typeof fetch
    try {
      await assert.rejects(
        () =>
          postMailtrapBatch('https://send.api.mailtrap.io/api/batch', 'mt_tok', [
            { emailId: 'e1', to: ['a@b.com'], fromEmail: 'no@b.com', fromName: 'B', subject: 'hi', text: 'hi', variables: {}, attachments: [] }
          ]),
        /Account suspended/
      )
    } finally {
      globalThis.fetch = origFetch
    }

    // [P1-16 #3] EmailsService enforces pre-decode 10MiB limit & 50MiB cumulative sendBatch attachment cap
    const emClient = new Corge({ env: { ...corge.env, isDev: true }, userId: 'usr_em', role: 'user' })
    ;(emClient.db as unknown as { firestore: () => unknown }).firestore = () => fakeDb
    const bigB64 = 'A'.repeat(14_000_000) // ~10.5 MiB decoded -> rejected pre-decode!
    await assert.rejects(
      () => emClient.emails.send({ to: 'a@b.com', subject: 's', text: 't', attachments: [{ filename: 'big.txt', contentBase64: bigB64 }] }),
      (err: { status?: number; code?: string }) => err.status === 413 && err.code === 'PAYLOAD_TOO_LARGE'
    )
    const eightMbB64 = Buffer.alloc(8 * 1024 * 1024, 0x41).toString('base64')
    const batchInputs = Array.from({ length: 7 }, (_, i) => ({
      to: `u${i}@b.com`, subject: 's', text: 't',
      attachments: [{ filename: `f${i}.txt`, contentBase64: eightMbB64 }]
    }))
    await assert.rejects(
      () => emClient.emails.sendBatch(batchInputs),
      (err: { status?: number; code?: string }) => err.status === 413 && err.code === 'PAYLOAD_TOO_LARGE'
    )
  })

  test('[P1-17] CLI linkCorge idempotent re-link, nested Firestore/Storage rules preservation & strict probeConsumerConfig', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'corge-cli-p17-'))
    try {
      // 1. linkCorge succeeds twice idempotently on a real @corgelabs/corge target and rejects wrong package name
      const fakeConsumer = join(tmp, 'consumer')
      const wrongPkg = join(tmp, 'wrong')
      mkdirSync(fakeConsumer, { recursive: true })
      mkdirSync(wrongPkg, { recursive: true })
      writeFileSync(join(fakeConsumer, 'package.json'), JSON.stringify({ name: 'demo-app' }), 'utf8')
      writeFileSync(join(wrongPkg, 'package.json'), JSON.stringify({ name: 'not-corge' }), 'utf8')
      assert.throws(() => linkCorge(wrongPkg, fakeConsumer), /expected package name "@corgelabs\/corge"/)
      linkCorge(process.cwd(), fakeConsumer)
      linkCorge(process.cwd(), fakeConsumer) // 2nd call MUST succeed idempotently!
      assert.equal(lstatSync(join(fakeConsumer, 'node_modules/@corgelabs/corge')).isSymbolicLink(), true)

      // 2. mergeFirestoreRules preserves stricter nested consumer deny rules, ignores commented anchor & supports custom {db} wildcard
      const baseFs = readFileSync(resolve(process.cwd(), 'infra/firestore.base.rules'), 'utf8')
      const customFs = [
        "rules_version = '2';",
        '// match /databases/{database}/documents {',
        'service cloud.firestore {',
        '  match /databases/{db}/documents {',
        '    match /chat/{chatId} {',
        '      allow read, write: if false;',
        '      match /messages/{messageId} {',
        '        allow read, write: if false;',
        '      }',
        '    }',
        '  }',
        '}'
      ].join('\n')
      const mergedFs = mergeFirestoreRules(baseFs, customFs)
      assert.equal(mergedFs.includes('match /chat/{chatId}/messages/{messageId}'), false, 'Must NOT inject permissive base rule over stricter nested consumer deny rule')
      assert.equal(mergedFs.includes('match /file/{fileId}'), true, 'Missing base rules must still be merged into custom {db} root')
      assert.ok(mergedFs.indexOf('auto-merged') > mergedFs.indexOf('match /databases/{db}/documents {'), 'Must inject into live root, not comment')

      const completeCustomFs = [
        "rules_version = '2';",
        'service cloud.firestore {',
        '  match /databases/{database}/documents {',
        '    match /chat/{chatId} { allow read, write: if false; }',
        '    match /chat/{chatId}/messages/{messageId} { allow read, write: if false; }',
        '    match /file/{fileId} { allow read, write: if false; }',
        '  }',
        '}'
      ].join('\n')
      assert.equal(mergeFirestoreRules(baseFs, completeCustomFs), completeCustomFs, 'Must NOT inject unused _corge* helpers when no base match blocks are missing')

      // 3. mergeStorageRules distinguishes {allPaths=**} from single-segment {file}
      const baseSt = readFileSync(resolve(process.cwd(), 'infra/storage.base.rules'), 'utf8')
      const customSt = [
        "rules_version = '2';",
        'service firebase.storage {',
        '  match /b/{b}/o {',
        '    match /{file} { allow read: if false; }',
        '  }',
        '}'
      ].join('\n')
      const mergedSt = mergeStorageRules(baseSt, customSt)
      assert.equal(mergedSt.includes('match /{allPaths=**}'), true, 'Single-segment /{file} must NOT suppress recursive /{allPaths=**} base rule')

      // 4. probeConsumerConfig with strict: true rejects on missing/throwing entry and survives stdout noise via temp JSON file
      await assert.rejects(() => probeConsumerConfig(fakeConsumer, 'prod', { strict: true }), /Deploy blocked/)
      mkdirSync(join(fakeConsumer, 'src'), { recursive: true })
      writeFileSync(
        join(fakeConsumer, 'src/index.ts'),
        "console.log('noisy-consumer-boot');\nimport { corge } from '@corgelabs/corge'\ncorge.define.config({ region: 'us-central1' })\n",
        'utf8'
      )
      const probed = await probeConsumerConfig(fakeConsumer, 'prod', { strict: true })
      assert.equal(probed?.region, 'us-central1', 'Config probe must read JSON temp file cleanly even when consumer logs to stdout')
      writeFileSync(join(fakeConsumer, 'src/index.ts'), "throw new Error('broken-config')\n", 'utf8')
      await assert.rejects(() => probeConsumerConfig(fakeConsumer, 'prod', { strict: true }), /Deploy blocked/)

      // 5. mergeFirestoreIndexes preserves single-field indexConfig overrides on STANDARD and strips them (keeping TTL-only) on ENTERPRISE
      const baseIndexes = JSON.parse(readFileSync(resolve(process.cwd(), 'infra/firestore.base.indexes.json'), 'utf8'))
      const standardMerged = mergeFirestoreIndexes(baseIndexes, {}, 'STANDARD')
      assert.equal(
        standardMerged.fieldOverrides?.some((f) => f.collectionGroup === 'messages' && f.fieldPath === 'userId'),
        true,
        'STANDARD edition must keep messages.userId COLLECTION_GROUP override'
      )
      const enterpriseMerged = mergeFirestoreIndexes(
        baseIndexes,
        { fieldOverrides: [{ collectionGroup: 'custom_ttl', fieldPath: 'expiresAt', ttl: true, indexes: [{ order: 'ASCENDING' }] }] },
        'ENTERPRISE'
      )
      assert.equal(
        enterpriseMerged.fieldOverrides?.some((f) => f.collectionGroup === 'messages' && f.fieldPath === 'userId'),
        false,
        'ENTERPRISE edition must strip non-TTL indexConfig fieldOverrides'
      )
      assert.equal(
        enterpriseMerged.fieldOverrides?.every((f) => f.ttl === true && Array.isArray(f.indexes) && f.indexes.length === 0),
        true,
        'ENTERPRISE edition must keep only TTL fieldOverrides with empty indexes[]'
      )
      assert.equal(
        enterpriseMerged.fieldOverrides?.some((f) => f.collectionGroup === '_dpop_bindings' && f.ttl === true),
        true,
        'ENTERPRISE edition must preserve DPoP TTL fieldOverrides'
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
