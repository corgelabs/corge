import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { z } from 'zod'
import {
  buildFcmV1Payload,
  computeHopSchedule,
  getScheduledQueueName,
  isPermanentFcmTokenError,
  isUsableDeviceToken
} from '../src/cloud'
import { corge } from '../src/index'

const parseMcpResponse = async (res: Response): Promise<any> => {
  const txt = await res.text()
  const line = txt.startsWith('event:')
    ? txt
        .split('\n')
        .find((l) => l.startsWith('data:'))!
        .slice(5)
        .trim()
    : txt
  return JSON.parse(line)
}

describe('Corge 4.1.0 — WASM Code Mode, Dedicated-Queue Cloud Tasks & FCM Push', () => {
  const savedEnv = { ...process.env }

  beforeEach(() => {
    process.env.SDK_API_KEY = 'test-master-key-code-mode'
    corge.define.config({
      gcpProject: 'corge-test-proj',
      mcp: { mode: 'hybrid' },
      codeMode: {
        enabled: true,
        memoryLimitBytes: 16 * 1024 * 1024,
        timeoutMs: 5_000,
        cpuTimeoutMs: 5_000,
        maxRpcCalls: 10,
        maxInFlightRpcCalls: 10,
        maxResultBytes: 256_000
      },
      cloud: {
        tasks: { enabled: true, maxChainDepth: 2 },
        push: {
          enabled: true,
          projectId: { prod: 'fcm-prod-proj', dev: 'fcm-dev-proj' },
          webBaseUrl: { prod: 'https://app.example.com', dev: 'https://dev.example.com' },
          ignoredTokenSubstrings: []
        }
      }
    })
  })

  afterEach(() => {
    corge.internals.cloud.tasks.clearTestDispatcher()
    corge.internals.cloud.push.clearTestTransport()
    corge.internals.webhooks.clearTestTransport()
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k]
    }
    Object.assign(process.env, savedEnv)
  })

  test('codeMode sandbox: WASM QuickJS blocks host escapes, kills infinite loops, enforces RAM & RPC budgets', async () => {
    corge.createApp({
      routes: {
        ping: corge.define.route({
          method: 'POST',
          path: '/ping',
          mcp: true,
          input: z.object({ n: z.number().optional() }),
          handler: ({ input }) => ({ pong: input.n ?? 1 })
        })
      }
    })

    // 1. Zero host escape: no process, require, fetch, fs, or prototype constructor escape
    const isolation = await corge.code.execute(
      {
        code: `
          const ctorEscape = (() => {
            try { return ({}).constructor.constructor('return typeof process')() } catch { return 'blocked' }
          })()
          return {
            hasProcess: typeof process !== 'undefined',
            hasRequire: typeof require !== 'undefined',
            hasFetch: typeof fetch !== 'undefined',
            hasBuffer: typeof Buffer !== 'undefined',
            ctorEscape
          }
        `
      },
      { userId: 'user_1', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(isolation.result, {
      hasProcess: false,
      hasRequire: false,
      hasFetch: false,
      hasBuffer: false,
      ctorEscape: 'blocked'
    })

    // 2. Unauthorized static import rejected fail-closed
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: `import fs from 'node:fs'\nreturn fs` },
          { userId: 'user_1', role: 'user', callerScopes: ['*'] }
        ),
      /Unsupported import/i
    )

    // 3. Infinite loop killed by QuickJS CPU interrupt handler
    const t0 = Date.now()
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: `while (true) {}`, timeoutMs: 250 },
          { userId: 'user_1', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.code === 'CODE_TIMEOUT'
    )
    assert.ok(Date.now() - t0 < 2_500, 'Infinite loop must abort quickly')

    // 4. Memory bomb aborted by QuickJS 16MiB heap cap without crashing host Node
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: `const arr = []; for (let i = 0; i < 1_000_000; i++) arr.push({ i, s: 'v' + i }); return arr.length` },
          { userId: 'user_1', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 413 && err.code === 'CODE_MEMORY_LIMIT'
    )

    // 5. Max RPC calls limit (configured maxRpcCalls=10)
    await assert.rejects(
      () =>
        corge.code.execute(
          {
            code: `
              let total = 0
              for (let i = 0; i < 15; i++) {
                const r = await corge.routes.ping({ n: i })
                total += r.pong
              }
              return total
            `
          },
          { userId: 'user_1', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.code === 'CODE_RPC_LIMIT_EXCEEDED'
    )
  })

  test('codeMode RPC bridge: virtual @corgelabs/corge import, Promise.all concurrency, tiered capabilities & 409 passthrough', async () => {
    const pushSent: unknown[] = []
    corge.internals.cloud.push.setTestTransport(async (req) => {
      pushSent.push(req)
      return { status: 200, data: { name: 'projects/fcm-prod-proj/messages/m1' } }
    })

    corge.createApp({
      routes: {
        offers_list: corge.define.route({
          method: 'GET',
          path: '/offers',
          mcp: true,
          scopes: ['club:broker', 'club:client'],
          query: z.object({ unitId: z.coerce.number().int().positive() }),
          handler: ({ query }) => ({
            offers: [
              { id: 1, unitId: query.unitId, rent: 100000 },
              { id: 2, unitId: query.unitId, rent: 145000 }
            ]
          })
        }),
        offers_accept: corge.define.route({
          method: 'POST',
          path: '/offers/:offerId/accept',
          mcp: true,
          scopes: ['club:client'],
          params: z.object({ offerId: z.coerce.number().int().positive() }),
          input: z.object({ dryRun: z.boolean().optional(), conflict: z.boolean().optional() }),
          handler: ({ params, input }) => {
            if (input.conflict) {
              corge.errors.httpError(409, 'Already confirmed', 'OFFER_ALREADY_FINALIZED', {
                extra: { currentOffer: { id: params.offerId, status: 'confirmed' } }
              })
            }
            return { accepted: !input.dryRun, dryRun: Boolean(input.dryRun), offerId: params.offerId }
          }
        })
      }
    })

    // 1. Virtual import { corge } from '@corgelabs/corge' + Promise.all + console.log capture
    const clientRun = await corge.code.execute(
      {
        input: { minRent: 120000 },
        code: `
          import { corge } from '@corgelabs/corge'
          const [a, b] = await Promise.all([
            corge.routes.offers_list({ unitId: 1001 }),
            corge.call('offers_list', { unitId: 1002 })
          ])
          const top = [...a.offers, ...b.offers].filter((o) => o.rent >= ctx.input.minRent)
          console.log('matched', top.length)
          const accepted = await corge.routes.offers_accept({ offerId: top[0].id })
          return { matched: top.length, accepted }
        `
      },
      { userId: 'club_client_1', role: 'user', callerScopes: ['club:client'] }
    )
    assert.deepEqual(clientRun.result, {
      matched: 2,
      accepted: { accepted: true, dryRun: false, offerId: 2 }
    })
    assert.deepEqual(clientRun.logs, ['matched 2'])
    assert.equal(clientRun.callsUsed, 3)

    // 2. Broker cannot invoke landlord-only route inside sandbox
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: `return await corge.routes.offers_accept({ offerId: 2 })` },
          { userId: 'club_broker_1', role: 'user', callerScopes: ['club:broker'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )

    // 3. Regular user cannot call admin-only SDK primitives or raw firestore() / internals
    for (const forbiddenSnippet of [
      `return await corge.db.firestore()`,
      `return await corge.cloud.push.send({ token: 'tok', body: 'hi' })`,
      `return await corge.emails.send({ to: 'a@b.com', subject: 'hi', text: 'hi' })`,
      `return await corge.internals.auth.getUser('admin')`
    ]) {
      await assert.rejects(
        () =>
          corge.code.execute(
            { code: forbiddenSnippet },
            { userId: 'club_client_1', role: 'user', callerScopes: ['club:client'] }
          ),
        (err: unknown) =>
          corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'CODE_CAPABILITY_DENIED'
      )
    }

    // 4. Structured 409 error with currentOffer is catchable inside guest script
    const caught409 = await corge.code.execute(
      {
        code: `
          try {
            await corge.routes.offers_accept({ offerId: 99, conflict: true })
            return { caught: false }
          } catch (e) {
            return { caught: true, code: e.code, status: e.status, currentOffer: e.body?.currentOffer }
          }
        `
      },
      { userId: 'club_client_1', role: 'user', callerScopes: ['club:client'] }
    )
    assert.deepEqual(caught409.result, {
      caught: true,
      code: 'OFFER_ALREADY_FINALIZED',
      status: 409,
      currentOffer: { id: 99, status: 'confirmed' }
    })

    // 5. Admin script CAN invoke corge.cloud.push.send
    const adminRun = await corge.code.execute(
      {
        code: `return await corge.cloud.push.send({ token: 'fcm_tok_123', title: 'Alert', body: 'Done' })`
      },
      { userId: 'admin', role: 'admin', callerScopes: ['*'] }
    )
    assert.equal((adminRun.result as { delivered: boolean }).delivered, true)
    assert.equal(pushSent.length, 1)
  })

  test('codeMode worker engine: native TS, non-blocking event loop, cpuTimeoutMs vs timeoutMs, detached RPC, soft truncation & breakout guard', async () => {
    corge.createApp({
      routes: {
        slow_echo: corge.define.route({
          method: 'POST',
          path: '/slow-echo',
          codeMode: true,
          input: z.object({ delayMs: z.number().int().min(0).max(2_000).optional(), tag: z.string().optional() }),
          handler: async ({ input }) => {
            if (input.delayMs) await new Promise((r) => setTimeout(r, input.delayMs))
            return { tag: input.tag ?? 'ok' }
          }
        })
      }
    })

    // 1. Native TypeScript syntax (interfaces, annotations, `as`, typed default export)
    const tsRes = await corge.code.execute<{ userId: string; total: number; tag: string }>(
      {
        input: { base: 19 },
        code: `
          import { corge } from '@corgelabs/corge'
          interface InputShape { base: number }
          export default async (c: { userId: string; input: unknown }) => {
            const cfg = c.input as InputShape
            const echo = (await corge.routes.slow_echo({ tag: 'ts-ok' })) as { tag: string }
            const total: number = cfg.base + 23
            return { userId: c.userId, total, tag: echo.tag }
          }
        `
      },
      { userId: 'u_ts', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(tsRes.result, { userId: 'u_ts', total: 42, tag: 'ts-ok' })
    assert.equal(tsRes.callsUsed, 1)

    // 2. Worker isolation: runaway guest loop does NOT block Node's main event loop
    corge.define.config({ codeMode: { timeoutMs: 2_000, cpuTimeoutMs: 350 } })
    let tickElapsedMs = 9999
    const loopPromise = corge.code.execute(
      { code: 'while (true) {}' },
      { userId: 'u_spin', role: 'user', callerScopes: ['*'] }
    )
    const tickStart = performance.now()
    await new Promise((r) => setTimeout(r, 30))
    tickElapsedMs = performance.now() - tickStart
    await assert.rejects(
      () => loopPromise,
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) &&
        err.status === 408 &&
        err.code === 'CODE_TIMEOUT' &&
        /CPU time limit/i.test(err.message)
    )
    assert.ok(tickElapsedMs < 180, `Main event loop must stay responsive while worker spins (got ${Math.round(tickElapsedMs)}ms)`)

    // 3. Separate cpuTimeoutMs vs timeoutMs: 300ms async I/O wait succeeds under 150ms CPU cap
    corge.define.config({ codeMode: { timeoutMs: 2_000, cpuTimeoutMs: 150 } })
    const slowIoRes = await corge.code.execute<{ tag: string }>(
      { code: `return await corge.routes.slow_echo({ delayMs: 300, tag: 'io-ok' })` },
      { userId: 'u_io', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(slowIoRes.result, { tag: 'io-ok' })

    // 4. Detached / unawaited RPC rejected fail-closed
    corge.define.config({ codeMode: { timeoutMs: 5_000, cpuTimeoutMs: 5_000 } })
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: `corge.routes.slow_echo({ delayMs: 150, tag: 'detached' }); return 'early'` },
          { userId: 'u_det', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'CODE_EXECUTION_ERROR'
    )

    // 5. In-guest soft truncation when return payload exceeds maxResultBytes
    corge.define.config({ codeMode: { maxResultBytes: 1_024 } })
    const truncRes = await corge.code.execute<string>(
      { code: `console.log('trunc-log'); return { big: 'x'.repeat(8_000) }` },
      { userId: 'u_trunc', role: 'user', callerScopes: ['*'] }
    )
    assert.equal(truncRes.truncated, true)
    assert.match(String(truncRes.result), /\[truncated > 1024 bytes\]/)
    assert.deepEqual(truncRes.logs, ['trunc-log'])

    // 6. Unbalanced delimiter wrapper breakout rejected fail-closed
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: `}; return { pwned: true }; const x = async () => {` },
          { userId: 'u_brk', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'CODE_EXECUTION_ERROR'
    )
  })

  test('cloud.tasks: dedicated queue, 90-day 28d hop-chaining, dedupe, cancel, fail-closed re-auth & chain depth guard', async () => {
    const dispatches: Array<{ taskId: string; queue: string; scheduleTimeIso: string }> = []
    corge.internals.cloud.tasks.setTestDispatcher(async (job) => {
      dispatches.push({ taskId: job.taskId, queue: job.queue, scheduleTimeIso: job.scheduleTimeIso })
      return { cloudTaskName: `projects/corge-test-proj/locations/me-central1/queues/${job.queue}/tasks/${job.taskId}` }
    })

    let userScopes: readonly string[] = ['club:broker']
    let userActive = true
    corge.internals.cloud.tasks.setTestCallerActiveChecker(async () => userActive)

    const executedHandlers: Array<{ note: string; userId: string }> = []
    const executedRoutes: number[] = []

    corge.createApp({
      routes: {
        remind_unit: corge.define.route({
          method: 'POST',
          path: '/remind/:unitId',
          mcp: true,
          scopes: ['club:broker'],
          params: z.object({ unitId: z.coerce.number().int().positive() }),
          handler: ({ params }) => {
            executedRoutes.push(params.unitId)
            return { reminded: params.unitId }
          }
        })
      },
      cloudTasks: corge.define.cloudTasks({
        'log-reminder': {
          scopes: ['club:broker'],
          input: z.object({ note: z.string() }),
          handler: ({ input, userId }) => {
            executedHandlers.push({ note: input.note, userId })
            return { logged: input.note }
          }
        }
      }),
      resolveCallerScopes: () => userScopes
    })

    // 1. Dedicated queue names strictly isolated from workflow shards
    assert.equal(getScheduledQueueName(false), 'corge-test-proj-scheduled')
    assert.equal(getScheduledQueueName(true), 'corge-test-proj-scheduled-dev')

    // 2. 90-day scheduling uses 28-day hop-chaining (ceil(90/28)-1 = 3 hops remaining)
    const baseMs = Date.parse('2026-06-01T00:00:00.000Z')
    const targetIso = new Date(baseMs + 90 * 24 * 60 * 60 * 1000).toISOString()
    const hopCheck = computeHopSchedule({
      executeAt: targetIso,
      defaultDelaySeconds: 0,
      maxHorizonDays: 1825,
      nowMs: baseMs
    })
    assert.equal(hopCheck.hopsRemaining, 3)

    const scheduled = await corge.cloud.tasks.schedule(
      {
        kind: 'route',
        route: 'remind_unit',
        params: { unitId: 404 },
        executeAt: targetIso,
        dedupeTaskId: 'remind-404-90d'
      },
      { userId: 'broker_u1', role: 'user', nowMs: baseMs, isDev: false }
    )
    assert.equal(scheduled.queue, 'corge-test-proj-scheduled')
    assert.equal(scheduled.hopsRemaining, 3)
    assert.match(scheduled.taskId, /^ctd_[a-f0-9]{32}$/)

    // Duplicate dedupeTaskId returns deduplicated without double enqueue (deterministic per user + dedupeTaskId)
    const dup = await corge.cloud.tasks.schedule(
      {
        kind: 'route',
        route: 'remind_unit',
        params: { unitId: 404 },
        executeAt: targetIso,
        dedupeTaskId: 'remind-404-90d'
      },
      { userId: 'broker_u1', role: 'user', nowMs: baseMs, isDev: false }
    )
    assert.equal(dup.deduplicated, true)
    assert.equal(dup.taskId, scheduled.taskId)
    assert.equal(dispatches.length, 1)

    // Executing early at +28d hops instead of executing target
    const hopRes = await corge.internals.cloud.tasks.executeTask(
      { taskId: scheduled.taskId, isDev: false },
      { nowMs: baseMs + 28 * 24 * 60 * 60 * 1000 }
    )
    assert.equal(hopRes.hopped, true)
    assert.equal(hopRes.status, 'hopping')
    assert.equal(executedRoutes.length, 0)
    assert.equal(dispatches.length, 2)

    // Executing at +90d runs the route and marks completed
    const dueRes = await corge.internals.cloud.tasks.executeTask(
      { taskId: scheduled.taskId, isDev: false },
      { nowMs: baseMs + 90 * 24 * 60 * 60 * 1000 }
    )
    assert.equal(dueRes.status, 'completed')
    assert.deepEqual(executedRoutes, [404])

    // 3. Cancellation prevents execution on wake-up
    const toCancel = await corge.cloud.tasks.schedule(
      { kind: 'handler', handler: 'log-reminder', input: { note: 'cancel-me' }, delaySeconds: 10 },
      { userId: 'broker_u1', role: 'user', nowMs: baseMs, isDev: false }
    )
    await corge.internals.context.run({ env: { ...corge.env, isDev: false }, userId: 'broker_u1', role: 'user' }, () =>
      corge.cloud.tasks.cancel(toCancel.taskId, { isDev: false })
    )
    const afterCancel = await corge.internals.cloud.tasks.executeTask(
      { taskId: toCancel.taskId, isDev: false },
      { nowMs: baseMs + 20_000 }
    )
    assert.equal(afterCancel.skipped, true)
    assert.equal(afterCancel.status, 'cancelled')
    assert.equal(executedHandlers.length, 0)

    // 4. Fail-closed re-auth: revoking caller scope OR disabling account blocks execution at wake-up
    const scopeTask = await corge.cloud.tasks.schedule(
      { kind: 'handler', handler: 'log-reminder', input: { note: 'revoked-scope' }, delaySeconds: 10 },
      { userId: 'broker_u1', role: 'user', nowMs: baseMs, isDev: false }
    )
    userScopes = [] // Scope revoked before wake-up!
    const revokedScopeExec = await corge.internals.cloud.tasks.executeTask(
      { taskId: scopeTask.taskId, isDev: false },
      { nowMs: baseMs + 20_000 }
    )
    assert.equal(revokedScopeExec.status, 'failed')
    assert.equal(revokedScopeExec.errorCode, 'FORBIDDEN')
    userScopes = ['club:broker']

    const disabledTask = await corge.cloud.tasks.schedule(
      { kind: 'handler', handler: 'log-reminder', input: { note: 'disabled-user' }, delaySeconds: 10 },
      { userId: 'broker_u1', role: 'user', nowMs: baseMs, isDev: false }
    )
    userActive = false
    const disabledExec = await corge.internals.cloud.tasks.executeTask(
      { taskId: disabledTask.taskId, isDev: false },
      { nowMs: baseMs + 20_000 }
    )
    assert.equal(disabledExec.status, 'failed')
    assert.equal(disabledExec.errorCode, 'CALLER_REVOKED')
    userActive = true

    // 5. Scheduled Code Mode callback + self-scheduling chainDepth cap (maxChainDepth=2)
    const codeTask = await corge.cloud.tasks.schedule(
      {
        kind: 'code',
        code: `
          const child = await corge.cloud.tasks.schedule({
            kind: 'handler',
            handler: 'log-reminder',
            input: { note: 'from-code-' + ctx.chainDepth },
            delaySeconds: 5
          })
          return { childTaskId: child.taskId }
        `,
        delaySeconds: 10
      },
      { userId: 'broker_u1', role: 'user', chainDepth: 2, nowMs: baseMs, isDev: false }
    )
    // Running at chainDepth=2 attempts child chainDepth=3 > maxChainDepth(2) -> rejected cleanly!
    const chainExceeded = await corge.internals.cloud.tasks.executeTask(
      { taskId: codeTask.taskId, isDev: false },
      { nowMs: baseMs + 20_000 }
    )
    assert.equal(chainExceeded.status, 'failed')
    assert.equal(chainExceeded.errorCode, 'CLOUD_TASK_CHAIN_DEPTH_EXCEEDED')
  })

  test('cloud.push: FCM HTTP v1 payload formatting, ignored token filter & permanent error classification', async () => {
    assert.equal(isUsableDeviceToken('web-placeholder-token-123'), true)
    assert.equal(isUsableDeviceToken('web-placeholder-token-123', ['web-placeholder-token']), false)
    assert.equal(isUsableDeviceToken(''), false)
    assert.equal(isUsableDeviceToken('dValidFcmToken:APA91b'), true)

    const normalPayload = buildFcmV1Payload(
      { token: 'tok1', title: 'Offer Confirmed', body: 'Unit #1001', link: '/offers/501', badge: 2 },
      corge.config.cloud.push,
      false
    ) as any
    assert.equal(normalPayload.message.notification.title, 'Offer Confirmed')
    assert.equal(normalPayload.message.apns.payload.aps.badge, 2)
    assert.equal(normalPayload.message.webpush.fcm_options.link, 'https://app.example.com/offers/501')

    const silentPayload = buildFcmV1Payload(
      { token: 'tok1', silent: true, badge: 0 },
      corge.config.cloud.push,
      false
    ) as any
    assert.equal(silentPayload.message.notification, undefined)
    assert.equal(silentPayload.message.apns.payload.aps['content-available'], 1)
    assert.equal(silentPayload.message.apns.payload.aps.badge, 0)

    assert.equal(
      isPermanentFcmTokenError(404, { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }),
      true
    )
    assert.equal(
      isPermanentFcmTokenError(400, { error: { status: 'INVALID_ARGUMENT', message: 'Invalid registration token' } }),
      true
    )
    assert.equal(isPermanentFcmTokenError(503, { error: { status: 'UNAVAILABLE' } }), false)

    corge.internals.cloud.push.setTestTransport(async (req) => {
      const tok = (req.payload as { message: { token: string } }).message.token
      if (tok === 'dead_tok') {
        return { status: 404, data: { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } } }
      }
      return { status: 200, data: { name: `projects/${req.projectId}/messages/ok_1` } }
    })

    corge.define.config({ cloud: { push: { ignoredTokenSubstrings: ['web-placeholder-token'] } } })
    const batch = await corge.cloud.push.sendBatch(
      [
        { token: 'good_tok', title: 'Hi', body: 'World' },
        { token: 'dead_tok', title: 'Hi', body: 'World' },
        { token: 'web-placeholder-token_skip', title: 'Hi', body: 'World' }
      ],
      { isDev: true }
    )
    assert.equal(batch.total, 3)
    assert.equal(batch.delivered, 1)
    assert.equal(batch.permanentTokenErrors, 1)
    assert.equal(batch.results[2]?.skipped, true)
  })

  test('MCP Code Mode: config mcp.mode switches /api/mcp cleanly between code, tools, and hybrid and runs multi-step scripts', async () => {
    corge.internals.cloud.tasks.setTestDispatcher(async (job) => ({ cloudTaskName: `q/${job.taskId}` }))

    const { devApp } = corge.createApp({
      routes: {
        units_get: corge.define.route({
          method: 'GET',
          path: '/units/:unitId',
          description: 'Fetch a unit by ID.',
          mcp: true,
          scopes: ['club:broker', 'club:client'],
          params: z.object({ unitId: z.coerce.number().int().positive() }),
          handler: ({ params }) => ({ id: params.unitId, askRent: 130000 })
        }),
        offers_decline: corge.define.route({
          method: 'POST',
          path: '/offers/:offerId/decline',
          description: 'Landlord declines an offer.',
          mcp: true,
          scopes: ['club:client'],
          params: z.object({ offerId: z.coerce.number().int().positive() }),
          handler: ({ params }) => ({ declined: params.offerId })
        })
      },
      resolveCallerScopes: ({ c }) => {
        const p = c?.req.header('x-persona')
        if (p === 'broker') return ['club:broker']
        if (p === 'client') return ['club:client']
        return ['*']
      }
    })

    const mcpPost = (body: Record<string, unknown>, persona?: string) =>
      devApp.fetch(
        new Request('http://localhost/api/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${process.env.SDK_API_KEY}`,
            ...(persona ? { 'x-persona': persona } : {})
          },
          body: JSON.stringify(body)
        })
      )

    // 1. Config mode='code' returns ONLY 2 tools: corge_search and corge_execute (ignores any query params)
    corge.define.config({ mcp: { mode: 'code' } })
    const codeToolsRes = await parseMcpResponse(
      await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, 'broker')
    )
    const codeToolNames = codeToolsRes.result.tools.map((t: { name: string }) => t.name).sort()
    assert.deepEqual(codeToolNames, ['corge_execute', 'corge_search'])

    // 2. Config mode='tools' omits corge_search & corge_execute
    corge.define.config({ mcp: { mode: 'tools' } })
    const classicToolsRes = await parseMcpResponse(
      await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 'broker')
    )
    const classicNames = classicToolsRes.result.tools.map((t: { name: string }) => t.name)
    assert.equal(classicNames.includes('units_get'), true)
    assert.equal(classicNames.includes('offers_decline'), false)
    assert.equal(classicNames.includes('corge_execute'), false)

    // 3. Config mode='code': corge_search returns scoped .d.ts omitting landlord-only offers_decline for broker
    corge.define.config({ mcp: { mode: 'code' } })
    const searchCall = await parseMcpResponse(
      await mcpPost(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'corge_search', arguments: { query: 'units offers' } }
        },
        'broker'
      )
    )
    const searchPayload = JSON.parse(searchCall.result.content[0].text) as { routes: Array<{ name: string }>; dts: string }
    assert.equal(searchPayload.routes.some((r) => r.name === 'units_get'), true)
    assert.equal(searchPayload.routes.some((r) => r.name === 'offers_decline'), false)
    assert.match(searchPayload.dts, /units_get/)

    // 4. corge_execute runs multi-step script combining units_get + scheduling a delayed cloud task in 1 MCP call
    const execCall = await parseMcpResponse(
      await mcpPost(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'corge_execute',
            arguments: {
              code: `
                const u = await corge.routes.units_get({ unitId: 777 })
                const task = await corge.cloud.tasks.schedule({
                  kind: 'route',
                  route: 'units_get',
                  params: { unitId: u.id },
                  delaySeconds: 120
                })
                return { unit: u, scheduledTaskId: task.taskId }
              `
            }
          }
        },
        'broker'
      )
    )
    assert.equal(execCall.result.isError, undefined)
    const execPayload = JSON.parse(execCall.result.content[0].text) as {
      result: { unit: { id: number; askRent: number }; scheduledTaskId: string }
      callsUsed: number
    }
    assert.equal(execPayload.result.unit.id, 777)
    assert.ok(execPayload.result.scheduledTaskId.startsWith('ct_'))
    assert.equal(execPayload.callsUsed, 2)
  })
})
