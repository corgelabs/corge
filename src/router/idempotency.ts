import { createHash, randomUUID } from 'node:crypto'
import { Timestamp } from 'firebase-admin/firestore'
import { z } from 'zod'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import type { BaseRouteConfig } from './schema'

const HTTP_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const HTTP_IDEMPOTENCY_LEASE_MS = 185_000

export class RouterIdempotencyEngine {
  readonly #corge: Corge
  readonly #httpIdemCache = new Map<string, { response: unknown; expiresAtMs: number }>()

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #claimHttpIdem = async <T>(
    keyHash: string, cacheKey: string, routeKey: string, userId: EntryId, isDev: boolean
  ): Promise<{ hit: true; response: T } | { hit: false; leaseId: string }> => {
    const db = this.#corge.db.firestore(isDev)
    const docRef = db.collection('_idempotency').doc(keyHash)
    try {
      return await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef)
        const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined
        const now = Date.now()
        if (data?.status === 'completed' && typeof data.expiresAtMs === 'number' && data.expiresAtMs > now && 'response' in data) {
          this.#rememberHttpIdem(cacheKey, data.response, data.expiresAtMs)
          return { hit: true as const, response: data.response as T }
        }
        if (data?.status === 'in_progress' && typeof data.leaseUntilMs === 'number' && data.leaseUntilMs > now) {
          return this.#corge.errors.httpError(409, 'Request with this Idempotency-Key is already in progress', 'IDEMPOTENCY_CONFLICT')
        }
        const leaseId = randomUUID()
        const leaseUntilMs = now + HTTP_IDEMPOTENCY_LEASE_MS
        tx.set(docRef, {
          id: keyHash, routeKey, userId, status: 'in_progress', leaseId, leaseUntilMs,
          createdAt: new Date(now).toISOString(), expiresAtMs: leaseUntilMs, expiresAt: Timestamp.fromMillis(leaseUntilMs)
        })
        return { hit: false as const, leaseId }
      })
    } catch (err) {
      if (this.#corge.errors.isCorgeHttpException(err)) throw err
      return this.#corge.errors.httpError(503, 'Idempotency store unavailable', 'IDEMPOTENCY_UNAVAILABLE')
    }
  }

  #finalizeHttpIdem = async (
    db: FirebaseFirestore.Firestore, docRef: FirebaseFirestore.DocumentReference,
    leaseId: string, patch: Record<string, unknown> | null
  ): Promise<void> => {
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef)
        if (!snap.exists || snap.data()?.leaseId !== leaseId) return
        if (patch) tx.set(docRef, patch)
        else tx.delete(docRef)
      })
    } catch (err) {
      console.error('[router] failed to finalize _idempotency doc:', err)
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef)
        if (!snap.exists || snap.data()?.leaseId !== leaseId) return
        if (patch) tx.set(docRef, { ...patch, response: null, responseOmitted: true })
        else tx.delete(docRef)
      }).catch(() => {})
    }
  }

  withHttpIdempotency = async <T>(
    routeKey: string, dedupeKey: string, userId: EntryId, isDev: boolean, fn: () => Promise<T>
  ): Promise<T> => {
    const keyHash = createHash('sha256').update(`${routeKey}:${userId}:${dedupeKey}`).digest('hex').slice(0, 40)
    const cacheKey = `${isDev ? 'dev' : 'prod'}:${keyHash}`
    type BufferedResp = { __corgeResp: true; status: number; headers: Array<[string, string]>; body: ArrayBuffer }
    type StreamResp = { __corgeStream: true; response: Response; claimed: boolean }
    const raw = await this.#corge.internals.resilience.singleflight<T | BufferedResp | StreamResp>(
      `http_idem:${cacheKey}`,
      async () => {
        const memHit = this.#httpIdemCache.get(cacheKey)
        if (memHit && memHit.expiresAtMs > Date.now()) return memHit.response as T
        const claim = await this.#claimHttpIdem<T>(keyHash, cacheKey, routeKey, userId, isDev)
        if (claim.hit) return claim.response
        const db = this.#corge.db.firestore(isDev)
        const docRef = db.collection('_idempotency').doc(keyHash)
        try {
          const out = await fn()
          if (out instanceof Response) {
            await this.#finalizeHttpIdem(db, docRef, claim.leaseId, null)
            if (out.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
              return { __corgeStream: true, response: out, claimed: false }
            }
            return { __corgeResp: true, status: out.status, headers: [...out.headers.entries()], body: await out.arrayBuffer() }
          }
          const expiresAtMs = Date.now() + HTTP_IDEMPOTENCY_TTL_MS
          this.#rememberHttpIdem(cacheKey, out ?? null, expiresAtMs)
          await this.#finalizeHttpIdem(db, docRef, claim.leaseId, {
            id: keyHash, routeKey, userId, status: 'completed', leaseId: claim.leaseId, response: out ?? null,
            createdAt: new Date().toISOString(), expiresAtMs, expiresAt: Timestamp.fromMillis(expiresAtMs)
          })
          return out
        } catch (err) {
          await this.#finalizeHttpIdem(db, docRef, claim.leaseId, null)
          throw err
        }
      },
      { scope: 'tenant' }
    )
    if (raw && typeof raw === 'object' && '__corgeStream' in raw) {
      const s = raw as StreamResp
      if (s.claimed) this.#corge.errors.httpError(409, 'Streaming request already in progress', 'IDEMPOTENCY_CONFLICT')
      s.claimed = true
      return s.response as unknown as T
    }
    if (raw && typeof raw === 'object' && '__corgeResp' in raw) {
      const b = raw as BufferedResp
      return new Response(b.body.slice(0), { status: b.status, headers: b.headers }) as unknown as T
    }
    return raw as T
  }

  #rememberHttpIdem = (cacheKey: string, response: unknown, expiresAtMs: number): void => {
    if (this.#httpIdemCache.size >= 1_000) {
      const oldest = this.#httpIdemCache.keys().next().value
      if (oldest) this.#httpIdemCache.delete(oldest)
    }
    this.#httpIdemCache.set(cacheKey, { response, expiresAtMs })
  }
}

export interface UnifiedToolSchemaResult {
  schema: z.ZodType
  paramKeys: Set<string>
  queryKeys: Set<string>
}

const unwrapZodObject = (schema: z.ZodType | undefined): z.ZodObject<Record<string, z.ZodType>> | undefined => {
  let cur: unknown = schema
  for (let i = 0; i < 6 && cur; i++) {
    if (cur instanceof z.ZodObject) return cur as z.ZodObject<Record<string, z.ZodType>>
    const rec = cur as { unwrap?: () => unknown; in?: unknown }
    if (typeof rec.unwrap === 'function') cur = rec.unwrap()
    else if (rec.in) cur = rec.in
    else break
  }
  return undefined
}

/** Merges route `params`, `query`, and `input` Zod object shapes into a single flat tool schema, omitting `mcpStripFields`. */
export const buildUnifiedToolSchema = (
  cfg: Pick<BaseRouteConfig, 'params' | 'query' | 'input' | 'mcpStripFields'>
): UnifiedToolSchemaResult => {
  const paramKeys = new Set<string>()
  const queryKeys = new Set<string>()
  const stripSet = new Set(cfg.mcpStripFields ?? [])
  const mergedShape: Record<string, z.ZodType> = {}

  const addShape = (schema: z.ZodType | undefined, targetSet?: Set<string>) => {
    const obj = unwrapZodObject(schema)
    if (!obj) return false
    for (const [k, v] of Object.entries(obj.shape)) {
      if (stripSet.has(k)) continue
      mergedShape[k] = v
      targetSet?.add(k)
    }
    return true
  }

  const hasParams = addShape(cfg.params, paramKeys)
  const hasQuery = addShape(cfg.query, queryKeys)
  const hasObjInput = addShape(cfg.input)
  if (!hasParams && !hasQuery && cfg.input && !hasObjInput) return { schema: cfg.input, paramKeys, queryKeys }
  return { schema: z.object(mergedShape), paramKeys, queryKeys }
}

/** Splits a flat MCP/Agent tool argument object back into HTTP-equivalent `params`, `query`, and `input` bags. */
export const splitUnifiedToolInput = (
  raw: unknown,
  paramKeys: Set<string>,
  queryKeys: Set<string>,
  stripKeys?: ReadonlySet<string>
): { rawParams: Record<string, unknown>; rawQuery: Record<string, unknown>; rawBody: unknown } => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { rawParams: {}, rawQuery: {}, rawBody: raw }
  const rawParams: Record<string, unknown> = {}
  const rawQuery: Record<string, unknown> = {}
  const rawBody: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (stripKeys?.has(k)) continue
    if (paramKeys.has(k)) rawParams[k] = v
    else if (queryKeys.has(k)) rawQuery[k] = v
    else rawBody[k] = v
  }
  return { rawParams, rawQuery, rawBody }
}
