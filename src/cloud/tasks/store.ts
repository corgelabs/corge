import { randomUUID } from 'node:crypto'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { CORGE_CONFIG, type DbRole } from '../../config'
import type { EntryId } from '../../db'
import type { Corge as CorgeClient } from '../../index'
import {
  assertSafePublicUrl,
  isDnsResolutionTransientError,
  isSafePublicUrl,
  readTruncatedResponseText,
  resolveScopedEnvMap
} from '../../utils'
import { getRegisteredWebhooks, resolveHmacSecret, resolveWebhookTargetUrl, signHmacRequest } from '../../webhooks'
import type {
  CloudTaskCallerActiveChecker,
  CloudTaskRecord,
  CloudTaskStatus,
  CloudTaskTestDispatcher,
  ScheduleCloudTaskInput
} from './schema'

const ACTIVE_STATUSES = new Set<CloudTaskStatus>(['scheduled', 'hopping', 'running'])
const DEDUPE_STATUSES = new Set<CloudTaskStatus>(['scheduled', 'hopping', 'running', 'completed'])
export const CLOUD_TASK_LEASE_MS = 30_000
export const CLOUD_TASK_HEARTBEAT_MS = 15_000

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
    if (createOnly && existing && DEDUPE_STATUSES.has(existing.status)) return false
    testTaskStore.set(key, structuredClone(record))
    return true
  }
  const db = corge.db.firestore(isDev)
  const docRef = db.collection('cloud_task').doc(record.taskId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as CloudTaskRecord) : undefined
    if (existing && existing.userId !== record.userId) return corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    if (createOnly && existing && DEDUPE_STATUSES.has(existing.status)) return false
    const now = new Date()
    tx.set(docRef, { id: record.taskId, deleted: false, ...record, createdAt: now, updatedAt: now })
    return true
  })
}

export type ClaimTaskOutcome =
  | { outcome: 'missing' }
  | { outcome: 'contended' }
  | { outcome: 'skip'; status: CloudTaskStatus }
  | { outcome: 'claimed'; record: CloudTaskRecord }

const evaluateClaim = (existing: CloudTaskRecord | undefined, nowMs: number): ClaimTaskOutcome => {
  if (!existing) return { outcome: 'missing' }
  if (existing.status === 'cancelled' || existing.status === 'completed' || existing.status === 'failed') {
    return { outcome: 'skip', status: existing.status }
  }
  if (existing.status === 'running' && typeof existing.leaseUntilMs === 'number' && existing.leaseUntilMs > nowMs) {
    return { outcome: 'contended' }
  }
  return {
    outcome: 'claimed',
    record: { ...existing, status: 'running', leaseId: randomUUID(), leaseUntilMs: nowMs + CLOUD_TASK_LEASE_MS }
  }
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
      tx.set(
        docRef,
        { status: 'running', leaseId: res.record.leaseId, leaseUntilMs: res.record.leaseUntilMs, updatedAt: new Date(nowMs) },
        { merge: true }
      )
    }
    return res
  })
}

export const deleteTask = async (corge: CorgeClient, taskId: string, isDev: boolean): Promise<void> => {
  if (testDispatcher) {
    testTaskStore.delete(storeKey(taskId, isDev))
    return
  }
  await corge.db.firestore(isDev).collection('cloud_task').doc(taskId).delete().catch(() => {})
}

export const claimNextHopTx = async (
  corge: CorgeClient,
  taskId: string,
  isDev: boolean,
  expectedScheduledFor: string,
  nextScheduledForIso: string,
  hopsRemaining: number,
  nowMs: number
): Promise<boolean> => {
  const canAdvanceHop = (existing: CloudTaskRecord | undefined): boolean => {
    if (!existing || (existing.status !== 'scheduled' && existing.status !== 'hopping')) return false
    if (existing.scheduledFor !== expectedScheduledFor) return false
    const scheduledMs = Date.parse(existing.scheduledFor)
    if (Number.isFinite(scheduledMs) && scheduledMs > nowMs + 5_000) return false
    return true
  }
  if (testDispatcher) {
    const key = storeKey(taskId, isDev)
    const existing = testTaskStore.get(key)
    if (!canAdvanceHop(existing)) return false
    testTaskStore.set(key, { ...existing!, status: 'hopping', scheduledFor: nextScheduledForIso, hopsRemaining })
    return true
  }
  const db = corge.db.firestore(isDev)
  const docRef = db.collection('cloud_task').doc(taskId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as CloudTaskRecord) : undefined
    if (!canAdvanceHop(existing)) return false
    tx.set(
      docRef,
      { status: 'hopping', scheduledFor: nextScheduledForIso, hopsRemaining, updatedAt: new Date(nowMs) },
      { merge: true }
    )
    return true
  })
}

export const revertNextHopTx = async (
  corge: CorgeClient,
  taskId: string,
  isDev: boolean,
  claimedScheduledFor: string,
  prev: Pick<CloudTaskRecord, 'status' | 'scheduledFor' | 'hopsRemaining'>
): Promise<boolean> => {
  const canRevert = (existing: CloudTaskRecord | undefined): boolean =>
    Boolean(existing && existing.status === 'hopping' && existing.scheduledFor === claimedScheduledFor)
  if (testDispatcher) {
    const key = storeKey(taskId, isDev)
    const existing = testTaskStore.get(key)
    if (!canRevert(existing)) return false
    testTaskStore.set(key, { ...existing!, ...prev })
    return true
  }
  const db = corge.db.firestore(isDev)
  const docRef = db.collection('cloud_task').doc(taskId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as CloudTaskRecord) : undefined
    if (!canRevert(existing)) return false
    tx.set(docRef, { ...prev, updatedAt: new Date() }, { merge: true })
    return true
  })
}

export const cancelTaskTx = async (
  corge: CorgeClient,
  taskId: string,
  isDev: boolean,
  userId: EntryId,
  role: DbRole
): Promise<{ status: CloudTaskStatus; transitioned: boolean; cloudTaskName?: string }> => {
  const checkAndCompute = (existing: CloudTaskRecord | undefined) => {
    if (!existing) return corge.errors.httpError(404, 'Cloud task not found', 'CLOUD_TASK_NOT_FOUND')
    if (role !== 'admin' && userId !== CORGE_CONFIG.auth.adminUserId && existing.userId !== userId) {
      return corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    if (!ACTIVE_STATUSES.has(existing.status)) {
      return { status: existing.status, transitioned: false, cloudTaskName: existing.cloudTaskName }
    }
    return { status: 'cancelled' as const, transitioned: true, cloudTaskName: existing.cloudTaskName }
  }
  if (testDispatcher) {
    const key = storeKey(taskId, isDev)
    const existing = testTaskStore.get(key)
    const res = checkAndCompute(existing)
    if (res.transitioned && existing) testTaskStore.set(key, { ...existing, status: 'cancelled', leaseUntilMs: 0 })
    return res
  }
  const db = corge.db.firestore(isDev)
  const docRef = db.collection('cloud_task').doc(taskId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as CloudTaskRecord) : undefined
    const res = checkAndCompute(existing)
    if (res.transitioned) {
      tx.set(docRef, { status: 'cancelled', leaseUntilMs: 0, updatedAt: new Date() }, { merge: true })
    }
    return res
  })
}

export const patchClaimedTask = async (
  corge: CorgeClient,
  taskId: string,
  isDev: boolean,
  expectedLeaseId: string | undefined,
  patch: Partial<CloudTaskRecord>
): Promise<boolean> => {
  const isFencedMatch = (existing: CloudTaskRecord | undefined): boolean =>
    Boolean(existing && existing.status === 'running' && (!expectedLeaseId || existing.leaseId === expectedLeaseId))
  if (testDispatcher) {
    const key = storeKey(taskId, isDev)
    const existing = testTaskStore.get(key)
    if (!isFencedMatch(existing)) return false
    testTaskStore.set(key, { ...existing!, ...patch })
    return true
  }
  const db = corge.db.firestore(isDev)
  const docRef = db.collection('cloud_task').doc(taskId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as CloudTaskRecord) : undefined
    if (!isFencedMatch(existing)) return false
    tx.set(docRef, { ...patch, updatedAt: new Date() }, { merge: true })
    return true
  })
}

export const startCloudTaskLeaseTimer = (
  corge: CorgeClient,
  taskId: string,
  isDev: boolean,
  leaseId: string | undefined
): (() => void) => {
  const timer = setInterval(() => {
    void patchClaimedTask(corge, taskId, isDev, leaseId, { leaseUntilMs: Date.now() + CLOUD_TASK_LEASE_MS }).catch(() => {})
  }, CLOUD_TASK_HEARTBEAT_MS)
  timer.unref?.()
  return () => clearInterval(timer)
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
  if (opts.kind) q = q.where('kind', '==', opts.kind)
  const snap = await q.orderBy('updatedAt', 'desc').limit(opts.limit).get()
  return snap.docs.map((d) => d.data() as CloudTaskRecord)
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
    const msg = err instanceof Error ? err.message : String(err)
    if (isDnsResolutionTransientError(err)) {
      return corge.errors.httpError(503, msg, 'DNS_RESOLUTION_FAILED')
    }
    return corge.errors.httpError(400, msg, 'UNSAFE_URL')
  }

  const method = input.method ?? 'POST'
  const rawBody = input.body !== undefined ? (typeof input.body === 'string' ? input.body : JSON.stringify(input.body)) : ''
  const envMap = resolveScopedEnvMap(corge.env)
  let signedHeaders: Record<string, string> = {}
  if (input.webhookTarget) {
    const target = getRegisteredWebhooks()[input.webhookTarget]
    if (target?.hmac) {
      const secret = resolveHmacSecret(target.hmac, isDev, envMap)
      if (!secret) {
        return corge.errors.httpError(
          503,
          `Missing HMAC secret for webhookTarget "${input.webhookTarget}"`,
          'WEBHOOK_SECRET_MISSING'
        )
      }
      signedHeaders = signHmacRequest({ method, url: input.url, rawBody, secret, spec: target.hmac })
    }
  }
  const signedLower = new Set(Object.keys(signedHeaders).map((k) => k.toLowerCase()))
  const callerHeaders = Object.fromEntries(Object.entries(input.headers ?? {}).filter(([k]) => !signedLower.has(k.toLowerCase())))
  const res = await fetch(input.url, {
    method,
    headers: { ...(rawBody ? { 'Content-Type': 'application/json' } : {}), ...callerHeaders, ...signedHeaders },
    ...(method !== 'GET' && rawBody ? { body: rawBody } : {}),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs ?? 15_000)])
  })
  const body = await readTruncatedResponseText(res, 4_000)
  if (!res.ok) {
    return corge.errors.httpError(
      (res.status >= 400 && res.status < 600 ? res.status : 502) as ContentfulStatusCode,
      `Scheduled HTTP task returned ${res.status}: ${body.slice(0, 300)}`,
      `HTTP_${res.status}`
    )
  }
  return { status: res.status, ok: res.ok, body }
}
