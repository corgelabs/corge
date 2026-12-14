import { createHash } from 'node:crypto'
import type { EntryId, SelectModel } from '../db'
import type { Corge } from '../index'
import type { WorkflowRuntimeEntry } from '../tasks'
import {
  defaultFallbackPlan,
  paymentIdemDocId,
  paymentUsageDocId,
  resolveEffectivePlan,
  type PaymentProviderClient
} from './providers'
import { resolveActivePeriodKey } from './utils'
import {
  getPlanDefinition,
  recordUsageInput,
  type CustomerBillingSummary,
  type PaymentCallOptions,
  type PaymentProvider,
  type PlanDefinition,
  type PlanQuotaSpec,
  type QuotaCheckResult,
  type RecordUsageInput,
  type UsageStatusResult
} from './schema'

export const PAYMENT_METER_RETRY_WORKFLOW = '_corge_payment_meter_retry'

export interface PaymentMeterRetryJob {
  userId: EntryId
  provider: PaymentProvider
  providerCustomerId: string
  subscriptionId?: string
  planId: string
  eventName: string
  overageDelta: number
  overageUnits: number
  idempotencyKey: string
  metadata?: Record<string, string>
}

export const computeUsageDelta = (
  usageData: Record<string, unknown>,
  custData: Record<string, unknown>,
  plan: PlanDefinition & { quota: PlanQuotaSpec },
  parsed: { metric: string; amount: number; inputTokens?: number; outputTokens?: number },
  skipMutation = false,
  unitStepTokens = 1
) => {
  let aiTokensUsed = Number(usageData.aiTokensUsed ?? 0)
  let aiInputTokens = Number(usageData.aiInputTokens ?? 0)
  let aiOutputTokens = Number(usageData.aiOutputTokens ?? 0)
  let overageTokensReported = Number(usageData.overageTokensReported ?? 0)
  let overageCarryTokens = Number(usageData.overageCarryTokens ?? 0)
  let bonusAiTokens = Number(custData.bonusAiTokens ?? 0)
  const metricsUsed: Record<string, number> = { ...(usageData.metricsUsed as Record<string, number> | undefined) }
  const bonusMetrics: Record<string, number> = { ...(custData.bonusMetrics as Record<string, number> | undefined) }
  let overageDelta = 0
  let overageUnits = 0
  if (skipMutation) {
    return {
      aiTokensUsed, aiInputTokens, aiOutputTokens, overageTokensReported, overageCarryTokens,
      bonusAiTokens, metricsUsed, bonusMetrics, overageDelta, overageUnits
    }
  }

  if (parsed.metric === 'ai_tokens') {
    const limit = plan.quota.aiTokens
    const prevUncovered = typeof limit === 'number' ? Math.max(0, aiTokensUsed - limit) : 0
    aiTokensUsed += Math.round(parsed.amount)
    aiInputTokens += parsed.inputTokens ?? 0
    aiOutputTokens += parsed.outputTokens ?? 0
    const nextUncovered = typeof limit === 'number' ? Math.max(0, aiTokensUsed - limit) : 0
    const uncoveredIncrease = Math.max(0, nextUncovered - prevUncovered)
    const bonusDeducted = Math.min(bonusAiTokens, uncoveredIncrease)
    bonusAiTokens -= bonusDeducted
    const newlyBillable = uncoveredIncrease - bonusDeducted
    if (newlyBillable > 0 && plan.quota.overage?.enabled) {
      const stepSize = Math.max(1, Math.round(unitStepTokens))
      const totalPending = overageCarryTokens + newlyBillable
      if (stepSize <= 1) {
        overageUnits = totalPending
        overageDelta = totalPending
        overageCarryTokens = 0
      } else {
        overageUnits = Math.floor(totalPending / stepSize)
        overageDelta = overageUnits * stepSize
        overageCarryTokens = totalPending - overageDelta
      }
      overageTokensReported += overageDelta
    }
  } else {
    const limit = plan.quota.metrics?.[parsed.metric]
    const prev = metricsUsed[parsed.metric] ?? 0
    const prevUncovered = typeof limit === 'number' ? Math.max(0, prev - limit) : 0
    const next = prev + parsed.amount
    metricsUsed[parsed.metric] = next
    const nextUncovered = typeof limit === 'number' ? Math.max(0, next - limit) : 0
    const uncoveredIncrease = Math.max(0, nextUncovered - prevUncovered)
    const availBonus = bonusMetrics[parsed.metric] ?? 0
    const bonusDeducted = Math.min(availBonus, uncoveredIncrease)
    if (bonusDeducted > 0) bonusMetrics[parsed.metric] = availBonus - bonusDeducted
  }
  return {
    aiTokensUsed, aiInputTokens, aiOutputTokens, overageTokensReported, overageCarryTokens,
    bonusAiTokens, metricsUsed, bonusMetrics, overageDelta, overageUnits
  }
}

export type EnsureCustomerFn = (
  userId: EntryId,
  provider: PaymentProvider
) => Promise<{ doc: SelectModel<'payment_customer'>; providerCustomerId: string }>

export class PaymentsUsageEngine {
  readonly #corge: Corge
  readonly #providers: PaymentProviderClient
  readonly #ensureCustomer: EnsureCustomerFn

  constructor(corgeClient: Corge, providers: PaymentProviderClient, ensureCustomer: EnsureCustomerFn) {
    this.#corge = corgeClient
    this.#providers = providers
    this.#ensureCustomer = ensureCustomer
  }

  getSubscription = async (userId: EntryId = this.#corge.userId): Promise<CustomerBillingSummary> => {
    const cfg = this.#corge.config.payments
    const cust = await this.#corge.db.read('payment_customer', userId, false, { bypassRbac: true })
    const { planId, plan } = resolveEffectivePlan(cust, cfg.defaultPlanId, cfg.defaultCurrency)
    return {
      userId,
      planId,
      plan: {
        id: plan.id,
        name: plan.name,
        interval: plan.interval,
        amount: plan.amount,
        currency: (plan.currency ?? cfg.defaultCurrency).toLowerCase()
      },
      status: cust?.subscriptionStatus ?? 'none',
      ...(cust?.subscriptionId ? { subscriptionId: cust.subscriptionId } : {}),
      ...(cust?.activeProvider ? { activeProvider: cust.activeProvider } : {}),
      ...(cust?.currentPeriodStart ? { currentPeriodStart: cust.currentPeriodStart } : {}),
      ...(cust?.currentPeriodEnd ? { currentPeriodEnd: cust.currentPeriodEnd } : {}),
      cancelAtPeriodEnd: Boolean(cust?.cancelAtPeriodEnd),
      bonusAiTokens: cust?.bonusAiTokens ?? 0,
      credits: cust?.credits ?? 0,
      bonusMetrics: cust?.bonusMetrics ?? {}
    }
  }

  #getUsageWithCarry = async (
    userId: EntryId
  ): Promise<{ usage: UsageStatusResult; overageCarryTokens: number }> => {
    const cfg = this.#corge.config.payments
    const cust = await this.#corge.db.read('payment_customer', userId, false, { bypassRbac: true })
    const { planId, plan } = resolveEffectivePlan(cust, cfg.defaultPlanId, cfg.defaultCurrency)
    const periodKey = resolveActivePeriodKey(cust)
    const doc = await this.#corge.db.read('payment_usage', paymentUsageDocId(userId, periodKey), false, {
      bypassRbac: true
    })
    return {
      overageCarryTokens: doc?.overageCarryTokens ?? 0,
      usage: {
        userId,
        periodKey,
        planId,
        aiTokensUsed: doc?.aiTokensUsed ?? 0,
        aiTokensLimit: plan.quota.aiTokens ?? null,
        bonusAiTokens: cust?.bonusAiTokens ?? 0,
        overageTokensReported: doc?.overageTokensReported ?? 0,
        overageEnabled: Boolean(plan.quota.overage?.enabled),
        ...(plan.quota.overage?.maxOverageTokens !== undefined
          ? { maxOverageTokens: plan.quota.overage.maxOverageTokens }
          : {}),
        metricsUsed: doc?.metricsUsed ?? {},
        metricsLimits: plan.quota.metrics ?? {},
        bonusMetrics: cust?.bonusMetrics ?? {}
      }
    }
  }

  getUsage = async (userId: EntryId = this.#corge.userId): Promise<UsageStatusResult> =>
    (await this.#getUsageWithCarry(userId)).usage

  checkQuota = async (
    metric = 'ai_tokens',
    requiredAmount = 1,
    userId: EntryId = this.#corge.userId,
    throwOnExceeded = true
  ): Promise<QuotaCheckResult> => {
    const { usage, overageCarryTokens } = await this.#getUsageWithCarry(userId)
    const isAi = metric === 'ai_tokens'
    const used = isAi ? usage.aiTokensUsed : (usage.metricsUsed[metric] ?? 0)
    const limit = isAi ? usage.aiTokensLimit : (usage.metricsLimits[metric] ?? null)
    const bonusRemaining = isAi ? usage.bonusAiTokens : (usage.bonusMetrics[metric] ?? 0)
    const overageEnabled = isAi ? usage.overageEnabled : false
    const maxOverage = isAi ? usage.maxOverageTokens : undefined

    if (limit === null) {
      return { allowed: true, metric, used, limit: null, bonusRemaining, overageEnabled, remaining: null }
    }
    const baseRemaining = Math.max(0, limit - used)
    const baseAndBonusRemaining = baseRemaining + bonusRemaining
    const hardRemaining = overageEnabled
      ? maxOverage !== undefined
        ? baseAndBonusRemaining + Math.max(0, maxOverage - (usage.overageTokensReported + overageCarryTokens))
        : Number.POSITIVE_INFINITY
      : baseAndBonusRemaining
    const allowed = requiredAmount <= hardRemaining
    const remaining = Number.isFinite(hardRemaining) ? Math.max(0, hardRemaining) : null

    if (!allowed && throwOnExceeded) {
      return this.#corge.errors.httpError(
        402,
        `Payment Required: ${metric} quota exceeded for plan "${usage.planId}"`,
        'QUOTA_EXCEEDED'
      )
    }
    return { allowed, metric, used, limit, bonusRemaining, overageEnabled, remaining }
  }

  #compensateFailedMeterReport = async (usageId: string, overageDelta: number): Promise<void> => {
    if (overageDelta <= 0) return
    const db = this.#corge.db.firestore()
    const usageRef = db.collection('payment_usage').doc(usageId)
    await this.#corge.internals.resilience.acquireLimit('firestore')
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(usageRef)
      if (!snap.exists) return
      const data = snap.data() ?? {}
      const reported = Math.max(0, Number(data.overageTokensReported ?? 0) - overageDelta)
      const carry = Number(data.overageCarryTokens ?? 0) + overageDelta
      tx.set(usageRef, { overageTokensReported: reported, overageCarryTokens: carry, updatedAt: new Date() }, { merge: true })
    })
  }

  runMeterRetryJob = async (job: PaymentMeterRetryJob): Promise<{ ingested: true }> => {
    const plan = getPlanDefinition(job.planId) ?? defaultFallbackPlan(job.planId, this.#corge.config.payments.defaultCurrency)
    await this.#providers.ingestMeterEvent({ ...job, plan })
    return { ingested: true }
  }

  buildMeterRetryWorkflowEntry = (): WorkflowRuntimeEntry => ({
    mode: 'workflow',
    deadlineSeconds: 60,
    runTask: (params) => this.runMeterRetryJob(params as PaymentMeterRetryJob)
  })

  #reportOverageWithDurableRetry = async (params: {
    userId: EntryId
    usageId: string
    provider: PaymentProvider
    plan: PlanDefinition & { id: string; quota: PlanQuotaSpec }
    custData: Record<string, unknown>
    overageDelta: number
    overageUnits: number
    parsed: ReturnType<typeof recordUsageInput.parse>
  }): Promise<boolean> => {
    const { userId, usageId, provider, plan, custData, overageDelta, overageUnits, parsed } = params
    const cfg = this.#corge.config.payments
    let providerCustomerId: string
    try {
      providerCustomerId = (await this.#ensureCustomer(userId, provider)).providerCustomerId
    } catch {
      await this.#compensateFailedMeterReport(usageId, overageDelta)
      return true
    }
    const meterName =
      (provider === 'stripe'
        ? plan.providers?.stripe?.meterEventName
        : provider === 'dodo'
          ? plan.providers?.dodo?.meterEventName
          : undefined) ?? cfg.aiTokenMeterName
    const rawMeterKey = parsed.idempotencyKey ?? `${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    const idemKey = `mtr_${createHash('sha256').update(`${userId}\0${rawMeterKey}`).digest('hex').slice(0, 48)}`
    const subscriptionId = typeof custData.subscriptionId === 'string' ? custData.subscriptionId : undefined
    const job: PaymentMeterRetryJob = {
      userId,
      provider,
      providerCustomerId,
      ...(subscriptionId ? { subscriptionId } : {}),
      planId: plan.id,
      eventName: meterName,
      overageDelta,
      overageUnits,
      idempotencyKey: idemKey,
      metadata: { ...parsed.metadata, ...(parsed.model ? { model: parsed.model } : {}) }
    }

    try {
      await this.#providers.ingestMeterEvent({ ...job, plan })
      return false
    } catch {
      try {
        await this.#corge.internals.workflows.dispatch(
          PAYMENT_METER_RETRY_WORKFLOW,
          (inp) => this.runMeterRetryJob(inp),
          job,
          { mode: 'workflow', dedupeKey: idemKey, wait: false, userId: this.#corge.config.auth.adminUserId, userRole: 'admin' }
        )
        return false
      } catch {
        await this.#compensateFailedMeterReport(usageId, overageDelta)
        return true
      }
    }
  }

  #commitUsageTransaction = async (
    userId: EntryId,
    parsed: ReturnType<typeof recordUsageInput.parse>,
    providerOverride?: PaymentProvider
  ) => {
    const cfg = this.#corge.config.payments
    const db = this.#corge.db.firestore()
    const custRef = db.collection('payment_customer').doc(userId)
    await this.#corge.internals.resilience.acquireLimit('firestore')
    return db.runTransaction(async (tx) => {
      const idemRef = parsed.idempotencyKey
        ? db.collection('_idempotency').doc(paymentIdemDocId('pay_usage', userId, parsed.idempotencyKey))
        : undefined
      const custSnap = await tx.get(custRef)
      const custData = custSnap.data() ?? {}
      const { planId, plan } = resolveEffectivePlan(custData, cfg.defaultPlanId, cfg.defaultCurrency)
      const activeProv = this.#providers.resolveProvider(providerOverride ?? (custData.activeProvider as PaymentProvider | undefined))
      const stepTokens = activeProv === 'paddle' ? (plan.quota.overage?.unitTokens ?? 1_000_000) : 1
      const periodKey = resolveActivePeriodKey(custData)
      const usageId = paymentUsageDocId(userId, periodKey)
      const usageRef = db.collection('payment_usage').doc(usageId)
      const [usageSnap, idemSnap] = await Promise.all([tx.get(usageRef), idemRef ? tx.get(idemRef) : Promise.resolve(undefined)])
      const usageData = usageSnap.data() ?? {}
      const delta = computeUsageDelta(usageData, custData, plan, parsed, Boolean(idemSnap?.exists), stepTokens)

      if (!idemSnap?.exists) {
        const now = new Date()
        if (idemRef) tx.set(idemRef, { key: idemRef.id, userId, createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000) })
        tx.set(
          usageRef,
          {
            id: usageId, userId, periodKey, planId,
            aiTokensUsed: delta.aiTokensUsed, aiInputTokens: delta.aiInputTokens, aiOutputTokens: delta.aiOutputTokens,
            overageTokensReported: delta.overageTokensReported, overageCarryTokens: delta.overageCarryTokens,
            metricsUsed: delta.metricsUsed, lastUpdatedAt: now.toISOString(),
            deleted: false, createdAt: usageData.createdAt ?? now, updatedAt: now
          },
          { merge: true }
        )
        const prevBonusMetrics = (custData.bonusMetrics as Record<string, number> | undefined) ?? {}
        const bonusMetricsChanged =
          parsed.metric !== 'ai_tokens' &&
          (delta.bonusMetrics[parsed.metric] ?? 0) !== (prevBonusMetrics[parsed.metric] ?? 0)
        const bonusAiChanged = delta.bonusAiTokens !== Number(custData.bonusAiTokens ?? 0)
        if (bonusAiChanged || bonusMetricsChanged) {
          tx.set(
            custRef,
            {
              id: userId, userId,
              planId: typeof custData.planId === 'string' && custData.planId ? custData.planId : planId,
              bonusAiTokens: delta.bonusAiTokens, bonusMetrics: delta.bonusMetrics, updatedAt: now,
              ...(custSnap.exists ? {} : { createdAt: now, deleted: false, subscriptionStatus: 'none', cancelAtPeriodEnd: false, credits: 0 })
            },
            { merge: true }
          )
        }
      }
      return {
        plan, custData, activeProv, usageId, overageDelta: delta.overageDelta, overageUnits: delta.overageUnits,
        result: {
          userId, periodKey, planId,
          aiTokensUsed: delta.aiTokensUsed, aiTokensLimit: plan.quota.aiTokens ?? null,
          bonusAiTokens: delta.bonusAiTokens, overageTokensReported: delta.overageTokensReported,
          overageEnabled: Boolean(plan.quota.overage?.enabled),
          ...(plan.quota.overage?.maxOverageTokens !== undefined ? { maxOverageTokens: plan.quota.overage.maxOverageTokens } : {}),
          metricsUsed: delta.metricsUsed, metricsLimits: plan.quota.metrics ?? {}, bonusMetrics: delta.bonusMetrics
        } satisfies UsageStatusResult
      }
    })
  }

  recordUsage = async (rawInput: RecordUsageInput, opts?: PaymentCallOptions): Promise<UsageStatusResult> => {
    const parsed = recordUsageInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const txOut = await this.#commitUsageTransaction(userId, parsed, opts?.provider)
    if (txOut.overageDelta > 0 && txOut.plan.quota.overage?.enabled) {
      const rolledBack = await this.#reportOverageWithDurableRetry({
        userId, usageId: txOut.usageId, provider: txOut.activeProv, plan: txOut.plan,
        custData: txOut.custData, overageDelta: txOut.overageDelta, overageUnits: txOut.overageUnits, parsed
      })
      if (rolledBack) {
        txOut.result.overageTokensReported = Math.max(0, txOut.result.overageTokensReported - txOut.overageDelta)
      }
    }
    return txOut.result
  }
}
