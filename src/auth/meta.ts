import type { Firestore } from 'firebase-admin/firestore'
import type { EntryId } from '../db'
import type { UserAuthMetaRecord } from './schema'
import { normalizeDate, parseLinkedProviders } from './utils'

export const getUserAuthMetaDoc = async (
  db: Firestore,
  uid: EntryId
): Promise<UserAuthMetaRecord | undefined> => {
  if (!uid) return undefined
  try {
    const snap = await db.collection('user_auth_meta').doc(uid).get()
    if (!snap.exists) return undefined
    const raw = snap.data() as Record<string, unknown> | undefined
    if (!raw || raw.deleted === true) return undefined
    const linkedProviders = parseLinkedProviders(raw.linkedProviders)
    return {
      ...(typeof raw.email === 'string' || raw.email === null ? { email: raw.email } : {}),
      ...(typeof raw.emailVerified === 'boolean' ? { emailVerified: raw.emailVerified } : {}),
      ...(typeof raw.name === 'string' || raw.name === null ? { name: raw.name } : {}),
      ...(typeof raw.avatarUrl === 'string' || raw.avatarUrl === null ? { avatarUrl: raw.avatarUrl } : {}),
      ...(typeof raw.recoveryEmail === 'string' || raw.recoveryEmail === null
        ? { recoveryEmail: raw.recoveryEmail }
        : {}),
      ...(typeof raw.recoveryEmailVerified === 'boolean'
        ? { recoveryEmailVerified: raw.recoveryEmailVerified }
        : {}),
      ...(linkedProviders.length > 0 ? { linkedProviders } : {}),
      ...(Array.isArray(raw.providerKeys) ? { providerKeys: raw.providerKeys.map(String) } : {}),
      createdAt: normalizeDate(raw.createdAt),
      updatedAt: normalizeDate(raw.updatedAt)
    }
  } catch {
    return undefined
  }
}

export const upsertUserAuthMetaDoc = async (
  db: Firestore,
  uid: EntryId,
  patch: Partial<UserAuthMetaRecord>
): Promise<UserAuthMetaRecord> => {
  const docRef = db.collection('user_auth_meta').doc(uid)
  const now = new Date()
  let merged: UserAuthMetaRecord = { ...patch, updatedAt: now }
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as Record<string, unknown>) : undefined
    const createdAt = existing?.createdAt ? normalizeDate(existing.createdAt, now) : now
    const existingProviders = parseLinkedProviders(existing?.linkedProviders, now)
    const nextProviders = patch.linkedProviders ?? existingProviders
    const providerKeys = Array.from(
      new Set([
        ...(Array.isArray(existing?.providerKeys) ? existing.providerKeys.map(String) : []),
        ...(patch.providerKeys ?? []),
        ...nextProviders.map((p) => `${p.provider}:${p.providerUserId}`)
      ])
    )
    const nextDoc: Record<string, unknown> = {
      id: uid,
      deleted: false,
      email: patch.email !== undefined ? patch.email : (existing?.email ?? null),
      emailVerified: patch.emailVerified !== undefined ? patch.emailVerified : Boolean(existing?.emailVerified),
      name: patch.name !== undefined ? patch.name : (existing?.name ?? null),
      avatarUrl: patch.avatarUrl !== undefined ? patch.avatarUrl : (existing?.avatarUrl ?? null),
      recoveryEmail: patch.recoveryEmail !== undefined ? patch.recoveryEmail : (existing?.recoveryEmail ?? null),
      recoveryEmailVerified:
        patch.recoveryEmailVerified !== undefined
          ? patch.recoveryEmailVerified
          : Boolean(existing?.recoveryEmailVerified),
      linkedProviders: nextProviders,
      providerKeys,
      createdAt,
      updatedAt: now
    }
    tx.set(docRef, nextDoc, { merge: true })
    merged = {
      email: nextDoc.email as string | null,
      emailVerified: nextDoc.emailVerified as boolean,
      name: nextDoc.name as string | null,
      avatarUrl: nextDoc.avatarUrl as string | null,
      recoveryEmail: nextDoc.recoveryEmail as string | null,
      recoveryEmailVerified: nextDoc.recoveryEmailVerified as boolean,
      linkedProviders: nextProviders,
      providerKeys,
      createdAt,
      updatedAt: now
    }
  })
  return merged
}
