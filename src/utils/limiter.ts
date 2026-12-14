import { CORGE_CONFIG } from '../config'
import type { Bucket } from './schema'

/**
 * O(1) amortized sliding-window rate limiter backed by a dynamically sized Float64Array ring buffer.
 */
export class RateLimiter {
  #buf: Float64Array
  #head = 0
  #size = 0
  #maxOverride?: number
  #remoteRemaining?: number
  #remoteResetAt = 0
  readonly #bucket: Bucket
  readonly #getMaxWaitMs: () => number

  constructor(bucket: Bucket, getMaxWaitMs: () => number) {
    this.#bucket = bucket
    this.#getMaxWaitMs = getMaxWaitMs
    const initialCap = Math.max(16, Math.min(4096, (CORGE_CONFIG.limits.buckets[bucket]?.max ?? 64) * 2))
    this.#buf = new Float64Array(initialCap)
  }

  #ensureCapacity = (required: number): void => {
    if (required <= this.#buf.length) return
    let nextCap = this.#buf.length
    while (nextCap < required) nextCap *= 2
    const nextBuf = new Float64Array(nextCap)
    for (let i = 0; i < this.#size; i++) {
      nextBuf[i] = this.#buf[(this.#head + i) % this.#buf.length]!
    }
    this.#buf = nextBuf
    this.#head = 0
  }

  #at = (idx: number): number => this.#buf[(this.#head + idx) % this.#buf.length]!

  #push = (ts: number): void => {
    this.#ensureCapacity(this.#size + 1)
    this.#buf[(this.#head + this.#size) % this.#buf.length] = ts
    this.#size += 1
  }

  #evictExpired = (now: number, windowMs: number): void => {
    const cutoff = now - windowMs
    while (this.#size > 0 && this.#buf[this.#head]! <= cutoff) {
      this.#head = (this.#head + 1) % this.#buf.length
      this.#size -= 1
    }
    if (now >= this.#remoteResetAt) this.#remoteRemaining = undefined
  }

  acquire = (units = 1): number => {
    const now = Date.now()
    const base = CORGE_CONFIG.limits.buckets[this.#bucket]
    const windowMs = base.windowMs
    const safeMax = Math.max(1, this.#maxOverride ?? base.max)
    this.#evictExpired(now, windowMs)

    const needed = Number.isFinite(units) ? Math.min(safeMax, Math.max(1, Math.floor(units))) : 1
    let lastAt = now
    if (this.#remoteRemaining !== undefined && this.#remoteRemaining < needed) {
      lastAt = Math.max(lastAt, this.#remoteResetAt)
    }

    const planned: number[] = new Array<number>(needed)
    for (let i = 0; i < needed; i++) {
      const virtualLen = this.#size + i
      let windowReady = now
      if (virtualLen >= safeMax) {
        const refIdx = virtualLen - safeMax
        const refTs = refIdx < this.#size ? this.#at(refIdx) : planned[refIdx - this.#size]!
        windowReady = refTs + windowMs
      }
      lastAt = Math.max(lastAt, windowReady)
      planned[i] = lastAt
    }

    const waitMs = Math.max(0, lastAt - now)
    if (waitMs <= this.#getMaxWaitMs()) {
      this.#ensureCapacity(this.#size + needed)
      for (let i = 0; i < needed; i++) this.#push(planned[i]!)
      if (this.#remoteRemaining !== undefined) {
        this.#remoteRemaining = Math.max(0, this.#remoteRemaining - needed)
      }
    }
    return waitMs
  }

  charge = (units: number): void => {
    const base = CORGE_CONFIG.limits.buckets[this.#bucket]
    const safeMax = Math.max(1, this.#maxOverride ?? base.max)
    const safeUnits = Number.isFinite(units) ? Math.min(safeMax, Math.floor(units)) : 0
    if (safeUnits <= 0) return
    const now = Date.now()
    const ts = this.#size > 0 ? Math.max(now, this.#at(this.#size - 1)) : now
    this.#ensureCapacity(this.#size + safeUnits)
    for (let i = 0; i < safeUnits; i++) this.#push(ts)
    if (this.#remoteRemaining !== undefined) {
      this.#remoteRemaining = Math.max(0, this.#remoteRemaining - safeUnits)
    }
  }

  sync = (remaining?: number, limit?: number): void => {
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) this.#maxOverride = Math.floor(limit)
    if (remaining === undefined || !Number.isFinite(remaining)) return
    const now = Date.now()
    this.#remoteRemaining = Math.max(0, remaining)
    this.#remoteResetAt = now + (remaining === 0 ? 5_000 : 10_000)
  }
}
