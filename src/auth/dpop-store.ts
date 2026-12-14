import { createHash } from 'node:crypto'
import { Timestamp, type Firestore } from 'firebase-admin/firestore'
import type { EntryId } from '../db'
import { constantTimeEqual } from '../utils'
import type { DpopBindingRecord, DpopTokenTransport, OAuthProvider } from './schema'

export const DPOP_BINDINGS_COLLECTION = '_dpop_bindings'
export const DPOP_JTI_COLLECTION = '_dpop_jti'
export const OIDC_REPLAY_COLLECTION = '_oidc_replay'
export const OIDC_IDENTITIES_COLLECTION = '_oidc_identities'
export const STEP_UP_TICKETS_COLLECTION = '_step_up_tickets'
export const REFRESH_TOKENS_COLLECTION = '_refresh_tokens'
export const REFRESH_FAMILIES_COLLECTION = '_refresh_families'

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

export const isFirestoreAlreadyExistsError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown }
  if (rec.code === 6 || rec.code === '6' || rec.code === 'ALREADY_EXISTS' || rec.code === 'already-exists') {
    return true
  }
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : ''
  return msg.includes('already exists') || msg.includes('already_exists')
}

export const saveDpopBinding = async (
  db: Firestore,
  tokenHash: string,
  record: { userId: EntryId; jkt: string; transport: DpopTokenTransport; expiresAtMs: number }
): Promise<void> => {
  const now = Date.now()
  await db.collection(DPOP_BINDINGS_COLLECTION).doc(tokenHash).set({
    tokenHash,
    userId: record.userId,
    jkt: record.jkt,
    transport: record.transport,
    createdAtMs: now,
    expiresAtMs: record.expiresAtMs,
    expiresAt: Timestamp.fromMillis(record.expiresAtMs)
  })
}

export const getDpopBinding = async (
  db: Firestore,
  tokenHash: string
): Promise<DpopBindingRecord | null> => {
  const snap = await db.collection(DPOP_BINDINGS_COLLECTION).doc(tokenHash).get()
  if (!snap.exists) return null
  const raw = snap.data() as Record<string, unknown> | undefined
  if (!raw || typeof raw.jkt !== 'string' || !raw.jkt) return null
  const expiresAtMs = typeof raw.expiresAtMs === 'number' ? raw.expiresAtMs : undefined
  if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) return null
  const transport: DpopTokenTransport =
    raw.transport === 'dpop' || raw.transport === 'both' ? raw.transport : 'cookie'
  return {
    jkt: raw.jkt,
    transport,
    ...(typeof raw.userId === 'string' ? { userId: raw.userId } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {})
  }
}

export const deleteDpopBinding = async (db: Firestore, tokenHash: string): Promise<void> => {
  await db.collection(DPOP_BINDINGS_COLLECTION).doc(tokenHash).delete().catch(() => {})
}

export const deleteCollectionDocsByUser = async (
  db: Firestore,
  collectionName: string,
  userId: EntryId
): Promise<void> => {
  const col = db.collection(collectionName)
  if (typeof col.where !== 'function') return
  while (true) {
    const snap = await col.where('userId', '==', userId).limit(400).get()
    if (snap.empty) break
    if (typeof db.batch === 'function') {
      const batch = db.batch()
      for (const doc of snap.docs) batch.delete(doc.ref)
      await batch.commit()
    } else {
      await Promise.all(snap.docs.map((doc) => doc.ref.delete()))
    }
    if (snap.size < 400) break
  }
}

export const deleteUserDpopBindings = async (db: Firestore, userId: EntryId): Promise<void> => {
  await deleteCollectionDocsByUser(db, DPOP_BINDINGS_COLLECTION, userId).catch(() => {})
}

const createOnceAtomic = async (
  db: Firestore,
  docRef: FirebaseFirestore.DocumentReference,
  data: Record<string, unknown>
): Promise<'created' | 'exists'> => {
  if (typeof docRef.create === 'function') {
    try {
      await docRef.create(data)
      return 'created'
    } catch (err) {
      if (isFirestoreAlreadyExistsError(err)) return 'exists'
      throw err
    }
  }
  return db.runTransaction<'created' | 'exists'>(async (tx) => {
    const snap = await tx.get(docRef)
    if (snap.exists) return 'exists'
    tx.set(docRef, data)
    return 'created'
  })
}

export const claimDpopJti = async (
  db: Firestore,
  jkt: string,
  jti: string,
  ttlMs: number
): Promise<'claimed' | 'replayed'> => {
  const docId = sha256Hex(`${jkt}:${jti}`)
  const now = Date.now()
  const expiresAtMs = now + Math.max(10_000, ttlMs)
  const docRef = db.collection(DPOP_JTI_COLLECTION).doc(docId)
  const outcome = await createOnceAtomic(db, docRef, {
    jkt,
    jti,
    createdAtMs: now,
    expiresAtMs,
    expiresAt: Timestamp.fromMillis(expiresAtMs)
  })
  return outcome === 'created' ? 'claimed' : 'replayed'
}

export const consumeOidcIdToken = async (
  db: Firestore,
  provider: string,
  idToken: string,
  expMs: number
): Promise<'consumed' | 'replayed'> => {
  const docId = sha256Hex(`${provider}:${idToken}`)
  const now = Date.now()
  const expiresAtMs = Math.max(now + 60_000, expMs)
  const docRef = db.collection(OIDC_REPLAY_COLLECTION).doc(docId)
  const outcome = await createOnceAtomic(db, docRef, {
    provider,
    createdAtMs: now,
    expiresAtMs,
    expiresAt: Timestamp.fromMillis(expiresAtMs)
  })
  return outcome === 'created' ? 'consumed' : 'replayed'
}

export const unconsumeOidcIdToken = async (
  db: Firestore,
  provider: string,
  idToken: string
): Promise<void> => {
  const docId = sha256Hex(`${provider}:${idToken}`)
  const docRef = db.collection(OIDC_REPLAY_COLLECTION).doc(docId)
  if (typeof docRef.delete === 'function') await docRef.delete().catch(() => {})
}

export const buildOidcIdentityDocId = (issuer: string, sub: string): string =>
  sha256Hex(`${issuer.trim().toLowerCase()}|${sub.trim()}`)

export const resolveOidcIdentity = async (
  db: Firestore,
  issuer: string,
  sub: string
): Promise<{ userId: EntryId; provider: string; issuer: string; sub: string } | null> => {
  const docId = buildOidcIdentityDocId(issuer, sub)
  const snap = await db.collection(OIDC_IDENTITIES_COLLECTION).doc(docId).get()
  if (!snap.exists) return null
  const raw = snap.data() as Record<string, unknown> | undefined
  if (!raw || typeof raw.userId !== 'string' || !raw.userId) return null
  return {
    userId: raw.userId,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    issuer: typeof raw.issuer === 'string' ? raw.issuer : issuer,
    sub: typeof raw.sub === 'string' ? raw.sub : sub
  }
}

export const claimOidcIdentity = async (
  db: Firestore,
  opts: { issuer: string; sub: string; provider: OAuthProvider | string; userId: EntryId; overwriteIfOwnedBy?: EntryId }
): Promise<{ outcome: 'claimed'; userId: EntryId } | { outcome: 'exists'; userId: EntryId }> => {
  const docId = buildOidcIdentityDocId(opts.issuer, opts.sub)
  const docRef = db.collection(OIDC_IDENTITIES_COLLECTION).doc(docId)
  const now = Date.now()
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    if (snap.exists) {
      const existingUid = snap.data()?.userId
      if (typeof existingUid === 'string' && existingUid && existingUid !== opts.overwriteIfOwnedBy) {
        return { outcome: 'exists' as const, userId: existingUid }
      }
    }
    tx.set(docRef, {
      id: docId,
      issuer: opts.issuer,
      sub: opts.sub,
      provider: opts.provider,
      userId: opts.userId,
      createdAtMs: now,
      updatedAtMs: now
    })
    return { outcome: 'claimed' as const, userId: opts.userId }
  })
}

export const deleteUserOidcIdentities = async (db: Firestore, userId: EntryId): Promise<void> => {
  await deleteCollectionDocsByUser(db, OIDC_IDENTITIES_COLLECTION, userId).catch(() => {})
}

export const saveStepUpTicket = async (
  db: Firestore,
  ticketHash: string,
  record: { userId: EntryId; action: string; resource?: string; dpopJkt?: string; expiresAtMs: number }
): Promise<void> => {
  await db.collection(STEP_UP_TICKETS_COLLECTION).doc(ticketHash).set({
    id: ticketHash,
    userId: record.userId,
    action: record.action,
    ...(record.resource ? { resource: record.resource } : {}),
    ...(record.dpopJkt ? { dpopJkt: record.dpopJkt } : {}),
    createdAtMs: Date.now(),
    expiresAtMs: record.expiresAtMs,
    expiresAt: Timestamp.fromMillis(record.expiresAtMs)
  })
}

export const consumeStepUpTicketTx = async (
  db: Firestore,
  ticketHash: string,
  expected: { userId: EntryId; action: string; resource?: string; dpopJkt?: string }
): Promise<'valid' | 'invalid' | 'expired' | 'mismatch'> => {
  const docRef = db.collection(STEP_UP_TICKETS_COLLECTION).doc(ticketHash)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    if (!snap.exists) return 'invalid' as const
    const data = snap.data() as Record<string, unknown> | undefined
    if (!data) return 'invalid' as const
    const expiresAtMs = typeof data.expiresAtMs === 'number' ? data.expiresAtMs : 0
    if (expiresAtMs <= Date.now()) {
      tx.delete(docRef)
      return 'expired' as const
    }
    const uidOk = typeof data.userId === 'string' && constantTimeEqual(data.userId, expected.userId)
    const actionOk = typeof data.action === 'string' && constantTimeEqual(data.action, expected.action)
    const resourceOk =
      !expected.resource || (typeof data.resource === 'string' && constantTimeEqual(data.resource, expected.resource))
    const jktOk =
      !data.dpopJkt ||
      (typeof data.dpopJkt === 'string' &&
        typeof expected.dpopJkt === 'string' &&
        constantTimeEqual(data.dpopJkt, expected.dpopJkt))
    if (!uidOk || !actionOk || !resourceOk || !jktOk) return 'mismatch' as const
    tx.delete(docRef)
    return 'valid' as const
  })
}
