import { CORGE_CONFIG } from '../config'
import type { Corge } from '../index'
import { isUpstreamProviderError } from './errors'
import { RateLimiter } from './limiter'
import {
  CircuitBreakerOpenError,
  type Bucket,
  type CircuitBreakerKey,
  type CircuitBreakerRecord,
  type CircuitBreakerStateName,
  type SingleflightOptions
} from './schema'

const inflight = new Map<string, Promise<unknown>>()
const limiters = new Map<string, RateLimiter>()
const httpCounters = new Map<string, { count: number; resetAt: number }>()
const breakerCache = new Map<string, { record: CircuitBreakerRecord; cachedAt: number }>()
const halfOpenProbes = new Set<string>()
const activeConcurrency = new Map<string, number>()

const BREAKER_CACHE_MAX_SIZE = 256
const BREAKER_CACHE_TTL_MS = 3_000
const BREAKER_FAILURE_WINDOW_MS = 30_000
const BREAKER_TRIP_THRESHOLD = 3
const BREAKER_OPEN_DURATION_MS = 45_000
const BREAKER_HALF_OPEN_LEASE_MS = 15_000
const BREAKER_FIRESTORE_TIMEOUT_MS = 1_500
const HTTP_COUNTERS_MAX_SIZE = 5_000
const HTTP_COUNTERS_SWEEP_BATCH = 16

const withUnrefTimeout = async <T>(promise: Promise<T>, ms = BREAKER_FIRESTORE_TIMEOUT_MS): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Circuit breaker Firestore timeout (${ms}ms)`)), ms)
    timer.unref?.()
  })
  promise.catch(() => {})
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const breakerCacheKey = (key: CircuitBreakerKey, isDev: boolean): string => `${isDev ? 'dev' : 'prod'}:${key}`
const breakerDocPath = (key: CircuitBreakerKey): string => `_system/breaker_${key}`

const setBreakerCacheLru = (key: string, value: { record: CircuitBreakerRecord; cachedAt: number }): void => {
  if (breakerCache.has(key)) breakerCache.delete(key)
  else if (breakerCache.size >= BREAKER_CACHE_MAX_SIZE) {
    const oldest = breakerCache.keys().next().value
    if (oldest !== undefined) breakerCache.delete(oldest)
  }
  breakerCache.set(key, value)
}

const getBreakerCacheLru = (key: string): { record: CircuitBreakerRecord; cachedAt: number } | undefined => {
  const hit = breakerCache.get(key)
  if (!hit) return undefined
  breakerCache.delete(key)
  breakerCache.set(key, hit)
  return hit
}

const sweepExpiredHttpCounters = (now: number): void => {
  let scanned = 0
  for (const [k, entry] of httpCounters) {
    if (now >= entry.resetAt) httpCounters.delete(k)
    if (++scanned >= HTTP_COUNTERS_SWEEP_BATCH) break
  }
  if (httpCounters.size >= HTTP_COUNTERS_MAX_SIZE) {
    const oldest = httpCounters.keys().next().value
    if (oldest !== undefined) httpCounters.delete(oldest)
  }
}

export const runProviderFailover = async <P, T>(
  chain: readonly P[],
  isEligible: (err: unknown) => boolean,
  fn: (provider: P) => Promise<T>
): Promise<T> => {
  let lastErr: unknown
  for (let i = 0; i < chain.length; i++) {
    try {
      return await fn(chain[i]!)
    } catch (err) {
      lastErr = err
      if (i === chain.length - 1 || !isEligible(err)) throw err
    }
  }
  throw lastErr
}

export class ResilienceService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #getLimiter = (b: Bucket): RateLimiter => {
    const key = `${this.#corge.env.isDev ? 'dev' : 'prod'}:${b}`
    let limiter = limiters.get(key)
    if (!limiter) {
      limiter = new RateLimiter(b, () => this.#corge.config.limits.maxWaitMs)
      limiters.set(key, limiter)
    }
    return limiter
  }

  singleflight = <T>(key: string, fn: () => Promise<T>, opts?: SingleflightOptions): Promise<T> => {
    const scope = opts?.scope ?? 'tenant'
    const env = this.#corge.env
    const envTag = env.isDev ? 'dev' : 'prod'
    const activeUserId = scope === 'tenant' ? this.#corge.userId : undefined
    const scopedKey =
      scope === 'tenant'
        ? activeUserId
          ? `tenant:${envTag}:${activeUserId}:${key}`
          : `anon:${envTag}:${key}`
        : `global:${envTag}:${key}`

    const existing = inflight.get(scopedKey) as Promise<T> | undefined
    if (existing) return existing

    const exec =
      scope === 'global'
        ? () =>
            this.#corge.internals.context.run(
              { env, userId: this.#corge.config.auth.adminUserId, role: 'admin' },
              fn
            )
        : fn
    const promise = exec().finally(() => {
      inflight.delete(scopedKey)
    })
    inflight.set(scopedKey, promise)
    return promise
  }

  withConcurrencyLimit = async <T>(key: string, maxConcurrent: number, fn: () => Promise<T>): Promise<T> => {
    const cap = Math.max(1, maxConcurrent)
    const current = activeConcurrency.get(key) ?? 0
    if (current >= cap) {
      this.#corge.errors.httpError(
        429,
        `Concurrency limit (${cap}) exceeded for ${key}`,
        'CONCURRENCY_LIMIT_EXCEEDED',
        1_000
      )
    }
    activeConcurrency.set(key, current + 1)
    try {
      return await fn()
    } finally {
      const next = (activeConcurrency.get(key) ?? 1) - 1
      if (next <= 0) activeConcurrency.delete(key)
      else activeConcurrency.set(key, next)
    }
  }

  acquireLimit = async (bucket: Bucket, cost = 1): Promise<void> => {
    const waitMs = this.#getLimiter(bucket).acquire(cost)
    if (waitMs > this.#corge.config.limits.maxWaitMs) {
      this.#corge.errors.httpError(429, `Rate limit exceeded for ${bucket}`, 'RATE_LIMITED', waitMs)
    }
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs))
  }

  chargeLimit = async (bucket: Bucket, extra: number): Promise<void> => {
    this.#getLimiter(bucket).charge(extra)
  }

  syncLimit = async (bucket: Bucket, remaining?: number, max?: number): Promise<void> => {
    this.#getLimiter(bucket).sync(remaining, max)
  }

  acquireHttpLimit = (key: string, max = 300, windowMs = 60_000): void => {
    if (max <= 0) {
      this.#corge.errors.httpError(429, 'Rate limit exceeded', 'RATE_LIMITED', Math.max(1_000, windowMs))
    }
    const scopedKey = `${this.#corge.env.isDev ? 'd' : 'p'}:${key}`
    const now = Date.now()
    const existing = httpCounters.get(scopedKey)
    if (!existing || now >= existing.resetAt) {
      if (existing) httpCounters.delete(scopedKey)
      else if (httpCounters.size >= HTTP_COUNTERS_MAX_SIZE) {
        sweepExpiredHttpCounters(now)
      }
      httpCounters.set(scopedKey, { count: 1, resetAt: now + windowMs })
      return
    }
    if (existing.count >= max) {
      const retryAfterMs = Math.max(1_000, existing.resetAt - now)
      this.#corge.errors.httpError(429, 'Rate limit exceeded', 'RATE_LIMITED', retryAfterMs)
    }
    existing.count += 1
  }

  getCircuitBreakerState = async (
    breakerKey: CircuitBreakerKey,
    isDev: boolean = this.#corge.env.isDev,
    forceRefresh = false
  ): Promise<CircuitBreakerRecord> => {
    const cKey = breakerCacheKey(breakerKey, isDev)
    const now = Date.now()
    const hit = getBreakerCacheLru(cKey)
    if (!forceRefresh && hit && now - hit.cachedAt < BREAKER_CACHE_TTL_MS) {
      return hit.record
    }

    if (!CORGE_CONFIG.gcpProject) {
      const local: CircuitBreakerRecord = hit?.record ?? { state: 'CLOSED', failureCount: 0, firstFailureAt: 0, openedAt: 0 }
      setBreakerCacheLru(cKey, { record: local, cachedAt: now })
      return local
    }

    return this.singleflight(
      `breaker:read:${cKey}`,
      async () => {
        try {
          const snap = await withUnrefTimeout(this.#corge.db.firestore(isDev).doc(breakerDocPath(breakerKey)).get())
          const d = snap.data() as Partial<CircuitBreakerRecord> | undefined
          const record: CircuitBreakerRecord = {
            state: d?.state === 'OPEN' || d?.state === 'HALF_OPEN' ? d.state : 'CLOSED',
            failureCount: typeof d?.failureCount === 'number' ? d.failureCount : 0,
            firstFailureAt: typeof d?.firstFailureAt === 'number' ? d.firstFailureAt : 0,
            openedAt: typeof d?.openedAt === 'number' ? d.openedAt : 0
          }
          setBreakerCacheLru(cKey, { record, cachedAt: Date.now() })
          return record
        } catch {
          const fallback: CircuitBreakerRecord = { state: 'CLOSED', failureCount: 0, firstFailureAt: 0, openedAt: 0 }
          setBreakerCacheLru(cKey, { record: fallback, cachedAt: Date.now() })
          return fallback
        }
      },
      { scope: 'global' }
    )
  }

  resetCircuitBreaker = async (breakerKey: CircuitBreakerKey, isDev: boolean = this.#corge.env.isDev): Promise<void> => {
    const cKey = breakerCacheKey(breakerKey, isDev)
    const record: CircuitBreakerRecord = {
      state: 'CLOSED',
      failureCount: 0,
      firstFailureAt: 0,
      openedAt: 0,
      updatedAt: Date.now()
    }
    setBreakerCacheLru(cKey, { record, cachedAt: Date.now() })
    if (!CORGE_CONFIG.gcpProject) return
    await withUnrefTimeout(this.#corge.db.firestore(isDev).doc(breakerDocPath(breakerKey)).set(record)).catch(() => {})
  }

  #computeWindowFailureState = (prevFirst: number, prevCount: number, now: number): CircuitBreakerRecord => {
    const inWindow = prevFirst > 0 && now - prevFirst <= BREAKER_FAILURE_WINDOW_MS
    const failureCount = inWindow ? prevCount + 1 : 1
    const firstFailureAt = inWindow ? prevFirst : now
    const tripped = failureCount >= BREAKER_TRIP_THRESHOLD
    return {
      state: tripped ? 'OPEN' : 'CLOSED',
      failureCount,
      firstFailureAt,
      openedAt: tripped ? now : 0,
      updatedAt: now
    }
  }

  #nextFailureRecord = (
    prevState: CircuitBreakerStateName,
    prevFirst: number,
    prevCount: number,
    now: number
  ): CircuitBreakerRecord =>
    prevState === 'HALF_OPEN'
      ? {
          state: 'OPEN',
          failureCount: Math.max(BREAKER_TRIP_THRESHOLD, prevCount + 1),
          firstFailureAt: prevFirst || now,
          openedAt: now,
          updatedAt: now
        }
      : this.#computeWindowFailureState(prevFirst, prevCount, now)

  #recordBreakerFailure = async (breakerKey: CircuitBreakerKey, isDev: boolean): Promise<CircuitBreakerRecord> => {
    const cKey = breakerCacheKey(breakerKey, isDev)
    const now = Date.now()
    if (!CORGE_CONFIG.gcpProject) {
      const localPrev = getBreakerCacheLru(cKey)?.record
      const next = this.#nextFailureRecord(
        localPrev?.state ?? 'CLOSED',
        localPrev?.firstFailureAt ?? 0,
        localPrev?.failureCount ?? 0,
        now
      )
      setBreakerCacheLru(cKey, { record: next, cachedAt: now })
      return next
    }
    const db = this.#corge.db.firestore(isDev)
    const docRef = db.doc(breakerDocPath(breakerKey))

    try {
      const updated = await withUnrefTimeout(db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef)
        const d = snap.data() as Partial<CircuitBreakerRecord> | undefined
        const prevState: CircuitBreakerStateName =
          d?.state === 'OPEN' || d?.state === 'HALF_OPEN' ? d.state : 'CLOSED'
        const prevFirst = typeof d?.firstFailureAt === 'number' ? d.firstFailureAt : 0
        const prevCount = typeof d?.failureCount === 'number' ? d.failureCount : 0
        const next = this.#nextFailureRecord(prevState, prevFirst, prevCount, now)
        tx.set(docRef, next)
        return next
      }))
      setBreakerCacheLru(cKey, { record: updated, cachedAt: now })
      return updated
    } catch {
      const localPrev = getBreakerCacheLru(cKey)?.record
      const next = this.#nextFailureRecord(
        localPrev?.state ?? 'CLOSED',
        localPrev?.firstFailureAt ?? 0,
        localPrev?.failureCount ?? 0,
        now
      )
      setBreakerCacheLru(cKey, { record: next, cachedAt: now })
      return next
    }
  }

  #tryAcquireHalfOpenProbe = async (
    breakerKey: CircuitBreakerKey,
    targetIsDev: boolean,
    now: number
  ): Promise<'acquired' | 'closed' | 'denied'> => {
    const cKey = breakerCacheKey(breakerKey, targetIsDev)
    if (halfOpenProbes.has(cKey)) return 'denied'
    halfOpenProbes.add(cKey)
    if (!CORGE_CONFIG.gcpProject) return 'acquired'
    const db = this.#corge.db.firestore(targetIsDev)
    const docRef = db.doc(breakerDocPath(breakerKey))
    try {
      const outcome = await withUnrefTimeout(
        db.runTransaction(async (tx) => {
          const snap = await tx.get(docRef)
          const d = snap.data() as Partial<CircuitBreakerRecord> | undefined
          if (!d || d.state === 'CLOSED') return 'closed' as const
          if (d.state === 'OPEN' && now - (d.openedAt ?? 0) < BREAKER_OPEN_DURATION_MS) return 'denied' as const
          if (d.state === 'HALF_OPEN' && now - (d.probeStartedAt ?? d.updatedAt ?? 0) < BREAKER_HALF_OPEN_LEASE_MS) {
            return 'denied' as const
          }
          tx.set(docRef, { state: 'HALF_OPEN', probeStartedAt: now, updatedAt: now }, { merge: true })
          return 'acquired' as const
        })
      )
      if (outcome !== 'acquired') halfOpenProbes.delete(cKey)
      return outcome
    } catch {
      halfOpenProbes.delete(cKey)
      return 'denied'
    }
  }

  circuitBreaker = async <T>(
    breakerKey: CircuitBreakerKey,
    fn: () => Promise<T>,
    fallbackFn?: () => Promise<T>,
    opts?: { isDev?: boolean }
  ): Promise<T> => {
    const targetIsDev = opts?.isDev ?? this.#corge.env.isDev
    const cKey = breakerCacheKey(breakerKey, targetIsDev)
    let current = await this.getCircuitBreakerState(breakerKey, targetIsDev)
    const now = Date.now()
    let acquiredHalfOpenProbe = false

    if (current.state === 'OPEN' && now - current.openedAt < BREAKER_OPEN_DURATION_MS) {
      if (fallbackFn) return fallbackFn()
      throw new CircuitBreakerOpenError(breakerKey)
    }

    if (current.state === 'OPEN' || current.state === 'HALF_OPEN') {
      const probe = await this.#tryAcquireHalfOpenProbe(breakerKey, targetIsDev, now)
      if (probe === 'denied') {
        if (fallbackFn) return fallbackFn()
        throw new CircuitBreakerOpenError(breakerKey)
      }
      if (probe === 'closed') {
        current = { state: 'CLOSED', failureCount: 0, firstFailureAt: 0, openedAt: 0, updatedAt: now }
      } else {
        acquiredHalfOpenProbe = true
        current = { ...current, state: 'HALF_OPEN', probeStartedAt: now }
      }
      setBreakerCacheLru(cKey, { record: current, cachedAt: now })
    }

    try {
      const result = await fn()
      if (current.state === 'HALF_OPEN' || current.failureCount > 0) {
        await this.resetCircuitBreaker(breakerKey, targetIsDev)
      }
      return result
    } catch (err) {
      if (isUpstreamProviderError(err)) {
        await this.#recordBreakerFailure(breakerKey, targetIsDev)
        if (fallbackFn) return fallbackFn()
      } else if (acquiredHalfOpenProbe) {
        await this.resetCircuitBreaker(breakerKey, targetIsDev)
      }
      throw err
    } finally {
      if (acquiredHalfOpenProbe) halfOpenProbes.delete(cKey)
    }
  }
}
