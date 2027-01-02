import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import type { AppEnv } from '../config'
import type { DbListOptions, SelectModel } from '../db'
import type { Corge } from '../index'
import type { WorkflowRuntimeEntry } from '../tasks'
import {
  isDnsResolutionTransientError,
  isSafePublicUrl,
  resolveSafePublicUrl,
  resolveScopedEnvMap,
  withEnvIsDev,
  type HeaderSource
} from '../utils'
import {
  WEBHOOK_DELIVER_WORKFLOW, webhookDeliveryJobSchema, type DeliverWebhookOptions, type DeliverWebhookResult,
  type EmitWebhookOptions, type EmitWebhookResult,
  type EmitWebhookTargetResult, type HmacVerifyResult, type WebhookDeliveryJob, type WebhookHmacSpec,
  type WebhookHttpTransport, type WebhookTargetDefinition, type WebhookTargetsMap
} from './schema'
import { createPinnedHttpTransport, deliverDynamicWebhook } from './transport'
import {
  buildWebhookDeliveryDocId, defaultFetchTransport, extractWebhookHttpStatus, matchesEventPattern,
  resolveHmacSecret, resolveHmacSourceMeta, resolveWebhookTargetUrl, signHmacRequest, testDeliveredKey,
  verifyHmacRequest
} from './utils'

const DELIVERY_LEASE_MS = 5 * 60_000
const webhookTargetsRegistry = new Map<string, WebhookTargetDefinition>()
let testTransport: WebhookHttpTransport | undefined
const testDeliveredIds = new Set<string>()

export const registerWebhooks = (targets: WebhookTargetsMap, reset = false): void => {
  if (reset) webhookTargetsRegistry.clear()
  for (const [name, def] of Object.entries(targets)) webhookTargetsRegistry.set(name, def)
}

export const getRegisteredWebhooks = (): WebhookTargetsMap => Object.fromEntries(webhookTargetsRegistry)

export class WebhooksService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  verifyHmac = (
    source: Context<AppEnv> | HeaderSource,
    rawBody: string,
    spec: WebhookHmacSpec,
    opts?: { isDev?: boolean; nowMs?: number; method?: string; url?: string }
  ): HmacVerifyResult => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const secret = resolveHmacSecret(spec, isDev, resolveScopedEnvMap(this.#corge.env))
    const { method, url } = resolveHmacSourceMeta(source, opts)
    return verifyHmacRequest({ method, url, rawBody, headers: source, secret, spec, nowMs: opts?.nowMs })
  }

  signRequest = (
    url: string,
    method: string,
    rawBody: string,
    spec: WebhookHmacSpec,
    opts?: { isDev?: boolean; timestampSec?: number }
  ): Record<string, string> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const secret = resolveHmacSecret(spec, isDev, resolveScopedEnvMap(this.#corge.env))
    if (!secret) {
      return this.#corge.errors.httpError(503, 'Webhook signing secret is not configured', 'WEBHOOK_NOT_CONFIGURED')
    }
    return signHmacRequest({ method, url, rawBody, secret, spec, timestampSec: opts?.timestampSec })
  }

  listDeliveries = (
    options?: DbListOptions<SelectModel<'webhook_delivery'>>
  ): Promise<SelectModel<'webhook_delivery'>[]> =>
    this.#corge.db.list('webhook_delivery', options)

  deliverTo = (opts: DeliverWebhookOptions): Promise<DeliverWebhookResult> =>
    deliverDynamicWebhook(this.#corge, opts, testTransport)

  #buildDeliveryHeaders = (
    target: WebhookTargetDefinition,
    targetName: string,
    url: string,
    rawBody: string,
    isDev: boolean,
    eventType: string,
    eventId: string,
    envMap: Record<string, string | undefined>
  ): Record<string, string> => {
    const customHeaders = target.headers
      ? target.headers({ env: withEnvIsDev(this.#corge.env, isDev), isDev, eventType, eventId })
      : {}
    let hmacHeaders: Record<string, string> = {}
    if (target.hmac) {
      const secret = resolveHmacSecret(target.hmac, isDev, envMap)
      if (!secret) {
        return this.#corge.errors.nonRetryableError(
          `Webhook target "${targetName}" secret is not configured`,
          'WEBHOOK_SECRET_MISSING'
        )
      }
      hmacHeaders = signHmacRequest({ method: 'POST', url, rawBody, secret, spec: target.hmac })
    }
    const hmacLower = new Set(Object.keys(hmacHeaders).map((k) => k.toLowerCase()))
    const safeCustom = Object.fromEntries(
      Object.entries(customHeaders).filter(([k]) => !hmacLower.has(k.toLowerCase()))
    )
    return { 'Content-Type': 'application/json', ...safeCustom, ...hmacHeaders }
  }

  #assertDeliveryClaimActive = async (job: WebhookDeliveryJob, isDev: boolean): Promise<boolean> => {
    if (testTransport) return true
    try {
      const snap = await this.#corge.db.firestore(isDev).collection('webhook_delivery').doc(job.deliveryId).get()
      const existing = snap.exists ? snap.data() : undefined
      if (existing?.status === 'delivered') return false
      if (job.leaseId && existing?.leaseId && existing.leaseId !== job.leaseId) return false
    } catch {}
    return true
  }

  #sendWebhookRequest = async (
    parsed: WebhookDeliveryJob, url: string, headers: Record<string, string>, rawBody: string,
    target: WebhookTargetDefinition, isDev: boolean, pinnedAddresses: readonly string[] = []
  ): Promise<{ delivered: boolean; httpStatus: number }> => {
    const timeoutMs = target.timeoutMs ?? 10_000
    const transport =
      testTransport ?? (pinnedAddresses.length > 0 ? createPinnedHttpTransport(pinnedAddresses) : defaultFetchTransport)
    const wfSignal = this.#corge.internals.workflows.getContext().signal
    const signal = AbortSignal.any([wfSignal, AbortSignal.timeout(timeoutMs)])
    const res = await transport(url, { method: 'POST', headers, body: rawBody, signal })
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      const msg = `Webhook ${parsed.target} HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 250)}` : ''}`
      const err =
        res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
          ? new this.#corge.errors.NonRetryableError(msg, `WEBHOOK_HTTP_${res.status}`)
          : new Error(msg)
      throw Object.assign(err, { webhookHttpStatus: res.status })
    }
    await this.#updateDeliveryStatus(parsed, isDev, {
      status: 'delivered',
      httpStatus: res.status,
      deliveredAt: new Date().toISOString()
    })
    return { delivered: true, httpStatus: res.status }
  }

  #deliverTarget = async (
    job: WebhookDeliveryJob
  ): Promise<{ delivered: boolean; httpStatus?: number; skipped?: boolean }> => {
    const parsed = webhookDeliveryJobSchema.parse(job)
    const target = webhookTargetsRegistry.get(parsed.target)
    const isDev = parsed.isDev ?? Boolean(this.#corge.env.isDev)
    if (!target) {
      const msg = `Unknown webhook target: ${parsed.target}`
      await this.#updateDeliveryStatus(parsed, isDev, { status: 'failed', lastError: msg })
      return this.#corge.errors.nonRetryableError(msg, 'UNKNOWN_WEBHOOK_TARGET')
    }
    if (!(await this.#assertDeliveryClaimActive(parsed, isDev))) return { delivered: false, skipped: true }
    const envMap = resolveScopedEnvMap(this.#corge.env)
    const url = resolveWebhookTargetUrl(target, isDev, envMap)
    if (!url) {
      await this.#updateDeliveryStatus(parsed, isDev, {
        status: 'failed',
        lastError: `Target "${parsed.target}" URL is not configured`
      })
      return { delivered: false, skipped: true }
    }
    if (!isSafePublicUrl(url)) {
      const msg = `Unsafe or non-public webhook URL rejected: ${url}`
      await this.#updateDeliveryStatus(parsed, isDev, { status: 'failed', lastError: msg })
      return this.#corge.errors.nonRetryableError(msg, 'UNSAFE_WEBHOOK_URL')
    }
    const isAsyncQueueRetry =
      !testTransport &&
      this.#corge.config.tasks.useCloudTasks &&
      this.#corge.internals.workflows.getActiveWorkflowStore()?.workflow.workflowName === WEBHOOK_DELIVER_WORKFLOW
    let pinnedAddresses: string[] = []
    try {
      pinnedAddresses = (await resolveSafePublicUrl(url, { skipDns: Boolean(testTransport) })).addresses
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const isDnsTransient = isDnsResolutionTransientError(err)
      await this.#updateDeliveryStatus(parsed, isDev, {
        status: isDnsTransient && isAsyncQueueRetry ? 'queued' : 'failed',
        lastError: msg
      })
      if (isDnsTransient) throw err
      return this.#corge.errors.nonRetryableError(msg, 'UNSAFE_WEBHOOK_URL')
    }

    const rawBody = JSON.stringify(parsed.payload)
    try {
      const headers = this.#buildDeliveryHeaders(target, parsed.target, url, rawBody, isDev, parsed.eventType, parsed.eventId, envMap)
      await this.#corge.internals.resilience.acquireLimit('webhooks')
      const breakerKey = target.breakerKey ?? `webhook-${parsed.target}`
      const exec = () => this.#sendWebhookRequest(parsed, url, headers, rawBody, target, isDev, pinnedAddresses)
      return testTransport ? await exec() : await this.#corge.internals.resilience.circuitBreaker(breakerKey, exec, undefined, { isDev })
    } catch (err) {
      if (testTransport) testDeliveredIds.delete(testDeliveredKey(parsed.deliveryId, isDev))
      const msg = err instanceof Error ? err.message : String(err)
      const httpStatus = extractWebhookHttpStatus(err)
      const keepLeaseForRetry = isAsyncQueueRetry && !this.#corge.errors.isNonRetryableError(err)
      await this.#updateDeliveryStatus(parsed, isDev, {
        status: keepLeaseForRetry ? 'queued' : 'failed',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        lastError: msg
      })
      throw err
    }
  }

  #updateDeliveryStatus = async (
    job: WebhookDeliveryJob,
    isDev: boolean,
    patch: { status: 'queued' | 'delivered' | 'failed'; httpStatus?: number; lastError?: string; deliveredAt?: string }
  ): Promise<void> => {
    if (testTransport) return
    try {
      const db = this.#corge.db.firestore(isDev)
      const ref = db.collection('webhook_delivery').doc(job.deliveryId)
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const existing = snap.exists ? snap.data() : undefined
        if (existing?.status === 'delivered') return
        if (job.leaseId && existing?.leaseId && existing.leaseId !== job.leaseId) return
        const now = new Date()
        const prevAttempts = typeof existing?.attempts === 'number' ? (existing.attempts as number) : 0
        tx.set(
          ref,
          {
            id: job.deliveryId,
            deleted: false,
            eventId: job.eventId,
            eventType: job.eventType,
            target: job.target,
            attempts: prevAttempts + 1,
            ...(patch.status === 'failed' ? { leaseUntilMs: 0, leaseId: '' } : {}),
            ...(patch.status === 'queued' ? { leaseUntilMs: now.getTime() + DELIVERY_LEASE_MS } : {}),
            ...(patch.status !== 'failed' && job.leaseId ? { leaseId: job.leaseId } : {}),
            ...patch,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now
          },
          { merge: true }
        )
      })
    } catch {
      // Delivery status audit is best-effort when running without a live Firestore emulator.
    }
  }

  #tryClaimDelivery = async (
    deliveryId: string,
    eventId: string,
    eventType: string,
    target: string,
    isDev: boolean,
    dedupe: boolean
  ): Promise<{ status: 'claimed'; leaseId: string } | { status: 'deduped' }> => {
    const leaseId = randomUUID()
    if (testTransport) {
      const key = testDeliveredKey(deliveryId, isDev)
      if (dedupe) {
        if (testDeliveredIds.has(key)) return { status: 'deduped' }
        testDeliveredIds.add(key)
      }
      return { status: 'claimed', leaseId }
    }
    const db = this.#corge.db.firestore(isDev)
    const ref = db.collection('webhook_delivery').doc(deliveryId)
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      const existing = snap.exists ? snap.data() : undefined
      const nowMs = Date.now()
      if (
        dedupe &&
        (existing?.status === 'delivered' ||
          (existing?.status === 'queued' && typeof existing.leaseUntilMs === 'number' && existing.leaseUntilMs > nowMs))
      ) {
        return { status: 'deduped' as const }
      }
      const now = new Date(nowMs)
      tx.set(ref, {
        id: deliveryId,
        deleted: false,
        eventId,
        eventType,
        target,
        status: 'queued',
        leaseId,
        leaseUntilMs: nowMs + DELIVERY_LEASE_MS,
        attempts: typeof existing?.attempts === 'number' ? existing.attempts : 0,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      })
      return { status: 'claimed' as const, leaseId }
    })
  }

  #emitForTarget = async (
    targetName: string,
    targetDef: WebhookTargetDefinition,
    ctx: {
      eventId: string
      eventType: string
      fullPayload: Record<string, unknown>
      isDev: boolean
      dedupe: boolean
      wait: boolean
      envMap: Record<string, string | undefined>
    }
  ): Promise<EmitWebhookTargetResult> => {
    const deliveryId = ctx.dedupe
      ? buildWebhookDeliveryDocId(ctx.eventId, targetName)
      : buildWebhookDeliveryDocId(`${ctx.eventId}:${randomUUID().slice(0, 8)}`, targetName)
    const scopedEnv = withEnvIsDev(this.#corge.env, ctx.isDev)
    const isEnabled =
      typeof targetDef.enabled === 'function'
        ? targetDef.enabled({ env: scopedEnv, isDev: ctx.isDev })
        : targetDef.enabled !== false
    if (!isEnabled) return { target: targetName, status: 'skipped', deliveryId, reason: 'DISABLED' }

    const url = resolveWebhookTargetUrl(targetDef, ctx.isDev, ctx.envMap)
    if (!url) return { target: targetName, status: 'skipped', deliveryId, reason: 'URL_NOT_CONFIGURED' }

    const claim = await this.#tryClaimDelivery(deliveryId, ctx.eventId, ctx.eventType, targetName, ctx.isDev, ctx.dedupe)
    if (claim.status === 'deduped') return { target: targetName, status: 'deduped', deliveryId }

    const job: WebhookDeliveryJob = {
      deliveryId,
      eventId: ctx.eventId,
      eventType: ctx.eventType,
      target: targetName,
      payload: ctx.fullPayload,
      isDev: ctx.isDev,
      leaseId: claim.leaseId
    }
    const useAsyncQueue = !testTransport && this.#corge.config.tasks.useCloudTasks && !ctx.wait
    if (useAsyncQueue) {
      try {
        const adminId = this.#corge.config.auth.adminUserId
        const queued = (await this.#corge
          .withState({ env: scopedEnv, userId: adminId, role: 'admin' })
          .internals.workflows.dispatch(WEBHOOK_DELIVER_WORKFLOW, (inp) => this.#deliverTarget(inp), job, {
            mode: 'workflow',
            dedupeKey: `${deliveryId}:${claim.leaseId}`,
            wait: false,
            userId: adminId,
            userRole: 'admin'
          })) as { taskId?: string }
        return { target: targetName, status: 'queued', deliveryId, ...(queued?.taskId ? { taskId: queued.taskId } : {}) }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        await this.#updateDeliveryStatus(job, ctx.isDev, { status: 'failed', lastError: msg })
        return { target: targetName, status: 'failed', deliveryId, reason: msg }
      }
    }
    try {
      const res = await this.#deliverTarget(job)
      return {
        target: targetName,
        status: res.delivered ? 'delivered' : 'skipped',
        deliveryId,
        ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {})
      }
    } catch (err) {
      return {
        target: targetName,
        status: 'failed',
        deliveryId,
        reason: err instanceof Error ? err.message : String(err)
      }
    }
  }

  emit = async (
    eventType: string,
    payload: Record<string, unknown>,
    opts?: EmitWebhookOptions
  ): Promise<EmitWebhookResult> => {
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const eventId =
      opts?.eventId?.trim() ||
      (typeof payload.eventId === 'string' && payload.eventId.trim()
        ? payload.eventId.trim()
        : `evt_${randomUUID().replace(/-/g, '')}`)
    const dedupe = opts?.dedupe !== false
    const wait = opts?.wait === true
    const requestedTargets = opts?.targets ? new Set(opts.targets) : undefined
    const envMap = resolveScopedEnvMap(this.#corge.env)
    const fullPayload: Record<string, unknown> = {
      ...payload,
      eventId,
      eventType,
      occurredAt: new Date().toISOString()
    }

    const deliveries: EmitWebhookTargetResult[] = []
    for (const [targetName, targetDef] of webhookTargetsRegistry.entries()) {
      if (requestedTargets && !requestedTargets.has(targetName)) continue
      if (!matchesEventPattern(eventType, targetDef.events)) continue
      deliveries.push(
        await this.#emitForTarget(targetName, targetDef, {
          eventId,
          eventType,
          fullPayload,
          isDev,
          dedupe,
          wait,
          envMap
        })
      )
    }
    return { eventId, eventType, deliveries }
  }

  #buildWorkflowEntry = (): WorkflowRuntimeEntry => ({
    mode: 'workflow',
    deadlineSeconds: 60,
    runTask: (params) => this.#deliverTarget(params as WebhookDeliveryJob)
  })

  get internals() {
    return {
      registerWebhooks,
      getRegisteredWebhooks,
      buildWorkflowEntry: this.#buildWorkflowEntry,
      deliverJob: this.#deliverTarget,
      setTestTransport: (transport: WebhookHttpTransport | undefined) => {
        testTransport = transport
        testDeliveredIds.clear()
      },
      clearTestTransport: () => {
        testTransport = undefined
        testDeliveredIds.clear()
      }
    }
  }
}
