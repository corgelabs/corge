import type { EntryId } from '../../db'
import type { Corge as CorgeClient } from '../../index'
import { assertSafePublicUrl, isSafePublicUrl, resolveScopedEnvMap } from '../../utils'
import { getRegisteredWebhooks, resolveHmacSecret, resolveWebhookTargetUrl, signHmacRequest } from '../../webhooks'
import type {
  CloudTaskCallerActiveChecker,
  CloudTaskRecord,
  CloudTaskStatus,
  CloudTaskTestDispatcher,
  ScheduleCloudTaskInput
} from './schema'

const ACTIVE_STATUSES = new Set<CloudTaskStatus>(['scheduled', 'hopping', 'running'])
const TASK_LEASE_MS = 10 * 60_000

let testDispatcher: CloudTaskTestDispatcher | undefined
let testCallerActiveChecker: CloudTaskCallerActiveChecker | undefined
const testTaskStore = new Map<string, CloudTaskRecord>()

const storeKey = (taskId: string, isDev: boolean) => `${isDev ? 'dev' : 'prod'}:${taskId}`

export const getTestDispatcher = (): CloudTaskTestDispatcher | undefined => testDispatcher
export const getTestCallerActiveChecker = (): CloudTaskCallerActiveChecker | undefined => testCallerActiveChecker
export const setTestCallerActiveChecker = (checker: CloudTaskCallerActiveChecker | undefined): void => {
  testCallerActiveChecker = checker
}
export const setTestDispatcher = (dispatcher: CloudTaskTestDispatcher | undefined): void => {
  testDispatcher = dispatcher
  testTaskStore.clear()
}
export const clearTestDispatcher = (): void => {
  testDispatcher = undefined
  testCallerActiveChecker = undefined
  testTaskStore.clear()
}

export const readTask = async (corge: CorgeClient, taskId: string, isDev: boolean): Promise<CloudTaskRecord | undefined> => {
  if (testDispatcher) return testTaskStore.get(storeKey(taskId, isDev))
  const snap = await corge.db.firestore(isDev).collection('cloud_task').doc(taskId).get()
  return snap.exists ? (snap.data() as CloudTaskRecord) : undefined
}

export const writeTask = async (
  corge: CorgeClient,
  record: CloudTaskRecord,
  isDev: boolean,
  createOnly = false
): Promise<boolean> => {
  const key = storeKey(record.taskId, isDev)
  if (testDispatcher) {
    const existing = testTaskStore.get(key)
    if (existing && existing.userId !== record.userId) return corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    if (createOnly && existing && ACTIVE_STATUSES.has(existing.status)) return false
    testTaskStore.set(key, structuredClone(record))
    return true
  }
  const db = corge.db.firestore(isDev)
  const docRef = db.collection('cloud_task').doc(record.taskId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as CloudTaskRecord) : undefined
    if (existing && existing.userId !== record.userId) return corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    if (createOnly && existing && ACTIVE_STATUSES.has(existing.status)) return false
    const now = new Date()
    tx.set(docRef, { id: record.taskId, deleted: false, ...record, createdAt: now, updatedAt: now })
    return true
  })
}

export type ClaimTaskOutcome =
  | { outcome: 'missing' }
  | { outcome: 'skip'; status: CloudTaskStatus }
  | { outcome: 'claimed'; record: CloudTaskRecord }

const evaluateClaim = (existing: CloudTaskRecord | undefined, nowMs: number): ClaimTaskOutcome => {
  if (!existing) return { outcome: 'missing' }
  if (existing.status === 'cancelled' || existing.status === 'completed') {
    return { outcome: 'skip', status: existing.status }
  }
  if (existing.status === 'running' && typeof existing.leaseUntilMs === 'number' && existing.leaseUntilMs > nowMs) {
    return { outcome: 'skip', status: 'running' }
  }
  return { outcome: 'claimed', record: { ...existing, status: 'running', leaseUntilMs: nowMs + TASK_LEASE_MS } }
}

export const claimTaskForExecution = async (
  corge: CorgeClient,
  taskId: string,
  isDev: boolean,
  nowMs: number
): Promise<ClaimTaskOutcome> => {
  if (testDispatcher) {
    const key = storeKey(taskId, isDev)
    const res = evaluateClaim(testTaskStore.get(key), nowMs)
    if (res.outcome === 'claimed') testTaskStore.set(key, res.record)
    return res
  }
  const db = corge.db.firestore(isDev)
  const docRef = db.collection('cloud_task').doc(taskId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const res = evaluateClaim(snap.exists ? (snap.data() as CloudTaskRecord) : undefined, nowMs)
    if (res.outcome === 'claimed') {
      tx.set(docRef, { status: 'running', leaseUntilMs: res.record.leaseUntilMs, updatedAt: new Date(nowMs) }, { merge: true })
    }
    return res
  })
}

export const patchTask = async (
  corge: CorgeClient,
  taskId: string,
  isDev: boolean,
  patch: Partial<CloudTaskRecord>
): Promise<void> => {
  if (testDispatcher) {
    const key = storeKey(taskId, isDev)
    const existing = testTaskStore.get(key)
    if (existing) testTaskStore.set(key, { ...existing, ...patch })
    return
  }
  await corge.db.firestore(isDev).collection('cloud_task').doc(taskId).set({ ...patch, updatedAt: new Date() }, { merge: true })
}

export const listTasks = async (
  corge: CorgeClient,
  opts: { userId: EntryId; isAdmin: boolean; isDev: boolean; status?: CloudTaskStatus; kind?: CloudTaskRecord['kind']; limit: number }
): Promise<CloudTaskRecord[]> => {
  if (testDispatcher) {
    const prefix = `${opts.isDev ? 'dev' : 'prod'}:`
    return [...testTaskStore.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([, v]) => v)
      .filter((r) => (opts.isAdmin || r.userId === opts.userId) && (!opts.status || r.status === opts.status) && (!opts.kind || r.kind === opts.kind))
      .slice(0, opts.limit)
  }
  let q = corge.db.firestore(opts.isDev).collection('cloud_task').where('deleted', '==', false)
  if (!opts.isAdmin) q = q.where('userId', '==', opts.userId)
  if (opts.status) q = q.where('status', '==', opts.status)
  const snap = await q.orderBy('updatedAt', 'desc').limit(opts.limit).get()
  const rows = snap.docs.map((d) => d.data() as CloudTaskRecord)
  return opts.kind ? rows.filter((r) => r.kind === opts.kind) : rows
}

export const assertWebhookTargetOrigin = (corge: CorgeClient, url: string, webhookTarget: string, isDev: boolean): void => {
  const target = getRegisteredWebhooks()[webhookTarget]
  const targetUrl = target ? resolveWebhookTargetUrl(target, isDev, resolveScopedEnvMap(corge.env)) : undefined
  if (!targetUrl) return corge.errors.httpError(403, `Forbidden: webhook target "${webhookTarget}" is not configured`, 'FORBIDDEN')
  let reqOrigin = ''
  let targetOrigin = ''
  try {
    reqOrigin = new URL(url).origin
    targetOrigin = new URL(targetUrl).origin
  } catch {
    return corge.errors.httpError(403, 'Forbidden: invalid webhook target URL', 'FORBIDDEN')
  }
  if (reqOrigin !== targetOrigin) {
    return corge.errors.httpError(403, `Forbidden: URL origin "${reqOrigin}" does not match webhook target "${webhookTarget}"`, 'FORBIDDEN')
  }
}

export const executeHttpTask = async (
  corge: CorgeClient,
  input: Extract<ScheduleCloudTaskInput, { kind: 'http' }>,
  isDev: boolean,
  signal: AbortSignal
): Promise<{ status: number; ok: boolean; body: string }> => {
  if (!isSafePublicUrl(input.url)) return corge.errors.httpError(400, `Unsafe or non-public URL rejected: ${input.url}`, 'UNSAFE_URL')
  if (input.webhookTarget) assertWebhookTargetOrigin(corge, input.url, input.webhookTarget, isDev)
  try {
    await assertSafePublicUrl(input.url, { skipDns: Boolean(testDispatcher) })
  } catch (err) {
    return corge.errors.httpError(400, err instanceof Error ? err.message : String(err), 'UNSAFE_URL')
  }

  const method = input.method ?? 'POST'
  const rawBody = input.body !== undefined ? (typeof input.body === 'string' ? input.body : JSON.stringify(input.body)) : ''
  const envMap = resolveScopedEnvMap(corge.env)
  let signedHeaders: Record<string, string> = {}
  if (input.webhookTarget) {
    const target = getRegisteredWebhooks()[input.webhookTarget]
    const secret = target?.hmac ? resolveHmacSecret(target.hmac, isDev, envMap) : undefined
    if (target?.hmac && secret) signedHeaders = signHmacRequest({ method, url: input.url, rawBody, secret, spec: target.hmac })
  }
  const signedLower = new Set(Object.keys(signedHeaders).map((k) => k.toLowerCase()))
  const callerHeaders = Object.fromEntries(Object.entries(input.headers ?? {}).filter(([k]) => !signedLower.has(k.toLowerCase())))
  const res = await fetch(input.url, {
    method,
    headers: { ...(rawBody ? { 'Content-Type': 'application/json' } : {}), ...callerHeaders, ...signedHeaders },
    ...(method !== 'GET' && rawBody ? { body: rawBody } : {}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs ?? 15_000)])
  })
  const body = (await res.text().catch(() => '')).slice(0, 4_000)
  if (!res.ok) throw new Error(`Scheduled HTTP task returned ${res.status}: ${body.slice(0, 300)}`)
  return { status: res.status, ok: res.ok, body }
}
