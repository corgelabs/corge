import type { Firestore } from 'firebase-admin/firestore'
import type { EntryId } from '../db'
import { normalizeDate } from '../utils'
import type { LinkedProvider, OAuthProvider, UserAuthMetaRecord } from './schema'
import { parseLinkedProviders } from './utils'

export const getUserAuthMetaDoc = async (
  db: Firestore,
  uid: EntryId
): Promise<UserAuthMetaRecord | undefined> => {
  if (!uid) return undefined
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
    const baseProviderKeys =
      patch.providerKeys !== undefined
        ? patch.providerKeys
        : patch.linkedProviders !== undefined
          ? []
          : Array.isArray(existing?.providerKeys)
            ? existing.providerKeys.map(String)
            : []
    const providerKeys = Array.from(
      new Set([...baseProviderKeys, ...nextProviders.map((p) => `${p.provider}:${p.providerUserId}`)])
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

export const linkSocialProviderMetaDoc = async (
  db: Firestore,
  uid: EntryId,
  opts: {
    provider: OAuthProvider
    providerUserId: string
    providerEmail?: string | null
    email?: string | null
    emailVerified: boolean
    name?: string | null
    avatarUrl?: string | null
    resetOnTakeover: boolean
  }
): Promise<void> => {
  const docRef = db.collection('user_auth_meta').doc(uid)
  const now = new Date()
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists && snap.data()?.deleted !== true ? (snap.data() as Record<string, unknown>) : undefined
    const createdAt = existing?.createdAt ? normalizeDate(existing.createdAt, now) : now
    const prevProviders = opts.resetOnTakeover ? [] : parseLinkedProviders(existing?.linkedProviders, now)
    const prevEntry = prevProviders.find(
      (p) => p.provider === opts.provider && p.providerUserId === opts.providerUserId
    )
    const nextProviders: LinkedProvider[] = [
      ...prevProviders.filter((p) => !(p.provider === opts.provider && p.providerUserId === opts.providerUserId)),
      {
        provider: opts.provider,
        providerUserId: opts.providerUserId,
        ...(opts.providerEmail ? { email: opts.providerEmail } : {}),
        linkedAt: prevEntry?.linkedAt ?? now
      }
    ]
    const providerKeys = Array.from(new Set(nextProviders.map((p) => `${p.provider}:${p.providerUserId}`)))
    tx.set(
      docRef,
      {
        id: uid,
        deleted: false,
        email: opts.email ?? (existing?.email as string | null | undefined) ?? null,
        emailVerified: opts.emailVerified,
        name: opts.name ?? (existing?.name as string | null | undefined) ?? null,
        ...(opts.avatarUrl || existing?.avatarUrl
          ? { avatarUrl: opts.avatarUrl ?? (existing?.avatarUrl as string | null) ?? null }
          : {}),
        ...(opts.resetOnTakeover
          ? { recoveryEmail: null, recoveryEmailVerified: false }
          : {
              recoveryEmail: (existing?.recoveryEmail as string | null | undefined) ?? null,
              recoveryEmailVerified: Boolean(existing?.recoveryEmailVerified)
            }),
        linkedProviders: nextProviders,
        providerKeys,
        createdAt,
        updatedAt: now
      },
      { merge: true }
    )
  })
}
