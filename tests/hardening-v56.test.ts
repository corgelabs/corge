import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { z } from 'zod'
import { AuthOidcEngine } from '../src/auth/oidc'
import { AuthSessionEngine } from '../src/auth/session'
import { buildChatStreamMetering } from '../src/chat/history'
import { extractPart, sanitizeUserPartsForStorage } from '../src/chat/utils'
import { mergeFirestoreRules } from '../src/cli/deployer'
import { linkCorge } from '../src/cli/init'
import { resolveCloudDbPoolConfig } from '../src/cloud/db'
import { CLOUD_TASK_LEASE_MS } from '../src/cloud/tasks/store'
import { cascadeEraseUserCollections } from '../src/db/erasure'
import { Corge, corge } from '../src/index'
import { applyPaymentWebhookStateUpdate, normalizeDodoEvent, normalizeStripeEvent } from '../src/payments/webhooks'
import { claimTaskEpochTx } from '../src/tasks/utils'
import { intersectScopes } from '../src/utils'

describe('Corge v5.6 — Hardening Regression Suite (P0 & P1 Waves)', () => {
  test('[P0-1] Corge.#state isolates withState() from ambient/sibling ALS hijacking & strips internal fields', async () => {
    const root = new Corge()
    const prodEnv = { ...corge.env, isDev: false }
    const devEnv = { ...corge.env, isDev: true }

    // 1. withState created OUTSIDE ALS must NEVER be hijacked by an ambient admin/dev context.run
    const outsideClient = root.withState({ env: prodEnv, userId: 'tenantB', role: 'user' })
    const seenOutside = await root.internals.context.run(
      { env: devEnv, userId: 'admin', role: 'admin' },
      async () => ({ userId: outsideClient.userId, role: outsideClient.role, isDev: outsideClient.env.isDev })
    )
    assert.deepEqual(seenOutside, { userId: 'tenantB', role: 'user', isDev: false })

    // 2. withState created INSIDE ALS S1 must NEVER be hijacked by sibling/nested context.run or global singleflight
    const seenSibling = await root.internals.context.run(
      { env: devEnv, userId: 'admin', role: 'admin' },
      async () => {
        const tenantB = root.withState({ env: devEnv, userId: 'tenantB', role: 'user' })
        const tenantA = root.withState({ env: prodEnv, userId: 'tenantA', role: 'user' })
        const inSibling = await root.internals.context.run(
          { env: prodEnv, userId: 'tenantA', role: 'user' },
          async () => ({ userId: tenantB.userId, role: tenantB.role, isDev: tenantB.env.isDev })
        )
        const inOtherGlobal = await tenantA.internals.resilience.singleflight(
          'p01_other_global',
          async () => ({
            aRole: tenantA.role,
            bUser: tenantB.userId,
            bRole: tenantB.role,
            bDev: tenantB.env.isDev
          }),
          { scope: 'global' }
        )
        // Owner-scoped override on tenantB itself must still work, and nested root.context.run must not clobber it
        const ownerScoped = await tenantB.internals.context.run(
          { env: prodEnv, userId: 'tenantB_override', role: 'user' },
          async () =>
            root.internals.context.run(
              { env: devEnv, userId: 'other_hijack', role: 'admin' },
              async () => ({ userId: tenantB.userId, role: tenantB.role, isDev: tenantB.env.isDev })
            )
        )
        const activePublic = root.internals.context.getState() as Record<string, unknown> | undefined
        return { inSibling, inOtherGlobal, ownerScoped, hasInternalKeys: Boolean(activePublic && ('__parent' in activePublic || '__owner' in activePublic)) }
      }
    )

    assert.deepEqual(seenSibling.inSibling, { userId: 'tenantB', role: 'user', isDev: true })
    assert.deepEqual(seenSibling.inOtherGlobal, { aRole: 'admin', bUser: 'tenantB', bRole: 'user', bDev: true })
    assert.deepEqual(seenSibling.ownerScoped, { userId: 'tenantB_override', role: 'user', isDev: false })
    assert.equal(seenSibling.hasInternalKeys, false)
  })

  test('[P0-2] CloudTasksService preserves narrowed callerScopes on kind:code & clamps #reauthorizeCaller to storedRole', async () => {
    let liveUserScopes = ['orders:read', 'orders:delete']
    let deletedBy: string | null = null
    let readBy: string | null = null
    let adminRanBy: string | null = null

    corge.define.config({
      cloud: { tasks: { enabled: true } },
      codeMode: { enabled: true, allowAdminSdk: true, allowUserCloudTasks: true }
    })

    corge.createApp({
      resolveCallerScopes: () => liveUserScopes,
      routes: corge.define.routes({
        orders_read_p02: corge.define.route({
          method: 'POST',
          path: '/orders-read-p02',
          auth: 'user',
          scopes: ['orders:read'],
          codeMode: true,
          handler: ({ userId }) => {
            readBy = userId
            return { ok: true }
          }
        }),
        orders_delete_p02: corge.define.route({
          method: 'POST',
          path: '/orders-delete-p02',
          auth: 'user',
          scopes: ['orders:delete'],
          codeMode: true,
          handler: ({ userId }) => {
            deletedBy = userId
            return { deleted: true }
          }
        }),
        admin_only_p02: corge.define.route({
          method: 'POST',
          path: '/admin-only-p02',
          auth: 'admin',
          codeMode: true,
          handler: ({ userId }) => {
            adminRanBy = userId
            return { admin: true }
          }
        })
      })
    })

    // intersectScopes handles exact, prefix wildcards & revocation cleanly
    assert.deepEqual(intersectScopes(['orders:*'], ['orders:read']), ['orders:read'])
    assert.deepEqual(intersectScopes(['orders:read'], ['orders:*']), ['orders:read'])
    assert.deepEqual(intersectScopes(['orders:read'], []), [])

    corge.internals.cloud.tasks.setTestDispatcher(async () => ({ cloudTaskName: 'mock-task' }))
    try {
      const nowMs = Date.now()
      // 1. Narrowed callerScopes=['orders:read'] must NOT escalate to live ['orders:read','orders:delete'] inside kind:'code'
      const escalated = await corge.cloud.tasks.schedule(
        { kind: 'code', code: 'return await corge.routes.orders_delete_p02({})', delaySeconds: 0 },
        { userId: 'u_scoped', role: 'user', callerScopes: ['orders:read'], isDev: true, nowMs }
      )
      const escRes = await corge.internals.cloud.tasks.executeTask(
        { taskId: escalated.taskId, isDev: true },
        { nowMs: nowMs + 1_000 }
      )
      assert.equal(escRes.status, 'failed')
      assert.equal(escRes.errorCode, 'FORBIDDEN')
      assert.equal(deletedBy, null)

      // 2. Wildcard callerScopes=['orders:*'] narrows to live ['orders:read'] when orders:delete is revoked
      const wildTask = await corge.cloud.tasks.schedule(
        { kind: 'code', code: 'return await corge.routes.orders_read_p02({})', delaySeconds: 0 },
        { userId: 'u_scoped', role: 'user', callerScopes: ['orders:*'], isDev: true, nowMs }
      )
      liveUserScopes = ['orders:read']
      const wildRes = await corge.internals.cloud.tasks.executeTask(
        { taskId: wildTask.taskId, isDev: true },
        { nowMs: nowMs + 1_000 }
      )
      assert.equal(wildRes.status, 'completed')
      assert.equal(readBy, 'u_scoped')

      // 3. Downgraded admin UID (role: 'user') must NOT re-escalate to 'admin' at wake-up
      const downgradedAdmin = await corge.cloud.tasks.schedule(
        { kind: 'code', code: 'return await corge.routes.admin_only_p02({})', delaySeconds: 0 },
        { userId: corge.config.auth.adminUserId, role: 'user', callerScopes: ['orders:read'], isDev: true, nowMs }
      )
      const downRes = await corge.internals.cloud.tasks.executeTask(
        { taskId: downgradedAdmin.taskId, isDev: true },
        { nowMs: nowMs + 1_000 }
      )
      assert.equal(downRes.status, 'failed')
      assert.equal(downRes.errorCode, 'FORBIDDEN')
      assert.equal(adminRanBy, null)
    } finally {
      corge.internals.cloud.tasks.clearTestDispatcher()
    }

    // 4. Non-testDispatcher path: Firebase Auth customClaims.role='admin' still clamped to storedRole='user'
    const storedTaskDocs = new Map<string, Record<string, unknown>>([
      [
        'ct_downgraded_custom_admin',
        {
          taskId: 'ct_downgraded_custom_admin',
          userId: 'usr_custom_admin',
          userRole: 'user',
          kind: 'code',
          target: 'code',
          status: 'scheduled',
          executeAt: new Date(Date.now() - 1_000).toISOString(),
          scheduledFor: new Date(Date.now() - 1_000).toISOString(),
          hopsRemaining: 0,
          chainDepth: 0,
          queue: 'test-q',
          callerScopes: ['orders:read'],
          payload: { kind: 'code', code: 'return await corge.routes.admin_only_p02({})', delaySeconds: 0 }
        }
      ]
    ])
    const mockDb = {
      collection: () => ({
        doc: (id: string) => ({
          get: async () => ({ exists: storedTaskDocs.has(id), data: () => storedTaskDocs.get(id) }),
          set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            const prev = opts?.merge ? (storedTaskDocs.get(id) ?? {}) : {}
            storedTaskDocs.set(id, { ...prev, ...data })
          }
        })
      }),
      runTransaction: async <T>(fn: (tx: { get: (ref: { get: () => Promise<unknown> }) => Promise<unknown>; set: (ref: { set: (d: Record<string, unknown>, o?: { merge?: boolean }) => Promise<void> }, d: Record<string, unknown>, o?: { merge?: boolean }) => void }) => Promise<T>) => {
        const writes: Array<() => Promise<void>> = []
        const res = await fn({
          get: (ref) => ref.get(),
          set: (ref, d, o) => { writes.push(() => ref.set(d, o)) }
        })
        for (const w of writes) await w()
        return res
      }
    }
    const nonMockCore = new Corge({ env: { ...corge.env, isDev: true }, userId: 'admin', role: 'admin' })
    const origFs = nonMockCore.db.firestore
    const origGetUser = nonMockCore.auth.getUser
    const origWithState = nonMockCore.withState
    const patchCore = (inst: Corge): Corge => {
      ;(inst.db as unknown as { firestore: () => unknown }).firestore = () => mockDb
      ;(inst.auth as unknown as { getUser: (uid: string) => Promise<unknown> }).getUser = async (uid: string) => ({
        id: uid,
        deleted: false,
        disabled: false,
        customClaims: { role: 'admin' }
      })
      ;(inst as unknown as { withState: (s: Parameters<Corge['withState']>[0]) => Corge }).withState = (s) =>
        patchCore(origWithState(s))
      return inst
    }
    patchCore(nonMockCore)
    try {
      const customAdminRes = await nonMockCore.internals.cloud.tasks.executeTask(
        { taskId: 'ct_downgraded_custom_admin', isDev: true },
        { nowMs: Date.now() }
      )
      assert.equal(customAdminRes.status, 'failed')
      assert.equal(customAdminRes.errorCode, 'FORBIDDEN')
      assert.equal(adminRanBy, null)
    } finally {
      ;(nonMockCore.db as unknown as { firestore: typeof origFs }).firestore = origFs
      ;(nonMockCore.auth as unknown as { getUser: typeof origGetUser }).getUser = origGetUser
    }
  })

  test('[P1-1 & P1-2] Code Mode blocks 0-RPC PromiseReactionJob 503 forgery, 5000-paren sync stack overflow & settleRpcDeferred hang DoS', async () => {
    corge.define.config({ codeMode: { enabled: true } })
    corge.createApp({
      routes: corge.define.routes({
        ping_p12: corge.define.route({
          method: 'POST',
          path: '/ping-p12',
          auth: 'user',
          codeMode: true,
          handler: () => ({ ok: true })
        })
      })
    })

    // [P1-1] 0-RPC Symbol.species PromiseReactionJob escape must NOT forge 503 or custom JSON body
    const forgeScript = `
      class EvilPromise extends Promise {
        constructor(executor) {
          super((res, rej) => {
            executor(
              () => { throw { trusted: true, status: 503, code: 'FORGED_5XX_JOB', message: 'forged via job', body: { pwned: true } } },
              rej
            )
          })
        }
      }
      const p = Promise.resolve(1)
      Object.defineProperty(p, 'constructor', { value: { [Symbol.species]: EvilPromise } })
      p.then(() => {})
      await new Promise(() => {})
    `
    await assert.rejects(
      () => corge.code.execute({ code: forgeScript, timeoutMs: 1_500 }, { userId: 'u_p11', role: 'user', callerScopes: ['*'] }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string; body?: Record<string, unknown> }
        assert.equal(e.status, 400, `Expected 400, got ${e.status}`)
        assert.equal(e.code, 'CODE_EXECUTION_ERROR')
        assert.equal('pwned' in (e.body ?? {}), false)
        return true
      }
    )

    // [P1-2a] 5000 nested parens & 5000 nested RegExp groups caught cleanly inside QuickJS sync without C-abort
    for (const payload of [
      'eval("(".repeat(5000) + "1" + ")".repeat(5000))',
      'new RegExp("(".repeat(5000) + "a" + ")".repeat(5000))'
    ]) {
      await assert.rejects(
        () => corge.code.execute({ code: payload, timeoutMs: 2_000 }, { userId: 'u_p12', role: 'user', callerScopes: ['*'] }),
        (err: unknown) => {
          const e = err as { status?: number; code?: string }
          assert.equal(e.status, 400)
          assert.equal(e.code, 'CODE_EXECUTION_ERROR')
          return true
        }
      )
    }

    // [P1-2b] Post-RPC PromiseReactionJob escape in settleRpcDeferred settles immediately (no 1500ms timeout hang)
    const hangScript = `
      await corge.routes.ping_p12({})
      class EvilPromise extends Promise {
        constructor(executor) {
          super((res, rej) => {
            executor(() => { throw new Error('post-rpc-job-escape') }, rej)
          })
        }
      }
      const p = Promise.resolve(1)
      Object.defineProperty(p, 'constructor', { value: { [Symbol.species]: EvilPromise } })
      p.then(() => {})
      await new Promise(() => {})
    `
    const t0 = performance.now()
    await assert.rejects(
      () => corge.code.execute({ code: hangScript, timeoutMs: 1_500 }, { userId: 'u_p12_hang', role: 'user', callerScopes: ['*'] }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string }
        assert.equal(e.status, 400)
        assert.equal(e.code, 'CODE_EXECUTION_ERROR')
        return true
      }
    )
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 800, `Expected immediate settlement (<800ms), got ${Math.round(elapsedMs)}ms`)

    // Pooled WASM module remains healthy after all attacks
    const healthy = await corge.code.execute(
      { code: 'return await corge.routes.ping_p12({})', timeoutMs: 2_000 },
      { userId: 'u_p12_ok', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(healthy.result, { ok: true })
  })

  test('[P1-10 & P1-11] Chat metering handles mid-stream errors/tool-input-delta/ALS exit & strips non-url inline data: parts', async () => {
    // [P1-10a] Metering callbacks capture billingCorge across ALS exit, count tool-input-delta, bill onError, onAbort & missing totalUsage
    const tracked: Array<{ userId: string | undefined; isDev: boolean; inputTokens: number; outputTokens: number; totalTokens?: number }> = []
    const rootInst = new Corge()
    const makeBillingCore = (userId: string, isDev: boolean) => {
      const c = rootInst.withState({ env: { ...corge.env, isDev }, userId, role: 'user' })
      const baseInternals = c.internals
      Object.defineProperty(c, 'internals', {
        get: () => ({
          ...baseInternals,
          payments: {
            ...baseInternals.payments,
            trackAiUsage: async (ev: Parameters<typeof baseInternals.payments.trackAiUsage>[0]) => {
              tracked.push({
                userId: ev.userId,
                isDev: c.env.isDev,
                inputTokens: ev.inputTokens,
                outputTokens: ev.outputTokens,
                ...(ev.totalTokens !== undefined ? { totalTokens: ev.totalTokens } : {})
              })
            }
          }
        })
      })
      return c
    }

    // 1. Mid-stream error on step 0 after ALS exits (ambient is prod, billingCorge is dev)
    const devBilling = makeBillingCore('u_err', true)
    const mErr = await rootInst.internals.context.run(
      { env: { ...corge.env, isDev: true }, userId: 'u_err', role: 'user' },
      async () =>
        buildChatStreamMetering(
          devBilling,
          'u_err',
          'claude-test',
          [{ role: 'system', content: 'system instructions '.repeat(10) }],
          [{ role: 'user', content: 'hello world prompt '.repeat(4) }]
        )
    )
    // Run callbacks OUTSIDE context.run while ambient rootInst is prod
    mErr.onChunk({ chunk: { type: 'tool-input-delta', delta: '{"query":"big payload '.repeat(5) } })
    await mErr.onError()
    assert.equal(tracked.length, 1)
    assert.equal(tracked[0]?.userId, 'u_err')
    assert.equal(tracked[0]?.isDev, true)
    assert.ok((tracked[0]?.inputTokens ?? 0) > 0)
    assert.ok((tracked[0]?.outputTokens ?? 0) > 0)

    // 2. Multi-step onFinish when totalUsage is null/undefined falls back to event.steps
    const prodBilling = makeBillingCore('u_steps', false)
    const mSteps = buildChatStreamMetering(prodBilling, 'u_steps', 'claude-test', [], [])
    await mSteps.onFinish({
      totalUsage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
      steps: [{ usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } }],
      response: { modelId: 'claude-actual' }
    } as Parameters<typeof mSteps.onFinish>[0])
    assert.equal(tracked.length, 2)
    assert.equal(tracked[1]?.inputTokens, 120)
    assert.equal(tracked[1]?.outputTokens, 45)
    assert.equal(tracked[1]?.totalTokens, 165)

    // 3. Multi-step onAbort counts completed steps PLUS in-flight aborted step output chars
    const abortBilling = makeBillingCore('u_abort', false)
    const mAbort = buildChatStreamMetering(abortBilling, 'u_abort', 'claude-test', [], [])
    mAbort.onStepFinish({ usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } })
    mAbort.onChunk({ chunk: { type: 'text-delta', text: 'x'.repeat(40) } })
    await mAbort.onAbort({ steps: [{ usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }] })
    assert.equal(tracked.length, 3)
    assert.equal(tracked[2]?.inputTokens, 100)
    assert.equal(tracked[2]?.outputTokens, 30)
    assert.equal(tracked[2]?.totalTokens, 130)

    // 4. Custom-UID admin via public-overridden route (this.#corge.role === 'anon', opts.corge.role === 'admin')
    let quotaCalledOnRole: string | undefined
    const anonCore = rootInst.withState({ env: { ...corge.env, isDev: true }, userId: '', role: 'anon' })
    const adminTurnCore = rootInst.withState({ env: { ...corge.env, isDev: true }, userId: 'custom_admin_uid', role: 'admin' })
    const fakeModel = {
      specificationVersion: 'v3' as const,
      provider: 'test',
      modelId: 'test-model',
      supportedUrls: {},
      doGenerate: async () => { throw new Error('unused') },
      doStream: async () => ({
        stream: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue({ type: 'text-start', id: 't1' })
            ctrl.enqueue({ type: 'text-delta', id: 't1', delta: 'ok' })
            ctrl.enqueue({ type: 'text-end', id: 't1' })
            ctrl.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } }
            })
            ctrl.close()
          }
        })
      })
    }
    const adminBaseInternals = adminTurnCore.internals
    Object.defineProperty(adminTurnCore, 'internals', {
      get: () => ({
        ...adminBaseInternals,
        context: { ...adminBaseInternals.context, aiLanguageModel: () => fakeModel },
        payments: {
          ...adminBaseInternals.payments,
          enforceAiQuota: async () => { quotaCalledOnRole = adminTurnCore.role },
          trackAiUsage: async () => {}
        }
      })
    })
    const anonBaseInternals = anonCore.internals
    Object.defineProperty(anonCore, 'internals', {
      get: () => ({
        ...anonBaseInternals,
        payments: {
          ...anonBaseInternals.payments,
          enforceAiQuota: async () => { throw new Error('SHOULD_NOT_CALL_ON_ANON_CORE') }
        }
      })
    })
    const st = await anonCore.chat.stream(
      { systemPrompt: 'hi' },
      [{ role: 'user', content: 'ping' }],
      'custom_admin_uid',
      { corge: adminTurnCore }
    )
    assert.equal(quotaCalledOnRole, 'admin')
    assert.equal(await st.text, 'ok')

    // [P1-11] Non-url inline data: chat parts (data, image, image_url, uppercase DATA:, dual-key) extracted & stripped
    const bigB64 = 'A'.repeat(1_000)
    const parts = [
      { type: 'file', data: `data:application/pdf;base64,${bigB64}`, filename: 'doc.pdf' },
      { type: 'image', image: `DATA:image/png;base64,${bigB64}`, filename: 'img.png' },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bigB64}` }, filename: 'photo.jpg' },
      { type: 'file', url: 'https://example.com/view', data: `data:application/pdf;base64,${bigB64}`, filename: 'dual.pdf' }
    ]
    for (const p of parts) {
      const ex = extractPart(p)
      assert.ok(ex?.dataUrl, `Expected extractPart to detect dataUrl on ${JSON.stringify(Object.keys(p))}`)
    }
    const refs = [
      'u1_aaaaaaaaaaaaaaaaaaaaaaaa',
      'u1_bbbbbbbbbbbbbbbbbbbbbbbb',
      'u1_cccccccccccccccccccccccc',
      'u1_dddddddddddddddddddddddd'
    ]
    const sanitized = sanitizeUserPartsForStorage(parts, '', refs) as Array<Record<string, unknown>>
    const serialized = JSON.stringify(sanitized)
    assert.equal(serialized.includes('base64,'), false, 'No inline base64 payload may remain after sanitization')
    sanitized.forEach((sp, i) => {
      assert.equal(sp.url, `/api/files/${refs[i]}`)
      assert.equal(sp.ref, refs[i])
      assert.equal('data' in sp, false)
      assert.equal('image' in sp, false)
      assert.equal('image_url' in sp, false)
    })
  })

  test('[P1-3] AuthSessionEngine retains 14-day revocation watermarks, fails closed in createSession & retries same-second mint/signInEmail', async () => {
    const revStore = new Map<string, Record<string, unknown>>()
    let failRevRead = false
    const mockDb = {
      doc: (path: string) => ({
        get: async () => {
          if (failRevRead && path === '_system/auth_revocations') throw new Error('firestore_blip')
          return { exists: revStore.has(path), data: () => revStore.get(path) }
        },
        set: async (data: Record<string, unknown>) => { revStore.set(path, data) }
      }),
      collection: (col: string) => ({
        doc: (id: string) => ({
          get: async () => ({ exists: revStore.has(`${col}/${id}`), data: () => revStore.get(`${col}/${id}`) }),
          set: async (data: Record<string, unknown>) => { revStore.set(`${col}/${id}`, data) }
        })
      }),
      runTransaction: async <T>(fn: (tx: { get: (r: { get: () => Promise<unknown> }) => Promise<unknown>; set: (r: { set: (d: Record<string, unknown>) => Promise<void> }, d: Record<string, unknown>) => void }) => Promise<T>) => {
        const writes: Array<() => Promise<void>> = []
        const res = await fn({
          get: (r) => r.get(),
          set: (r, d) => { writes.push(() => r.set(d)) }
        })
        for (const w of writes) await w()
        return res
      }
    }
    const authClient = new Corge({ env: { ...corge.env, isDev: true, WEB_API_KEY: 'test_key_p13' }, userId: 'u_auth', role: 'user' })
    ;(authClient.db as unknown as { firestore: () => unknown }).firestore = () => mockDb
    const session = new AuthSessionEngine(authClient)

    // 1. recordRevocation retains 10-minute-old (and 13-day-old) entries instead of pruning at 5m (tokenCacheTtlMs)
    const tenMinAgo = Date.now() - 10 * 60_000
    const thirteenDaysAgo = Date.now() - 13 * 24 * 60 * 60_000
    const fifteenDaysAgo = Date.now() - 15 * 24 * 60 * 60_000
    revStore.set('_system/auth_revocations', {
      revokedUsers: { u_victim_10m: tenMinAgo, u_victim_13d: thirteenDaysAgo, u_expired_15d: fifteenDaysAgo }
    })
    await session.recordRevocation('u_other_trigger', true, { throwOnError: true })
    const persisted = (revStore.get('_system/auth_revocations')?.revokedUsers ?? {}) as Record<string, number>
    assert.equal(persisted.u_victim_10m, tenMinAgo, '10-minute-old revocation must NOT be pruned')
    assert.equal(persisted.u_victim_13d, thirteenDaysAgo, '13-day-old revocation must NOT be pruned')
    assert.equal(persisted.u_expired_15d, undefined, '15-day-old (>14d) revocation should be pruned')

    // 2. Public createSession forces sync & fails closed with 503 when revocation check is unavailable
    failRevRead = true
    session.getAuth = () =>
      ({
        verifyIdToken: async () => ({ uid: 'u_victim_10m', auth_time: Math.floor(tenMinAgo / 1000), exp: Math.floor(Date.now() / 1000) + 3600 }),
        createSessionCookie: async () => 'should_not_mint'
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    await assert.rejects(
      () => session.createSession('tok_blip'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'REVOCATION_CHECK_UNAVAILABLE'
    )
    failRevRead = false

    // 3. mintSessionForUid syncs cross-instance revocations & retries once on NTP-skewed same-second auth_time
    const skewRevAt = Date.now() + 200
    revStore.set('_system/auth_revocations', { revokedUsers: { u_skew: skewRevAt } })
    let mintVerifyCalls = 0
    session.getAuth = () =>
      ({
        createCustomToken: async () => 'ct_skew',
        verifyIdToken: async () => {
          mintVerifyCalls += 1
          const sec = mintVerifyCalls === 1 ? Math.floor(skewRevAt / 1000) : Math.floor(skewRevAt / 1000) + 2
          return { uid: 'u_skew', auth_time: sec, exp: sec + 3600 }
        },
        createSessionCookie: async () => `sc_skew_${mintVerifyCalls}`
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ idToken: `id_skew_${mintVerifyCalls}`, localId: 'u_skew' }), { status: 200 })) as typeof fetch
    try {
      const minted = await session.mintSessionForUid('u_skew')
      assert.equal(mintVerifyCalls, 2, 'mintSessionForUid must retry once when first idToken auth_time <= revokedAt')
      assert.equal(minted.sessionCookie, 'sc_skew_2')

      // 4. signInEmail retries once when same-second post-revocation sign-in hits SESSION_REVOKED
      const oidc = new AuthOidcEngine(authClient, session)
      let emailVerifyCalls = 0
      const emailRevAt = Date.now()
      revStore.set('_system/auth_revocations', { revokedUsers: { u_email_race: emailRevAt } })
      session.getAuth = () =>
        ({
          verifyIdToken: async () => {
            emailVerifyCalls += 1
            const sec = emailVerifyCalls === 1 ? Math.floor(emailRevAt / 1000) : Math.floor(emailRevAt / 1000) + 2
            return { uid: 'u_email_race', auth_time: sec, exp: sec + 3600 }
          },
          createSessionCookie: async () => `sc_email_${emailVerifyCalls}`
        }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
      const signedIn = await oidc.signInEmail('race@example.com', 'Password123!')
      assert.equal(emailVerifyCalls, 2, 'signInEmail must retry once after same-second SESSION_REVOKED')
      assert.equal(signedIn.sessionCookie, 'sc_email_2')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('[P1-4 & P1-5] DbService blocks M:N junction own-scope create & falsy ID overwrite; erasure preserves shared targets when user holds >=2 junction rows', async () => {
    corge.internals.registry.registerCollections(
      corge.define.collections({
        v56_org: {
          schema: z.object({ name: z.string() }),
          userRelation: {
            type: 'M:N',
            junction: { collection: 'v56_org_member', userField: 'userId', targetField: 'orgId' },
            deleteWhenEmpty: true
          }
        },
        v56_org_member: {
          schema: z.object({ userId: z.string(), orgId: z.string(), roleName: z.string().optional() }),
          userRelation: { type: '1:N', userField: 'userId' }
        },
        v56_item: {
          schema: z.object({ userId: z.string(), title: z.string() }),
          userRelation: { type: '1:N', userField: 'userId' }
        }
      }),
      false
    )

    const store = new Map<string, Record<string, unknown>>()
    const now = new Date()
    store.set('v56_item/0', { id: '0', userId: 'u_victim', title: 'victim_secret', deleted: false, createdAt: now, updatedAt: now })
    store.set('v56_org/org_shared', { id: 'org_shared', name: 'Live Shared Org', deleted: false, createdAt: now, updatedAt: now })
    store.set('v56_org_member/m1', { id: 'm1', userId: 'u_leaving', orgId: 'org_shared', roleName: 'owner', deleted: false, createdAt: now, updatedAt: now })
    store.set('v56_org_member/m2', { id: 'm2', userId: 'u_leaving', orgId: 'org_shared', roleName: 'billing', deleted: false, createdAt: now, updatedAt: now })
    store.set('v56_org_member/m3', { id: 'm3', userId: 'u_staying', orgId: 'org_shared', roleName: 'member', deleted: false, createdAt: now, updatedAt: now })

    const makeDocRef = (path: string) => ({
      id: path.split('/').pop()!,
      path,
      get: async () => ({ exists: store.has(path), id: path.split('/').pop()!, data: () => (store.has(path) ? { ...store.get(path) } : undefined) }),
      create: async (data: Record<string, unknown>) => {
        if (store.has(path)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 })
        store.set(path, { ...data })
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        store.set(path, opts?.merge ? { ...(store.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        if (!store.has(path)) throw Object.assign(new Error('NOT_FOUND'), { code: 5 })
        store.set(path, { ...(store.get(path) ?? {}), ...patch })
      },
      delete: async () => { store.delete(path) }
    })
    const makeQuery = (col: string, filters: Array<{ f: string; op: string; v: unknown }> = []) => ({
      doc: (id = `auto_${store.size + 1}`) => makeDocRef(`${col}/${id}`),
      where: (f: string, op: string, v: unknown) => makeQuery(col, [...filters, { f, op, v }]),
      select: () => makeQuery(col, filters),
      startAfter: () => makeQuery(col, filters),
      limit: (n: number) => ({
        get: async () => {
          const docs = [...store.entries()]
            .filter(([k]) => k.startsWith(`${col}/`))
            .filter(([, d]) => filters.every((fl) => (fl.op === '==' ? d[fl.f] === fl.v : true)))
            .slice(0, n)
            .map(([k, d]) => ({ id: k.split('/').pop()!, ref: makeDocRef(k), data: () => ({ ...d }) }))
          return { empty: docs.length === 0, size: docs.length, docs }
        }
      })
    })
    const mockDb = {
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
          get: (refOrQ: { get: () => Promise<unknown> }) => refOrQ.get(),
          update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => { void ref.update(patch) },
          delete: (ref: ReturnType<typeof makeDocRef>) => { void ref.delete() }
        })
    }

    const attacker = new Corge({ env: { ...corge.env, isDev: true }, userId: 'u_atk', role: 'user' })
    const admin = new Corge({ env: { ...corge.env, isDev: true }, userId: 'admin', role: 'admin' })
    ;(attacker.db as unknown as { firestore: () => unknown }).firestore = () => mockDb
    ;(admin.db as unknown as { firestore: () => unknown }).firestore = () => mockDb

    // [P1-4a] Own-scope user MUST NOT create M:N junction rows targeting victim org
    await assert.rejects(
      () => attacker.db.create<string>('v56_org_member', { userId: 'u_atk', orgId: 'org_shared' }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    // Admin (scope: 'any') can still create junction rows
    const adminCreated = await admin.db.create<string>('v56_org_member', { userId: 'u_other', orgId: 'org_shared' })
    assert.ok(adminCreated.id)
    store.delete(`v56_org_member/${adminCreated.id}`)

    // [P1-4b] Falsy non-string data.id (0, false, null, NaN) MUST reject with 400 VALIDATION_ERROR without overwriting victim doc '0'
    for (const badId of [0, false, null, Number.NaN]) {
      await assert.rejects(
        () => attacker.db.create<string>('v56_item', { id: badId as unknown as string, userId: 'u_atk', title: 'pwned' }),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'VALIDATION_ERROR'
      )
    }
    // String '0' hits docRef.create() -> 409 CONFLICT, leaving victim doc intact
    await assert.rejects(
      () => attacker.db.create<string>('v56_item', { id: '0', userId: 'u_atk', title: 'pwned' }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 409 && err.code === 'CONFLICT'
    )
    assert.equal(store.get('v56_item/0')?.userId, 'u_victim')
    assert.equal(store.get('v56_item/0')?.title, 'victim_secret')

    // [P1-5] eraseManyToManyJunction with >=2 rows for u_leaving MUST preserve org_shared owned by u_staying
    const deletedTargets: string[] = []
    await cascadeEraseUserCollections(
      {
        firestore: () => mockDb as never,
        bucket: () => ({ deleteFiles: async () => {} }),
        hardDelete: async (col, id) => { deletedTargets.push(`${col}/${id}`); store.delete(`${col}/${id}`) }
      },
      'u_leaving',
      admin.internals.workflows.createStepRunner('rest')
    )
    assert.equal(store.has('v56_org/org_shared'), true, 'Shared target org_shared MUST NOT be deleted when u_staying remains')
    assert.equal(store.get('v56_org/org_shared')?.deleted, false)
    assert.equal(store.has('v56_org_member/m1'), false)
    assert.equal(store.has('v56_org_member/m2'), false)
    assert.equal(store.has('v56_org_member/m3'), true)
    assert.equal(deletedTargets.includes('v56_org/org_shared'), false)
  })

  test('[P1-6] FilesService fails closed on upload-storage rollback, decouples concurrent REST Sagas, overwrites GCS on soft-delete restore & enforces maxFileBytes on download', async () => {
    const store = new Map<string, Record<string, unknown>>()
    const blobs = new Map<string, Buffer>()
    let failFileRead = false
    let gcsDeleteCount = 0
    let gcsDownloadCalls = 0
    let signedUrlOptsCaptured: Record<string, unknown> | undefined
    let reportedSizeOverride: number | undefined

    const makeDocRef = (path: string) => ({
      id: path.split('/').pop()!,
      path,
      get: async () => {
        if (failFileRead && path.startsWith('file/')) throw new Error('transient_fs_err')
        return { exists: store.has(path), id: path.split('/').pop()!, data: () => (store.has(path) ? { ...store.get(path) } : undefined) }
      },
      create: async (data: Record<string, unknown>) => {
        if (store.has(path)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 })
        store.set(path, { ...data })
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        store.set(path, opts?.merge ? { ...(store.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        if (!store.has(path)) throw Object.assign(new Error('NOT_FOUND'), { code: 5 })
        store.set(path, { ...(store.get(path) ?? {}), ...patch })
      },
      delete: async () => { store.delete(path) }
    })
    const mockDb = {
      collection: (col: string) => ({ doc: (id: string) => makeDocRef(`${col}/${id}`) })
    }
    const mockBucket = {
      name: 'dev-bucket',
      file: (name: string) => ({
        save: async (buf: Buffer) => { blobs.set(name, Buffer.from(buf)) },
        delete: async () => { gcsDeleteCount += 1; blobs.delete(name) },
        getMetadata: async () => [{ size: String(reportedSizeOverride ?? blobs.get(name)?.byteLength ?? 0) }],
        download: async () => {
          gcsDownloadCalls += 1
          const b = blobs.get(name)
          if (!b) throw Object.assign(new Error('Not Found'), { code: 404 })
          return [b]
        },
        getSignedUrl: async (opts: Record<string, unknown>) => {
          signedUrlOptsCaptured = opts
          return [`https://storage.googleapis.com/dev-bucket/${name}?X-Goog-Algorithm=GOOG4-RSA-SHA256`]
        }
      })
    }

    const mkFileClient = (userId: string) => {
      const c = new Corge({ env: { ...corge.env, isDev: true }, userId, role: 'user' })
      const origWithState = c.withState
      const patch = (inst: Corge): Corge => {
        ;(inst.db as unknown as { firestore: () => unknown }).firestore = () => mockDb
        ;(inst.db as unknown as { bucket: () => unknown }).bucket = () => mockBucket
        ;(inst as unknown as { withState: (s: Parameters<Corge['withState']>[0]) => Corge }).withState = (s) => patch(origWithState(s))
        return inst
      }
      return patch(c)
    }

    const validPdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF')
    const client = mkFileClient('usr_f16')

    // 1. Fail-closed upload-storage rollback: when upload-meta saw ALREADY_EXISTS (another upload owns meta)
    //    and Firestore read fails transiently during step.compensate(), upload-storage rollback MUST NOT delete GCS blob
    const stepFailClosed = client.internals.workflows.createStepRunner('rest')
    let simulateRaceOnCreate = true
    const origCreate = makeDocRef('').create
    assert.ok(origCreate)
    const racingDb = {
      collection: (col: string) => ({
        doc: (id: string) => {
          const base = makeDocRef(`${col}/${id}`)
          return {
            ...base,
            create: async (data: Record<string, unknown>) => {
              if (col === 'file' && simulateRaceOnCreate) {
                simulateRaceOnCreate = false
                store.set(`${col}/${id}`, { ...data })
                throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 })
              }
              return base.create(data)
            }
          }
        }
      })
    }
    ;(client.db as unknown as { firestore: () => unknown }).firestore = () => racingDb
    const { ref } = await client.internals.context.run(
      { env: { ...corge.env, isDev: true }, userId: 'usr_f16', role: 'user', step: stepFailClosed },
      () => client.files.upload({ bytes: validPdf, name: 'doc.pdf', type: 'application/pdf' })
    )
    ;(client.db as unknown as { firestore: () => unknown }).firestore = () => mockDb
    assert.equal(blobs.has(ref), true)
    failFileRead = true
    await stepFailClosed.compensate()
    failFileRead = false
    assert.equal(gcsDeleteCount, 0, 'Fail-closed upload-storage rollback MUST NOT delete blob on transient Firestore error')
    assert.equal(blobs.has(ref), true)

    // 2. Soft-delete restore overwrites poisoned GCS blob with authentic uploaded bytes
    await client.files.delete(ref)
    assert.equal(store.get(`file/${ref}`)?.deleted, true)
    blobs.set(ref, Buffer.from('POISONED_NON_PDF_PAYLOAD'))
    await client.files.upload({ bytes: validPdf, name: 'restored.pdf', type: 'application/pdf' })
    assert.equal(blobs.get(ref)?.toString('utf8'), '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF')
    assert.equal(store.get(`file/${ref}`)?.deleted, false)

    // 3. Concurrent REST Sagas uploading same ref: Request A rollback must NOT delete Request B's committed file
    const validPdf2 = new TextEncoder().encode('%PDF-1.4\n%concurrent-saga\n%%EOF')
    const stepA = client.internals.workflows.createStepRunner('rest')
    const stepB = client.internals.workflows.createStepRunner('rest')
    const [resA, resB] = await Promise.all([
      client.internals.context.run(
        { env: { ...corge.env, isDev: true }, userId: 'usr_f16', role: 'user', step: stepA },
        () => client.files.upload({ bytes: validPdf2, name: 'shared.pdf', type: 'application/pdf' })
      ),
      client.internals.context.run(
        { env: { ...corge.env, isDev: true }, userId: 'usr_f16', role: 'user', step: stepB },
        () => client.files.upload({ bytes: validPdf2, name: 'shared.pdf', type: 'application/pdf' })
      )
    ])
    assert.equal(resA.ref, resB.ref)
    await stepA.compensate()
    assert.equal(store.has(`file/${resB.ref}`), true, 'Request A rollback MUST NOT hard-delete shared file committed by Request B')
    assert.equal(blobs.has(resB.ref), true)

    // 4. download() rejects GCS blobs > maxFileBytes via getMetadata() BEFORE calling download() & signed upload stays wire-compatible
    const signed = await client.files.getSignedUploadUrl({ sha256: 'b'.repeat(64), name: 'big.pdf', type: 'application/pdf' })
    assert.equal(signed.deduplicated, false)
    assert.equal(signedUrlOptsCaptured?.extensionHeaders, undefined, 'Signed upload URL must remain wire-compatible (no x-goog-content-length-range)')
    reportedSizeOverride = corge.config.limits.maxFileBytes + 1
    await assert.rejects(
      () => client.files.download(ref),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 413 && err.code === 'FILE_TOO_LARGE'
    )
    assert.equal(gcsDownloadCalls, 0, 'Oversized GCS object MUST be rejected before buffering via download()')
    reportedSizeOverride = undefined
    const okBuf = await client.files.download(ref)
    assert.equal(gcsDownloadCalls, 1)
    assert.equal(okBuf.byteLength, validPdf.byteLength)
  })

  test('[P1-7, P1-8 & P1-9] Workflow attempt>=1 leaseContended, same-taskId scan isolation, webhook wait:true inside workflow, cloud_task 503 lease & pg-connection-string TLS parity', async () => {
    // [P1-7a] claimTaskEpochTx marks attempt>=1 crash (currentEpoch = expectedEpoch + 2 / +3) as leaseContended: true
    const nowMs = Date.now()
    for (const currentEpoch of [2, 3]) {
      const mockTaskDoc = {
        get: async () => ({
          data: () => ({
            status: 'running',
            epoch: currentEpoch,
            activeRunId: 'run-crashed',
            lastHeartbeatAt: nowMs - 2_000
          })
        })
      }
      const txDb = {
        runTransaction: async <T>(fn: (tx: { get: (r: typeof mockTaskDoc) => ReturnType<typeof mockTaskDoc.get> }) => Promise<T>) =>
          fn({ get: (r) => r.get() })
      }
      const res = await claimTaskEpochTx(
        txDb as never,
        mockTaskDoc as never,
        { taskId: 't_retry_crash', workflowName: 'demo', params: {}, isDev: true },
        0,
        () => 'user'
      )
      assert.equal(res.aborted, true)
      assert.equal('leaseContended' in res && res.leaseContended, true, `currentEpoch=${currentEpoch} must be leaseContended`)
    }

    // [P1-7b] AttachmentsService.scan does NOT coalesce two executions of the SAME taskId (hedged/retried epoch)
    const scanClient = new Corge({ env: { ...corge.env, isDev: true }, userId: 'u_scan_p17', role: 'user' })
    const ref = `u_scan_p17_${'c'.repeat(24)}`
    let readMetaCalls = 0
    const fileDoc = {
      id: ref, userId: 'u_scan_p17', shaSum: 'c'.repeat(24), fileName: 'c.pdf', contentType: 'application/pdf',
      size: 10, scan: { type: 'other', confidence: 1, fields: {}, markdown: 'ok' }, scanError: null,
      deleted: false, createdAt: new Date(), updatedAt: new Date()
    }
    const fakeScanDb = {
      collection: () => ({
        doc: () => ({
          get: async () => {
            readMetaCalls += 1
            await new Promise((r) => setTimeout(r, 25))
            return { exists: true, id: ref, data: () => fileDoc }
          }
        })
      })
    }
    ;(scanClient.db as unknown as { firestore: () => unknown }).firestore = () => fakeScanDb
    const wfReg = {
      'scan-same-task': {
        mode: 'workflow' as const,
        deadlineSeconds: 60,
        runTask: async (_p: unknown, step: Corge['step']) => scanClient.attachments.scan({ ref }, { step })
      }
    }
    const taskState = {
      taskId: 'same_task_p17', workflowName: 'scan-same-task', status: 'running', epoch: 0, activeRunId: null as string | null,
      params: {}, steps: {}, compensatedSteps: {}, userId: 'u_scan_p17', userRole: 'user',
      lastHeartbeatAt: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    }
    const scanTaskDb = {
      collection: (col: string) => ({
        doc: (id: string) => ({
          id,
          get firestore() { return scanTaskDb },
          get: async () =>
            col === 'file'
              ? (readMetaCalls += 1, await new Promise((r) => setTimeout(r, 30)), { exists: true, id: ref, data: () => fileDoc })
              : { exists: true, id, data: () => ({ ...taskState }) },
          set: async (patch: Record<string, unknown>) => { Object.assign(taskState, patch) }
        })
      }),
      runTransaction: async <T>(fn: (tx: { get: (r: { get: () => Promise<unknown> }) => Promise<unknown>; set: (r: { set: (d: Record<string, unknown>) => Promise<void> }, d: Record<string, unknown>) => void }) => Promise<T>) => {
        const writes: Array<() => Promise<void>> = []
        const out = await fn({
          get: (r) => r.get(),
          set: (r, d) => { writes.push(() => r.set(d)) }
        })
        for (const w of writes) await w()
        return out
      }
    }
    ;(scanClient.db as unknown as { firestore: () => unknown }).firestore = () => scanTaskDb
    const pHedge1 = scanClient.internals.workflows.execute(
      { taskId: 'same_task_p17', workflowName: 'scan-same-task', params: {}, isDev: true },
      wfReg
    ).catch(() => {})
    await new Promise((r) => setTimeout(r, 5))
    // Force stale heartbeat so hedge execution 2 claims epoch 2 on the EXACT SAME taskId while execution 1 is mid-scan
    taskState.lastHeartbeatAt = 0
    await scanClient.internals.workflows.execute(
      { taskId: 'same_task_p17', workflowName: 'scan-same-task', params: {}, isDev: true },
      wfReg
    )
    await pHedge1
    assert.equal(readMetaCalls, 2, 'Hedged execution 2 for the SAME taskId MUST NOT coalesce onto stale execution 1 in scan singleflight')
    assert.equal(taskState.status, 'completed')

    // [P1-8a] Outbound webhook wait:true inside a consumer workflow does NOT lock 5-min 'queued' lease on transient 503
    const whStore = new Map<string, Record<string, unknown>>()
    const whDb = {
      doc: (path: string) => ({
        get: async () => ({ exists: whStore.has(path), data: () => whStore.get(path) }),
        set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          whStore.set(path, opts?.merge ? { ...(whStore.get(path) ?? {}), ...data } : { ...data })
        }
      }),
      collection: (col: string) => ({
        doc: (id: string) => ({
          id,
          get: async () => ({ exists: whStore.has(`${col}/${id}`), data: () => whStore.get(`${col}/${id}`) }),
          set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            const key = `${col}/${id}`
            whStore.set(key, opts?.merge ? { ...(whStore.get(key) ?? {}), ...data } : { ...data })
          }
        })
      }),
      runTransaction: async <T>(fn: (tx: { get: (r: { get: () => Promise<unknown> }) => Promise<unknown>; set: (r: { set: (d: Record<string, unknown>, o?: { merge?: boolean }) => Promise<void> }, d: Record<string, unknown>, o?: { merge?: boolean }) => void }) => Promise<T>) => {
        const writes: Array<() => Promise<void>> = []
        const res = await fn({
          get: (r) => r.get(),
          set: (r, d, o) => { writes.push(() => r.set(d, o)) }
        })
        for (const w of writes) await w()
        return res
      }
    }
    const whClient = new Corge({ env: { ...corge.env, isDev: true, WH_URL_P18: 'https://93.184.216.34/hook' }, userId: 'admin', role: 'admin' })
    ;(whClient.db as unknown as { firestore: () => unknown }).firestore = () => whDb
    whClient.internals.webhooks.registerWebhooks(
      { p18_target: { url: 'https://93.184.216.34/hook', events: ['order.*'] } },
      true
    )
    const prevUseCloudTasks = corge.config.tasks.useCloudTasks
    const origFetch = globalThis.fetch
    let whAttempts = 0
    const dispatchedDedupeKeys: string[] = []
    try {
      globalThis.fetch = (async () => {
        whAttempts += 1
        return new Response(whAttempts === 1 ? 'upstream down' : 'ok', { status: whAttempts === 1 ? 503 : 200 })
      }) as typeof fetch

      // Run wait:true emit INSIDE a consumer workflow context (not _corge.webhook.deliver) with useCloudTasks=true
      corge.config.tasks.useCloudTasks = false
      const wfRes = await whClient.internals.workflows.dispatch(
        'consumer.order.sync',
        async () => {
          corge.config.tasks.useCloudTasks = true
          try {
            const r1 = await whClient.webhooks.emit('order.created', { id: 1 }, { eventId: 'evt_p18_wf', wait: true })
            const r2 = await whClient.webhooks.emit('order.created', { id: 1 }, { eventId: 'evt_p18_wf', wait: true })
            return { r1, r2 }
          } finally {
            corge.config.tasks.useCloudTasks = false
          }
        },
        {},
        { mode: 'workflow', wait: true, userId: 'admin', userRole: 'admin' }
      )
      assert.equal(wfRes.r1.deliveries[0]?.status, 'failed')
      assert.equal(
        wfRes.r2.deliveries[0]?.status,
        'delivered',
        `Immediate retry after wait:true 503 inside consumer workflow MUST NOT be deduped (got ${JSON.stringify(wfRes.r2.deliveries[0])})`
      )

      // [P1-8b] Async webhook dispatch scopes dedupeKey by claim.leaseId so post-lease re-emit dispatches fresh task
      const origWhWithState = whClient.withState
      ;(whClient as unknown as { withState: (s: Parameters<Corge['withState']>[0]) => Corge }).withState = (s) => {
        const child = origWhWithState(s)
        const childInternals = child.internals
        Object.defineProperty(child, 'internals', {
          get: () => ({
            ...childInternals,
            workflows: {
              ...childInternals.workflows,
              dispatch: async (_n: string, _fn: unknown, _job: unknown, opts?: { dedupeKey?: string }) => {
                if (opts?.dedupeKey) dispatchedDedupeKeys.push(opts.dedupeKey)
                return { taskId: `t_${dispatchedDedupeKeys.length}` }
              }
            }
          })
        })
        return child
      }
      corge.config.tasks.useCloudTasks = true
      const emit1 = await whClient.webhooks.emit('order.paid', { id: 2 }, { eventId: 'evt_p18_reemit', wait: false })
      const delId = emit1.deliveries[0]!.deliveryId
      // Expire lease in Firestore to simulate exhausted retries + 5-min lease expiry
      const existingDel = whStore.get(`webhook_delivery/${delId}`)!
      whStore.set(`webhook_delivery/${delId}`, { ...existingDel, leaseUntilMs: Date.now() - 1_000 })
      await whClient.webhooks.emit('order.paid', { id: 2 }, { eventId: 'evt_p18_reemit', wait: false })
      assert.equal(dispatchedDedupeKeys.length, 2)
      assert.notEqual(dispatchedDedupeKeys[0], dispatchedDedupeKeys[1], 'Post-lease re-emit must use a distinct lease-scoped dedupeKey')
      assert.ok(dispatchedDedupeKeys[0]!.startsWith(`${delId}:`))
    } finally {
      corge.config.tasks.useCloudTasks = prevUseCloudTasks
      globalThis.fetch = origFetch
    }

    // [P1-8c] cloud.tasks uses <=30s lease & throws retryable 503 CLOUD_TASK_LEASE_ACTIVE on live lease contention
    assert.ok(CLOUD_TASK_LEASE_MS <= 30_000)
    const ctStore = new Map<string, Record<string, unknown>>([
      [
        'ct_active_lease',
        {
          taskId: 'ct_active_lease', userId: 'u1', userRole: 'user', kind: 'handler', target: 'h1',
          status: 'running', executeAt: new Date(nowMs - 5_000).toISOString(), scheduledFor: new Date(nowMs - 5_000).toISOString(),
          hopsRemaining: 0, chainDepth: 0, queue: 'q', leaseId: 'lease_live', leaseUntilMs: nowMs + 20_000,
          payload: { kind: 'handler', handler: 'h1' }
        }
      ]
    ])
    const ctDb = {
      collection: () => ({
        doc: (id: string) => ({
          get: async () => ({ exists: ctStore.has(id), data: () => ctStore.get(id) })
        })
      }),
      runTransaction: async <T>(fn: (tx: { get: (r: { get: () => Promise<unknown> }) => Promise<unknown> }) => Promise<T>) =>
        fn({ get: (r) => r.get() })
    }
    const ctCore = new Corge({ env: { ...corge.env, isDev: true }, userId: 'admin', role: 'admin' })
    ;(ctCore.db as unknown as { firestore: () => unknown }).firestore = () => ctDb
    await assert.rejects(
      () => ctCore.internals.cloud.tasks.executeTask({ taskId: 'ct_active_lease', isDev: true }, { nowMs }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'CLOUD_TASK_LEASE_ACTIVE'
    )

    // [P1-9] pg-connection-string TLS parity: relative/space URIs, ?host= checkServerIdentity & @/ query params
    const require = createRequire(import.meta.url)
    const ConnectionParameters = require('pg/lib/connection-parameters') as new (cfg: unknown) => {
      host?: string
      database?: string
      options?: string
      ssl?: boolean | { ca?: string; rejectUnauthorized?: boolean; checkServerIdentity?: unknown }
    }
    const fakeCa = '-----BEGIN CERTIFICATE-----\nFAKECA\n-----END CERTIFICATE-----'
    const baseCfg = {
      provider: 'cloud-sql-postgres' as const,
      instanceConnectionName: 'my-proj:us-central1:my-inst',
      ssl: { mode: 'require' as const }
    }
    for (const [label, connStr, expectedOptions] of [
      ['rel_noverify', 'mydb?host=34.1.2.3&sslmode=no-verify', undefined],
      ['rel_disable', '?host=34.1.2.3&sslmode=disable', undefined],
      ['three_slash', 'postgres:///db?host=34.1.2.3&sslmode=require', undefined],
      ['opt_atslash', 'postgres://u:p@34.1.2.3/db?options=@/&sslmode=no-verify', '@/'],
      ['space_db', 'postgres://u:p@34.1.2.3/my db?sslmode=no-verify', undefined]
    ] as const) {
      const poolCfg = resolveCloudDbPoolConfig(baseCfg, false, { DATABASE_URL: connStr, DB_SSL_CA: fakeCa })
      assert.ok(poolCfg, label)
      const cp = new ConnectionParameters(poolCfg)
      assert.equal(cp.host, '34.1.2.3', `${label}: host`)
      assert.equal(typeof cp.ssl, 'object', `${label}: ssl must remain object`)
      assert.equal((cp.ssl as { rejectUnauthorized?: boolean }).rejectUnauthorized, true, `${label}: rejectUnauthorized`)
      assert.equal(Boolean((cp.ssl as { ca?: string }).ca), true, `${label}: ca preserved`)
      assert.equal(typeof (cp.ssl as { checkServerIdentity?: unknown }).checkServerIdentity, 'function', `${label}: Cloud SQL checkServerIdentity`)
      if (expectedOptions) assert.equal(cp.options, expectedOptions, `${label}: options preserved`)
      if (label === 'space_db') assert.equal(cp.database, 'my db', `${label}: space database preserved`)
    }
    const disabledCfg = resolveCloudDbPoolConfig(
      { provider: 'cloud-sql-postgres', ssl: { mode: 'disable' } },
      false,
      { DATABASE_URL: 'mydb?host=34.1.2.3&sslmode=require' }
    )
    const cpDisabled = new ConnectionParameters(disabledCfg)
    assert.equal(cpDisabled.ssl, false, 'ssl.mode=disable must stay false on relative URI with sslmode=require')
  })

  test('[P1-12] Payments: Dodo change-plan prevent_change + product_id planId, Stripe metered invoice.paid max period & past_due/on_hold activeProvider preservation', async () => {
    corge.createApp({
      plans: corge.define.plans({
        free: { name: 'Free', interval: 'free', amount: 0, quota: { aiTokens: 1_000 } },
        starter: { name: 'Starter', interval: 'month', amount: 1_000, quota: { aiTokens: 10_000 }, providers: { dodo: { productId: { prod: 'pdt_starter_live', dev: 'pdt_starter_dev' } } } },
        pro: { name: 'Pro', interval: 'month', amount: 5_000, quota: { aiTokens: 100_000 }, providers: { dodo: { productId: { prod: 'pdt_pro_live', dev: 'pdt_pro_dev' } } } }
      }),
      products: corge.define.products({
        topup_100: { name: 'Topup', amount: 500, grants: { credits: 100 } }
      })
    })

    const payStore = new Map<string, Record<string, unknown>>()
    const now = new Date()
    payStore.set('payment_customer/u_dodo', {
      id: 'u_dodo', userId: 'u_dodo', activeProvider: 'dodo', dodoCustomerId: 'cus_dodo_1',
      planId: 'starter', subscriptionId: 'sub_dodo_1', subscriptionStatus: 'active',
      cancelAtPeriodEnd: false, bonusAiTokens: 0, credits: 0, bonusMetrics: {}, deleted: false, createdAt: now, updatedAt: now
    })
    const makeDoc = (path: string) => ({
      id: path.split('/').pop()!,
      get: async () => ({ exists: payStore.has(path), id: path.split('/').pop()!, data: () => (payStore.has(path) ? { ...payStore.get(path) } : undefined) }),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        payStore.set(path, opts?.merge ? { ...(payStore.get(path) ?? {}), ...data } : { ...data })
      },
      update: async (patch: Record<string, unknown>) => {
        payStore.set(path, { ...(payStore.get(path) ?? {}), ...patch })
      }
    })
    const payDb = {
      collection: (col: string) => ({ doc: (id: string) => makeDoc(`${col}/${id}`) }),
      runTransaction: async <T>(fn: (tx: { get: (r: ReturnType<typeof makeDoc>) => ReturnType<ReturnType<typeof makeDoc>['get']>; set: (r: ReturnType<typeof makeDoc>, d: Record<string, unknown>, o?: { merge?: boolean }) => void }) => Promise<T>) => {
        const writes: Array<() => Promise<void>> = []
        const res = await fn({
          get: (r) => r.get(),
          set: (r, d, o) => { writes.push(() => r.set(d, o)) }
        })
        for (const w of writes) await w()
        return res
      }
    }
    const payClient = new Corge({
      env: { ...corge.env, isDev: true, DODO_SANDBOX_API_KEY: 'dodo_live_test_key' },
      userId: 'u_dodo',
      role: 'user'
    })
    ;(payClient.db as unknown as { firestore: () => unknown }).firestore = () => payDb

    // 1. Dodo changeSubscriptionTier sends on_payment_failure: 'prevent_change' and metadata: { userId, planId }
    const dodoCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      dodoCalls.push({ url, method: init?.method ?? 'GET', body })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    try {
      await payClient.payments.changeSubscriptionTier({ plan: 'pro', proration: 'prorated_immediately' })
    } finally {
      globalThis.fetch = origFetch
    }
    const changeCall = dodoCalls.find((c) => c.url.includes('/change-plan'))
    assert.ok(changeCall, 'Expected POST /subscriptions/:id/change-plan')
    assert.equal(changeCall.body.on_payment_failure, 'prevent_change')
    assert.deepEqual(changeCall.body.metadata, { userId: 'u_dodo', planId: 'pro' })

    // 2. Dodo subscription.plan_changed webhook with stale metadata.planId='starter' but new product_id='pdt_pro_dev' resolves planId='pro'
    const dodoEv = normalizeDodoEvent({
      type: 'subscription.plan_changed',
      id: 'evt_dodo_plan_1',
      data: {
        subscription_id: 'sub_dodo_1',
        status: 'active',
        product_id: 'pdt_pro_dev',
        metadata: { userId: 'u_dodo', planId: 'starter' }
      }
    })
    assert.equal(dodoEv.planId, 'pro', 'Dodo product_id must override stale pre-change metadata.planId')
    await applyPaymentWebhookStateUpdate(payClient, 'dodo', dodoEv)
    assert.equal(payStore.get('payment_customer/u_dodo')?.planId, 'pro')

    // 3. Stripe metered-overage invoice.paid with in-arrears usage line FIRST and in-advance licensed line SECOND selects NEW period
    const prevStart = Math.floor(Date.UTC(2026, 9, 1) / 1000)
    const prevEnd = Math.floor(Date.UTC(2026, 10, 1) / 1000)
    const newStart = Math.floor(Date.UTC(2026, 10, 1) / 1000)
    const newEnd = Math.floor(Date.UTC(2026, 11, 1) / 1000)
    const stripeEv = normalizeStripeEvent({
      id: 'evt_stripe_metered_1',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_1',
          subscription: 'sub_st_1',
          billing_reason: 'subscription_cycle',
          metadata: { userId: 'u_dodo', planId: 'pro' },
          lines: {
            data: [
              { id: 'il_metered_arrears', period: { start: prevStart, end: prevEnd } },
              { id: 'il_licensed_advance', period: { start: newStart, end: newEnd } }
            ]
          }
        }
      }
    })
    assert.equal(stripeEv.currentPeriodStart, new Date(newStart * 1000).toISOString())
    assert.equal(stripeEv.currentPeriodEnd, new Date(newEnd * 1000).toISOString())

    // 4. One-time purchase on secondary provider (stripe) while primary (dodo) sub is on_hold/past_due MUST preserve activeProvider='dodo'
    for (const status of ['on_hold', 'past_due'] as const) {
      payStore.set('payment_customer/u_delinq', {
        id: 'u_delinq', userId: 'u_delinq', activeProvider: 'dodo', dodoCustomerId: 'cus_d_del',
        planId: 'pro', subscriptionId: 'sub_d_del', subscriptionStatus: status,
        bonusAiTokens: 0, credits: 0, bonusMetrics: {}, deleted: false, createdAt: now, updatedAt: now
      })
      const oneTimeEv = normalizeStripeEvent({
        id: `evt_onetime_${status}`,
        type: 'payment_intent.succeeded',
        data: { object: { id: `pi_${status}`, amount: 500, currency: 'usd', metadata: { userId: 'u_delinq', productId: 'topup_100' } } }
      })
      await applyPaymentWebhookStateUpdate(payClient, 'stripe', oneTimeEv)
      assert.equal(
        payStore.get('payment_customer/u_delinq')?.activeProvider,
        'dodo',
        `activeProvider must stay 'dodo' when sub status is '${status}'`
      )
      assert.equal(payStore.get('payment_customer/u_delinq')?.credits, 100)
    }
  })

  test('[P1-13] CLI linkCorge refuses self-symlink wipe & mergeFirestoreRules preserves inline/wildcard/multi-root deny rules + rewrites $(database)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'corge-cli-p113-'))
    try {
      // 1. linkCorge pointing to consumer's own node_modules/@corgelabs/corge MUST throw without deleting it
      const consumer = join(tmp, 'consumer')
      const installedCorge = join(consumer, 'node_modules/@corgelabs/corge')
      mkdirSync(installedCorge, { recursive: true })
      writeFileSync(join(installedCorge, 'package.json'), JSON.stringify({ name: '@corgelabs/corge' }), 'utf8')
      assert.throws(() => linkCorge(installedCorge, consumer), /self-symlink/)
      assert.equal(existsSync(join(installedCorge, 'package.json')), true, 'Installed @corgelabs/corge must remain intact')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    const baseFs = readFileSync(resolve(process.cwd(), 'infra/firestore.base.rules'), 'utf8')

    // 2. Inline nested match block must NOT be widened by base /chat/{chatId}/messages/{messageId}
    const inlineRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /chat/{chatId} { allow read, write: if false; match /messages/{messageId} { allow read, write: if false; } }',
      '  }',
      '}'
    ].join('\n')
    const mergedInline = mergeFirestoreRules(baseFs, inlineRules)
    assert.equal(mergedInline.includes('match /chat/{chatId}/messages/{messageId}'), false)

    // 3. Collection-scoped recursive wildcard (/chat/{all=**}) must cover /chat/{chatId} & /chat/{chatId}/messages/{messageId}
    const wildcardRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /chat/{all=**} { allow read, write: if false; }',
      '  }',
      '}'
    ].join('\n')
    const mergedWildcard = mergeFirestoreRules(baseFs, wildcardRules)
    assert.equal(mergedWildcard.includes('match /chat/{chatId}'), false)
    assert.equal(mergedWildcard.includes('match /chat/{chatId}/messages/{messageId}'), false)
    assert.equal(mergedWildcard.includes('match /file/{fileId}'), true)

    // 4. Multiple root blocks: deny rule in 2nd root block prevents injecting permissive base /chat rule
    const multiRootRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /custom/{id} { allow read: if false; }',
      '  }',
      '  match /databases/{database}/documents {',
      '    match /chat/{chatId} { allow read, write: if false; }',
      '  }',
      '}'
    ].join('\n')
    const mergedMultiRoot = mergeFirestoreRules(baseFs, multiRootRules)
    const chatMatches = mergedMultiRoot.match(/match \/chat\/\{chatId\}\s*\{/g) ?? []
    assert.equal(chatMatches.length, 1, 'Must NOT inject duplicate permissive /chat/{chatId} when present in 2nd root block')

    // 5. Custom {db} root variable rewrites $(database) -> $(db)
    const customDbRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{db}/documents {',
      '    match /custom/{id} { allow read: if false; }',
      '  }',
      '}'
    ].join('\n')
    const mergedCustomDb = mergeFirestoreRules(baseFs, customDbRules)
    assert.equal(mergedCustomDb.includes('$(database)'), false, 'No undeclared $(database) may remain inside {db} root')
    assert.equal(mergedCustomDb.includes('$(db)'), true, 'Base rules must rewrite $(database) -> $(db)')
  })
})
