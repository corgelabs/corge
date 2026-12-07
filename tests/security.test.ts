import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import type { Firestore } from 'firebase-admin/firestore'
import type { Context } from 'hono'
import { ZodError, z } from 'zod'
import { AuthOidcEngine } from '../src/auth/oidc'
import { AuthSessionEngine, tokenCache } from '../src/auth/session'
import { FORBIDDEN_TOOL_SCHEMA_KEYS } from '../src/chat/utils'
import { expandRuntimeDependencies, mergeFirestoreRules } from '../src/cli/deployer'
import { resolveCloudDbPoolConfig } from '../src/cloud/db/utils'
import { prepareSandboxSource } from '../src/code/scanner'
import { buildDefaultAllowedOrigins, type AppEnv } from '../src/config'
import { corgeCollections } from '../src/db/collections'
import { isFirestoreAlreadyExistsError, resolveAllowedScope } from '../src/db/utils'
import { Corge, corge, type CloudDbRegistry, type Register } from '../src/index'
import { resolvePurchaseItem } from '../src/payments/utils'
import { applyPaymentWebhookStateUpdate } from '../src/payments/webhooks'
import { CORGE_ROUTE_DEFAULTS } from '../src/router/defaults'
import {
  getClientIp,
  resolveAllowedCorsOrigin,
  RouterGuardEngine,
  splitUnifiedToolInput
} from '../src/router/guard'
import { isUpstreamProviderError } from '../src/utils/breaker'
import { assertAllowedRedirectUrl, assertSafePublicUrl, isSafePublicUrl } from '../src/utils/crypto'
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
  get: () => Promise<MockSnap>
  set: (data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => Promise<void>
  create: (data: Record<string, unknown>) => Promise<void>
  update: (patch: Record<string, unknown>) => Promise<void>
  delete: () => Promise<void>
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
  let autoIdCounter = 0

  const makeSnap = (ref: MockDocRef): MockSnap => ({
    exists: store.has(ref.path),
    id: ref.id,
    ref,
    data: () => (store.has(ref.path) ? cloneDoc(store.get(ref.path)) : undefined)
  })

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
  }

  const makeDocRef = (path: string): MockDocRef => {
    const id = path.slice(path.lastIndexOf('/') + 1)
    const ref: MockDocRef = {
      id,
      path,
      get: async () => makeSnap(ref),
      set: async (data, opts) => {
        writeMerge(path, data, opts)
      },
      create: async (data) => {
        if (store.has(path)) {
          throw Object.assign(new Error(`6 ALREADY_EXISTS: Document already exists: ${path}`), { code: 6 })
        }
        store.set(path, cloneDoc(data))
      },
      update: async (patch) => {
        if (!store.has(path)) {
          throw Object.assign(new Error(`5 NOT_FOUND: No document to update: ${path}`), { code: 5 })
        }
        store.set(path, { ...store.get(path), ...cloneDoc(patch) })
      },
      delete: async () => {
        store.delete(path)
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

  return {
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
        },
        delete: (ref) => {
          store.delete(ref.path)
        }
      })
  }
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

const makeHeaderCtx = (headers: Record<string, string>, url = 'https://api.example.com/api/test'): Context<AppEnv> => {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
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
    tokenCache.clear()
  })

  afterEach(() => {
    corge.internals.auth.registerTestOidcPublicKey(null)
    corge.internals.cloud.tasks.clearTestDispatcher()
    corge.internals.cloud.push.clearTestTransport()
    corge.internals.webhooks.clearTestTransport()
    corge.internals.registry.clearEmailTemplates()
    corge.internals.registry.clearPaymentDefinitions()
    corge.internals.registry.registerCollections({}, true)
    tokenCache.clear()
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

  test('[P0-3] Code Mode dryRun=true overrides guest { dryRun: false } and blocks mutating SDK primitives fail-closed', async () => {
    corge.define.config({ codeMode: { allowDbAccess: true } })
    corge.internals.cloud.tasks.setTestDispatcher(async (job) => ({ cloudTaskName: `q/${job.taskId}` }))

    const db = createMockFirestore()
    const client = createMockCorge(db, { userId: 'admin', role: 'admin' })
    client.createApp({
      routes: {
        dry_check: corge.define.route({
          method: 'POST',
          path: '/dry-check',
          mcp: true,
          input: z.object({ dryRun: z.boolean().optional(), note: z.string().optional() }),
          handler: ({ input }) => ({ receivedDryRun: input.dryRun, note: input.note ?? null })
        })
      }
    })

    // Guest explicitly passing { dryRun: false } STILL receives dryRun: true
    const forcedDry = await client.code.execute<{ receivedDryRun: boolean; note: string }>(
      {
        dryRun: true,
        code: `return await corge.routes.dry_check({ dryRun: false, note: 'attempt-override' })`
      },
      { userId: 'usr_a', role: 'user', callerScopes: ['*'] }
    )
    assert.deepEqual(forcedDry.result, { receivedDryRun: true, note: 'attempt-override' })

    // Mutating SDK primitives fail closed with 403 CODE_DRY_RUN_BLOCKED
    const mutatingSnippets = [
      `return await corge.cloud.tasks.schedule({ kind: 'route', route: 'dry_check', delaySeconds: 30 })`,
      `return await corge.webhooks.emit('orders.created', { id: 1 })`,
      `return await corge.db.create('chat', { userId: 'usr_a', title: 'should-block' })`,
      `return await corge.cloud.push.send({ token: 'tok_1', body: 'hi' })`,
      `return await corge.emails.send({ to: 'a@example.com', subject: 'hi', text: 'hi' })`
    ]
    for (const code of mutatingSnippets) {
      await assert.rejects(
        () => client.code.execute({ dryRun: true, code }, { userId: 'admin', role: 'admin', callerScopes: ['*'] }),
        (err: unknown) =>
          corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'CODE_DRY_RUN_BLOCKED'
      )
    }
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

    // emails.getLog & listLogs enforce RBAC
    await assert.rejects(
      () => userAClient.emails.getLog('em_user_b'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403 && err.code === 'FORBIDDEN'
    )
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
        origSingleflight(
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
    const fakeCtx = makeHeaderCtx({}, 'https://api.my-prod-app.example/api/health')

    assert.equal(resolveAllowedCorsOrigin('https://evil.web.app', fakeCtx), null)
    assert.equal(resolveAllowedCorsOrigin('https://evil.a.run.app', fakeCtx), null)
    assert.equal(resolveAllowedCorsOrigin('https://my-prod-app.a.run.app', fakeCtx), null)
    assert.equal(resolveAllowedCorsOrigin('https://my-prod-app.web.app', fakeCtx), 'https://my-prod-app.web.app')
    assert.equal(
      resolveAllowedCorsOrigin('https://my-prod-app.firebaseapp.com', fakeCtx),
      'https://my-prod-app.firebaseapp.com'
    )
    assert.equal(resolveAllowedCorsOrigin('http://localhost:3000', fakeCtx), 'http://localhost:3000')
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
      'quickjs-emscripten-core': '^0.32.0',
      '@jitl/quickjs-wasmfile-release-asyncify': '^0.32.0'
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
    assert.equal('quickjs-emscripten-core' in pruned, false)
    assert.equal('@jitl/quickjs-wasmfile-release-asyncify' in pruned, false)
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
    assert.equal(kept['quickjs-emscripten-core'], '^0.32.0')
    assert.equal(kept['@jitl/quickjs-wasmfile-release-asyncify'], '^0.32.0')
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

  test('[P2-5] All 52 non-tool built-in routes in CORGE_ROUTE_DEFAULTS have tool: false', () => {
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
    assert.equal(toolDisabled.length, 52)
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
})
