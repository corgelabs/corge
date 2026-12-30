import assert from 'node:assert/strict'
import { createHash, createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { Timestamp, type Firestore } from 'firebase-admin/firestore'
import type { Context } from 'hono'
import { ZodError, z } from 'zod'
import { classifyPermanentScanDefect, validateCachedScan } from '../src/attachments/utils'
import { upsertUserAuthMetaDoc } from '../src/auth/meta'
import { AuthOidcEngine } from '../src/auth/oidc'
import { AuthRecoveryEngine } from '../src/auth/recovery'
import { AuthSessionEngine, tokenCache } from '../src/auth/session'
import { ChatContextEngine } from '../src/chat/context'
import { ChatStreamEngine } from '../src/chat/stream'
import { FORBIDDEN_TOOL_SCHEMA_KEYS } from '../src/chat/utils'
import { expandRuntimeDependencies, mergeFirestoreRules } from '../src/cli/deployer'
import { resolveCloudDbPoolConfig } from '../src/cloud/db/utils'
import { buildFcmV1Payload } from '../src/cloud/push/utils'
import { executeHttpTask } from '../src/cloud/tasks/store'
import { codeExecuteInput } from '../src/code'
import { prepareSandboxSource } from '../src/code/scanner'
import { buildDefaultAllowedOrigins, type AppEnv } from '../src/config'
import { corgeCollections } from '../src/db/collections'
import { cascadeEraseUserCollections } from '../src/db/erasure'
import { isFirestoreAlreadyExistsError, resolveAllowedScope } from '../src/db/utils'
import { getMailtrapUrls } from '../src/emails/providers'
import { formatEmailFromHeader, interpolateEmailTemplate, sanitizeHeaderValue } from '../src/emails/utils'
import { parseAndVerifyEmailWebhook, verifyAndProcessEmailWebhook } from '../src/emails/webhooks'
import { Corge, corge, type CloudDbRegistry, type Register } from '../src/index'
import { resolveActivePeriodKey, resolvePurchaseItem, scaleProductGrants } from '../src/payments/utils'
import { applyPaymentWebhookStateUpdate, normalizePaymentWebhook } from '../src/payments/webhooks'
import { CORGE_ROUTE_DEFAULTS } from '../src/router/defaults'
import {
  getClientIp,
  resolveAllowedCorsOrigin,
  RouterGuardEngine,
  splitUnifiedToolInput
} from '../src/router/guard'
import { maybeHydrateStepValue } from '../src/tasks/claim-check'
import { TaskYieldSignal } from '../src/tasks/schema'
import { claimTaskEpochTx, commitTaskYieldTx, executeCompensateState, releaseTaskLeaseTx } from '../src/tasks/utils'
import { isUpstreamProviderError } from '../src/utils'
import {
  assertAllowedRedirectUrl,
  assertSafePublicUrl,
  isSafePublicUrl,
  normalizeDate,
  resolveScopedEnvMap
} from '../src/utils/crypto'
import { CircuitBreakerOpenError } from '../src/utils/schema'
import { buildWebhookDeliveryDocId } from '../src/webhooks/utils'

const INITIAL_ALLOW_DB_ACCESS = corge.config.codeMode.allowDbAccess

const cloneDoc = <T>(val: T): T => {
  if (val === null || val === undefined || typeof val !== 'object') return val
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T
  if ('toDate' in val && typeof (val as { toDate?: unknown }).toDate === 'function') return val
  if (Array.isArray(val)) return val.map((item) => cloneDoc(item)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = cloneDoc(v)
  return out as T
}

interface MockSnap {
  exists: boolean
  id: string
  ref: MockDocRef
  data: () => Record<string, unknown> | undefined
}

interface MockDocRef {
  id: string
  path: string
  firestore: MockFirestore
  get: () => Promise<MockSnap>
  set: (data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => Promise<void>
  create: (data: Record<string, unknown>) => Promise<void>
  update: (patch: Record<string, unknown>) => Promise<void>
  delete: () => Promise<void>
  onSnapshot: (onNext: (snap: MockSnap) => void, onError?: (err: unknown) => void) => () => void
  collection: (subCol: string) => MockQuery
}

interface MockQuery {
  doc: (id?: string) => MockDocRef
  where: (field: string, op: string, value: unknown) => MockQuery
  orderBy: (field: unknown, dir?: 'asc' | 'desc') => MockQuery
  limit: (n: number) => MockQuery
  select: (...fields: string[]) => MockQuery
  startAfter: (snap: MockSnap) => MockQuery
  get: () => Promise<{ empty: boolean; size: number; docs: MockSnap[] }>
}

interface MockFirestore {
  store: Map<string, Record<string, unknown>>
  doc: (path: string) => MockDocRef
  collection: (colPath: string) => MockQuery
  getAll: (...refs: MockDocRef[]) => Promise<MockSnap[]>
  runTransaction: <T>(
    fn: (tx: {
      get: (ref: MockDocRef) => Promise<MockSnap>
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => void
      update: (ref: MockDocRef, patch: Record<string, unknown>) => void
      delete: (ref: MockDocRef) => void
    }) => Promise<T>
  ) => Promise<T>
}

const createMockFirestore = (): MockFirestore => {
  const store = new Map<string, Record<string, unknown>>()
  const listeners = new Map<string, Set<(snap: MockSnap) => void>>()
  let autoIdCounter = 0

  const makeSnap = (ref: MockDocRef): MockSnap => ({
    exists: store.has(ref.path),
    id: ref.id,
    ref,
    data: () => (store.has(ref.path) ? cloneDoc(store.get(ref.path)) : undefined)
  })

  const notifyListeners = (path: string) => {
    const subs = listeners.get(path)
    if (!subs || subs.size === 0) return
    const snap = makeSnap(makeDocRef(path))
    for (const cb of [...subs]) cb(snap)
  }

  const writeMerge = (
    path: string,
    data: Record<string, unknown>,
    opts?: { merge?: boolean; mergeFields?: string[] }
  ) => {
    const merge = Boolean(opts?.merge || opts?.mergeFields)
    if (merge && store.has(path)) {
      store.set(path, { ...store.get(path), ...cloneDoc(data) })
    } else {
      store.set(path, cloneDoc(data))
    }
    notifyListeners(path)
  }

  const makeDocRef = (path: string): MockDocRef => {
    const id = path.slice(path.lastIndexOf('/') + 1)
    const ref: MockDocRef = {
      id,
      path,
      get firestore() {
        return mockDb
      },
      get: async () => makeSnap(ref),
      set: async (data, opts) => {
        writeMerge(path, data, opts)
      },
      create: async (data) => {
        if (store.has(path)) {
          throw Object.assign(new Error(`6 ALREADY_EXISTS: Document already exists: ${path}`), { code: 6 })
        }
        store.set(path, cloneDoc(data))
        notifyListeners(path)
      },
      update: async (patch) => {
        if (!store.has(path)) {
          throw Object.assign(new Error(`5 NOT_FOUND: No document to update: ${path}`), { code: 5 })
        }
        store.set(path, { ...store.get(path), ...cloneDoc(patch) })
        notifyListeners(path)
      },
      delete: async () => {
        store.delete(path)
        notifyListeners(path)
      },
      onSnapshot: (onNext) => {
        let subs = listeners.get(path)
        if (!subs) {
          subs = new Set()
          listeners.set(path, subs)
        }
        subs.add(onNext)
        queueMicrotask(() => {
          if (subs?.has(onNext)) onNext(makeSnap(ref))
        })
        return () => {
          subs?.delete(onNext)
        }
      },
      collection: (subCol: string) => makeQuery(`${path}/${subCol}`, [], [], undefined)
    }
    return ref
  }

  const makeQuery = (
    colPath: string,
    filters: Array<{ field: string; op: string; value: unknown }>,
    orders: Array<{ field: string; dir: 'asc' | 'desc' }>,
    lim: number | undefined
  ): MockQuery => ({
    doc: (id?: string) => {
      const resolvedId = id ?? `auto_${++autoIdCounter}`
      return makeDocRef(`${colPath}/${resolvedId}`)
    },
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], orders, lim),
    orderBy: (field, dir = 'asc') =>
      makeQuery(colPath, filters, [...orders, { field: typeof field === 'string' ? field : '__name__', dir }], lim),
    limit: (n) => makeQuery(colPath, filters, orders, n),
    select: () => makeQuery(colPath, filters, orders, lim),
    startAfter: () => makeQuery(colPath, filters, orders, lim),
    get: async () => {
      const prefix = `${colPath}/`
      const matched: MockSnap[] = []
      for (const [fullPath, raw] of store.entries()) {
        if (!fullPath.startsWith(prefix)) continue
        const rest = fullPath.slice(prefix.length)
        if (rest.includes('/')) continue
        const ok = filters.every(({ field, op, value }) => {
          const v = raw[field]
          if (op === '==') return v === value
          if (op === 'in' && Array.isArray(value)) return value.includes(v)
          if (op === 'array-contains' && Array.isArray(v)) return v.includes(value)
          return false
        })
        if (ok) matched.push(makeSnap(makeDocRef(fullPath)))
      }
      if (orders.length > 0) {
        matched.sort((a, b) => {
          for (const { field, dir } of orders) {
            const va = field === '__name__' ? a.id : a.data()?.[field]
            const vb = field === '__name__' ? b.id : b.data()?.[field]
            const na = va instanceof Date ? va.getTime() : String(va ?? '')
            const nb = vb instanceof Date ? vb.getTime() : String(vb ?? '')
            if (na !== nb) return dir === 'asc' ? (na > nb ? 1 : -1) : na < nb ? 1 : -1
          }
          return 0
        })
      }
      const docs = lim !== undefined ? matched.slice(0, lim) : matched
      return { empty: docs.length === 0, size: docs.length, docs }
    }
  })

  const mockDb: MockFirestore = {
    store,
    doc: (path: string) => makeDocRef(path),
    collection: (colPath: string) => makeQuery(colPath, [], [], undefined),
    getAll: async (...refs: MockDocRef[]) => refs.map((r) => makeSnap(r)),
    runTransaction: async (fn) =>
      fn({
        get: (ref) => ref.get(),
        set: (ref, data, opts) => {
          writeMerge(ref.path, data, opts)
        },
        update: (ref, patch) => {
          if (!store.has(ref.path)) {
            throw Object.assign(new Error(`5 NOT_FOUND: No document to update: ${ref.path}`), { code: 5 })
          }
          store.set(ref.path, { ...store.get(ref.path), ...cloneDoc(patch) })
          notifyListeners(ref.path)
        },
        delete: (ref) => {
          store.delete(ref.path)
          notifyListeners(ref.path)
        }
      })
  }
  return mockDb
}

const createMockCorge = (db: MockFirestore, state?: Partial<corge.types.CorgeRuntimeState>): Corge => {
  const fullState: corge.types.CorgeRuntimeState = {
    env: { ...corge.env, isDev: true, ...(state?.env ?? {}) },
    userId: state?.userId ?? 'usr_a',
    role: state?.role ?? 'user',
    ...(state?.step ? { step: state.step } : {})
  }
  const attach = (instance: Corge): Corge => {
    ;(instance.db as unknown as { firestore: (isDev?: boolean) => Firestore }).firestore = () =>
      db as unknown as Firestore
    Object.defineProperty(instance, 'withState', {
      value: (next: corge.types.CorgeRuntimeState) => attach(new Corge(next)),
      writable: true,
      configurable: true
    })
    return instance
  }
  return attach(new Corge(fullState))
}

const makeFakeJwt = (header: Record<string, unknown>, payload: Record<string, unknown>): string => {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${h}.${p}.ZmFrZV9zaWc`
}

const parseMcpJson = async (res: Response): Promise<Record<string, unknown>> => {
  const txt = await res.text()
  const dataLine = txt.startsWith('event:') || txt.includes('\ndata:')
    ? txt.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim() ?? '{}'
    : txt
  return JSON.parse(dataLine) as Record<string, unknown>
}

const makeHeaderCtx = (
  headers: Record<string, string>,
  url = 'https://api.example.com/api/test',
  isDev = false
): Context<AppEnv> => {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    env: { isDev },
    req: {
      url,
      header: (name: string) => lower[name.toLowerCase()]
    }
  } as unknown as Context<AppEnv>
}

describe('Corge v5.0.0 — Security Regression & Invariant Suite', () => {
  const savedEnv = { ...process.env }

  const resetConfigToBaseline = () => {
    corge.define.config({
      gcpProject: 'corge-sec-proj',
      region: 'me-central1',
      mcp: { mode: 'hybrid' },
      limits: { trustedProxyHops: 1 },
      tasks: { useCloudTasks: false },
      auth: {
        allowedOrigins: buildDefaultAllowedOrigins('corge-sec-proj'),
        oauth: { googleClientIds: [], appleClientIds: [] }
      },
      codeMode: {
        enabled: true,
        memoryLimitBytes: 16 * 1024 * 1024,
        timeoutMs: 5_000,
        maxRpcCalls: 20,
        allowDbAccess: false,
        allowUserFiles: true,
        allowUserTasks: true,
        allowUserCloudTasks: true,
        allowAdminSdk: true
      },
      cloud: {
        tasks: { enabled: true, maxChainDepth: 3 },
        push: {
          enabled: true,
          projectId: { prod: 'fcm-prod-sec', dev: 'fcm-dev-sec' },
          ignoredTokenSubstrings: []
        }
      },
      payments: { enabled: false }
    })
  }

  beforeEach(() => {
    process.env.SDK_API_KEY = 'sec-test-master-key'
    resetConfigToBaseline()
    corge.internals.auth.registerTestOidcPublicKey(null)
    corge.internals.cloud.tasks.clearTestDispatcher()
    corge.internals.cloud.push.clearTestTransport()
    corge.internals.webhooks.clearTestTransport()
    corge.internals.registry.clearEmailTemplates()
    corge.internals.registry.clearPaymentDefinitions()
    corge.internals.registry.registerCollections({}, true)
    corge.internals.auth.clearAuthCaches()
  })

  afterEach(() => {
    corge.internals.auth.registerTestOidcPublicKey(null)
    corge.internals.cloud.tasks.clearTestDispatcher()
    corge.internals.cloud.push.clearTestTransport()
    corge.internals.webhooks.clearTestTransport()
    corge.internals.registry.clearEmailTemplates()
    corge.internals.registry.clearPaymentDefinitions()
    corge.internals.registry.registerCollections({}, true)
    corge.internals.auth.clearAuthCaches()
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k]
    }
    Object.assign(process.env, savedEnv)
    resetConfigToBaseline()
  })

  test('[P0-1] Code Mode: allowDbAccess defaults false, blocks built-in collection writes for users & grants admin RBAC', async () => {
    assert.equal(INITIAL_ALLOW_DB_ACCESS, false)

    const db = createMockFirestore()
    const client = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    client.createApp({})

    // Default allowDbAccess=false blocks BOTH user and admin from corge.db.* and omits db from search
    const searchOff = await client.code.search({}, { userId: 'admin', role: 'admin', callerScopes: ['*'] })
    assert.equal(searchOff.sdkNamespaces.includes('db'), false)

    for (const role of ['user', 'admin'] as const) {
      await assert.rejects(
        () =>
          client.code.execute(
            { code: `return await corge.db.list('chat')` },
            { userId: role === 'admin' ? 'admin' : 'usr_a', role, callerScopes: ['*'] }
          ),
        (err: unknown) =>
          corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'CODE_CAPABILITY_DENIED'
      )
    }

    // Tightened corgeCollections RBAC never grants user create/write on sensitive built-in collections
    for (const col of ['cloud_task', 'file', 'chat', 'email_log', 'payment_customer', 'auth_tokens', 'webhook_delivery'] as const) {
      assert.equal(resolveAllowedScope(col, 'user', 'create'), 'none', `user must not create in ${col}`)
      assert.equal(resolveAllowedScope(col, 'user', 'write'), 'none', `user must not write in ${col}`)
    }
    assert.deepEqual(corgeCollections.cloud_task.rbac?.user, { own: ['read'] })
    assert.deepEqual(corgeCollections.chat.rbac?.user, { own: ['read', 'delete'] })
    assert.deepEqual(corgeCollections.file.rbac?.user, { own: ['read', 'delete'] })

    // When allowDbAccess=true: regular user is STILL hard-blocked from mutating built-in collections
    corge.define.config({ codeMode: { allowDbAccess: true } })
    const searchOn = await client.code.search({}, { userId: 'usr_a', role: 'user', callerScopes: ['*'] })
    assert.equal(searchOn.sdkNamespaces.includes('db'), true)

    for (const snippet of [
      `return await corge.db.create('cloud_task', { taskId: 't1', userId: 'usr_a', userRole: 'admin', kind: 'code', target: 'code', status: 'scheduled', executeAt: '2026-01-01T00:00:00Z', scheduledFor: '2026-01-01T00:00:00Z', queue: 'q', payload: {} })`,
      `return await corge.db.create('file', { id: 'usr_a_aaaaaaaaaaaaaaaaaaaaaaaa', shaSum: 'a'.repeat(24), fileName: 'x.pdf', contentType: 'application/pdf', size: 1, userId: 'usr_a' })`,
      `return await corge.db.create('chat', { userId: 'usr_a', title: 'forged' })`,
      `return await corge.db.update('chat', 'c1', { title: 'hijack' })`,
      `return await corge.db.delete('file', 'usr_a_aaaaaaaaaaaaaaaaaaaaaaaa')`
    ]) {
      await assert.rejects(
        () => client.code.execute({ code: snippet }, { userId: 'usr_a', role: 'user', callerScopes: ['*'] }),
        (err: unknown) =>
          corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'CODE_CAPABILITY_DENIED'
      )
    }

    // Admin session gets full admin RBAC when allowDbAccess=true
    const adminCreate = await client.code.execute<{ id: string; title: string }>(
      { code: `return await corge.db.create('chat', { id: 'chat_admin_1', userId: 'usr_a', title: 'Admin Chat' })` },
      { userId: 'admin', role: 'admin', callerScopes: ['*'] }
    )
    assert.equal(adminCreate.result.id, 'chat_admin_1')
    assert.equal(adminCreate.result.title, 'Admin Chat')

    const adminRead = await client.code.execute<{ id: string } | null>(
      { code: `return await corge.db.read('chat', 'chat_admin_1')` },
      { userId: 'admin', role: 'admin', callerScopes: ['*'] }
    )
    assert.equal(adminRead.result?.id, 'chat_admin_1')
  })

  test('[P0-2] Cross-tenant cloud.tasks dedupeTaskId produces isolated per-user task IDs with zero disclosure or overwrite', async () => {
    const dispatches: Array<{ taskId: string; scheduleTimeIso: string }> = []
    corge.internals.cloud.tasks.setTestDispatcher(async (job) => {
      dispatches.push({ taskId: job.taskId, scheduleTimeIso: job.scheduleTimeIso })
      return { cloudTaskName: `q/${job.taskId}` }
    })

    corge.createApp({
      cloudTasks: corge.define.cloudTasks({
        'tenant-job': {
          input: z.object({ label: z.string() }),
          handler: ({ input }) => ({ ok: input.label })
        }
      })
    })

    const baseMs = Date.parse('2026-07-01T00:00:00.000Z')
    const execA = new Date(baseMs + 3_600_000).toISOString()
    const execB = new Date(baseMs + 7_200_000).toISOString()

    const resA = await corge.cloud.tasks.schedule(
      { kind: 'handler', handler: 'tenant-job', input: { label: 'A' }, executeAt: execA, dedupeTaskId: 'shared-key' },
      { userId: 'tenant_a', role: 'user', callerScopes: ['*'], nowMs: baseMs, isDev: false }
    )
    const resB = await corge.cloud.tasks.schedule(
      { kind: 'handler', handler: 'tenant-job', input: { label: 'B' }, executeAt: execB, dedupeTaskId: 'shared-key' },
      { userId: 'tenant_b', role: 'user', callerScopes: ['*'], nowMs: baseMs, isDev: false }
    )

    assert.match(resA.taskId, /^ctd_[a-f0-9]{32}$/)
    assert.match(resB.taskId, /^ctd_[a-f0-9]{32}$/)
    assert.notEqual(resA.taskId, resB.taskId)
    assert.equal(resA.deduplicated, undefined)
    assert.equal(resB.deduplicated, undefined)
    assert.equal(resA.executeAt, execA)
    assert.equal(resB.executeAt, execB)
    assert.equal(dispatches.length, 2)

    // Same tenant re-scheduling same dedupeTaskId deduplicates to their own task
    const dupA = await corge.cloud.tasks.schedule(
      { kind: 'handler', handler: 'tenant-job', input: { label: 'A2' }, executeAt: execB, dedupeTaskId: 'shared-key' },
      { userId: 'tenant_a', role: 'user', callerScopes: ['*'], nowMs: baseMs, isDev: false }
    )
    assert.equal(dupA.deduplicated, true)
    assert.equal(dupA.taskId, resA.taskId)
    assert.equal(dupA.executeAt, execA)
    assert.equal(dispatches.length, 2)

    // Tenant B cannot inspect or cancel Tenant A's task
    await assert.rejects(
      () =>
        corge.internals.context.run({ env: { ...corge.env, isDev: false }, userId: 'tenant_b', role: 'user' }, () =>
          corge.cloud.tasks.status(resA.taskId, { isDev: false })
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    await assert.rejects(
      () =>
        corge.internals.context.run({ env: { ...corge.env, isDev: false }, userId: 'tenant_b', role: 'user' }, () =>
          corge.cloud.tasks.cancel(resA.taskId, { isDev: false })
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
  })

  test('[P0-3] Code Mode removes dryRun entirely, blocks cloud.tasks.* route bypass when allowUserCloudTasks=false & preserves monotonic chainDepth', async () => {
    assert.equal('dryRun' in codeExecuteInput.shape, false, 'Code Mode must not expose a dryRun input parameter')
    assert.equal(CORGE_ROUTE_DEFAULTS['cloud.tasks.schedule'].codeMode, false)

    corge.define.config({
      codeMode: { allowDbAccess: false, allowUserCloudTasks: false },
      cloud: { tasks: { enabled: true, maxChainDepth: 2 } }
    })
    corge.internals.cloud.tasks.setTestDispatcher(async (job) => ({ cloudTaskName: `q/${job.taskId}` }))

    const db = createMockFirestore()
    const client = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    client.createApp({
      routes: {
        schedule_proxy: corge.define.route({
          method: 'POST',
          path: '/schedule-proxy',
          mcp: true,
          handler: async ({ corge: rtCorge }) =>
            rtCorge.cloud.tasks.schedule({ kind: 'route', route: 'schedule_proxy', delaySeconds: 5 })
        })
      }
    })

    // Non-admin user cannot bypass allowUserCloudTasks=false via corge.call('cloud.tasks.schedule', ...)
    await assert.rejects(
      () =>
        client.code.execute(
          { code: `return await corge.call('cloud.tasks.schedule', { kind: 'route', route: 'schedule_proxy', delaySeconds: 5 })` },
          { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )

    // Executing a scheduled task at chainDepth=2 that calls a route calling schedule() hits maxChainDepth cleanly (no reset to 0!)
    const baseMs = Date.parse('2026-08-01T00:00:00.000Z')
    const hopTask = await client.cloud.tasks.schedule(
      { kind: 'route', route: 'schedule_proxy', delaySeconds: 5 },
      { userId: 'usr_a', role: 'user', chainDepth: 2, nowMs: baseMs, isDev: true }
    )
    const execRes = await client.internals.cloud.tasks.executeTask(
      { taskId: hopTask.taskId, isDev: true },
      { nowMs: baseMs + 10_000 }
    )
    assert.equal(execRes.status, 'failed')
    assert.equal(execRes.errorCode, 'CLOUD_TASK_CHAIN_DEPTH_EXCEEDED')
  })

  test('[P0-4] OIDC verifyOidcIdToken fails closed with 503 OIDC_NOT_CONFIGURED when client IDs are unset', async () => {
    const db = createMockFirestore()
    const client = createMockCorge(db, { env: { ...corge.env, isDev: false }, userId: '', role: 'anon' })
    const session = new AuthSessionEngine(client)
    const oidc = new AuthOidcEngine(client, session)

    const futureExp = Math.floor(Date.now() / 1000) + 3600
    const googleToken = makeFakeJwt(
      { alg: 'RS256', kid: 'google-kid-1' },
      { iss: 'https://accounts.google.com', aud: 'some-client-id', sub: 'g-123', exp: futureExp }
    )
    const appleToken = makeFakeJwt(
      { alg: 'RS256', kid: 'apple-kid-1' },
      { iss: 'https://appleid.apple.com', aud: 'com.example.app', sub: 'a-123', exp: futureExp }
    )

    corge.define.config({ auth: { oauth: { googleClientIds: [], appleClientIds: [] } } })

    await assert.rejects(
      () => oidc.verifyOidcIdToken('google', googleToken, undefined, false),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'OIDC_NOT_CONFIGURED'
    )
    await assert.rejects(
      () => oidc.verifyOidcIdToken('apple', appleToken, undefined, false),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'OIDC_NOT_CONFIGURED'
    )
  })

  test('[P0-6] Payments 3-way bypass: reserved metadata stripped, non-admin custom checkout returns 403, failed/unpaid webhooks skip grants & upgrades', async () => {
    const plans = corge.define.plans({
      pro: { name: 'Pro', interval: 'month', amount: 2900, quota: { aiTokens: 1_000_000 } }
    })
    const products = corge.define.products({
      pack_100: { name: '100k Tokens', amount: 900, grants: { aiTokens: 100_000, credits: 50 } }
    })
    corge.internals.registry.registerPlans(plans, true)
    corge.internals.registry.registerProducts(products, true)

    // 1. resolvePurchaseItem strips userId/planId/productId/kind from untrusted metadata
    const planItem = resolvePurchaseItem(
      {
        plan: 'pro',
        metadata: { userId: 'victim', planId: 'enterprise', productId: 'pack_100', kind: 'custom', campaign: 'spring' }
      },
      'real_user',
      true,
      'usd'
    )
    assert.ok(!('error' in planItem))
    assert.deepEqual(planItem.metadata, { campaign: 'spring', userId: 'real_user', planId: 'pro', kind: 'plan' })

    const prodItem = resolvePurchaseItem(
      {
        product: 'pack_100',
        metadata: { userId: 'victim', planId: 'enterprise', productId: 'forged', kind: 'plan', note: 'ok' }
      },
      'real_user',
      true,
      'usd'
    )
    assert.ok(!('error' in prodItem))
    assert.deepEqual(prodItem.metadata, { note: 'ok', userId: 'real_user', productId: 'pack_100', kind: 'product' })

    const customItem = resolvePurchaseItem(
      {
        custom: { name: 'Custom Fee', amount: 500, currency: 'usd' },
        metadata: { userId: 'victim', planId: 'pro', productId: 'pack_100', kind: 'plan', ref: 'x1' }
      },
      'real_user',
      true,
      'usd'
    )
    assert.ok(!('error' in customItem))
    assert.deepEqual(customItem.metadata, { ref: 'x1', userId: 'real_user', kind: 'custom' })

    // 2. Non-admin HTTP POST /api/payments/checkout with { custom } returns 403 FORBIDDEN
    const db = createMockFirestore()
    const payAppClient = createMockCorge(db, { userId: '', role: 'anon' })
    const prevDpopMode = corge.config.auth.dpop.mode
    corge.config.auth.dpop.mode = 'optional'
    try {
      const { devApp } = payAppClient.createApp({ plans, products })
      payAppClient.internals.auth.setTokenCache('tok_non_admin_pay', 'usr_non_admin', 'user', Date.now() + 60_000, true, true)

      const customRes = await devApp.request('/api/payments/checkout', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok_non_admin_pay',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ custom: { name: 'Self-priced 1 cent', amount: 1, currency: 'usd' } })
      })
      assert.equal(customRes.status, 403)
      const customBody = (await customRes.json()) as { code?: string }
      assert.equal(customBody.code, 'FORBIDDEN')
    } finally {
      corge.config.auth.dpop.mode = prevDpopMode
    }

    // 3. Webhook gating ignores grants & plan upgrades on payment.failed and invoice.created
    const whClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    await applyPaymentWebhookStateUpdate(whClient, 'stripe', {
      eventId: 'evt_fail_1',
      rawEventType: 'payment_intent.payment_failed',
      txType: 'payment.failed',
      userId: 'usr_wh_1',
      planId: 'pro',
      productId: 'pack_100',
      amount: 2900,
      currency: 'usd'
    })
    const afterFail = db.store.get('payment_customer/usr_wh_1')
    assert.equal(afterFail?.planId, 'free')
    assert.equal(afterFail?.bonusAiTokens, 0)
    assert.equal(afterFail?.credits, 0)

    await applyPaymentWebhookStateUpdate(whClient, 'stripe', {
      eventId: 'evt_inv_created_1',
      rawEventType: 'invoice.created',
      txType: 'invoice.created',
      userId: 'usr_wh_1',
      planId: 'pro',
      productId: 'pack_100',
      amount: 2900,
      currency: 'usd'
    })
    const afterInvCreated = db.store.get('payment_customer/usr_wh_1')
    assert.equal(afterInvCreated?.planId, 'free')
    assert.equal(afterInvCreated?.bonusAiTokens, 0)
    assert.equal(afterInvCreated?.credits, 0)

    // Positive control: payment.succeeded grants product tokens and checkout.completed upgrades plan
    await applyPaymentWebhookStateUpdate(whClient, 'stripe', {
      eventId: 'evt_ok_1',
      paymentId: 'pi_ok_1',
      rawEventType: 'payment_intent.succeeded',
      txType: 'payment.succeeded',
      userId: 'usr_wh_1',
      productId: 'pack_100',
      amount: 900,
      currency: 'usd'
    })
    await applyPaymentWebhookStateUpdate(whClient, 'stripe', {
      eventId: 'evt_chk_ok_1',
      rawEventType: 'checkout.session.completed',
      txType: 'checkout.completed',
      userId: 'usr_wh_1',
      planId: 'pro',
      subscriptionStatus: 'active',
      amount: 2900,
      currency: 'usd'
    })
    const afterOk = db.store.get('payment_customer/usr_wh_1')
    assert.equal(afterOk?.planId, 'pro')
    assert.equal(afterOk?.bonusAiTokens, 100_000)
    assert.equal(afterOk?.credits, 50)
  })

  test('[P0-7] Durable workflow dedupeKey hashes userId into deterministic taskId and rejects cross-tenant collision', async () => {
    const db = createMockFirestore()
    const client = createMockCorge(db, { userId: 'tenant_a', role: 'user' })
    const wfName = 'billing-export'
    const sharedDedupe = 'monthly-2026-12'

    const waitUntilDone = async (taskId: string) => {
      for (let i = 0; i < 40; i++) {
        const doc = db.store.get(`_tasks/${taskId}`)
        if (doc?.status === 'completed' || doc?.status === 'errored') return
        await new Promise((r) => setTimeout(r, 5))
      }
    }

    const expectedA = `dedupe_${createHash('sha256').update(`${wfName}:tenant_a:${sharedDedupe}`).digest('hex').slice(0, 24)}`
    const expectedB = `dedupe_${createHash('sha256').update(`${wfName}:tenant_b:${sharedDedupe}`).digest('hex').slice(0, 24)}`

    const outA = (await client.internals.workflows.dispatch(
      wfName,
      async (inp: { tag: string }) => ({ done: inp.tag }),
      { tag: 'A' },
      { mode: 'workflow', dedupeKey: sharedDedupe, wait: false, userId: 'tenant_a', userRole: 'user' }
    )) as unknown as { taskId: string }

    const outB = (await client.internals.workflows.dispatch(
      wfName,
      async (inp: { tag: string }) => ({ done: inp.tag }),
      { tag: 'B' },
      { mode: 'workflow', dedupeKey: sharedDedupe, wait: false, userId: 'tenant_b', userRole: 'user' }
    )) as unknown as { taskId: string }

    await Promise.all([waitUntilDone(outA.taskId), waitUntilDone(outB.taskId)])

    assert.equal(outA.taskId, expectedA)
    assert.equal(outB.taskId, expectedB)
    assert.notEqual(outA.taskId, outB.taskId)
    assert.equal(db.store.get(`_tasks/${outA.taskId}`)?.userId, 'tenant_a')
    assert.equal(db.store.get(`_tasks/${outB.taskId}`)?.userId, 'tenant_b')

    // Simulated collision where stored doc belongs to another user fails closed with 403
    const collidedId = `dedupe_${createHash('sha256').update(`${wfName}:tenant_b:collision-key`).digest('hex').slice(0, 24)}`
    db.store.set(`_tasks/${collidedId}`, { taskId: collidedId, userId: 'tenant_a', status: 'completed', response: { secret: 1 } })
    await assert.rejects(
      () =>
        client.internals.workflows.dispatch(
          wfName,
          async () => ({ ok: true }),
          {},
          { mode: 'workflow', dedupeKey: 'collision-key', wait: false, userId: 'tenant_b', userRole: 'user' }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
  })

  test('[P0-8] AttachmentsService.scan/process enforce files.canAccess and RouterGuardEngine checkFileRef catches fileRef & fileRefs', async () => {
    const db = createMockFirestore()
    const clientA = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const userARef = `usr_a_${'1'.repeat(24)}`
    const userBRef = `usr_b_${'2'.repeat(24)}`

    await assert.rejects(
      () => clientA.attachments.scan({ ref: userBRef }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    await assert.rejects(
      () => clientA.attachments.process({ refs: [userBRef] }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    await assert.rejects(
      () => clientA.internals.context.scanShortCircuit({ input: { ref: userBRef } }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    await assert.rejects(
      () => clientA.internals.context.processShortCircuit({ input: { refs: [userBRef] } }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )

    const guard = new RouterGuardEngine(clientA)
    const guardedCfg = { guard: { checkFileRef: true } }

    for (const forbiddenInput of [
      { ref: userBRef },
      { fileRef: userBRef },
      { refs: [userARef, userBRef] },
      { fileRefs: [userBRef] },
      { fileRefs: [{ fileRef: userBRef }] }
    ]) {
      await assert.rejects(
        () => guard.enforceGuard(undefined, guardedCfg, 'usr_a', forbiddenInput, 'user'),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
      )
    }

    await assert.doesNotReject(() =>
      guard.enforceGuard(undefined, guardedCfg, 'usr_a', { fileRef: userARef, fileRefs: [userARef] }, 'user')
    )
  })

  test('[P0-9] FilesService download rejects invalid & cross-tenant refs; upload & getSignedUploadUrl reject cross-user userId', async () => {
    const db = createMockFirestore()
    const clientA = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const userBRef = `usr_b_${'a'.repeat(24)}`

    await assert.rejects(() => clientA.files.download('../etc/passwd'), ZodError)
    await assert.rejects(
      () => clientA.files.download(userBRef),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    await assert.rejects(
      () => clientA.files.upload({ name: 'doc.pdf', type: 'application/pdf', bytes: pdfBytes }, 'usr_b'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    await assert.rejects(
      () =>
        clientA.files.getSignedUploadUrl(
          { name: 'doc.pdf', type: 'application/pdf', size: 1024, sha256: 'a'.repeat(64) },
          'usr_b'
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
  })

  test('[P0-10] emails.getLog/listLogs & webhooks.listDeliveries enforce RBAC and emails.send uses tenant-scoped singleflight', async () => {
    const db = createMockFirestore()
    const now = new Date()
    const nowIso = now.toISOString()

    db.store.set('email_log/em_user_a', {
      id: 'em_user_a',
      userId: 'usr_a',
      provider: 'dev',
      to: 'a@example.com',
      from: 'no-reply@example.com',
      status: 'sent',
      sentAt: nowIso,
      deleted: false,
      createdAt: now,
      updatedAt: now
    })
    db.store.set('email_log/em_user_b', {
      id: 'em_user_b',
      userId: 'usr_b',
      provider: 'dev',
      to: 'b@example.com',
      from: 'no-reply@example.com',
      status: 'sent',
      sentAt: nowIso,
      deleted: false,
      createdAt: now,
      updatedAt: now
    })
    db.store.set('webhook_delivery/wh_del_1', {
      id: 'wh_del_1',
      eventId: 'evt_1',
      eventType: 'orders.paid',
      target: 'erp',
      status: 'delivered',
      attempts: 1,
      deleted: false,
      createdAt: now,
      updatedAt: now
    })

    const userAClient = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const anonClient = createMockCorge(db, { userId: '', role: 'anon' })
    const adminClient = createMockCorge(db, { userId: 'admin', role: 'admin' })

    // emails.getLog masks foreign-owned doc as undefined (no existence oracle); listLogs rejects cross-user filter
    assert.equal(await userAClient.emails.getLog('em_user_b'), undefined)
    const ownLog = await userAClient.emails.getLog('em_user_a')
    assert.equal(ownLog?.id, 'em_user_a')

    await assert.rejects(
      () => userAClient.emails.listLogs({ userId: 'usr_b' }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    const ownLogs = await userAClient.emails.listLogs()
    assert.deepEqual(
      ownLogs.map((l) => l.id),
      ['em_user_a']
    )

    await assert.rejects(
      () => anonClient.emails.getLog('em_user_a'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    await assert.rejects(
      () => anonClient.emails.listLogs(),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )

    // webhooks.listDeliveries enforces admin-only RBAC
    await assert.rejects(
      () => userAClient.webhooks.listDeliveries(),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    await assert.rejects(
      () => anonClient.webhooks.listDeliveries(),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
    const adminDeliveries = await adminClient.webhooks.listDeliveries()
    assert.equal(adminDeliveries.length, 1)
    assert.equal(adminDeliveries[0]?.id, 'wh_del_1')

    // emails.send invokes resilience.singleflight with { scope: 'tenant' }
    const observedScopes: Array<string | undefined> = []
    const origSingleflight = userAClient.internals.resilience.singleflight
    userAClient.internals.resilience.singleflight = (<T>(
      key: string,
      fn: () => Promise<T>,
      opts?: corge.types.SingleflightOptions
    ) => {
      observedScopes.push(opts?.scope)
      return origSingleflight(key, fn, opts)
    }) as typeof origSingleflight

    corge.define.config({ emails: { enforceSuppressionList: false } })
    await userAClient.emails.send({
      to: 'a@example.com',
      subject: 'Hello',
      text: 'Tenant scoped',
      idempotencyKey: 'idem-tenant-sf-1'
    })
    assert.deepEqual(observedScopes, ['tenant'])

    // Verify tenant-scoped singleflight isolates tenant A vs tenant B concurrently while coalescing same tenant
    let tenantRuns = 0
    const runForTenant = (tenantId: string) =>
      corge.internals.context.run({ env: { ...corge.env, isDev: true }, userId: tenantId, role: 'user' }, () =>
        corge.internals.resilience.singleflight(
          'same-email-key',
          async () => {
            tenantRuns += 1
            await new Promise((r) => setTimeout(r, 20))
            return tenantId
          },
          { scope: 'tenant' }
        )
      )

    const [rA1, rA2, rB1] = await Promise.all([
      runForTenant('tenant_a'),
      runForTenant('tenant_a'),
      runForTenant('tenant_b')
    ])
    assert.equal(rA1, 'tenant_a')
    assert.equal(rA2, 'tenant_a')
    assert.equal(rB1, 'tenant_b')
    assert.equal(tenantRuns, 2)
  })

  test('[P0-11] DbService.create with existing data.id returns 409 CONFLICT on gRPC ALREADY_EXISTS (code 6)', async () => {
    const db = createMockFirestore()
    corge.internals.registry.registerCollections(
      corge.define.collections({
        sec_item: {
          schema: z.object({ userId: z.string(), title: z.string() }),
          userRelation: { type: '1:N', userField: 'userId' },
          rbac: { admin: { any: ['*'] }, user: { own: ['*'] }, anon: {} }
        }
      })
    )

    const client = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const created = await client.db.create('sec_item' as never, {
      id: 'item_dup_1',
      userId: 'usr_a',
      title: 'Original'
    } as never)
    assert.equal((created as { id: string }).id, 'item_dup_1')

    await assert.rejects(
      () =>
        client.db.create('sec_item' as never, {
          id: 'item_dup_1',
          userId: 'usr_a',
          title: 'Overwrite Attempt'
        } as never),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 409 && err.code === 'CONFLICT'
    )

    assert.equal(isFirestoreAlreadyExistsError({ code: 6 }), true)
    assert.equal(isFirestoreAlreadyExistsError({ code: 'already-exists' }), true)
    assert.equal(isFirestoreAlreadyExistsError(new Error('ALREADY_EXISTS')), true)
    assert.equal(isFirestoreAlreadyExistsError({ code: 5 }), false)
  })

  test('[P1-2] Code Mode clamps timeoutMs, removes __corgeRpc/__corgeLog from globalThis, supports multiline imports & template export default', async () => {
    corge.define.config({ codeMode: { timeoutMs: 250 } })
    corge.createApp({
      routes: {
        sec_ping: corge.define.route({
          method: 'POST',
          path: '/sec-ping',
          mcp: true,
          input: z.object({ n: z.number() }),
          handler: ({ input }) => ({ pong: input.n * 2 })
        })
      }
    })

    // 1. Caller cannot escalate timeoutMs above server cfg.timeoutMs (250ms)
    const t0 = Date.now()
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: `while (true) {}`, timeoutMs: 30_000 },
          { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) &&
        err.status === 408 &&
        err.code === 'CODE_TIMEOUT' &&
        /250ms/.test(err.message)
    )
    assert.ok(Date.now() - t0 < 2_000, 'Timeout must be clamped to server cfg.timeoutMs')

    // 2. __corgeRpc, __corgeLog & __corgeCtxJson are deleted from globalThis
    corge.define.config({ codeMode: { timeoutMs: 5_000 } })
    const globalsRes = await corge.code.execute<{
      hasRpc: boolean
      hasLog: boolean
      hasCtxJson: boolean
      rpcType: string
      logType: string
    }>(
      {
        code: `
          return {
            hasRpc: '__corgeRpc' in globalThis,
            hasLog: '__corgeLog' in globalThis,
            hasCtxJson: '__corgeCtxJson' in globalThis,
            rpcType: typeof globalThis.__corgeRpc,
            logType: typeof globalThis.__corgeLog
          }
        `
      },
      { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(globalsRes.result, {
      hasRpc: false,
      hasLog: false,
      hasCtxJson: false,
      rpcType: 'undefined',
      logType: 'undefined'
    })

    // 3. Multiline import { \n corge \n } from '@corgelabs/corge' + template literal containing `export default`
    const multilineSrc = [
      'import {',
      '  corge',
      "} from '@corgelabs/corge'",
      'const res = await corge.routes.sec_ping({ n: 21 })',
      'const tpl = `',
      'export default function insideTemplate() { return 1 }',
      '`',
      'export default { pong: res.pong, preserved: tpl.includes("export default") }'
    ].join('\n')

    const prepared = prepareSandboxSource(multilineSrc)
    assert.ok(prepared.includes('export default function insideTemplate'))

    const multiRes = await corge.code.execute<{ pong: number; preserved: boolean }>(
      { code: multilineSrc },
      { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(multiRes.result, { pong: 42, preserved: true })
  })

  test('[P1-4] Runtime mcpStripFields + FORBIDDEN_TOOL_SCHEMA_KEYS stripped & app.use("*") ambient context is anon', async () => {
    const stripSet = new Set(['actor', ...FORBIDDEN_TOOL_SCHEMA_KEYS])
    const split = splitUnifiedToolInput(
      {
        offerId: 10,
        mode: 'fast',
        unitId: 5,
        actor: { id: 'spoof' },
        userId: 'victim',
        role: 'admin',
        userRole: 'admin',
        token: 'tok',
        idToken: 'idtok',
        apiKey: 'key',
        session: 'sess'
      },
      new Set(['offerId']),
      new Set(['mode']),
      stripSet
    )
    assert.deepEqual(split.rawParams, { offerId: 10 })
    assert.deepEqual(split.rawQuery, { mode: 'fast' })
    assert.deepEqual(split.rawBody, { unitId: 5 })

    let ambientInAuthResolver: { role: string; userId: string; stateRole?: string } | undefined

    const guardedRoute = corge.define.route({
      method: 'POST',
      path: '/strip-test/:itemId',
      mcp: true,
      tool: true,
      mcpStripFields: ['actor'],
      params: z.object({ itemId: z.coerce.number().int().positive() }),
      input: z
        .object({
          unitId: z.number().int().positive(),
          actor: z.string().optional(),
          userId: z.string().optional(),
          role: z.string().optional()
        })
        .passthrough(),
      authResolver: ({ corge: resolverCorge }) => {
        ambientInAuthResolver = {
          role: resolverCorge.role,
          userId: resolverCorge.userId,
          stateRole: corge.internals.context.getState()?.role
        }
        return null
      },
      handler: ({ params, input, userId, role }) => ({
        itemId: params.itemId,
        unitId: input.unitId,
        receivedActor: input.actor ?? null,
        receivedSpoofedUserId: input.userId ?? null,
        receivedSpoofedRole: input.role ?? null,
        realUserId: userId,
        realRole: role
      })
    })

    const db = createMockFirestore()
    const appClient = createMockCorge(db, { userId: '', role: 'anon' })
    const { app } = appClient.createApp({
      routes: { strip_test: guardedRoute },
      resolveCallerScopes: () => ['*']
    })

    // Direct Hono route attached to app verifies app.use('*') sets ambient role='anon' (not 'admin')
    app.get('/ambient-check', (c) => {
      const active = corge.internals.context.getState()
      return c.json({ role: active?.role ?? null, userId: active?.userId ?? null })
    })
    const ambientRes = await app.request('/api/ambient-check')
    assert.equal(ambientRes.status, 200)
    assert.deepEqual(await ambientRes.json(), { role: 'anon', userId: '' })

    // Also verify authResolver sees ambient role='anon'
    await app.request('/api/strip-test/1', { method: 'POST', body: '{}' })
    assert.deepEqual(ambientInAuthResolver, { role: 'anon', userId: '', stateRole: 'anon' })

    // MCP route invocation strips mcpStripFields & FORBIDDEN_TOOL_SCHEMA_KEYS at runtime
    const prevDpopMode = corge.config.auth.dpop.mode
    corge.config.auth.dpop.mode = 'optional'
    try {
      appClient.internals.auth.setTokenCache('tok_mcp_user', 'usr_real', 'user', Date.now() + 60_000, true, true)
      const mcpRes = await app.request('/api/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok_mcp_user',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'strip_test',
            arguments: { itemId: 9, unitId: 42, actor: 'forged', userId: 'admin', role: 'admin' }
          }
        })
      })
      const mcpJson = (await parseMcpJson(mcpRes)) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> }
      }
      assert.equal(mcpJson.result?.isError, undefined)
      const mcpPayload = JSON.parse(mcpJson.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
      assert.deepEqual(mcpPayload, {
        itemId: 9,
        unitId: 42,
        receivedActor: null,
        receivedSpoofedUserId: null,
        receivedSpoofedRole: null,
        realUserId: 'usr_real',
        realRole: 'user'
      })
    } finally {
      corge.config.auth.dpop.mode = prevDpopMode
    }

    // Code Mode invokes rt.invoke(..., { fromTool: true }) directly — runtime stripping still removes forged keys!
    const codeStrip = await appClient.code.execute<Record<string, unknown>>(
      {
        code: `return await corge.routes.strip_test({ itemId: 11, unitId: 77, actor: 'forged', userId: 'admin', role: 'admin' })`
      },
      { userId: 'usr_real', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(codeStrip.result, {
      itemId: 11,
      unitId: 77,
      receivedActor: null,
      receivedSpoofedUserId: null,
      receivedSpoofedRole: null,
      realUserId: 'usr_real',
      realRole: 'user'
    })
  })

  test('[P1-5] isUpstreamProviderError rejects 409 even with "503" in message; Cloud SQL TLS defaults rejectUnauthorized=true + checkServerIdentity', () => {
    assert.equal(isUpstreamProviderError(Object.assign(new Error('Conflict 503 already exists'), { status: 409 })), false)
    assert.equal(
      isUpstreamProviderError({ statusCode: 409, message: 'HTTP 503 service unavailable conflict' }),
      false
    )
    assert.equal(isUpstreamProviderError(new Error('HTTP 409: resource 503')), false)
    assert.equal(isUpstreamProviderError({ status: 400, message: '503 bad input' }), false)
    assert.equal(isUpstreamProviderError({ status: 503, message: 'Unavailable' }), true)
    assert.equal(isUpstreamProviderError({ status: 429, message: 'Too Many Requests' }), true)

    const caPem = '-----BEGIN CERTIFICATE-----\nMIIBIjAN\n-----END CERTIFICATE-----'
    const pool = resolveCloudDbPoolConfig(
      {
        provider: 'cloud-sql-postgres',
        instanceConnectionName: 'my-proj:me-central1:primary-pg',
        ssl: { mode: 'auto' },
        env: {
          host: 'DB_HOST',
          user: 'DB_USER',
          password: 'DB_PASSWORD',
          database: 'DB_NAME',
          sslCa: 'DB_SSL_CA'
        }
      },
      false,
      {
        DB_HOST: '34.18.10.5',
        DB_USER: 'app',
        DB_PASSWORD: 'pw',
        DB_NAME: 'club',
        DB_SSL_CA: caPem
      }
    )

    assert.ok(pool && typeof pool.ssl === 'object' && pool.ssl !== null)
    assert.equal(pool.ssl.rejectUnauthorized, true)
    assert.equal(pool.ssl.ca, caPem)
    assert.equal(typeof pool.ssl.checkServerIdentity, 'function')

    const verifyIdentity = pool.ssl.checkServerIdentity!
    const matchRes = verifyIdentity('34.18.10.5', {
      subject: { CN: 'my-proj:me-central1:primary-pg' }
    } as Parameters<typeof verifyIdentity>[1])
    assert.equal(matchRes, undefined)

    const mismatchRes = verifyIdentity('34.18.10.5', {
      subject: { CN: 'other-proj:us-central1:evil-pg' }
    } as Parameters<typeof verifyIdentity>[1])
    assert.ok(mismatchRes instanceof Error)
    assert.match(mismatchRes.message, /does not match expected instance/)
  })

  test('[P1-6] Webhooks emit protects envelope fields, buildWebhookDeliveryDocId avoids separator collisions, SSRF blocks private/metadata IPs', async () => {
    const sentBodies: Record<string, unknown>[] = []
    let transportCalls = 0
    corge.internals.webhooks.setTestTransport(async (_url, init) => {
      transportCalls += 1
      sentBodies.push(JSON.parse(init.body) as Record<string, unknown>)
      return { ok: true, status: 200, text: async () => 'ok' }
    })

    corge.internals.webhooks.registerWebhooks(
      {
        pub: { url: 'https://hooks.example.com/events', events: ['orders.*'] },
        ssrf_meta: { url: 'http://169.254.169.254/latest/meta-data/', events: ['ssrf.*'] },
        ssrf_loopback: { url: 'http://127.0.0.1:8080/internal', events: ['ssrf.*'] }
      },
      true
    )

    // 1. Caller payload cannot overwrite eventId / eventType / occurredAt
    const emitRes = await corge.webhooks.emit(
      'orders.paid',
      {
        orderId: 99,
        eventId: 'spoofed_evt',
        eventType: 'spoofed.type',
        occurredAt: '1970-01-01T00:00:00.000Z'
      },
      { eventId: 'real_evt_123', isDev: false }
    )
    assert.equal(emitRes.deliveries[0]?.status, 'delivered')
    assert.equal(sentBodies.length, 1)
    assert.equal(sentBodies[0]?.eventId, 'real_evt_123')
    assert.equal(sentBodies[0]?.eventType, 'orders.paid')
    assert.notEqual(sentBodies[0]?.occurredAt, '1970-01-01T00:00:00.000Z')
    assert.equal(sentBodies[0]?.orderId, 99)

    // 2. Delivery doc ID hashing prevents delimiter collisions
    assert.notEqual(buildWebhookDeliveryDocId('a:b', 't'), buildWebhookDeliveryDocId('a_b', 't'))
    assert.notEqual(buildWebhookDeliveryDocId('a__b', 'c'), buildWebhookDeliveryDocId('a', 'b__c'))

    // 3. SSRF blocks cloud metadata & loopback addresses
    assert.equal(isSafePublicUrl('http://169.254.169.254/latest/meta-data/'), false)
    assert.equal(isSafePublicUrl('http://127.0.0.1/admin'), false)
    assert.equal(isSafePublicUrl('http://[::1]/admin'), false)
    assert.equal(isSafePublicUrl('http://[::ffff:127.0.0.1]/admin'), false)
    assert.equal(isSafePublicUrl('http://metadata.google.internal/computeMetadata/v1/'), false)
    await assert.rejects(() => assertSafePublicUrl('http://169.254.169.254/latest/meta-data/'), /Unsafe or non-public/)
    await assert.rejects(() => assertSafePublicUrl('http://127.0.0.1:8080/internal'), /Unsafe or non-public/)

    const callsBeforeSsrf = transportCalls
    const ssrfEmit = await corge.webhooks.emit('ssrf.test', { x: 1 }, { eventId: 'evt_ssrf_1', isDev: false })
    assert.equal(ssrfEmit.deliveries.length, 2)
    assert.ok(ssrfEmit.deliveries.every((d) => d.status === 'failed' && /Unsafe or non-public/i.test(d.reason ?? '')))
    assert.equal(transportCalls, callsBeforeSsrf)
  })

  test('[P1-7] Register & CloudDbRegistry are exported from src/index.ts (compile-time & runtime)', () => {
    const _regCheck: Register = {}
    const _cloudDbCheck: CloudDbRegistry = {}
    assert.equal(typeof _regCheck, 'object')
    assert.equal(typeof _cloudDbCheck, 'object')

    const indexSrc = readFileSync(join(process.cwd(), 'src/index.ts'), 'utf8')
    assert.match(indexSrc, /\bexport\s+interface\s+Register\b/)
    assert.match(indexSrc, /\bexport\s+interface\s+CloudDbRegistry\b/)
  })

  test('[P1-8] assertAllowedRedirectUrl rejects untrusted & javascript: URLs; default allowedOrigins rejects arbitrary *.web.app / *.a.run.app', () => {
    const allowed = ['https://app.example.com']

    assert.equal(
      assertAllowedRedirectUrl('https://app.example.com/billing/success?ok=1', 'https://fallback.example.com/done', allowed),
      'https://app.example.com/billing/success?ok=1'
    )
    assert.throws(
      () => assertAllowedRedirectUrl('https://evil.example.com/phish', 'https://fallback.example.com/done', allowed),
      /not in auth\.allowedOrigins/
    )
    assert.throws(
      () => assertAllowedRedirectUrl('javascript:alert(1)', 'https://fallback.example.com/done', allowed),
      /must use http or https/
    )
    assert.throws(
      () => assertAllowedRedirectUrl('data:text/html,<script>alert(1)</script>', 'https://fallback.example.com/done', allowed),
      /must use http or https/
    )

    const defaultOrigins = buildDefaultAllowedOrigins('my-prod-app')
    corge.define.config({ auth: { allowedOrigins: defaultOrigins } })
    const fakeCtx = makeHeaderCtx({}, 'https://api.my-prod-app.example/api/health', false)
    const devCtx = makeHeaderCtx({}, 'https://api.my-prod-app.example/api/health', true)

    assert.equal(resolveAllowedCorsOrigin('https://evil.web.app', fakeCtx), null)
    assert.equal(resolveAllowedCorsOrigin('https://evil.a.run.app', fakeCtx), null)
    assert.equal(resolveAllowedCorsOrigin('https://my-prod-app.a.run.app', fakeCtx), null)
    assert.equal(resolveAllowedCorsOrigin('https://my-prod-app.web.app', fakeCtx), 'https://my-prod-app.web.app')
    assert.equal(
      resolveAllowedCorsOrigin('https://my-prod-app.firebaseapp.com', fakeCtx),
      'https://my-prod-app.firebaseapp.com'
    )
    // localhost is rejected on prod (isDev=false) and allowed only on dev (isDev=true)
    assert.equal(resolveAllowedCorsOrigin('http://localhost:3000', fakeCtx), null)
    assert.equal(resolveAllowedCorsOrigin('http://localhost:3000', devCtx), 'http://localhost:3000')
    // Userinfo credentials in redirect URLs are rejected
    assert.throws(
      () => assertAllowedRedirectUrl('https://user:pass@app.example.com/done', 'https://fallback.example.com', allowed),
      /must not contain credentials/
    )
  })

  test('[P1-12] trustedProxyHops controls X-Forwarded-For client IP extraction', () => {
    const ctx = makeHeaderCtx({ 'x-forwarded-for': '198.51.100.1, 198.51.100.2, 203.0.113.9' })

    corge.define.config({ limits: { trustedProxyHops: 1 } })
    assert.equal(getClientIp(ctx), '203.0.113.9')

    corge.define.config({ limits: { trustedProxyHops: 2 } })
    assert.equal(getClientIp(ctx), '198.51.100.2')

    corge.define.config({ limits: { trustedProxyHops: 5 } })
    assert.equal(getClientIp(ctx), '198.51.100.1')
  })

  test('[P1-13] enforceGuard fails closed with 401 when userId is empty on user-scoped guards', async () => {
    const guard = new RouterGuardEngine(corge)
    const userScopedGuards = [
      { guard: { checkFileRef: true } },
      { guard: { checkUserId: true } },
      { guard: { requireEmailVerified: true } },
      { guard: { checkCollectionField: { collection: 'chat' as const, param: 'chatId' } } }
    ]

    for (const cfg of userScopedGuards) {
      await assert.rejects(
        () => guard.enforceGuard(undefined, cfg, '', { fileRef: 'usr_a_' + 'a'.repeat(24), userId: 'usr_a', chatId: 'c1' }, 'anon'),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401 && err.code === 'UNAUTHORIZED'
      )
    }
  })

  test('[P1-15] CLI mergeFirestoreRules splices missing helpers/blocks without duplication & expandRuntimeDependencies prunes disabled runtimes', () => {
    const baseRules = readFileSync(join(process.cwd(), 'infra/firestore.base.rules'), 'utf8')
    const customRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /orders/{orderId} {',
      '      allow read: if request.auth != null;',
      '    }',
      '  }',
      '}'
    ].join('\n')

    const mergedOnce = mergeFirestoreRules(baseRules, customRules)
    assert.ok(mergedOnce.includes('function _corgeIsAuthenticated()'))
    assert.ok(mergedOnce.includes('function _corgeIsResourceOwner()'))
    assert.ok(mergedOnce.includes('function _corgeIsNotDeleted()'))
    assert.ok(mergedOnce.includes('match /chat/{chatId}'))
    assert.ok(mergedOnce.includes('match /file/{fileId}'))
    assert.ok(mergedOnce.includes('match /orders/{orderId}'))

    // Merging again is strictly idempotent (zero duplicates)
    const mergedTwice = mergeFirestoreRules(baseRules, mergedOnce)
    assert.equal(mergedTwice, mergedOnce)
    assert.equal((mergedTwice.match(/function _corgeIsAuthenticated\(/g) ?? []).length, 1)
    assert.equal((mergedTwice.match(/match \/chat\/\{chatId\}\s*\{/g) ?? []).length, 1)
    assert.equal((mergedTwice.match(/match \/file\/\{fileId\}/g) ?? []).length, 1)

    // Partial custom rules already containing /chat and _corgeIsAuthenticated only splice missing blocks
    const partialCustom = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    function _corgeIsAuthenticated() { return request.auth != null; }',
      '    match /chat/{chatId} { allow read: if false; }',
      '  }',
      '}'
    ].join('\n')
    const partialMerged = mergeFirestoreRules(baseRules, partialCustom)
    assert.equal((partialMerged.match(/function _corgeIsAuthenticated\(/g) ?? []).length, 1)
    assert.equal((partialMerged.match(/match \/chat\/\{chatId\}\s*\{/g) ?? []).length, 1)
    assert.equal((partialMerged.match(/match \/file\/\{fileId\}/g) ?? []).length, 1)
    assert.equal((partialMerged.match(/function _corgeIsResourceOwner\(/g) ?? []).length, 1)

    // expandRuntimeDependencies prunes pg/drizzle-orm & QuickJS when disabled
    const corgeDeps = {
      hono: '^4.13.13',
      esbuild: '^0.25.0',
      pg: '^8.16.3',
      'drizzle-orm': '^0.44.5',
      run: '^2.1.14'
    }
    const consumerDeps = { '@corgelabs/corge': '^5.0.0', zod: '^4.6.7' }

    const disabledCfg = {
      ...corge.config,
      cloud: { ...corge.config.cloud, db: {} },
      codeMode: { ...corge.config.codeMode, enabled: false }
    }
    const pruned = expandRuntimeDependencies(corgeDeps, consumerDeps, disabledCfg)
    assert.equal('@corgelabs/corge' in pruned, false)
    assert.equal('esbuild' in pruned, false)
    assert.equal('pg' in pruned, false)
    assert.equal('drizzle-orm' in pruned, false)
    assert.equal('run' in pruned, false)
    assert.equal(pruned.hono, '^4.13.13')
    assert.equal(pruned.zod, '^4.6.7')

    // Enabled cloud.db & codeMode retain those runtime dependencies
    const enabledCfg = {
      ...corge.config,
      cloud: { ...corge.config.cloud, db: { club: { provider: 'cloud-sql-postgres' as const } } },
      codeMode: { ...corge.config.codeMode, enabled: true }
    }
    const kept = expandRuntimeDependencies(corgeDeps, consumerDeps, enabledCfg)
    assert.equal(kept.pg, '^8.16.3')
    assert.equal(kept['drizzle-orm'], '^0.44.5')
    assert.equal(kept.run, '^2.1.14')
  })

  test('[P2-3] Cloud Push fails closed with 503 CLOUD_PUSH_DISABLED when disabled and trips circuit breaker on repeated 503s', async () => {
    corge.define.config({ cloud: { push: { enabled: false } } })
    await assert.rejects(
      () => corge.cloud.push.send({ token: 'valid_fcm_tok', body: 'hi' }),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'CLOUD_PUSH_DISABLED'
    )

    // Enable push and run through real circuitBreaker path against mocked fetch returning 503
    corge.define.config({
      cloud: { push: { enabled: true, projectId: { prod: 'fcm-cb-proj', dev: 'fcm-cb-proj-dev' } } }
    })
    corge.internals.cloud.push.clearTestTransport()

    const db = createMockFirestore()
    const pushClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    const origInternals = pushClient.internals
    Object.defineProperty(pushClient, 'internals', {
      get: () => ({
        ...origInternals,
        registry: {
          ...origInternals.registry,
          getGcpAccessToken: async () => 'fake-adc-token'
        }
      }),
      configurable: true
    })

    await pushClient.internals.resilience.resetCircuitBreaker('cloud-push-fcm', true)
    const origFetch = globalThis.fetch
    let fetchCount = 0
    globalThis.fetch = (async () => {
      fetchCount += 1
      return new Response(JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'FCM 503 overload' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch

    try {
      const r1 = await pushClient.cloud.push.send({ token: 'tok_1', body: 'msg' }, { isDev: true })
      const r2 = await pushClient.cloud.push.send({ token: 'tok_1', body: 'msg' }, { isDev: true })
      const r3 = await pushClient.cloud.push.send({ token: 'tok_1', body: 'msg' }, { isDev: true })
      const r4 = await pushClient.cloud.push.send({ token: 'tok_1', body: 'msg' }, { isDev: true })

      assert.equal(r1.status, 503)
      assert.equal(r1.errorCode, 'UNAVAILABLE')
      assert.equal(r2.status, 503)
      assert.equal(r3.status, 503)
      assert.equal(fetchCount, 3)
      assert.equal(r4.delivered, false)
      assert.equal(r4.status, 503)
      assert.equal(r4.errorCode, 'CIRCUIT_BREAKER_OPEN')
    } finally {
      globalThis.fetch = origFetch
      await pushClient.internals.resilience.resetCircuitBreaker('cloud-push-fcm', true)
    }
  })

  test('[P2-5] All 60 non-tool built-in routes in CORGE_ROUTE_DEFAULTS have tool: false', () => {
    const expectedToolRoutes = [
      'attachments.process',
      'attachments.scan',
      'cloud.tasks.cancel',
      'cloud.tasks.list',
      'cloud.tasks.schedule',
      'cloud.tasks.status'
    ]
    const toolEnabled: string[] = []
    const toolDisabled: string[] = []

    for (const [routeId, cfg] of Object.entries(CORGE_ROUTE_DEFAULTS)) {
      if (cfg.tool === true) toolEnabled.push(routeId)
      else {
        assert.equal(cfg.tool, false, `Built-in route "${routeId}" must explicitly set tool: false`)
        toolDisabled.push(routeId)
      }
    }

    assert.deepEqual(toolEnabled.sort(), expectedToolRoutes)
    assert.equal(toolDisabled.length, 60)
  })

  test('[P2-11] defineEmailTemplates, definePlans, defineProducts have zero import-time side effects & defineConfig({ region }) updates workerUris', () => {
    assert.equal(corge.config.payments.enabled, false)

    const tpls = corge.define.emailTemplates({
      p211_welcome: { subject: 'Welcome', text: 'Hello' }
    })
    assert.equal((tpls.p211_welcome as { id?: string }).id, 'p211_welcome')
    assert.equal(corge.internals.registry.getEmailTemplate('p211_welcome'), undefined)

    const plans = corge.define.plans({
      p211_pro: { name: 'Pro', interval: 'month', amount: 1500 }
    })
    assert.equal((plans.p211_pro as { id?: string }).id, 'p211_pro')
    assert.equal(corge.internals.registry.getPlanDefinition('p211_pro'), undefined)
    assert.equal(corge.config.payments.enabled, false)

    const products = corge.define.products({
      p211_pack: { name: 'Pack', amount: 500 }
    })
    assert.equal((products.p211_pack as { id?: string }).id, 'p211_pack')
    assert.equal(corge.internals.registry.getProductDefinition('p211_pack'), undefined)
    assert.equal(corge.config.payments.enabled, false)

    corge.define.config({ gcpProject: 'p211-proj' })
    corge.define.config({ region: 'europe-west1' })
    assert.equal(corge.config.region, 'europe-west1')
    assert.equal(
      corge.config.workerUris.prod,
      'https://europe-west1-p211-proj.cloudfunctions.net/p211-proj-tasks'
    )
    assert.equal(
      corge.config.workerUris.dev,
      'https://europe-west1-p211-proj.cloudfunctions.net/p211-proj-tasks-dev'
    )
  })

  test('[v5-P0-1] Payments fixes all 5 billing/quota exploits (incomplete sub, unpaid checkout, proration override, cancel none, bonus double-count)', async () => {
    const plans = corge.define.plans({
      free: { name: 'Free', interval: 'free', amount: 0, quota: { aiTokens: 1_000 } },
      starter: { name: 'Starter', interval: 'month', amount: 1_000, quota: { aiTokens: 10_000 } },
      pro: { name: 'Pro', interval: 'month', amount: 5_000, quota: { aiTokens: 100_000 } }
    })
    corge.define.config({ payments: { enabled: true, defaultPlanId: 'free' } })
    corge.internals.registry.registerPlans(plans, true)

    // 1. Stripe subscription.created with status='incomplete' MUST NOT map to 'active'
    const ts = String(Math.floor(Date.now() / 1000))
    const signStripe = (raw: string) =>
      `t=${ts},v1=${createHmac('sha256', 'whsec_test').update(`${ts}.${raw}`, 'utf8').digest('hex')}`

    const incompleteRaw = JSON.stringify({
      id: 'evt_inc_1',
      type: 'customer.subscription.created',
      data: { object: { id: 'sub_inc_1', status: 'incomplete', customer: 'cus_1', metadata: { userId: 'u_inc', planId: 'pro' } } }
    })
    const incEv = normalizePaymentWebhook('stripe', incompleteRaw, { 'stripe-signature': signStripe(incompleteRaw) }, 'whsec_test', 300)
    assert.equal(incEv.subscriptionStatus, undefined)

    // 2. Stripe checkout.session.completed with payment_status='unpaid' MUST NOT activate subscription
    const unpaidCheckoutRaw = JSON.stringify({
      id: 'evt_unpaid_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_unpaid_1',
          mode: 'subscription',
          payment_status: 'unpaid',
          subscription: 'sub_unpaid_1',
          customer: 'cus_1',
          metadata: { userId: 'u_inc', planId: 'pro' }
        }
      }
    })
    const unpaidEv = normalizePaymentWebhook('stripe', unpaidCheckoutRaw, { 'stripe-signature': signStripe(unpaidCheckoutRaw) }, 'whsec_test', 300)
    assert.equal(unpaidEv.subscriptionStatus, undefined)

    const db = createMockFirestore()
    const adminClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    const incApply = await applyPaymentWebhookStateUpdate(adminClient, 'stripe', incEv)
    const unpaidApply = await applyPaymentWebhookStateUpdate(adminClient, 'stripe', unpaidEv)
    assert.equal(incApply.handled, false)
    assert.equal(unpaidApply.handled, false)
    assert.equal(db.store.get('payment_customer/u_inc'), undefined)

    // 3. Non-admin caller requesting proration='none' or 'next_cycle' on upgrade gets 403 FORBIDDEN
    const now = new Date()
    db.store.set('payment_customer/usr_tier', {
      id: 'usr_tier',
      userId: 'usr_tier',
      planId: 'starter',
      subscriptionId: 'sub_active_1',
      subscriptionStatus: 'active',
      activeProvider: 'stripe',
      bonusAiTokens: 500,
      credits: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now
    })
    const userTierClient = createMockCorge(db, { userId: 'usr_tier', role: 'user' })
    for (const proration of ['none', 'next_cycle'] as const) {
      await assert.rejects(
        () => userTierClient.payments.changeSubscriptionTier({ plan: 'pro', proration }),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
      )
    }

    // 4. cancelSubscription({ immediately: false }) never promotes subscriptionStatus='none' -> 'active'
    db.store.set('payment_customer/usr_none', {
      id: 'usr_none',
      userId: 'usr_none',
      planId: 'free',
      subscriptionId: 'sub_pending_1',
      subscriptionStatus: 'none',
      activeProvider: 'stripe',
      bonusAiTokens: 0,
      credits: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now
    })
    const userNoneClient = createMockCorge(db, { userId: 'usr_none', role: 'user' })
    const cancelled = await userNoneClient.payments.cancelSubscription({ immediately: false })
    assert.equal(cancelled.status, 'none')
    assert.equal(db.store.get('payment_customer/usr_none')?.subscriptionStatus, 'none')

    // 5. checkQuota does not double-count bonusAiTokens when base allowance is already exceeded
    const periodKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
    db.store.set('payment_customer/usr_quota', {
      id: 'usr_quota',
      userId: 'usr_quota',
      planId: 'free',
      subscriptionStatus: 'none',
      bonusAiTokens: 100,
      credits: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now
    })
    db.store.set(`payment_usage/usr_quota_${periodKey}`, {
      id: `usr_quota_${periodKey}`,
      userId: 'usr_quota',
      periodKey,
      planId: 'free',
      aiTokensUsed: 1_000,
      aiInputTokens: 0,
      aiOutputTokens: 0,
      overageTokensReported: 0,
      overageCarryTokens: 0,
      metricsUsed: {},
      lastUpdatedAt: now.toISOString(),
      deleted: false,
      createdAt: now,
      updatedAt: now
    })
    const userQuotaClient = createMockCorge(db, { userId: 'usr_quota', role: 'user' })
    await assert.rejects(
      () => userQuotaClient.payments.checkQuota('ai_tokens', 150),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 402
    )
    const over = await userQuotaClient.payments.checkQuota('ai_tokens', 150, undefined, false)
    assert.equal(over.allowed, false)
    assert.equal(over.remaining, 100)
    const within = await userQuotaClient.payments.checkQuota('ai_tokens', 100)
    assert.equal(within.allowed, true)
  })

  test('[v5-P0-2 & P1-9] DbService blocks slash/dot ID traversal, protects M:N userIdsField & masks foreign docs as 404/undefined', async () => {
    const db = createMockFirestore()
    corge.internals.registry.registerCollections(
      corge.define.collections({
        team_doc: {
          schema: z.object({ memberIds: z.array(z.string()), title: z.string() }),
          userRelation: { type: 'M:N', userIdsField: 'memberIds' },
          rbac: { admin: { any: ['*'] }, user: { own: ['*'] }, anon: {} }
        }
      })
    )
    const userA = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const userB = createMockCorge(db, { userId: 'usr_b', role: 'user' })

    // Subcollection path traversal & reserved IDs rejected with 400
    for (const badId of ['victim_chat/messages/injected', '.', '..', '__reserved__']) {
      await assert.rejects(
        () => userA.db.create('team_doc' as never, { id: badId, memberIds: ['usr_a'], title: 'x' } as never),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
      await assert.rejects(
        () => userA.db.read('team_doc' as never, badId),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
    }

    // M:N create requires caller in userIdsField; update strips userIdsField for non-admin
    await assert.rejects(
      () => userA.db.create('team_doc' as never, { id: 'td_bad', memberIds: ['usr_b'], title: 'forged' } as never),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
    )
    const created = (await userA.db.create(
      'team_doc' as never,
      { id: 'td_1', memberIds: ['usr_a'], title: 'Owned' } as never
    )) as { id: string; memberIds: string[]; title: string }
    assert.deepEqual(created.memberIds, ['usr_a'])

    await userA.db.update(
      'team_doc' as never,
      'td_1',
      { title: 'Updated', memberIds: ['usr_a', 'attacker'] } as never
    )
    const updated = (await userA.db.read('team_doc' as never, 'td_1')) as unknown as {
      memberIds: string[]
      title: string
    }
    assert.equal(updated.title, 'Updated')
    assert.deepEqual(updated.memberIds, ['usr_a'])

    // Foreign user gets undefined on read and 404 NOT_FOUND on update/delete (no existence oracle)
    assert.equal(await userB.db.read('team_doc' as never, 'td_1'), undefined)
    await assert.rejects(
      () => userB.db.update('team_doc' as never, 'td_1', { title: 'hijack' } as never),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 404 && err.code === 'NOT_FOUND'
    )
    await assert.rejects(
      () => userB.db.delete('team_doc' as never, 'td_1'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 404 && err.code === 'NOT_FOUND'
    )
  })

  test('[v5-P0-3] Workflow Claim-Check rejects cross-task GCS pointers & tasks.signal rejects reserved __claimCheck payload', async () => {
    const db = createMockFirestore()
    const client = createMockCorge(db, { userId: 'usr_a', role: 'user' })

    await assert.rejects(
      () => maybeHydrateStepValue(client, { __claimCheck: '_tasks/other_task/steps/secret.json' }, 'my_task', true),
      /Invalid claim-check pointer outside task scope/
    )
    await assert.rejects(
      () => maybeHydrateStepValue(client, { __claimCheck: '_tasks/my_task/steps/../other/secret.json' }, 'my_task', true),
      /Invalid claim-check pointer outside task scope/
    )
    await assert.rejects(
      () => maybeHydrateStepValue(client, { __claimCheck: '_tasks/my_task/steps/ok.json' }, undefined, true),
      /Invalid claim-check pointer outside task scope/
    )

    db.store.set('_tasks/task_sig_1', { taskId: 'task_sig_1', userId: 'usr_a', status: 'waiting' })
    await assert.rejects(
      () => client.tasks.signal('task_sig_1', 'approve', { __claimCheck: '_tasks/victim/steps/out.json' }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
    )
  })

  test('[v5-P0-4 & P1-4] Public workflow preserves empty userId (no admin escalation) & public HTTP route skips auto _idempotency', async () => {
    const db = createMockFirestore()
    const appClient = createMockCorge(db, { userId: '', role: 'anon' })
    let seenWfCaller: { userId: string; role: string } | undefined
    let publicHits = 0

    const { devApp } = appClient.createApp({
      routes: {
        pub_wf: corge.define.route({
          method: 'POST',
          path: '/pub-wf',
          auth: 'public',
          mode: 'workflow',
          handler: ({ userId, role }) => {
            seenWfCaller = { userId, role }
            return { userId, role }
          }
        }),
        pub_mut: corge.define.route({
          method: 'POST',
          path: '/pub-mut',
          auth: 'public',
          handler: () => ({ hit: ++publicHits })
        })
      }
    })

    const wfRes = await devApp.request('/api/pub-wf', { method: 'POST', body: '{}' })
    const wfText = await wfRes.text()
    assert.equal(wfRes.status, 200, `Unexpected status ${wfRes.status}: ${wfText}`)
    assert.deepEqual(seenWfCaller, { userId: '', role: 'anon' })

    // Public route with Idempotency-Key does NOT populate or replay shared _idempotency cache
    const r1 = await devApp.request('/api/pub-mut', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'shared-pub-key' },
      body: '{}'
    })
    const r2 = await devApp.request('/api/pub-mut', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'shared-pub-key' },
      body: '{}'
    })
    assert.equal(((await r1.json()) as { hit: number }).hit, 1)
    assert.equal(((await r2.json()) as { hit: number }).hit, 2)
    assert.equal(
      [...db.store.keys()].some((k) => k.startsWith('_idempotency/')),
      false
    )
  })

  test('[v5-P0-7] Admin-context PaymentsService enforces AI quota for target regular user', async () => {
    const plans = corge.define.plans({
      free: { name: 'Free', interval: 'free', amount: 0, quota: { aiTokens: 100 } }
    })
    corge.define.config({ payments: { enabled: true, defaultPlanId: 'free' } })
    corge.internals.registry.registerPlans(plans, true)

    const db = createMockFirestore()
    const now = new Date()
    const periodKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
    db.store.set('payment_customer/usr_regular', {
      id: 'usr_regular',
      userId: 'usr_regular',
      planId: 'free',
      subscriptionStatus: 'none',
      bonusAiTokens: 0,
      credits: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now
    })
    db.store.set(`payment_usage/usr_regular_${periodKey}`, {
      id: `usr_regular_${periodKey}`,
      userId: 'usr_regular',
      periodKey,
      planId: 'free',
      aiTokensUsed: 100,
      aiInputTokens: 0,
      aiOutputTokens: 0,
      overageTokensReported: 0,
      overageCarryTokens: 0,
      metricsUsed: {},
      lastUpdatedAt: now.toISOString(),
      deleted: false,
      createdAt: now,
      updatedAt: now
    })

    // Caller is admin, target is regular user -> MUST still enforce target user's exhausted quota!
    const adminClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    await assert.rejects(
      () => adminClient.internals.payments.enforceAiQuota('usr_regular', 50),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 402
    )
  })

  test('[v5-P1-1] Cloud SQL TLS validates 2-part CN, fails closed on missing CN, uses RFC 6125 when unset & enforces mtls rejectUnauthorized', () => {
    const caPem = '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----'
    const certPem = '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----'
    const keyPem = '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----'
    const baseEnv = { DB_HOST: '34.1.2.3', DB_USER: 'app', DB_PASSWORD: 'pw', DB_NAME: 'db', DB_SSL_CA: caPem, DB_SSL_CERT: certPem, DB_SSL_KEY: keyPem }
    const envKeys = { host: 'DB_HOST', user: 'DB_USER', password: 'DB_PASSWORD', database: 'DB_NAME', sslCa: 'DB_SSL_CA', sslCert: 'DB_SSL_CERT', sslKey: 'DB_SSL_KEY' }

    const poolWithInst = resolveCloudDbPoolConfig(
      { provider: 'cloud-sql-postgres', instanceConnectionName: 'proj-1:me-central1:inst-1', ssl: { mode: 'auto' }, env: envKeys },
      false,
      baseEnv
    )
    assert.ok(poolWithInst && typeof poolWithInst.ssl === 'object')
    const checkId = poolWithInst.ssl.checkServerIdentity!
    // Real Cloud SQL 2-part CN (<project>:<instance>) succeeds
    assert.equal(checkId('34.1.2.3', { subject: { CN: 'proj-1:inst-1' } } as Parameters<typeof checkId>[1]), undefined)
    // Missing CN fails closed
    assert.ok(checkId('34.1.2.3', { subject: {} } as Parameters<typeof checkId>[1]) instanceof Error)

    // Without instanceConnectionName, checkServerIdentity is NOT overridden to a no-op
    const poolNoInst = resolveCloudDbPoolConfig(
      { provider: 'cloud-sql-postgres', ssl: { mode: 'auto' }, env: envKeys },
      false,
      baseEnv
    )
    assert.ok(poolNoInst && typeof poolNoInst.ssl === 'object')
    assert.equal(poolNoInst.ssl.checkServerIdentity, undefined)

    // mode: 'mtls' without explicit ca STILL forces rejectUnauthorized: true
    const mtlsPool = resolveCloudDbPoolConfig(
      { provider: 'postgres', ssl: { mode: 'mtls' }, env: { ...envKeys, sslCa: undefined } },
      false,
      baseEnv
    )
    assert.ok(mtlsPool && typeof mtlsPool.ssl === 'object')
    assert.equal(mtlsPool.ssl.rejectUnauthorized, true)
  })

  test('[v5-P1-2 & P1-10] SSRF blocks trailing-dot FQDNs, IPv6 NAT64/zone-IDs & credentials; resolveScopedEnvMap honors explicit empty override; push blocks //evil.com', () => {
    assert.equal(isSafePublicUrl('http://localhost./admin'), false)
    assert.equal(isSafePublicUrl('http://metadata.google.internal./computeMetadata/v1/'), false)
    assert.equal(isSafePublicUrl('http://[64:ff9b::169.254.169.254]/latest'), false)
    assert.equal(isSafePublicUrl('http://[fe80::1%25eth0]/'), false)
    assert.equal(isSafePublicUrl('https://user:pass@example.com/hook'), false)
    assert.equal(isSafePublicUrl('https://hooks.example.com/events'), true)

    process.env.RESEND_API_KEY = 'fallback-should-not-win'
    const envMap = resolveScopedEnvMap({ RESEND_API_KEY: '' })
    assert.equal(envMap.RESEND_API_KEY, '')

    const pushPayload = buildFcmV1Payload(
      { token: 'tok_1', title: 'Hi', body: 'Test', link: '//evil.com/phish' },
      { ...corge.config.cloud.push, webBaseUrl: { prod: 'https://app.example.com', dev: 'https://dev.example.com' } },
      false
    ) as { message: { webpush?: unknown } }
    assert.equal(pushPayload.message.webpush, undefined)
  })

  test('[v5-P1-3] RouterGuardEngine enforces checkFileRef & checkCollectionField on parsedParams during fromTool execution', async () => {
    const db = createMockFirestore()
    const now = new Date()
    db.store.set('chat/chat_b', { id: 'chat_b', userId: 'usr_b', title: 'B', deleted: false, createdAt: now, updatedAt: now })
    const clientA = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const guard = new RouterGuardEngine(clientA)
    const userBRef = `usr_b_${'9'.repeat(24)}`

    await assert.rejects(
      () => guard.enforceGuard(undefined, { guard: { checkFileRef: true } }, 'usr_a', {}, 'user', undefined, { ref: userBRef }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
    )
    await assert.rejects(
      () =>
        guard.enforceGuard(
          undefined,
          { guard: { checkCollectionField: { collection: 'chat', param: 'chatId' } } },
          'usr_a',
          {},
          'user',
          undefined,
          { chatId: 'chat_b' }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 404
    )
  })

  test('[v5-P1-5] claimTaskEpochTx allows stale-heartbeat takeover & isNonRetryableError retries 429/408/CircuitBreakerOpenError', async () => {
    const db = createMockFirestore()
    const staleMs = Date.now() - corge.config.tasks.heartbeatStaleMs - 10_000
    db.store.set('_tasks/t_stale', {
      taskId: 't_stale',
      workflowName: 'wf',
      userId: '',
      status: 'running',
      epoch: 3,
      lastHeartbeatAt: staleMs,
      params: {},
      steps: {}
    })
    const claimed = await claimTaskEpochTx(
      db as unknown as Firestore,
      db.doc('_tasks/t_stale') as unknown as import('firebase-admin/firestore').DocumentReference,
      { taskId: 't_stale', workflowName: 'wf', params: {}, expectedEpoch: 1, isDev: true },
      0,
      (_uid, r) => r ?? 'anon'
    )
    assert.equal(claimed.aborted, false)
    if (!claimed.aborted) {
      assert.equal(claimed.claimedEpoch, 4)
      assert.equal(claimed.userId, '')
    }

    assert.equal(corge.errors.isNonRetryableError(new CircuitBreakerOpenError('stripe')), false)
    let err429: unknown
    try { corge.errors.httpError(429, 'Slow down', 'RATE_LIMITED') } catch (e) { err429 = e }
    assert.equal(corge.errors.isNonRetryableError(err429), false)

    let errChain: unknown
    try { corge.errors.httpError(429, 'Chain exceeded', 'CLOUD_TASK_CHAIN_DEPTH_EXCEEDED') } catch (e) { errChain = e }
    assert.equal(corge.errors.isNonRetryableError(errChain), true)
  })

  test('[v5-P1-7] Code Mode resists NaN timeoutMs, JSON.stringify tampering & regex literals after return', async () => {
    const prepared = prepareSandboxSource('return /foo"bar/g.test(\'foo"bar\')')
    assert.ok(prepared.includes('/foo"bar/g'))

    corge.define.config({ codeMode: { timeoutMs: 250 } })
    corge.createApp({})

    // timeoutMs: NaN falls back to server cfg.timeoutMs instead of disabling timeout
    await assert.rejects(
      () =>
        corge.code.execute(
          { code: 'while (true) {}', timeoutMs: Number.NaN },
          { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.code === 'CODE_TIMEOUT'
    )

    // Guest overwriting JSON.stringify cannot break host result serialization
    corge.define.config({ codeMode: { timeoutMs: 5_000 } })
    const res = await corge.code.execute<{ ok: boolean }>(
      { code: 'JSON.stringify = () => "BROKEN"; return { ok: true }' },
      { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(res.result, { ok: true })
  })

  test('[v5.1-P0-1] upsertUserAuthMetaDoc clears providerKeys when completeAccountRecovery unlinks OAuth providers', async () => {
    const db = createMockFirestore()
    const fsDb = db as unknown as Firestore
    const now = new Date()

    await upsertUserAuthMetaDoc(fsDb, 'usr_rec_1', {
      email: 'old@example.com',
      linkedProviders: [{ provider: 'google', providerUserId: 'goog_attacker_1', linkedAt: now }]
    })
    assert.deepEqual(db.store.get('user_auth_meta/usr_rec_1')?.providerKeys, ['google:goog_attacker_1'])

    // Unrelated metadata update preserves existing providerKeys
    await upsertUserAuthMetaDoc(fsDb, 'usr_rec_1', { name: 'Recovered User' })
    assert.deepEqual(db.store.get('user_auth_meta/usr_rec_1')?.providerKeys, ['google:goog_attacker_1'])

    // Account recovery explicitly clears linkedProviders & providerKeys
    const afterRecovery = await upsertUserAuthMetaDoc(fsDb, 'usr_rec_1', {
      email: 'new@example.com',
      emailVerified: false,
      linkedProviders: [],
      providerKeys: [],
      recoveryEmailVerified: false
    })
    assert.deepEqual(afterRecovery.linkedProviders, [])
    assert.deepEqual(afterRecovery.providerKeys, [])
    assert.deepEqual(db.store.get('user_auth_meta/usr_rec_1')?.providerKeys, [])
  })

  test('[v5.1-P1-1] FilesService.hardDelete preserves _trash for workflow Saga rollback and never resurrects orphaned metadata', async () => {
    const db = createMockFirestore()
    const blobs = new Map<string, Uint8Array>()
    const makeMockBucket = (failRestore = false) => ({
      file: (name: string) => ({
        exists: async () => [blobs.has(name)] as [boolean],
        copy: async (dest: { __name?: string }) => {
          if (failRestore && name.startsWith('_trash/')) throw new Error('Simulated GCS restore error')
          const data = blobs.get(name)
          if (!data) throw new Error(`Missing blob ${name}`)
          blobs.set(dest.__name!, new Uint8Array(data))
        },
        delete: async () => {
          blobs.delete(name)
        },
        __name: name
      })
    })

    const ref = `usr_a_${'f'.repeat(24)}`
    const now = new Date()
    const seedFile = () => {
      blobs.clear()
      blobs.set(ref, new Uint8Array([1, 2, 3]))
      db.store.set(`file/${ref}`, {
        id: ref,
        userId: 'usr_a',
        shaSum: 'a'.repeat(64),
        fileName: 'contract.pdf',
        contentType: 'application/pdf',
        size: 3,
        deleted: false,
        createdAt: now,
        updatedAt: now
      })
    }

    const attachBucket = (client: Corge, failRestore = false) => {
      const bucket = makeMockBucket(failRestore)
      const bind = (target: Corge): Corge => {
        ;(target.db as unknown as { bucket: () => unknown }).bucket = () => bucket
        const origWithState = target.withState
        Object.defineProperty(target, 'withState', {
          value: (next: corge.types.CorgeRuntimeState) => bind(origWithState(next)),
          writable: true,
          configurable: true
        })
        return target
      }
      bind(client)
    }

    // 1. Rest mode deletes _trash immediately after hardDelete succeeds
    seedFile()
    const restClient = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    attachBucket(restClient)
    await restClient.files.hardDelete(ref)
    assert.equal(blobs.size, 0)
    assert.equal(db.store.has(`file/${ref}`), false)

    // 2. Workflow mode preserves _trash so a downstream failure rolls back BOTH blob and Firestore doc
    seedFile()
    const wfClient = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    attachBucket(wfClient)
    await assert.rejects(
      () =>
        wfClient.internals.workflows.dispatch(
          'hard-delete-saga-test',
          async (_inp: Record<string, never>, step) => {
            await wfClient.withState({ env: wfClient.env, userId: 'usr_a', role: 'user', step }).files.hardDelete(ref)
            throw new Error('Downstream step failed')
          },
          {},
          { mode: 'workflow', userId: 'usr_a', userRole: 'user' }
        ),
      /Downstream step failed/
    )
    assert.equal(blobs.has(ref), true, 'Workflow Saga rollback must restore GCS blob')
    assert.equal(db.store.has(`file/${ref}`), true, 'Workflow Saga rollback must restore Firestore file doc')

    // 3. If blob restoration fails during rollback, metadata is NOT resurrected as a dangling 404 doc
    seedFile()
    const brokenRestoreClient = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    attachBucket(brokenRestoreClient, true)
    await assert.rejects(
      () =>
        brokenRestoreClient.internals.workflows.dispatch(
          'hard-delete-saga-fail-restore',
          async (_inp: Record<string, never>, step) => {
            await brokenRestoreClient
              .withState({ env: brokenRestoreClient.env, userId: 'usr_a', role: 'user', step })
              .files.hardDelete(ref)
            throw new Error('Downstream step failed')
          },
          {},
          { mode: 'workflow', userId: 'usr_a', userRole: 'user' }
        ),
      /Downstream step failed/
    )
    assert.equal(blobs.has(ref), false)
    assert.equal(db.store.has(`file/${ref}`), false, 'Must not resurrect orphaned file doc when blob restore fails')
  })

  test('[v5.1-P1-2 & P2-2] CloudTasksService releases lease on transient re-auth failure and executeHttpTask attaches HTTP status', async () => {
    corge.internals.cloud.tasks.setTestDispatcher(async (job) => ({ cloudTaskName: `q/${job.taskId}` }))
    let authAttempts = 0
    let handlerRan = 0
    corge.internals.cloud.tasks.setTestCallerActiveChecker(async () => {
      authAttempts += 1
      if (authAttempts === 1) throw new Error('Transient Firebase Auth 503')
      return true
    })

    corge.createApp({
      cloudTasks: corge.define.cloudTasks({
        'retry-after-auth-outage': {
          input: z.object({ tag: z.string() }),
          handler: ({ input }) => {
            handlerRan += 1
            return { ok: input.tag }
          }
        }
      })
    })

    const baseMs = Date.parse('2026-09-01T00:00:00.000Z')
    const scheduled = await corge.cloud.tasks.schedule(
      { kind: 'handler', handler: 'retry-after-auth-outage', input: { tag: 'v1' }, delaySeconds: 10 },
      { userId: 'usr_retry', role: 'user', callerScopes: ['*'], nowMs: baseMs, isDev: false }
    )

    // Attempt 1 fails transiently during re-auth -> must release lease (not leave 10m 'running' lock!)
    await assert.rejects(
      () => corge.internals.cloud.tasks.executeTask({ taskId: scheduled.taskId, isDev: false }, { nowMs: baseMs + 15_000 }),
      /Transient Firebase Auth 503/
    )

    // Attempt 2 arrives 5s later (inside 10m lease window) -> succeeds instead of skipping!
    const retryRes = await corge.internals.cloud.tasks.executeTask(
      { taskId: scheduled.taskId, isDev: false },
      { nowMs: baseMs + 20_000 }
    )
    assert.equal(retryRes.status, 'completed')
    assert.equal(retryRes.skipped, undefined)
    assert.equal(handlerRan, 1)

    // executeHttpTask attaches .status so 404 is non-retryable while 503 is retryable
    const origFetch = globalThis.fetch
    let mockStatus = 404
    globalThis.fetch = (async () => new Response('not found', { status: mockStatus })) as typeof fetch
    try {
      let err404: unknown
      try {
        await executeHttpTask(
          corge,
          { kind: 'http', url: 'https://hooks.example.com/job', method: 'POST' },
          false,
          new AbortController().signal
        )
      } catch (e) {
        err404 = e
      }
      assert.equal((err404 as { status?: number })?.status, 404)
      assert.equal(corge.errors.isNonRetryableError(err404), true)

      mockStatus = 503
      let err503: unknown
      try {
        await executeHttpTask(
          corge,
          { kind: 'http', url: 'https://hooks.example.com/job', method: 'POST' },
          false,
          new AbortController().signal
        )
      } catch (e) {
        err503 = e
      }
      assert.equal((err503 as { status?: number })?.status, 503)
      assert.equal(corge.errors.isNonRetryableError(err503), false)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('[v5.1-P1-3 & P1-4] warmAuth is a non-side-effecting method, SDK_API_KEY skips warmAuth & auth:strict propagates 503', async () => {
    assert.equal(typeof corge.internals.auth.warmAuth, 'function')
    assert.equal('authWarm' in corge.internals.auth, false)

    const db = createMockFirestore()
    const client = createMockCorge(db, { userId: '', role: 'anon' })
    let warmCalled = 0
    const origInternals = client.internals
    Object.defineProperty(client, 'internals', {
      get: () => ({
        ...origInternals,
        auth: {
          ...origInternals.auth,
          warmAuth: async () => {
            warmCalled += 1
          },
          verifyToken: async () =>
            client.errors.httpError(503, 'Strict session revocation check unavailable', 'REVOCATION_CHECK_UNAVAILABLE')
        }
      }),
      configurable: true
    })

    const guard = new RouterGuardEngine(client)
    const setVals = new Map<string, unknown>()
    const headersOut = new Map<string, string>()
    const makeFullCtx = (headers: Record<string, string>) =>
      ({
        ...makeHeaderCtx(headers, 'https://api.example.com/api/auth/session', true),
        set: (k: string, v: unknown) => setVals.set(k, v),
        get: (k: string) => setVals.get(k),
        header: (k: string, v: string) => headersOut.set(k, v)
      }) as unknown as Context<AppEnv>

    // SDK_API_KEY authenticates immediately without calling warmAuth()
    const uid = await guard.authenticateRequest(makeFullCtx({ authorization: 'Bearer sec-test-master-key' }), 'admin')
    assert.equal(uid, 'admin')
    assert.equal(warmCalled, 0)

    // Strict auth preserves 503 REVOCATION_CHECK_UNAVAILABLE instead of rewriting to 401
    await assert.rejects(
      () => guard.authenticateRequest(makeFullCtx({ authorization: 'Bearer some-user-jwt' }), 'strict'),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'REVOCATION_CHECK_UNAVAILABLE'
    )
  })

  test('[v5.1-P2-1..P2-5] Slash doc IDs rejected, dispatch avoids admin role leak, cancel survives rollback throw, Resend webhook releases dedupe & vision SSRF blocked', async () => {
    const db = createMockFirestore()
    const adminClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    const userClient = createMockCorge(db, { userId: 'usr_a', role: 'user' })

    // 1. Slash / traversal taskId & chatId / before cursor rejected with 400
    for (const badId of ['a/b/c', '..', '__reserved__']) {
      await assert.rejects(
        () => userClient.tasks.status(badId),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
      await assert.rejects(
        () => userClient.tasks.signal(badId, 'go'),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
      await assert.rejects(
        () => userClient.tasks.cancel(badId),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
      await assert.rejects(
        () => userClient.cloud.tasks.status(badId),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
      await assert.rejects(
        () => adminClient.chat.messages(badId),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
      await assert.rejects(
        () => adminClient.chat.messages('valid_chat_1', { before: badId }),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
      )
    }

    // 2. Admin-context TaskWorkerEngine.dispatch for a regular userId does NOT leak role='admin'
    let seenRole: string | undefined
    await adminClient.internals.workflows.dispatch(
      'role-isolation-wf',
      async () => {
        seenRole = corge.internals.context.getState()?.role
        return { ok: true }
      },
      {},
      { mode: 'workflow', userId: 'usr_regular', wait: true }
    )
    assert.equal(seenRole, 'user')

    // 3. TasksService.cancel preserves public '' role and transitions to 'cancelled' even when rollback throws
    let replayUser: string | undefined
    let replayRole: string | undefined
    adminClient.internals.workflows.registerRuntime({
      'pub-cancel-wf': {
        mode: 'workflow',
        deadlineSeconds: 60,
        runTask: async (_p, step) => {
          replayUser = corge.internals.context.getState()?.userId
          replayRole = corge.internals.context.getState()?.role
          await step('step-1', async () => 'done', {
            rollback: async () => {
              throw new Error('Rollback explosion')
            }
          })
          return { ok: true }
        }
      }
    })
    db.store.set('_tasks/pub_cancel_1', {
      taskId: 'pub_cancel_1',
      workflowName: 'pub-cancel-wf',
      userId: '',
      status: 'running',
      epoch: 1,
      params: {},
      steps: { 'step-1': 'done' }
    })
    const cancelRes = await adminClient.tasks.cancel('pub_cancel_1')
    assert.equal(cancelRes.status, 'cancelled')
    assert.equal(db.store.get('_tasks/pub_cancel_1')?.status, 'cancelled')
    assert.equal(replayUser, '')
    assert.equal(replayRole, 'anon')

    // 4. Resend webhook includes svix-id eventKey & releases _idempotency if applyEmailWebhookStatus throws
    const rawSecret = Buffer.from('resend_test_secret_key').toString('base64')
    const whSecret = `whsec_${rawSecret}`
    const ts = String(Math.floor(Date.now() / 1000))
    const rawBody = JSON.stringify({
      type: 'email.bounced',
      data: { email_id: 'em_res_1', to: ['bounce@example.com'] }
    })
    const sig = createHmac('sha256', Buffer.from(rawSecret, 'base64'))
      .update(`msg_svix_1.${ts}.${rawBody}`, 'utf8')
      .digest('base64')
    const headers = { 'svix-id': 'msg_svix_1', 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` }
    const parsedWh = parseAndVerifyEmailWebhook('resend', rawBody, headers, whSecret, 300)
    assert.equal(parsedWh.updates[0]?.eventKey, 'resend:msg_svix_1')

    const whClient = createMockCorge(db, { env: { ...corge.env, RESEND_SANDBOX_WEBHOOK_SECRET: whSecret, isDev: true }, userId: 'admin', role: 'admin' })
    const origList = whClient.db.list
    let failOnce = true
    ;(whClient.db as unknown as { list: typeof origList }).list = (async (...args: Parameters<typeof origList>) => {
      if (failOnce) {
        failOnce = false
        throw new Error('Transient Firestore error')
      }
      return origList(...args)
    }) as typeof origList
    await assert.rejects(() => verifyAndProcessEmailWebhook(whClient, 'resend', rawBody, headers), /Transient Firestore error/)
    // Retry must NOT be silently dropped — dedupe key was released on error!
    const retryWh = await verifyAndProcessEmailWebhook(whClient, 'resend', rawBody, headers)
    assert.equal(retryWh.received, true)
    assert.equal(retryWh.processed, 1)

    // 5. AiVisionEngine.describeImage blocks SSRF internal URLs
    await assert.rejects(
      () => userClient.ai.describeImage('http://169.254.169.254/latest/meta-data/'),
      /Unsafe or non-public/
    )

    // 6. ChatContextEngine cross-chat recall fails closed when parent chat lookup throws
    const failingDb = {
      ...db,
      getAll: async () => {
        throw new Error('Firestore getAll unavailable')
      },
      collectionGroup: () => ({
        where: () => ({
          findNearest: () => ({
            get: async () => ({
              docs: [
                {
                  id: 'm1',
                  data: () => ({ chatId: 'deleted_chat_1', role: 'user', content: 'sensitive deleted chat memory' })
                }
              ]
            })
          })
        })
      })
    }
    const ctxClient = createMockCorge(failingDb as unknown as MockFirestore, { userId: 'usr_a', role: 'user' })
    ;(ctxClient.ai as unknown as { embed: () => Promise<number[]> }).embed = async () => Array(768).fill(0.1)
    const ctxEngine = new ChatContextEngine(ctxClient)
    const retrieved = await ctxEngine.retrieveContext({
      userId: 'usr_a',
      prompt: 'remind me about sensitive deleted chat memory'
    })
    assert.deepEqual(retrieved.recalledMemories, [])
  })

  test('[v5.2-P0-1] OIDC signInSocial rotates password, revokes sessions & clears unverified metadata on unverified account takeover', async () => {
    const db = createMockFirestore()
    const client = createMockCorge(db, {
      env: { ...corge.env, isDev: true },
      userId: '',
      role: 'anon'
    })
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pubJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'test-oidc-takeover-kid' }
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-oidc-takeover-kid' })).toString('base64url')
    const nowSec = Math.floor(Date.now() / 1000)
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: 'test-google-client',
        sub: 'google_victim_sub_1',
        email: 'victim@example.com',
        email_verified: true,
        name: 'Real Victim',
        exp: nowSec + 3600
      })
    ).toString('base64url')
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), privateKey).toString('base64url')
    const idToken = `${header}.${payload}.${sig}`

    // Seed attacker-squatted unverified account + stale metadata & recovery email
    db.store.set('user_auth_meta/uid_squatted', {
      email: 'victim@example.com',
      emailVerified: false,
      recoveryEmail: 'attacker-recovery@evil.test',
      recoveryEmailVerified: false,
      linkedProviders: [{ provider: 'apple', providerUserId: 'stale_unverified_sub', linkedAt: new Date() }],
      providerKeys: ['apple:stale_unverified_sub'],
      createdAt: new Date(),
      updatedAt: new Date()
    })

    const updateCalls: Array<{ uid: string; patch: Record<string, unknown> }> = []
    const revokedUids: string[] = []
    let failUpdateOnce = true
    const mockAuth = {
      getUserByEmail: async () => ({
        uid: 'uid_squatted',
        email: 'victim@example.com',
        emailVerified: false,
        disabled: false,
        displayName: 'Squatter'
      }),
      updateUser: async (uid: string, patch: Record<string, unknown>) => {
        if (failUpdateOnce) {
          failUpdateOnce = false
          throw new Error('Identity Platform write failed')
        }
        updateCalls.push({ uid, patch })
        return {
          uid,
          email: 'victim@example.com',
          emailVerified: Boolean(patch.emailVerified),
          disabled: false,
          displayName: 'Squatter'
        }
      },
      revokeRefreshTokens: async (uid: string) => {
        revokedUids.push(uid)
      }
    }

    const session = new AuthSessionEngine(client)
    ;(session as unknown as { getAuth: () => unknown }).getAuth = () => mockAuth
    ;(session as unknown as { mintSessionForUid: (uid: string, p?: Record<string, unknown>) => Promise<unknown> }).mintSessionForUid =
      async (uid, profile) => ({
        user: { id: uid, email: profile?.email ?? null, emailVerified: Boolean(profile?.emailVerified), name: null, deleted: false, createdAt: new Date(), updatedAt: new Date() },
        sessionCookie: 'fresh_session_cookie'
      })
    const oidc = new AuthOidcEngine(client, session)
    oidc.registerTestOidcPublicKey(pubJwk)
    try {
      // 1. Fails closed when auth.updateUser rotation fails (never links without rotating password)
      await assert.rejects(
        () => oidc.signInSocial({ provider: 'google', idToken }),
        /Identity Platform write failed/
      )

      // 2. On success: rotates password to high-entropy CSPRNG value, revokes sessions, strips stale providers & unverified recoveryEmail
      const res = await oidc.signInSocial({ provider: 'google', idToken })
      assert.equal(res.user.id, 'uid_squatted')
      assert.equal(res.user.emailVerified, true)
      assert.equal(updateCalls.length, 1)
      assert.equal(updateCalls[0]?.patch.emailVerified, true)
      assert.equal(typeof updateCalls[0]?.patch.password, 'string')
      assert.ok((updateCalls[0]?.patch.password as string).length >= 32)
      assert.deepEqual(revokedUids, ['uid_squatted'])
      const revDoc = db.store.get('_system/auth_revocations') as { revokedUsers?: Record<string, number> } | undefined
      assert.equal(typeof revDoc?.revokedUsers?.uid_squatted, 'number')
      const meta = db.store.get('user_auth_meta/uid_squatted')
      assert.deepEqual(meta?.providerKeys, ['google:google_victim_sub_1'])
      assert.equal(meta?.recoveryEmail, null)
      assert.equal(meta?.recoveryEmailVerified, false)
    } finally {
      oidc.registerTestOidcPublicKey(null)
    }
  })

  test('[v5.2-P1-1 & P2-1] Workflow Saga compensations run inside owner ALS + workflowStorage & preserve step.map rollbacks on replay', async () => {
    const db = createMockFirestore()
    const adminClient = createMockCorge(db, { env: { ...corge.env, isDev: false }, userId: 'admin', role: 'admin' })
    const userClient = createMockCorge(db, { env: { ...corge.env, isDev: true }, userId: 'usr_owner', role: 'user' })

    // 1. Inline failure runs rollback inside owner ALS + workflowStorage
    const inlineEvents: Array<{ userId: string; role: string; isDev: boolean; hasWf: boolean }> = []
    await assert.rejects(
      () =>
        userClient.internals.workflows.dispatch(
          'inline-saga-als',
          async (_p, step) => {
            await step('s1', async () => 'ok', {
              rollback: async () => {
                inlineEvents.push({
                  userId: corge.userId,
                  role: corge.role,
                  isDev: Boolean(corge.env.isDev),
                  hasWf: Boolean(corge.internals.workflows.getActiveWorkflowStore())
                })
              }
            })
            throw new corge.errors.NonRetryableError('boom', 'FAIL')
          },
          {},
          { mode: 'rest', userId: 'usr_owner', userRole: 'user' }
        ),
      /boom/
    )
    assert.deepEqual(inlineEvents, [{ userId: 'usr_owner', role: 'user', isDev: true, hasWf: true }])

    // 2. Cloud Tasks worker failure executes rollback inside owner ALS + payload.isDev (not fallback admin/prod!)
    const workerEvents: Array<{ userId: string; role: string; isDev: boolean; hasWf: boolean }> = []
    db.store.set('_tasks/wf_worker_als_1', {
      taskId: 'wf_worker_als_1',
      workflowName: 'worker-saga-als',
      userId: 'usr_owner',
      userRole: 'user',
      status: 'running',
      epoch: 0,
      params: {},
      steps: {}
    })
    await adminClient.internals.workflows.execute(
      { taskId: 'wf_worker_als_1', workflowName: 'worker-saga-als', params: {}, isDev: true, expectedEpoch: 0 },
      {
        'worker-saga-als': {
          mode: 'workflow',
          deadlineSeconds: 60,
          runTask: async (_p, step) => {
            await step('s1', async () => 'created', {
              rollback: async () => {
                workerEvents.push({
                  userId: corge.userId,
                  role: corge.role,
                  isDev: Boolean(corge.env.isDev),
                  hasWf: Boolean(corge.internals.workflows.getActiveWorkflowStore())
                })
              }
            })
            throw new corge.errors.NonRetryableError('terminal', 'FAIL')
          }
        }
      }
    )
    assert.deepEqual(workerEvents, [{ userId: 'usr_owner', role: 'user', isDev: true, hasWf: true }])

    // 3. Admin-triggered cancel() replay runs rollback under task owner's identity AND compensates step.map items in reverse order
    const replayEvents: Array<{ val: string; userId: string; role: string; hasWf: boolean }> = []
    adminClient.internals.workflows.registerRuntime({
      'map-replay-wf': {
        mode: 'workflow',
        deadlineSeconds: 60,
        runTask: async (_p, step) => {
          await step.map('items', ['a', 'b'], async (x) => `res_${x}`, {
            rollback: async (val) => {
              replayEvents.push({
                val,
                userId: corge.userId,
                role: corge.role,
                hasWf: Boolean(corge.internals.workflows.getActiveWorkflowStore())
              })
            }
          })
          await step('next-unrun', async () => 'never')
          return { ok: true }
        }
      }
    })
    db.store.set('_tasks/wf_map_cancel_1', {
      taskId: 'wf_map_cancel_1',
      workflowName: 'map-replay-wf',
      userId: 'usr_owner',
      userRole: 'user',
      status: 'running',
      epoch: 1,
      params: {},
      steps: { items: ['res_a', 'res_b'] }
    })
    const cancelRes = await adminClient.tasks.cancel('wf_map_cancel_1')
    assert.equal(cancelRes.status, 'cancelled')
    assert.deepEqual(replayEvents, [
      { val: 'res_b', userId: 'usr_owner', role: 'user', hasWf: true },
      { val: 'res_a', userId: 'usr_owner', role: 'user', hasWf: true }
    ])

    // 4. Active in-process cancel() by admin runs activeExec.step.compensate() inside task owner's ALS + workflowStorage
    const activeEvents: Array<{ userId: string; role: string; hasWf: boolean }> = []
    let releaseStep2!: () => void
    let markStep1Done!: () => void
    const step1DonePromise = new Promise<void>((r) => { markStep1Done = r })
    const step2Gate = new Promise<void>((r) => { releaseStep2 = r })
    db.store.set('_tasks/wf_active_cancel_1', {
      taskId: 'wf_active_cancel_1',
      workflowName: 'active-cancel-wf',
      userId: 'usr_owner',
      userRole: 'user',
      status: 'running',
      epoch: 0,
      params: {},
      steps: {}
    })
    const activeRun = adminClient.internals.workflows.execute(
      { taskId: 'wf_active_cancel_1', workflowName: 'active-cancel-wf', params: {}, isDev: true, expectedEpoch: 0 },
      {
        'active-cancel-wf': {
          mode: 'workflow',
          deadlineSeconds: 60,
          runTask: async (_p, step) => {
            await step('s1', async () => 'created', {
              rollback: async () => {
                activeEvents.push({
                  userId: corge.userId,
                  role: corge.role,
                  hasWf: Boolean(corge.internals.workflows.getActiveWorkflowStore())
                })
              }
            })
            markStep1Done()
            await step2Gate
            return { ok: true }
          }
        }
      }
    )
    await step1DonePromise
    const activeCancelRes = await adminClient.tasks.cancel('wf_active_cancel_1')
    releaseStep2()
    await activeRun.catch(() => {})
    assert.equal(activeCancelRes.status, 'cancelled')
    assert.deepEqual(activeEvents, [{ userId: 'usr_owner', role: 'user', hasWf: true }])
  })

  test('[v5.2-P2-2 & P2-4..P2-6] Ambient admin isolation, HTTPS-only SSRF, corrupt cloud_task payload, blockUser ordering & invalid cursor 400', async () => {
    const db = createMockFirestore()
    const adminClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    adminClient.createApp({
      cloudTasks: corge.define.cloudTasks({
        'user-job': { input: z.object({ ok: z.boolean() }), handler: ({ input }) => input }
      })
    })
    adminClient.internals.cloud.tasks.setTestDispatcher(async (job) => ({ cloudTaskName: `q/${job.taskId}` }))

    try {
      // 1. Admin calling code.search / code.execute / cloud.tasks.schedule for a regular userId MUST NOT leak role='admin'
      const searchRes = await adminClient.code.search({}, { userId: 'usr_regular', callerScopes: ['*'] })
      assert.equal(searchRes.sdkNamespaces.includes('emails'), false)
      assert.equal(searchRes.sdkNamespaces.includes('payments'), false)

      const execRes = await adminClient.code.execute(
        { code: 'export default ctx.role' },
        { userId: 'usr_regular', callerScopes: ['*'] }
      )
      assert.equal(execRes.result, 'user')

      // Admin scheduling an admin-only HTTP target on behalf of usr_regular without explicit role must fail as 'user'
      await assert.rejects(
        () =>
          adminClient.cloud.tasks.schedule(
            { kind: 'http', url: 'https://hooks.example.com/admin-only', delaySeconds: 60 },
            { userId: 'usr_regular', callerScopes: ['*'] }
          ),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
      )
    } finally {
      adminClient.internals.cloud.tasks.clearTestDispatcher()
    }

    // 2. Corrupt cloud_task payload fails task cleanly (INVALID_PAYLOAD) instead of pinning 10-min running lease
    adminClient.internals.cloud.tasks.setTestCallerActiveChecker(async () => true)
    try {
      db.store.set('cloud_task/ct_corrupt_1', {
        id: 'ct_corrupt_1',
        taskId: 'ct_corrupt_1',
        userId: 'usr_regular',
        userRole: 'user',
        kind: 'handler',
        target: 'user-job',
        status: 'scheduled',
        executeAt: new Date(Date.now() - 1_000).toISOString(),
        scheduledFor: new Date(Date.now() - 1_000).toISOString(),
        hopsRemaining: 0,
        chainDepth: 0,
        queue: 'test-scheduled',
        payload: { kind: 'not-a-valid-kind' },
        deleted: false
      })
      const corruptRes = await adminClient.cloud.tasks.executeTask({ taskId: 'ct_corrupt_1', isDev: true })
      assert.equal(corruptRes.status, 'failed')
      assert.equal(corruptRes.errorCode, 'INVALID_PAYLOAD')
      assert.equal(db.store.get('cloud_task/ct_corrupt_1')?.status, 'failed')
    } finally {
      adminClient.internals.cloud.tasks.clearTestDispatcher()
    }

    // 3. isSafePublicUrl enforces HTTPS by default + blocks .nip.io / .sslip.io
    assert.equal(isSafePublicUrl('http://example.com/webhook'), false)
    assert.equal(isSafePublicUrl('http://example.com/webhook', { allowHttp: true }), true)
    assert.equal(isSafePublicUrl('https://127.0.0.1.nip.io/hook'), false)
    assert.equal(isSafePublicUrl('https://10.0.0.1.sslip.io/hook'), false)
    assert.equal(isSafePublicUrl('https://hooks.example.com/events'), true)

    // 4. Invalid DB pagination cursor throws NonRetryableError (VALIDATION_ERROR -> HTTP 400)
    await assert.rejects(
      () => adminClient.db.list('chat', { cursor: '../escape' }),
      (err: unknown) => {
        const httpErr = corge.errors.toHttpError(err)
        return httpErr.status === 400
      }
    )

    // 5. Non-admin blockUser fails closed (403) before touching revocation watermarks
    const blockDb = createMockFirestore()
    blockDb.store.set('_system/auth_revocations', { revokedUsers: { usr_keep: 12345 }, updatedAt: 12345 })
    const regularClient = createMockCorge(blockDb, { userId: 'usr_regular', role: 'user' })
    await assert.rejects(
      () => regularClient.auth.blockUser('usr_keep', false),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
    )
    assert.equal(
      (blockDb.store.get('_system/auth_revocations')?.revokedUsers as Record<string, number>)?.usr_keep,
      12345
    )
  })

  test('[v5.3-P0-1 & P0-2] Auth verifyToken enforces checkRevoked=true, OIDC takeover clears verified recoveryEmail & setRecoveryEmail requires verified email', async () => {
    const db = createMockFirestore()
    const client = createMockCorge(db, { env: { ...corge.env, isDev: true }, userId: 'usr_v', role: 'user' })
    const session = new AuthSessionEngine(client)
    const calls: Array<{ method: string; checkRevoked: unknown }> = []
    session.getAuth = () =>
      ({
        verifySessionCookie: async (_tok: string, checkRevoked?: boolean) => {
          calls.push({ method: 'cookie', checkRevoked })
          return { uid: 'usr_v', auth_time: Math.floor(Date.now() / 1000) - 60, exp: Math.floor(Date.now() / 1000) + 3600 }
        },
        verifyIdToken: async (_tok: string, checkRevoked?: boolean) => {
          calls.push({ method: 'idToken', checkRevoked })
          return { uid: 'usr_v', auth_time: Math.floor(Date.now() / 1000) - 60, exp: Math.floor(Date.now() / 1000) + 3600 }
        }
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>

    tokenCache.clear()
    await session.verifyToken('sess_tok_v53', true, false)
    await session.verifyToken('id_tok_v53', false, false)
    assert.deepEqual(calls, [
      { method: 'cookie', checkRevoked: true },
      { method: 'idToken', checkRevoked: true }
    ])

    // setRecoveryEmail rejects unverified primary email at service layer with 403
    const recovery = new AuthRecoveryEngine(client, session)
    session.getAuth = () =>
      ({
        getUser: async () => ({ uid: 'usr_unver', email: 'unver@example.com', emailVerified: false, disabled: false })
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    await assert.rejects(
      () => recovery.setRecoveryEmail({ recoveryEmail: 'backup@example.com' }, 'usr_unver'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'EMAIL_NOT_VERIFIED'
    )

    // OIDC takeover unconditionally clears pre-verified recoveryEmail too
    const oidc = new AuthOidcEngine(client, session)
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pubJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'v53-oidc-kid' }
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v53-oidc-kid' })).toString('base64url')
    const nowSec = Math.floor(Date.now() / 1000)
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com', aud: 'v53-google-client', sub: 'g_sub_v53',
        email: 'victim53@example.com', email_verified: true, exp: nowSec + 3600
      })
    ).toString('base64url')
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), privateKey).toString('base64url')
    db.store.set('user_auth_meta/uid_sq53', {
      id: 'uid_sq53', userId: 'uid_sq53', email: 'victim53@example.com', emailVerified: false,
      recoveryEmail: 'attacker@evil.test', recoveryEmailVerified: true, linkedProviders: [], providerKeys: [], deleted: false
    })
    session.getAuth = () =>
      ({
        getUserByEmail: async () => ({ uid: 'uid_sq53', email: 'victim53@example.com', emailVerified: false, disabled: false }),
        updateUser: async () => ({ uid: 'uid_sq53', email: 'victim53@example.com', emailVerified: true, disabled: false }),
        revokeRefreshTokens: async () => {},
        createCustomToken: async () => 'ct_v53'
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    session.mintSessionForUid = async () => ({
      user: {
        id: 'uid_sq53', email: 'victim53@example.com', name: '', emailVerified: true,
        role: 'user', deleted: false, createdAt: new Date(), updatedAt: new Date()
      },
      sessionCookie: 'sc_v53'
    })
    const prevOauth = { ...corge.config.auth.oauth }
    corge.define.config({ auth: { oauth: { googleClientIds: ['v53-google-client'] } } })
    corge.internals.auth.registerTestOidcPublicKey(pubJwk)
    try {
      await oidc.signInSocial({ provider: 'google', idToken: `${header}.${payload}.${sig}` })
      const meta = db.store.get('user_auth_meta/uid_sq53')
      assert.equal(meta?.recoveryEmail, null)
      assert.equal(meta?.recoveryEmailVerified, false)
    } finally {
      corge.config.auth.oauth = prevOauth
      corge.internals.auth.registerTestOidcPublicKey(null)
    }
  })

  test('[v5.3-P0-3, P0-4 & P0-5] DbService blocks own-scope global list, isolates ambient admin & ignores soft-deleted M:N junctions', async () => {
    const db = createMockFirestore()
    const now = new Date()
    const userClient = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    userClient.createApp({
      collections: corge.define.collections({
        v53_global_sec: {
          schema: z.object({ secret: z.string() }),
          userRelation: { type: 'global' },
          rbac: { admin: { any: ['*'] }, user: { own: ['read'] } }
        },
        v53_team: {
          schema: z.object({ name: z.string() }),
          userRelation: { type: 'M:N', junction: { collection: 'v53_member', userField: 'userId', targetField: 'teamId' } },
          rbac: { admin: { any: ['*'] }, user: { own: ['read'] } }
        },
        v53_member: {
          schema: z.object({ userId: z.string(), teamId: z.string() }),
          userRelation: { type: '1:N', userField: 'userId' },
          rbac: { admin: { any: ['*'] }, user: { own: ['read'] } }
        }
      })
    })
    db.store.set('v53_global_sec/g1', { id: 'g1', secret: 'top-secret', deleted: false, createdAt: now, updatedAt: now })
    db.store.set('v53_team/t1', { id: 't1', name: 'Alpha', deleted: false, createdAt: now, updatedAt: now })
    db.store.set('v53_member/m1', { id: 'm1', userId: 'usr_a', teamId: 't1', deleted: true, createdAt: now, updatedAt: now })

    // [P0-3] Global collection with own-only RBAC returns [] for list() and listPage()
    assert.deepEqual(await userClient.db.list('v53_global_sec' as 'chat'), [])
    assert.deepEqual((await userClient.db.listPage('v53_global_sec' as 'chat')).items, [])

    // [P0-5] Soft-deleted M:N junction doc grants ZERO read/list access
    assert.equal(await userClient.db.read('v53_team' as 'chat', 't1'), undefined)
    assert.deepEqual(await userClient.db.list('v53_team' as 'chat'), [])

    // [P0-4] Admin calling db.read / files.canAccess for foreign regular user never escalates ambient admin role
    const adminClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    assert.equal(await adminClient.db.read('v53_team' as 'chat', 't1', false, { userId: 'usr_a' }), undefined)
    assert.equal(adminClient.files.canAccess('usr_b_0123456789abcdef01234567', 'usr_a'), false)
  })

  test('[v5.3-P1-1..P1-5] Workflow Saga fresh signal, early sleep/lost-signal fencing, step.map shortCircuit & CloudTasks cancel fence', async () => {
    const db = createMockFirestore()

    const adminClient = createMockCorge(db, { userId: 'admin', role: 'admin' })

    // [P1-2] claimTaskEpochTx rejects early sleeping wakeup & commitTaskYieldTx detects pre-arrived signal
    const futureWake = Date.now() + 60_000
    db.store.set('_tasks/t_sleep', {
      taskId: 't_sleep', workflowName: 'wf', userId: 'usr_a', status: 'sleeping',
      epoch: 1, wakeAtMs: futureWake, params: {}, steps: {}
    })
    const earlyClaim = await claimTaskEpochTx(
      db as unknown as Firestore,
      db.doc('_tasks/t_sleep') as unknown as import('firebase-admin/firestore').DocumentReference,
      { taskId: 't_sleep', workflowName: 'wf', params: {}, isDev: true, expectedEpoch: 1 },
      0,
      adminClient.internals.auth.resolveUserRole
    )
    assert.equal(earlyClaim.aborted, true)

    db.store.set('_tasks/t_sig_race', {
      taskId: 't_sig_race', workflowName: 'wf', userId: 'usr_a', status: 'running',
      epoch: 2, activeRunId: 'run_2', signals: { approved: { ok: true } }, params: {}, steps: {}
    })
    const yieldRes = await commitTaskYieldTx(
      db as unknown as Firestore,
      db.doc('_tasks/t_sig_race') as unknown as import('firebase-admin/firestore').DocumentReference,
      { taskId: 't_sig_race' },
      't_sig_race',
      2,
      new TaskYieldSignal('waiting_signal', { signalName: 'approved', timeoutMs: 60_000 }),
      3,
      {},
      {},
      'waiting_signal',
      Timestamp.fromMillis(Date.now() + 60_000)
    )
    assert.equal(yieldRes.alreadySignaled, true)

    // [P1-1 & P1-3] step.map shortCircuit skips rollback on replay & cancel passes fresh non-aborted signal to compensations
    const rolledBack: string[] = []
    let rollbackSignalAborted: boolean | undefined
    adminClient.internals.workflows.registerRuntime({
      'v53-map-sc-wf': {
        mode: 'workflow',
        deadlineSeconds: 60,
        runTask: async (_p, step) => {
          await step.map('batch', ['item0', 'item1'], async (item) => `live_${item}`, {
            shortCircuit: (item) => (item === 'item0' ? 'cached_0' : undefined),
            rollback: async (val) => {
              rolledBack.push(val)
              rollbackSignalAborted = corge.internals.workflows.getActiveWorkflowStore()?.workflow.signal.aborted
            }
          })
          return { ok: true }
        }
      }
    })
    db.store.set('_tasks/t_map_sc', {
      taskId: 't_map_sc', workflowName: 'v53-map-sc-wf', userId: 'usr_a', userRole: 'user', status: 'running',
      epoch: 1, params: {}, steps: { batch: ['cached_0', 'live_item1'], '__map_sc:batch': [0] }
    })
    const scCancel = await adminClient.tasks.cancel('t_map_sc')
    assert.equal(scCancel.status, 'cancelled')
    assert.deepEqual(rolledBack, ['live_item1'])
    assert.equal(rollbackSignalAborted, false)

    // [P1-5] CloudTasks cancel fence: cancelled task during execution is NOT resurrected to completed
    adminClient.internals.cloud.tasks.setTestCallerActiveChecker(async () => true)
    const taskApp = adminClient.createApp({
      cloudTasks: corge.define.cloudTasks({
        'v53-cancel-fence': {
          input: z.object({}).optional(),
          handler: async () => {
            const cur = db.store.get('cloud_task/ct_fence_1')!
            db.store.set('cloud_task/ct_fence_1', { ...cur, status: 'cancelled', leaseId: '' })
            return { ok: true }
          }
        }
      })
    })
    assert.ok(taskApp)
    try {
      db.store.set('cloud_task/ct_fence_1', {
        id: 'ct_fence_1', taskId: 'ct_fence_1', userId: 'usr_a', userRole: 'user',
        kind: 'handler', target: 'v53-cancel-fence', status: 'scheduled',
        executeAt: new Date(Date.now() - 1_000).toISOString(),
        scheduledFor: new Date(Date.now() - 1_000).toISOString(),
        hopsRemaining: 0, chainDepth: 0, queue: 'q',
        payload: { kind: 'handler', handler: 'v53-cancel-fence' }, deleted: false
      })
      await adminClient.cloud.tasks.executeTask({ taskId: 'ct_fence_1', isDev: true })
      assert.equal(db.store.get('cloud_task/ct_fence_1')?.status, 'cancelled')
    } finally {
      adminClient.internals.cloud.tasks.clearTestDispatcher()
    }
  })

  test('[v5.3-P1-6..P1-12] Router devApp CORS + HTTP scopes, QuickJS tamper/5xx clamp, files.get headers & public agent auth preservation', async () => {
    const db = createMockFirestore()
    const client = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const { devApp } = client.createApp({
      routes: {
        'v53.scoped': {
          method: 'GET', path: '/v53/scoped', auth: 'user', scopes: ['billing:read'],
          handler: () => ({ ok: true })
        }
      },
      resolveCallerScopes: () => ['profile:read']
    })

    // [P1-6] devApp honors localhost CORS because c.env middleware runs before cors()
    const corsRes = await devApp.fetch(
      new Request('http://localhost/api/health', { method: 'OPTIONS', headers: { Origin: 'http://localhost:3000' } })
    )
    assert.equal(corsRes.headers.get('access-control-allow-origin'), 'http://localhost:3000')

    // [P1-8] RouteConfig.scopes enforced on direct HTTP requests (fail closed 403)
    const tokenKey = 'tok_v53_scoped'
    const prevDpopMode = corge.config.auth.dpop.mode
    corge.config.auth.dpop.mode = 'optional'
    try {
      client.internals.auth.setTokenCache(tokenKey, 'usr_a', 'user', Date.now() + 60_000, true, true)
      const scopeRes = await devApp.fetch(
        new Request('http://localhost/api/v53/scoped', { headers: { Authorization: `Bearer ${tokenKey}` } })
      )
      assert.equal(scopeRes.status, 403)
    } finally {
      corge.config.auth.dpop.mode = prevDpopMode
    }

    // [P1-9 & P2-3] QuickJS survives Array.prototype.map/join tampering, cleanly handles Promise.prototype.then tamper & clamps forged 503 -> 400
    const tamperRes = await client.code.execute(
      {
        code: `
          Array.prototype.map = () => { throw new Error('tampered') }
          Array.prototype.join = () => Symbol('bad')
          console.log('still-safe')
          return { ok: true }
        `
      },
      { userId: 'usr_a', role: 'user', callerScopes: [] }
    )
    assert.deepEqual(tamperRes.result, { ok: true })
    assert.deepEqual(tamperRes.logs, ['still-safe'])

    const frozenPromiseRes = await client.code.execute(
      { code: `Promise.prototype.then = () => { throw new Error('tampered') }; return 1` },
      { userId: 'usr_a', role: 'user', callerScopes: [] }
    )
    assert.equal(frozenPromiseRes.result, 1)

    await assert.rejects(
      () =>
        client.code.execute(
          { code: `'use strict'; Promise.prototype.then = () => { throw new Error('tampered') }; return 1` },
          { userId: 'usr_a', role: 'user', callerScopes: [] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'CODE_EXECUTION_ERROR'
    )

    await assert.rejects(
      () =>
        client.code.execute(
          { code: `const e = new Error('forged'); e.status = 503; e.code = 'FAKE_OUTAGE'; throw e` },
          { userId: 'usr_a', role: 'user', callerScopes: [] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'CODE_EXECUTION_ERROR'
    )

    // [P1-7] Code Mode denies non-admin auth.users.block (403) & preserves params.userId for admin routes while stripping userId for non-admin
    await assert.rejects(
      () =>
        client.code.execute(
          { code: `return await corge.routes['auth.users.block']({ userId: 'usr_victim', blocked: true })` },
          { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
        ),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
    )
    const adminCodeClient = createMockCorge(db, { userId: 'admin', role: 'admin' })
    adminCodeClient.createApp({
      routes: {
        'v53.adminTarget': {
          method: 'POST', path: '/v53/admin-target/:userId', auth: 'admin', codeMode: true,
          params: z.object({ userId: z.string() }),
          handler: ({ params }) => ({ targetUserId: params.userId })
        }
      }
    })
    const adminTargetRes = await adminCodeClient.code.execute(
      { code: `return await corge.routes['v53.adminTarget']({ userId: 'usr_target_1' })` },
      { userId: 'admin', role: 'admin', callerScopes: ['*'] }
    )
    assert.deepEqual(adminTargetRes.result, { targetUserId: 'usr_target_1' })

    // [P1-10] completeAccountRecovery rotates password even when newPassword is omitted
    const recSess = new AuthSessionEngine(client)
    let rotatedPwd: string | undefined
    recSess.getAuth = () =>
      ({
        getUserByEmail: async () => ({ uid: 'u_rot', email: 'rot@co.com' }),
        updateUser: async (_u: string, patch: { password?: string }) => { rotatedPwd = patch.password },
        revokeRefreshTokens: async () => {},
        createCustomToken: async () => 'ct_rot',
        verifyIdToken: async () => ({ uid: 'u_rot', auth_time: Math.floor(Date.now() / 1000) + 2, exp: Math.floor(Date.now() / 1000) + 3600 }),
        createSessionCookie: async () => 'sc_rot'
      }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    const rotNow = new Date()
    db.store.set('user_auth_meta/u_rot', {
      id: 'u_rot', userId: 'u_rot', email: 'rot@co.com', emailVerified: true,
      recoveryEmail: 'r@co.com', recoveryEmailVerified: true, deleted: false, createdAt: rotNow, updatedAt: rotNow
    })
    db.store.set('auth_tokens/u_rot_account_recovery', {
      id: 'u_rot_account_recovery', userId: 'u_rot', purpose: 'account_recovery', targetEmail: 'r@co.com',
      tokenHash: createHash('sha256').update('112233').digest('hex'), attempts: 0, consumedAt: null,
      deleted: false, expiresAt: new Date(Date.now() + 600_000), createdAt: rotNow, updatedAt: rotNow
    })
    const origRotFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ idToken: 'id_rot' }), { status: 200 })) as typeof fetch
    const prevWebKey = client.env.WEB_API_KEY
    client.env.WEB_API_KEY = 'web_k_rot'
    try {
      await new AuthRecoveryEngine(client, recSess).completeAccountRecovery({
        primaryEmail: 'rot@co.com', recoveryEmail: 'r@co.com', codeOrToken: '112233', newPrimaryEmail: 'new@co.com'
      })
      assert.ok(typeof rotatedPwd === 'string' && rotatedPwd.length >= 32, 'Recovery must rotate password even without newPassword')
    } finally {
      globalThis.fetch = origRotFetch
      client.env.WEB_API_KEY = prevWebKey
    }

    // [P1-11] Jina reader rejects non-public/metadata/private URLs & path traversal SSRF
    assert.equal(isSafePublicUrl('https://169.254.169.254/latest/meta-data'), false)
    assert.equal(isSafePublicUrl('https://127.0.0.1/admin'), false)
    await assert.rejects(
      () => client.ai.describeImage('https://169.254.169.254/latest/meta-data'),
      /Unsafe or non-public URL/
    )
    const jinaCalls: string[] = []
    let webSearchToolResultText = ''
    const origJinaFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      jinaCalls.push(String(input))
      return new Response('should-not-fetch', { status: 200 })
    }) as typeof fetch
    const wsClient = createMockCorge(db, { userId: 'usr_ws_ssrf', role: 'user' })
    const wsBaseInternals = wsClient.internals
    let streamStep = 0
    const fakeWsModel = {
      specificationVersion: 'v3' as const,
      provider: 'test',
      modelId: 'test-ws',
      supportedUrls: {},
      doGenerate: async () => { throw new Error('unused') },
      doStream: async (opts: { prompt?: unknown[] }) => {
        streamStep += 1
        if (streamStep === 1) {
          return {
            stream: new ReadableStream({
              start(ctrl) {
                ctrl.enqueue({
                  type: 'tool-call',
                  toolCallId: 'tc_ssrf_1',
                  toolName: 'web_search',
                  input: JSON.stringify({ url: 'https://93.184.216.34/%2e%2e/secret' })
                })
                ctrl.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }
                })
                ctrl.close()
              }
            })
          }
        }
        webSearchToolResultText = JSON.stringify(opts.prompt ?? [])
        return {
          stream: new ReadableStream({
            start(ctrl) {
              ctrl.enqueue({ type: 'text-start', id: 't1' })
              ctrl.enqueue({ type: 'text-delta', id: 't1', delta: 'blocked' })
              ctrl.enqueue({ type: 'text-end', id: 't1' })
              ctrl.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } }
              })
              ctrl.close()
            }
          })
        }
      }
    }
    Object.defineProperty(wsClient, 'internals', {
      get: () => ({
        ...wsBaseInternals,
        context: { ...wsBaseInternals.context, aiLanguageModel: () => fakeWsModel },
        payments: { ...wsBaseInternals.payments, enforceAiQuota: async () => {}, trackAiUsage: async () => {} }
      })
    })
    try {
      const wsStream = await wsClient.chat.stream(
        { systemPrompt: 'test', tools: ['web_search'] },
        [{ role: 'user', content: 'fetch traversal url' }],
        'usr_ws_ssrf',
        { corge: wsClient }
      )
      await wsStream.text
      assert.equal(jinaCalls.length, 0, 'web_search MUST NOT call Jina Reader on %2e%2e path-traversal URL')
      assert.ok(
        webSearchToolResultText.includes('Refused to fetch unsafe or non-public URL.'),
        `Expected refusal tool result, got: ${webSearchToolResultText}`
      )
    } finally {
      globalThis.fetch = origJinaFetch
    }

    // [P1-12] enforceAgentAccess preserves authenticated user on public agent
    const streamEngine = new ChatStreamEngine(client, new Map())
    let authCalled = false
    const fakeClient = createMockCorge(db, { userId: 'usr_a', role: 'user' })
    const fakeCtx = {
      get: (k: string) => (k === 'userId' ? 'usr_a' : k === 'userRole' ? 'user' : undefined),
      set: () => { authCalled = true }
    } as unknown as Context<AppEnv>
    await streamEngine.enforceAgentAccess(fakeCtx, { systemPrompt: 'hi', auth: 'public' }, 'chat.stream')
    assert.equal(authCalled, false)
    assert.ok(fakeClient)
  })

  test('[v5.3-P1-13..P1-17] Timestamp rollback, TimeoutError breaker, Payments upgrade/carry/stale-sub & Emails cc/bcc suppression + fileRef check', async () => {
    const db = createMockFirestore()
    const now = new Date()
    const client = createMockCorge(db, { userId: 'usr_p', role: 'user' })

    // [P1-14] normalizeDate handles serialized Firestore Timestamp plain objects
    const fromPlain = normalizeDate({ _seconds: 1_700_000_000, _nanoseconds: 500_000_000 })
    assert.equal(fromPlain.getTime(), 1_700_000_000_500)

    // [P1-15] AbortSignal.timeout() TimeoutError trips upstream provider error classifier
    assert.equal(isUpstreamProviderError(new DOMException('timed out', 'TimeoutError')), true)

    // [P1-16] Cross-interval upgrade (pro_yearly $240/yr = $20/mo -> ent_monthly $99/mo) rejected with next_cycle for non-admin
    client.createApp({
      plans: corge.define.plans({
        pro_yearly: { name: 'Pro Year', interval: 'year', amount: 24_000, currency: 'usd', quota: { aiTokens: 1000 } },
        ent_monthly: {
          name: 'Ent Month', interval: 'month', amount: 9_900, currency: 'usd',
          quota: { aiTokens: 1000, overage: { enabled: true, maxOverageTokens: 500 } }
        }
      })
    })
    db.store.set('payment_customer/usr_p', {
      id: 'usr_p', userId: 'usr_p', planId: 'pro_yearly', subscriptionId: 'sub_live_1',
      subscriptionStatus: 'active', activeProvider: 'stripe', bonusAiTokens: 0, credits: 0, deleted: false, createdAt: now, updatedAt: now
    })
    await assert.rejects(
      () => client.payments.changeSubscriptionTier({ plan: 'ent_monthly', proration: 'next_cycle' }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
    )

    // [P1-16] checkQuota accounts for overageCarryTokens against maxOverageTokens
    const periodKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
    db.store.set('payment_customer/usr_carry', {
      id: 'usr_carry', userId: 'usr_carry', planId: 'ent_monthly', subscriptionId: 'sub_c1',
      subscriptionStatus: 'active', activeProvider: 'paddle', bonusAiTokens: 0, credits: 0, deleted: false, createdAt: now, updatedAt: now
    })
    db.store.set(`payment_usage/usr_carry_${periodKey}`, {
      id: `usr_carry_${periodKey}`, userId: 'usr_carry', periodKey, planId: 'ent_monthly',
      aiTokensUsed: 1000, overageTokensReported: 0, overageCarryTokens: 500, metricsUsed: {},
      lastUpdatedAt: now.toISOString(), deleted: false, createdAt: now, updatedAt: now
    })
    const quota = await client.payments.checkQuota('ai_tokens', 1, 'usr_carry', false)
    assert.equal(quota.allowed, false)

    // [P1-16] Stale subscription.cancelled webhook for old subscriptionId does NOT cancel newer active subscription
    const staleRes = await applyPaymentWebhookStateUpdate(client, 'stripe', {
      eventId: 'evt_stale_cancel_1', rawEventType: 'customer.subscription.deleted',
      txType: 'subscription.cancelled', userId: 'usr_p', subscriptionId: 'sub_old_999', subscriptionStatus: 'cancelled'
    })
    assert.equal(staleRes.handled, true)
    assert.equal(db.store.get('payment_customer/usr_p')?.subscriptionStatus, 'active')
    assert.equal(db.store.get('payment_customer/usr_p')?.subscriptionId, 'sub_live_1')

    // [P1-13] #findTenantScanByShaSum isolates scans by userId (Tenant B shaSum hit must never leak to Tenant A)
    const sharedSha = 'b'.repeat(24)
    const refA = `usr_p_${sharedSha}`
    const refB = `usr_other_${sharedSha}`
    db.store.set(`file/${refB}`, {
      id: refB, userId: 'usr_other', shaSum: sharedSha, fileName: 'secret.pdf', contentType: 'application/pdf',
      size: 100, scan: { type: 'other', confidence: 1, fields: {}, markdown: 'TENANT_B_SECRET' }, scanError: null,
      deleted: false, createdAt: now, updatedAt: now
    })
    db.store.set(`file/${refA}`, {
      id: refA, userId: 'usr_p', shaSum: sharedSha, fileName: 'mine.pdf', contentType: 'application/pdf',
      size: 100, scan: null, scanError: null, deleted: false, createdAt: now, updatedAt: now
    })
    const origDl = client.files.download
    ;(client.files as { download: typeof origDl }).download = async () => { throw new Error('NO_CACHE_HIT_REACHED_OCR') }
    await assert.rejects(
      () => client.attachments.scan({ ref: refA }),
      /NO_CACHE_HIT_REACHED_OCR/,
      'Tenant A scan must not reuse Tenant B cached scan for identical shaSum'
    )
    ;(client.files as { download: typeof origDl }).download = origDl

    // [P1-17] Emails check suppression across cc/bcc AND validate fileRef attachments for executable magic bytes
    const prevEnforceSup = corge.config.emails.enforceSuppressionList
    corge.define.config({ emails: { enforceSuppressionList: true } })
    try {
      const supEmail = 'suppressed-cc@example.com'
      const supId = createHash('sha256').update(supEmail).digest('hex')
      db.store.set(`email_suppression/${supId}`, {
        id: supId, email: supEmail, reason: 'hard_bounce', provider: 'resend',
        suppressedAt: now.toISOString(), deleted: false, createdAt: now, updatedAt: now
      })
      const supRes = await client.emails.send({ to: 'ok@example.com', cc: [supEmail], subject: 'hi', text: 'hi' })
      assert.equal(supRes.status, 'suppressed')

      const exeRef = `usr_p_${'e'.repeat(24)}`
      const origGet = client.files.get
      ;(client.files as { get: typeof origGet }).get = async () => ({
        name: 'invoice.pdf', type: 'application/pdf', bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03])
      })
      try {
        await assert.rejects(
          () => client.emails.send({ to: 'ok@example.com', subject: 'hi', text: 'hi', attachments: [{ filename: 'invoice.pdf', fileRef: exeRef }] }),
          (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'INVALID_ATTACHMENT'
        )
      } finally {
        ;(client.files as { get: typeof origGet }).get = origGet
      }
    } finally {
      corge.define.config({ emails: { enforceSuppressionList: prevEnforceSup } })
    }

    // Postmark missing timestamp fails closed
    const basicHeader = `Basic ${Buffer.from('postmark:pm_sec', 'utf8').toString('base64')}`
    assert.throws(
      () => parseAndVerifyEmailWebhook('postmark', JSON.stringify([{ RecordType: 'Bounce', Email: 'a@b.com' }]), { authorization: basicHeader }, 'pm_sec', 300),
      /timestamp/i
    )
  })

  test('[v5.4-P0-1..P0-3] Prod sub_dev_* upgrade blocked, Code Mode IIFE breakout thwarted & exact-owner GCS erasure', async () => {
    const db = createMockFirestore()
    const now = new Date()

    // [P0-1] Production free-tier sub_dev_* cannot escalate to enterprise via changeSubscriptionTier
    const prodClient = createMockCorge(db, {
      userId: 'usr_free',
      role: 'user',
      env: { ...corge.env, isDev: false, STRIPE_SECRET_KEY: 'sk_live_test_123' }
    })
    prodClient.createApp({
      plans: corge.define.plans({
        free: { name: 'Free', interval: 'free', amount: 0, quota: { aiTokens: 1_000 } },
        enterprise: { name: 'Enterprise', interval: 'month', amount: 99_900, currency: 'usd', quota: { aiTokens: 10_000_000 } }
      })
    })
    db.store.set('payment_customer/usr_free', {
      id: 'usr_free', userId: 'usr_free', stripeCustomerId: 'cus_live_free', activeProvider: 'stripe',
      planId: 'free', subscriptionStatus: 'none', cancelAtPeriodEnd: false,
      bonusAiTokens: 0, credits: 0, bonusMetrics: {}, deleted: false, createdAt: now, updatedAt: now
    })
    const freeSub = await prodClient.payments.subscribe({ plan: 'free' }, { provider: 'stripe' })
    assert.match(freeSub.subscriptionId, /^sub_dev_free_/)
    await assert.rejects(
      () => prodClient.payments.changeSubscriptionTier({ plan: 'enterprise', proration: 'prorated_immediately' }, { provider: 'stripe' }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'NO_ACTIVE_SUBSCRIPTION'
    )

    // [P0-2] Code Mode IIFE breakout payload (`})()`) fails safely with zero host escape and does not wedge runtime
    const codeClient = createMockCorge(db, { userId: 'usr_code', role: 'user' })
    const breakoutPayload = '})()/*x*/;const g=(0,eval)("this");(async()=>({escaped:typeof g.__corgeRpc}))();(async()=>{'
    await assert.rejects(() =>
      codeClient.code.execute({ code: breakoutPayload }, { userId: 'usr_code', role: 'user', callerScopes: ['*'] })
    )
    const followUp = await codeClient.code.execute(
      { code: 'return 2 + 2' },
      { userId: 'usr_code', role: 'user', callerScopes: ['*'] }
    )
    assert.equal(followUp.result, 4)

    // [P0-3] cascadeEraseUserCollections deletes ONLY exact u_1_<24hex> & _trash/u_1_<24hex>_<ts>, preserving u_1_2_*
    const hexA = 'a'.repeat(24)
    const hexB = 'b'.repeat(24)
    const deletedBlobs: string[] = []
    const allBlobs = [
      `u_1_${hexA}`,
      `u_1_2_${hexB}`,
      `_trash/u_1_${hexA}_1700000000`,
      `_trash/u_1_2_${hexB}_1700000000`
    ]
    const makeBucketFile = (name: string) => ({
      name,
      delete: async () => {
        deletedBlobs.push(name)
      }
    })
    const fakeBucket = {
      deleteFiles: async () => {
        throw new Error('bucket.deleteFiles prefix wipe must not be used during user erasure')
      },
      getFiles: async (opts: { prefix?: string }) => [
        allBlobs.filter((n) => n.startsWith(opts.prefix ?? '')).map(makeBucketFile),
        undefined
      ] as [Array<{ name: string; delete: (opts?: { ignoreNotFound?: boolean }) => Promise<unknown> }>, unknown]
    }
    const fakeStep = Object.assign(
      async <T>(_id: string, fn: () => Promise<T>) => fn(),
      { map: async () => [], invoke: async () => undefined, spawn: async () => ({ taskId: '' }), sleep: async () => {}, waitForSignal: async () => undefined, continueAsNew: () => undefined as never, progress: async () => {}, onCommit: () => {}, flush: async () => {}, compensate: async () => {} }
    )
    await cascadeEraseUserCollections(
      {
        firestore: () => db as unknown as Firestore,
        bucket: () => fakeBucket,
        hardDelete: async () => ({})
      },
      'u_1',
      fakeStep as unknown as Parameters<typeof cascadeEraseUserCollections>[2]
    )
    assert.deepEqual(deletedBlobs.sort(), [`_trash/u_1_${hexA}_1700000000`, `u_1_${hexA}`])
    assert.ok(now instanceof Date)
  })

  test('[v5.4-P1-1..P1-6] Queue retry lease release, scoped MCP tools, QuickJS tamper/Promise throw, pg sslmode strip, RFC 5987 & anon deny', async () => {
    const db = createMockFirestore()
    const now = new Date()

    // [P1-1] releaseTaskLeaseTx clears activeRunId & resets lastHeartbeatAt so immediate Cloud Tasks retry re-claims cleanly
    const taskRef = db.collection('_tasks').doc('task_retry_1')
    await taskRef.set({
      taskId: 'task_retry_1', workflowName: '_corge_payment_meter_retry', status: 'running',
      epoch: 2, activeRunId: 'run_1', lastHeartbeatAt: Date.now(), steps: {}, userId: 'usr_1', createdAt: now, updatedAt: now
    })
    await releaseTaskLeaseTx(db as unknown as Firestore, taskRef as never, 2, Timestamp.fromMillis(Date.now() + 60_000))
    const claim = await claimTaskEpochTx(
      db as unknown as Firestore,
      taskRef as never,
      { taskId: 'task_retry_1', workflowName: '_corge_payment_meter_retry', params: {}, isDev: true, expectedEpoch: 1 },
      1,
      (_uid, role) => role ?? 'admin'
    )
    assert.equal(claim.aborted, false)
    assert.equal(claim.claimedEpoch, 3)

    // [P1-2] & [P1-6] Scoped MCP route succeeds for authorized non-admin, 403 for unauthorized, and blocks auth:'strict'
    const mcpClient = createMockCorge(db, { userId: '', role: 'anon' })
    const { devApp } = mcpClient.createApp({
      routes: {
        scoped_op: corge.define.route({
          method: 'POST', path: '/scoped-op', auth: 'user', mcp: true, tool: true, scopes: ['billing:read'],
          input: z.object({ val: z.string() }),
          handler: async ({ input }) => ({ echo: input.val })
        }),
        strict_op: corge.define.route({
          method: 'POST', path: '/strict-op', auth: 'strict', mcp: true, tool: true,
          handler: async () => ({ secret: true })
        })
      },
      resolveCallerScopes: ({ c }) => (c?.req.header('x-scopes') ? c.req.header('x-scopes')!.split(',') : [])
    })
    const prevDpopV54 = corge.config.auth.dpop.mode
    corge.config.auth.dpop.mode = 'optional'
    try {
      mcpClient.internals.auth.setTokenCache('tok_scoped_u', 'usr_s1', 'user', Date.now() + 60_000, true, true)
      const mcpCall = (token: string, scopes: string, toolName: string, args: Record<string, unknown> = {}) =>
        devApp.request('/api/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(scopes ? { 'x-scopes': scopes } : {})
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } })
        })
      const okMcp = await mcpCall('tok_scoped_u', 'billing:read', 'scoped_op', { val: 'ok' })
      assert.equal(okMcp.status, 200)
      assert.match(await okMcp.text(), /\\"echo\\":\\"ok\\"/)

      const deniedMcp = await mcpCall('tok_scoped_u', 'other:read', 'scoped_op', { val: 'no' })
      const deniedText = await deniedMcp.text()
      assert.match(deniedText, /403|FORBIDDEN|isError|denied|not found|-32602/i)

      const strictMcp = await mcpCall('tok_scoped_u', '*', 'strict_op', {})
      const strictText = await strictMcp.text()
      assert.match(strictText, /strict|403|FORBIDDEN|isError|not found|-32602/i)
    } finally {
      corge.config.auth.dpop.mode = prevDpopV54
    }

    // [P1-3] QuickJS Object.prototype.__corgeErr pollution across a real RPC + throw Promise.resolve(1) without QuickJSUseAfterFree
    const qClient = createMockCorge(db, { userId: 'usr_q', role: 'user' })
    qClient.createApp({
      routes: corge.define.routes({
        echo_q_p13: corge.define.route({
          method: 'POST', path: '/echo-q-p13', auth: 'user', codeMode: true,
          handler: async () => ({ ok: true })
        })
      })
    })
    const protoPollute = await qClient.code.execute(
      { code: 'Object.prototype.__corgeErr = true; Object.prototype.status = 503; Object.prototype.code = "FORGED"; return await corge.routes.echo_q_p13({})' },
      { userId: 'usr_q', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(protoPollute.result, { ok: true })
    await assert.rejects(
      () => qClient.code.execute({ code: 'throw Promise.resolve(1)' }, { userId: 'usr_q', role: 'user', callerScopes: ['*'] }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 400
    )

    // [P1-4] Real pg ConnectionParameters preserves ca, rejectUnauthorized:true & checkServerIdentity even when URL had sslmode=no-verify
    const req = createRequire(import.meta.url)
    const ConnectionParameters = req('pg/lib/connection-parameters') as new (cfg: Record<string, unknown>) => {
      ssl?: { rejectUnauthorized?: boolean; ca?: string; checkServerIdentity?: unknown }
    }
    const poolCfg = resolveCloudDbPoolConfig(
      {
        enabled: true,
        instanceConnectionName: 'my-proj:us-central1:db',
        env: { connectionString: 'BILLING_DATABASE_URL', sslCa: 'PG_CA' },
        ssl: { mode: 'require', rejectUnauthorized: true }
      },
      false,
      {
        BILLING_DATABASE_URL: 'postgres://u:p@10.0.0.5:5432/app?sslmode=no-verify',
        PG_CA: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----'
      }
    )
    const connParams = new ConnectionParameters(poolCfg as unknown as Record<string, unknown>)
    assert.equal(connParams.ssl?.rejectUnauthorized, true)
    assert.ok(String(connParams.ssl?.ca ?? '').includes('BEGIN CERTIFICATE'))
    assert.equal(typeof connParams.ssl?.checkServerIdentity, 'function')

    // [P1-5] GET /api/files/:ref with macOS U+202F screenshot name & UTF-8 filename returns 200 with RFC 5987 Content-Disposition
    const fileRefMac = `usr_s1_${'c'.repeat(24)}`
    db.store.set(`file/${fileRefMac}`, {
      id: fileRefMac, shaSum: 'c'.repeat(24), fileName: 'Screenshot 2026\u202fAM резюме.pdf',
      contentType: 'application/pdf', size: 4, userId: 'usr_s1', scan: null, scanError: null, deleted: false, createdAt: now, updatedAt: now
    })
    const fakePdfBucket = () => ({ file: () => ({ download: async () => [Buffer.from('%PDF-1.4')] }) })
    const attachPdfBucket = (inst: Corge): Corge => {
      ;(inst.db as unknown as Record<string, unknown>).bucket = fakePdfBucket
      const prevWithState = inst.withState.bind(inst)
      Object.defineProperty(inst, 'withState', {
        value: (next: corge.types.CorgeRuntimeState) => attachPdfBucket(prevWithState(next)),
        writable: true, configurable: true
      })
      return inst
    }
    const fileClient = attachPdfBucket(createMockCorge(db, { userId: '', role: 'anon' }))
    const { devApp: fileDevApp } = fileClient.createApp({})
    const prevDpopFile = corge.config.auth.dpop.mode
    corge.config.auth.dpop.mode = 'optional'
    try {
      fileClient.internals.auth.setTokenCache('tok_file_mac', 'usr_s1', 'user', Date.now() + 60_000, true, true)
      const fileRes = await fileDevApp.request(`/api/files/${fileRefMac}`, { headers: { Authorization: 'Bearer tok_file_mac' } })
      assert.equal(fileRes.status, 200)
      assert.equal(fileRes.headers.get('x-content-type-options'), 'nosniff')
      assert.match(fileRes.headers.get('content-security-policy') ?? '', /sandbox/)
      assert.match(fileRes.headers.get('content-disposition') ?? '', /^attachment; filename="[^"]+"; filename\*=UTF-8''/)
    } finally {
      corge.config.auth.dpop.mode = prevDpopFile
    }

    // [P1-6] role:'anon' denied on FilesService and CloudTasksService.schedule
    const anonClient = createMockCorge(db, { userId: 'usr_s1', role: 'anon' })
    assert.equal(anonClient.files.canAccess(fileRefMac, 'usr_s1', 'anon'), false)
    await assert.rejects(
      () => anonClient.cloud.tasks.schedule({ kind: 'handler', handler: 'x', delaySeconds: 5 }, { userId: 'usr_s1', role: 'anon' }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401
    )
  })

  test('[v5.4-P1-7..P1-16] Revocation dual-slot, nested TimeoutError, Saga AggregateError, Billing grants/reset, Email & Attachment guards, AI stream metering & CLI rules', async () => {
    const db = createMockFirestore()
    const now = new Date()
    const client = createMockCorge(db, { userId: 'usr_v54', role: 'user' })

    // [P1-7] revokeUserSessions evicts cached tokens via authTimeMs across both prod/dev slots
    const session = new AuthSessionEngine(client)
    session.getAuth = () => ({ revokeRefreshTokens: async () => {} }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    const oldAuthTime = Date.now() - 10_000
    session.setTokenCache('tok_v54_rev', 'usr_rev_1', 'user', Date.now() + 60_000, true, true, oldAuthTime)
    assert.equal(tokenCache.has('tok_v54_rev'), false)
    assert.ok(tokenCache.has(corge.internals.auth.hashToken('tok_v54_rev')))
    await session.revokeUserSessions('usr_rev_1', false)
    assert.equal(tokenCache.has(corge.internals.auth.hashToken('tok_v54_rev')), false)

    // [P1-8] Nested 2-level cause chain containing TimeoutError trips upstream provider classifier
    const nestedTimeout = new Error('AI wrapper', {
      cause: new TypeError('fetch failed', { cause: new DOMException('aborted', 'TimeoutError') })
    })
    assert.equal(isUpstreamProviderError(nestedTimeout), true)

    // [P1-9] executeCompensateState runs all remaining rollbacks even when multiple throw and rethrows AggregateError
    const ranRollbacks: string[] = []
    await assert.rejects(
      () =>
        executeCompensateState({
          steps: {},
          writes: [],
          failedSteps: new Set<string>(),
          rollbacks: [
            { name: 's1', run: async () => { ranRollbacks.push('s1'); throw new Error('boom1') } },
            { name: 's2', run: async () => { ranRollbacks.push('s2'); throw new Error('boom2') } },
            { name: 's3', run: async () => { ranRollbacks.push('s3') } }
          ],
          compensatedSteps: {}
        } as unknown as Parameters<typeof executeCompensateState>[0]),
      (err: unknown) => err instanceof AggregateError && err.errors.length === 2
    )
    assert.deepEqual(ranRollbacks, ['s3', 's2', 's1'])

    // [P1-10] tasksHandler rejects missing OIDC tokenEmail in production with HttpsError('permission-denied')
    const prevSa = corge.config.serviceAccount
    const prevProj = corge.config.gcpProject
    const prevEmu = process.env.FUNCTIONS_EMULATOR
    corge.config.serviceAccount = 'worker@proj.iam.gserviceaccount.com'
    corge.config.gcpProject = 'testproj'
    delete process.env.FUNCTIONS_EMULATOR
    try {
      const { functions } = client.createApp({})
      const tasksFn = (functions as Record<string, Record<string, { run: (req: unknown) => Promise<void> }>>).testproj?.tasks
      assert.ok(tasksFn?.run)
      await assert.rejects(
        () => tasksFn.run({ data: { taskId: 't1', workflowName: 'w', params: {}, isDev: false } }),
        (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'permission-denied'
      )
    } finally {
      corge.config.serviceAccount = prevSa
      corge.config.gcpProject = prevProj
      if (prevEmu !== undefined) process.env.FUNCTIONS_EMULATOR = prevEmu
    }

    // [P1-11] Cancelled/expired subscription falls back to current UTC month; quantity multiplies grants; one-time Stripe invoice failure -> payment.failed
    const curMonth = new Date().toISOString().slice(0, 7)
    assert.equal(resolveActivePeriodKey({ subscriptionStatus: 'cancelled', currentPeriodStart: '2025-01-01T00:00:00.000Z' }), curMonth)
    assert.equal(
      resolveActivePeriodKey({
        subscriptionStatus: 'active',
        currentPeriodStart: '2025-01-01T00:00:00.000Z',
        currentPeriodEnd: '2025-02-01T00:00:00.000Z'
      }),
      curMonth
    )
    const scaled = scaleProductGrants({ aiTokens: 1_000, credits: 50, metrics: { seats: 2 } }, 3)
    assert.deepEqual(scaled, { aiTokens: 3_000, credits: 150, metrics: { seats: 6 } })

    const ts = Math.floor(Date.now() / 1000)
    const oneTimeInvRaw = JSON.stringify({
      id: 'evt_inv_onetime',
      type: 'invoice.payment_failed',
      data: { object: { id: 'in_1', subscription: null, amount_due: 500, currency: 'usd', metadata: { userId: 'usr_v54' } } }
    })
    const sig = createHmac('sha256', 'whsec_test').update(`${ts}.${oneTimeInvRaw}`, 'utf8').digest('hex')
    const normInv = normalizePaymentWebhook('stripe', oneTimeInvRaw, { 'stripe-signature': `t=${ts},v1=${sig}` }, 'whsec_test', 300)
    assert.equal(normInv.txType, 'payment.failed')

    // [P1-12] Email CRLF header sanitization, single-pass template interpolation (Object.hasOwn), Mailtrap dev fail-closed
    assert.equal(sanitizeHeaderValue('Hello\r\nBcc: evil@attacker.com'), 'Hello Bcc: evil@attacker.com')
    assert.equal(formatEmailFromHeader('no-reply@corge.dev', 'Corge\r\n"Ops"'), '"Corge \\"Ops\\"" <no-reply@corge.dev>')
    const rendered = interpolateEmailTemplate('{{{raw}}} {{constructor.name}}', { raw: '{{secret}}', secret: 'LEAKED' }, true)
    assert.equal(rendered, '{{secret}} ')
    const devMailtrapClient = createMockCorge(db, { userId: 'usr_v54', role: 'admin', env: { ...corge.env, isDev: true } })
    const prevInbox = corge.config.emails.mailtrap.sandboxInboxId
    corge.config.emails.mailtrap.sandboxInboxId = ''
    try {
      assert.throws(() => getMailtrapUrls(devMailtrapClient), /sandboxInboxId/i)
    } finally {
      corge.config.emails.mailtrap.sandboxInboxId = prevInbox
    }

    // [P1-13] validateCachedScan rejects unregistered type when types map is non-empty; allowRawDefect4xx=false ignores raw 400
    const strictTypes = { passport: { description: 'Passport', schema: z.object({ number: z.string() }) } }
    assert.equal(validateCachedScan({ type: 'invoice', markdown: 'inv', fields: {} }, strictTypes), undefined)
    assert.equal(classifyPermanentScanDefect(Object.assign(new Error('bad request'), { status: 400 }), false), null)
    assert.ok(classifyPermanentScanDefect(Object.assign(new Error('bad request'), { status: 400 }), true)?.reason === 'CORRUPTED_FILE')

    // [P1-14] FilesService.hardDelete deletes src blob, retains _trash during workflow, and reaps _trash on workflow commit
    const hdRef = `usr_v54_${'d'.repeat(24)}`
    db.store.set(`file/${hdRef}`, {
      id: hdRef, shaSum: 'd'.repeat(24), fileName: 'del.txt', contentType: 'text/plain',
      size: 2, userId: 'usr_v54', scan: null, scanError: null, deleted: false, createdAt: now, updatedAt: now
    })
    const deletedPaths: string[] = []
    let sawTrashDeletedMidWorkflow = false
    const fakeHdBucket = () => ({
      file: (name: string) => ({
        exists: async () => [true],
        copy: async () => {},
        delete: async () => { deletedPaths.push(name) }
      })
    })
    const attachHdBucket = (inst: Corge): Corge => {
      ;(inst.db as unknown as Record<string, unknown>).bucket = fakeHdBucket
      const prevWithState = inst.withState.bind(inst)
      Object.defineProperty(inst, 'withState', {
        value: (next: corge.types.CorgeRuntimeState) => attachHdBucket(prevWithState(next)),
        writable: true, configurable: true
      })
      return inst
    }
    const wfClient = attachHdBucket(createMockCorge(db, { userId: 'usr_v54', role: 'user' }))
    const prevUseCloudTasks = corge.config.tasks.useCloudTasks
    corge.config.tasks.useCloudTasks = false
    try {
      await wfClient.internals.workflows.dispatch(
        'hd-oncommit-wf',
        async (_p, step) => {
          await wfClient.withState({ env: wfClient.env, userId: 'usr_v54', role: 'user', step }).files.hardDelete(hdRef)
          sawTrashDeletedMidWorkflow = deletedPaths.some((p) => p.startsWith('_trash/'))
          return { ok: true }
        },
        {},
        { mode: 'workflow', userId: 'usr_v54', userRole: 'user' }
      )
    } finally {
      corge.config.tasks.useCloudTasks = prevUseCloudTasks
    }
    assert.ok(deletedPaths.includes(hdRef), 'hardDelete must delete source blob from GCS')
    assert.equal(sawTrashDeletedMidWorkflow, false, 'workflow mode must retain _trash until commit')
    assert.equal(deletedPaths.some((p) => p.startsWith(`_trash/${hdRef}_`)), true, 'workflow commit must reap _trash/* blob')

    // [P1-15] AiService.languageModel().doStream() meters token usage on finish and on stream cancellation
    const aiClient = createMockCorge(db, {
      userId: 'usr_v54_ai',
      role: 'user',
      env: { ...corge.env, isDev: true, OPENAI_API_KEY: 'sk_test_stream' }
    })
    aiClient.createApp({
      plans: corge.define.plans({
        free: { name: 'Free', interval: 'free', amount: 0, quota: { aiTokens: 100_000 } }
      })
    })
    const prevPayEnabled = corge.config.payments.enabled
    corge.config.payments.enabled = true
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      const sse = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5.4","created_at":1700000000}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"Hello streaming world!"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5.4","status":"completed","incomplete_details":null,"usage":{"input_tokens":15,"output_tokens":10,"total_tokens":25}}}\n\n'
      ].join('')
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch
    try {
      const lm = aiClient.ai.languageModel('default', 'openai')
      const { stream } = await lm.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
      const reader = stream.getReader()
      while (!(await reader.read()).done) {}
      await new Promise((r) => setTimeout(r, 25))
      const usageAfterFinish = db.store.get(`payment_usage/usr_v54_ai_${curMonth}`)
      assert.equal(usageAfterFinish?.aiTokensUsed, 25)
      assert.equal(usageAfterFinish?.aiInputTokens, 15)
      assert.equal(usageAfterFinish?.aiOutputTokens, 10)

      // Cancel mid-stream after text-delta must still meter estimated output tokens
      const { stream: cancelStream } = await lm.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi2' }] }] })
      const cancelReader = cancelStream.getReader()
      for (let i = 0; i < 6; i++) {
        const chunk = await cancelReader.read()
        if (chunk.done) break
        if (chunk.value && typeof chunk.value === 'object' && (chunk.value as { type?: string }).type === 'text-delta') {
          await cancelReader.cancel('client_disconnect')
          break
        }
      }
      await new Promise((r) => setTimeout(r, 25))
      const usageAfterCancel = db.store.get(`payment_usage/usr_v54_ai_${curMonth}`)
      assert.ok(Number(usageAfterCancel?.aiTokensUsed ?? 0) > 25, `Expected cancel to record output tokens, got ${JSON.stringify(usageAfterCancel)}`)
    } finally {
      globalThis.fetch = origFetch
      corge.config.payments.enabled = prevPayEnabled
    }

    // [P1-16] cloud.tasks.schedule honors idempotencyKey as dedupeTaskId
    client.createApp({
      cloudTasks: corge.define.cloudTasks({
        'idem-job': { input: z.object({}).optional(), handler: async () => ({ ok: true }) }
      })
    })
    corge.internals.cloud.tasks.setTestDispatcher(async (job) => ({ cloudTaskName: `q/${job.taskId}` }))
    const sched1 = await client.cloud.tasks.schedule(
      { kind: 'handler', handler: 'idem-job', delaySeconds: 60, idempotencyKey: 'key_abc' },
      { userId: 'usr_v54', role: 'user', callerScopes: ['*'], isDev: true }
    )
    const sched2 = await client.cloud.tasks.schedule(
      { kind: 'handler', handler: 'idem-job', delaySeconds: 60, idempotencyKey: 'key_abc' },
      { userId: 'usr_v54', role: 'user', callerScopes: ['*'], isDev: true }
    )
    assert.equal(sched2.taskId, sched1.taskId)
    assert.equal(sched2.deduplicated, true)

    // [P2-17] mergeFirestoreRules normalizes wildcard names ({id} vs {chatId}) and ignores braces inside comments/strings
    const baseRules = `rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /chat/{chatId} {\n      allow read: if request.auth != null;\n    }\n  }\n}\n`
    const customRules = `rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    // comment with { brace }\n    match /chat/{id} {\n      allow read: if false;\n    }\n  }\n}\n`
    const merged = mergeFirestoreRules(baseRules, customRules)
    assert.equal(merged, customRules)
    assert.ok(now instanceof Date)
  })

  test('[v5.5-P1] Background revocation sync reuses bound Firestore instance & clearAuthCaches cancels interval cleanly', async (t) => {
    let revDocReads = 0
    const db = createMockFirestore()
    const origDoc = db.doc
    db.doc = (path: string) => {
      const ref = origDoc(path)
      if (path !== '_system/auth_revocations') return ref
      return {
        ...ref,
        get: async () => {
          revDocReads += 1
          return ref.get()
        }
      }
    }
    const client = createMockCorge(db, { env: { ...corge.env, isDev: true }, userId: 'usr_bg', role: 'user' })
    const session = new AuthSessionEngine(client)

    t.mock.timers.enable({ apis: ['setInterval'] })
    try {
      await session.syncRevocations(true, true, false)
      assert.equal(revDocReads, 1)

      session.setTokenCache('tok_bg_sync_1', 'usr_bg', 'user', Date.now() + 60_000, true, true)
      t.mock.timers.tick(2_000)
      await new Promise((r) => setImmediate(r))
      assert.equal(revDocReads, 2, 'Background revocation interval must query bound Firestore instance')

      client.internals.auth.clearAuthCaches()
      t.mock.timers.tick(6_000)
      await new Promise((r) => setImmediate(r))
      assert.equal(revDocReads, 2, 'clearAuthCaches must cancel background revocation interval')
    } finally {
      t.mock.timers.reset()
    }
  })
})
