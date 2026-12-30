import type { Firestore } from 'firebase-admin/firestore'
import { CORGE_CONFIG } from '../config'
import { getFirestoreInstance, type EntryId } from '../db'
import type { CachedTokenEntry } from './schema'

export const REVOCATION_SYNC_TTL_MS = 3_000
export const AUTH_REVOCATIONS_DOC_PATH = '_system/auth_revocations'

export const tokenCache = new Map<string, CachedTokenEntry>()

export interface RevocationWatermarkState {
  lastSyncedAt: number
  revokedUsers: Record<string, number>
  revokedFamilies: Record<string, number>
  revokedSessions: Record<string, number>
}

export const revocationWatermarks: [RevocationWatermarkState, RevocationWatermarkState] = [
  { lastSyncedAt: 0, revokedUsers: {}, revokedFamilies: {}, revokedSessions: {} },
  { lastSyncedAt: 0, revokedUsers: {}, revokedFamilies: {}, revokedSessions: {} }
]

let bgSyncTimer: ReturnType<typeof setInterval> | null = null
const revocationSyncDbs: [Firestore | undefined, Firestore | undefined] = [undefined, undefined]

export const mergePrunedMap = (
  local: Record<string, number>,
  remote: Record<string, number> | undefined,
  cutoff: number
): Record<string, number> => {
  const merged: Record<string, number> = {}
  for (const [k, ts] of [...Object.entries(local), ...Object.entries(remote ?? {})]) {
    if (typeof ts === 'number' && ts >= cutoff) merged[k] = Math.max(merged[k] ?? 0, ts)
  }
  return merged
}

export const evictCachedUserTokens = (uid: EntryId, revokedAt?: number): void => {
  for (const [k, v] of tokenCache) {
    const tokenTime = v.authTimeMs ?? v.cachedAt
    if (v.uid === uid && (revokedAt === undefined || tokenTime <= revokedAt)) tokenCache.delete(k)
  }
}

export const evictCachedFamilyTokens = (familyId: string): void => {
  for (const [k, v] of tokenCache) if (v.familyId === familyId) tokenCache.delete(k)
}

export const evictCachedSessionTokens = (sid: string): void => {
  for (const [k, v] of tokenCache) if (v.sid === sid) tokenCache.delete(k)
}

export const syncRevocationsFromFirestore = async (
  db: Firestore,
  isDev: boolean,
  throwOnError = false
): Promise<Record<string, number>> => {
  const idx = isDev ? 1 : 0
  revocationSyncDbs[idx] = db
  const state = revocationWatermarks[idx]
  try {
    const snap = await db.doc(AUTH_REVOCATIONS_DOC_PATH).get()
    const raw = snap.data() as {
      revokedUsers?: Record<string, number>
      revokedFamilies?: Record<string, number>
      revokedSessions?: Record<string, number>
    } | undefined
    const retentionMs = Math.max(CORGE_CONFIG.auth.sessionExpiresInMs, CORGE_CONFIG.auth.refreshTokenTtlMs)
    const cutoff = Date.now() - retentionMs
    state.revokedUsers = mergePrunedMap(state.revokedUsers, raw?.revokedUsers, cutoff)
    state.revokedFamilies = mergePrunedMap(state.revokedFamilies, raw?.revokedFamilies, cutoff)
    state.revokedSessions = mergePrunedMap(state.revokedSessions, raw?.revokedSessions, cutoff)
    state.lastSyncedAt = Date.now()
    for (const [uid, revokedAt] of Object.entries(state.revokedUsers)) evictCachedUserTokens(uid, revokedAt)
    for (const fam of Object.keys(state.revokedFamilies)) evictCachedFamilyTokens(fam)
    for (const sid of Object.keys(state.revokedSessions)) evictCachedSessionTokens(sid)
    return state.revokedUsers
  } catch (err) {
    if (throwOnError) throw err
    return state.revokedUsers
  }
}

export const ensureBackgroundRevocationSync = (): void => {
  if (bgSyncTimer) return
  bgSyncTimer = setInterval(() => {
    const now = Date.now()
    for (const [k, v] of tokenCache) if (v.exp <= now) tokenCache.delete(k)
    if (tokenCache.size === 0) {
      if (bgSyncTimer) {
        clearInterval(bgSyncTimer)
        bgSyncTimer = null
      }
      return
    }
    for (const isDevSlot of [false, true] as const) {
      const idx = isDevSlot ? 1 : 0
      if (revocationWatermarks[idx].lastSyncedAt > 0) {
        void syncRevocationsFromFirestore(revocationSyncDbs[idx] ?? getFirestoreInstance(isDevSlot), isDevSlot, false)
      }
    }
  }, 2_000)
  bgSyncTimer.unref?.()
}

export const updateRevocationMapInFirestore = async (
  db: Firestore,
  field: 'revokedUsers' | 'revokedFamilies' | 'revokedSessions',
  key: string,
  opts?: { throwOnError?: boolean }
): Promise<number> => {
  let revokedAt = Date.now()
  const ttlMs = Math.max(CORGE_CONFIG.auth.sessionExpiresInMs, CORGE_CONFIG.auth.refreshTokenTtlMs)
  revocationWatermarks[0][field][key] = revokedAt
  revocationWatermarks[1][field][key] = revokedAt
  const docRef = db.doc(AUTH_REVOCATIONS_DOC_PATH)
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef)
      const now = Date.now()
      revokedAt = now
      const data = (snap.data() as Record<string, unknown> | undefined) ?? {}
      const cutoff = now - ttlMs
      const nextDoc: Record<string, unknown> = {
        revokedUsers: mergePrunedMap({}, data.revokedUsers as Record<string, number> | undefined, cutoff),
        revokedFamilies: mergePrunedMap({}, data.revokedFamilies as Record<string, number> | undefined, cutoff),
        revokedSessions: mergePrunedMap({}, data.revokedSessions as Record<string, number> | undefined, cutoff),
        updatedAt: now
      }
      ;(nextDoc[field] as Record<string, number>)[key] = now
      tx.set(docRef, nextDoc)
    })
    revocationWatermarks[0][field][key] = revokedAt
    revocationWatermarks[1][field][key] = revokedAt
  } catch (err) {
    console.error(`[auth] failed to persist ${field} watermark:`, err)
    if (opts?.throwOnError) throw err
  }
  return revokedAt
}

export const clearUserRevocationInFirestore = async (db: Firestore, uid: EntryId): Promise<void> => {
  delete revocationWatermarks[0].revokedUsers[uid]
  delete revocationWatermarks[1].revokedUsers[uid]
  const docRef = db.doc(AUTH_REVOCATIONS_DOC_PATH)
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef)
      const data = snap.data() as Record<string, unknown> | undefined
      const users = data?.revokedUsers as Record<string, number> | undefined
      if (!users || !(uid in users)) return
      const next = { ...users }
      delete next[uid]
      tx.set(docRef, { ...data, revokedUsers: next, updatedAt: Date.now() })
    })
  } catch {}
}

export const revokeUserRefreshFamiliesInFirestore = async (db: Firestore, uid: EntryId): Promise<void> => {
  const col = db.collection('_refresh_families')
  if (typeof col.where !== 'function') return
  const snap = await col.where('userId', '==', uid).limit(400).get().catch(() => null)
  if (snap && !snap.empty) {
    await Promise.all(snap.docs.map((d) => d.ref.set({ revoked: true, revokedAtMs: Date.now() }, { merge: true }).catch(() => {})))
  }
}

export const resetRevocationWatermarksForTest = (): void => {
  if (bgSyncTimer) {
    clearInterval(bgSyncTimer)
    bgSyncTimer = null
  }
  revocationSyncDbs[0] = undefined
  revocationSyncDbs[1] = undefined
  tokenCache.clear()
  for (const slot of revocationWatermarks) {
    slot.lastSyncedAt = 0
    slot.revokedUsers = {}
    slot.revokedFamilies = {}
    slot.revokedSessions = {}
  }
}
