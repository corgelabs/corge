import type { Firestore, QueryDocumentSnapshot } from 'firebase-admin/firestore'
import type { StepRunner } from '../tasks'
import { collectionRegistry, getCollectionDef, type CollectionDefinition, type DbCallContext, type EntryId } from './schema'
import { buildScopedCollectionQuery, drainQueryBatchDelete, resolveJunction, runChunked } from './utils'

export interface ErasureBucketFile {
  name: string
  delete: (opts?: { ignoreNotFound?: boolean }) => Promise<unknown>
}

export interface ErasureBucket {
  deleteFiles: (opts: { prefix: string }) => Promise<unknown>
  getFiles?: (opts: {
    prefix?: string
    autoPaginate?: boolean
    maxResults?: number
    pageToken?: string
  }) => Promise<readonly [readonly ErasureBucketFile[], ...unknown[]]>
}

export interface ErasureDeps {
  firestore: () => Firestore
  bucket: () => ErasureBucket
  hardDelete: (collection: string, id: EntryId, ctx?: DbCallContext) => Promise<unknown>
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const deleteMatchingBucketFiles = async (
  bucket: ErasureBucket,
  prefix: string,
  matcher: RegExp
): Promise<void> => {
  if (typeof bucket.getFiles !== 'function') return
  let pageToken: string | undefined
  while (true) {
    const res = await bucket.getFiles({
      prefix,
      autoPaginate: false,
      maxResults: 500,
      ...(pageToken ? { pageToken } : {})
    })
    const files = res[0] ?? []
    const matched = files.filter((f) => matcher.test(f.name))
    if (matched.length > 0) {
      await runChunked(matched, (f) => f.delete({ ignoreNotFound: true }), 25)
    }
    const next = res[1]
    const nextToken =
      next && typeof next === 'object' && 'pageToken' in next && typeof (next as { pageToken?: unknown }).pageToken === 'string'
        ? (next as { pageToken: string }).pageToken
        : undefined
    if (!nextToken) break
    pageToken = nextToken
  }
}

export const eraseOwnedEntries = async (deps: ErasureDeps, name: string, userId: EntryId): Promise<number> => {
  const def = getCollectionDef(name)
  const db = deps.firestore()
  if ((def.userRelation?.type ?? '1:N') === '1:1' && (def.userRelation?.userField ?? 'id') === 'id') {
    const snap = await db.collection(name).doc(userId).get()
    if (!snap.exists) return 0
    await deps.hardDelete(name, userId, { bypassRbac: true })
    return 1
  }
  let total = 0
  let lastDoc: QueryDocumentSnapshot | undefined
  const baseQuery = buildScopedCollectionQuery(db.collection(name), name, userId, undefined, undefined).select()
  while (true) {
    const snap = await (lastDoc ? baseQuery.startAfter(lastDoc) : baseQuery).limit(500).get()
    if (snap.empty) break
    await runChunked(snap.docs, (d) => deps.hardDelete(name, d.id, { bypassRbac: true }), 25)
    total += snap.size
    if (snap.size < 500) break
    lastDoc = snap.docs[snap.docs.length - 1]
  }
  return total
}

const eraseManyToManyArray = async (
  deps: ErasureDeps,
  name: string,
  def: CollectionDefinition<any>,
  userId: EntryId
): Promise<number> => {
  const db = deps.firestore()
  const userIdsField = def.userRelation?.userIdsField ?? 'userIds'
  const baseQuery = db.collection(name).where(userIdsField, 'array-contains', userId)
  let total = 0
  let lastDoc: QueryDocumentSnapshot | undefined
  while (true) {
    const snap = await (lastDoc ? baseQuery.startAfter(lastDoc) : baseQuery).limit(500).get()
    if (snap.empty) break
    await runChunked(
      snap.docs,
      async (d) => {
        const docRef = db.collection(name).doc(d.id)
        const shouldHardDelete = await db.runTransaction(async (tx) => {
          const curSnap = await tx.get(docRef)
          if (!curSnap.exists) return false
          const curData = curSnap.data() ?? {}
          const currentIds: string[] = Array.isArray(curData[userIdsField]) ? curData[userIdsField] : []
          const remaining = currentIds.filter((u) => u !== userId)
          if (def.userRelation?.deleteWhenEmpty && remaining.length === 0) {
            if (!def.onHardDelete) {
              tx.delete(docRef)
              return false
            }
            tx.update(docRef, { deleted: true, updatedAt: new Date() })
            return true
          }
          tx.update(docRef, { [userIdsField]: remaining, updatedAt: new Date() })
          return false
        })
        if (shouldHardDelete) await deps.hardDelete(name, d.id, { bypassRbac: true })
      },
      25
    )
    total += snap.size
    if (snap.size < 500) break
    lastDoc = snap.docs[snap.docs.length - 1]
  }
  return total
}

const eraseUserTasksAndIdempotency = async (deps: ErasureDeps, userId: EntryId): Promise<number> => {
  const db = deps.firestore()
  const bucket = deps.bucket()
  const baseQuery = db.collection('_tasks').where('userId', '==', userId)
  let total = 0
  let lastDoc: QueryDocumentSnapshot | undefined
  while (true) {
    const snap = await (lastDoc ? baseQuery.startAfter(lastDoc) : baseQuery).limit(500).get()
    if (snap.empty) break
    const docsToDelete = snap.docs.filter((d) => d.data().workflowName !== 'erase-user' || d.data().status !== 'running')
    await runChunked(
      docsToDelete,
      (d) => Promise.all([d.ref.delete(), bucket.deleteFiles({ prefix: `_tasks/${d.id}/` }).catch(() => {})]),
      25
    )
    total += snap.size
    if (snap.size < 500) break
    lastDoc = snap.docs[snap.docs.length - 1]
  }
  await Promise.all([
    drainQueryBatchDelete(db, db.collection('_idempotency').where('userId', '==', userId)),
    drainQueryBatchDelete(db, db.collection('_dpop_bindings').where('userId', '==', userId)),
    drainQueryBatchDelete(db, db.collection('_refresh_tokens').where('userId', '==', userId)),
    drainQueryBatchDelete(db, db.collection('_refresh_families').where('userId', '==', userId)),
    drainQueryBatchDelete(db, db.collection('_oidc_identities').where('userId', '==', userId)),
    drainQueryBatchDelete(db, db.collection('_step_up_tickets').where('userId', '==', userId))
  ])
  return total
}

const eraseManyToManyJunction = async (
  deps: ErasureDeps,
  name: string,
  def: CollectionDefinition<any>,
  userId: EntryId
): Promise<number> => {
  const db = deps.firestore()
  const { collection: jCol, userField, targetField } = resolveJunction(name, def.userRelation!.junction!)
  const jDef = collectionRegistry.get(jCol)
  let total = 0
  while (true) {
    const snap = await db.collection(jCol).where(userField, '==', userId).limit(400).get()
    if (snap.empty) break
    const byTarget = new Map<string, QueryDocumentSnapshot[]>()
    const orphanDocs: QueryDocumentSnapshot[] = []
    for (const doc of snap.docs) {
      const tid = doc.data()?.[targetField]
      if (def.userRelation?.deleteWhenEmpty && typeof tid === 'string' && tid) {
        const list = byTarget.get(tid) ?? []
        list.push(doc)
        byTarget.set(tid, list)
      } else orphanDocs.push(doc)
    }
    const deleteJunctionDoc = (doc: QueryDocumentSnapshot) =>
      jDef?.onHardDelete ? deps.hardDelete(jCol, doc.id, { bypassRbac: true }) : doc.ref.delete()
    await runChunked(orphanDocs, deleteJunctionDoc, 25)
    await runChunked(
      [...byTarget.entries()],
      async ([targetId, userDocs]) => {
        for (const extra of userDocs.slice(1)) await deleteJunctionDoc(extra)
        const anchor = userDocs[0]!
        const targetRef = db.collection(name).doc(targetId)
        const membersQuery = db
          .collection(jCol)
          .where(targetField, '==', targetId)
          .where('deleted', '==', false)
          .limit(userDocs.length + 2)
        const outcome = await db.runTransaction(async (tx) => {
          const members = await tx.get(membersQuery)
          const hasOtherMember = members.docs.some((m) => m.data()?.[userField] !== userId)
          if (hasOtherMember) {
            if (!jDef?.onHardDelete) { tx.delete(anchor.ref); return { deleteTarget: false, anchorDeleted: true } }
            return { deleteTarget: false, anchorDeleted: false }
          }
          const targetSnap = await tx.get(targetRef)
          if (targetSnap.exists) tx.update(targetRef, { deleted: true, updatedAt: new Date() })
          return { deleteTarget: true, anchorDeleted: false }
        })
        if (outcome.deleteTarget) await deps.hardDelete(name, targetId, { bypassRbac: true })
        if (!outcome.anchorDeleted) await deleteJunctionDoc(anchor)
      },
      25
    )
    total += snap.size
    if (snap.size < 400) break
  }
  return total
}

export const cascadeEraseUserCollections = async (
  deps: ErasureDeps,
  userId: EntryId,
  step: StepRunner
): Promise<{ erasedFiles: number; erasedChats: number; erasedCollections: Record<string, number> }> => {
  const erasedFiles = await step('erase-files', async () => {
    const count = await eraseOwnedEntries(deps, 'file', userId)
    const bucket = deps.bucket()
    const escapedUid = escapeRegex(userId)
    await Promise.all([
      deleteMatchingBucketFiles(bucket, `${userId}_`, new RegExp(`^${escapedUid}_[a-f0-9]{24}$`)),
      deleteMatchingBucketFiles(bucket, `_trash/${userId}_`, new RegExp(`^_trash/${escapedUid}_[a-f0-9]{24}_\\d+$`))
    ])
    return count
  })
  const erasedChats = await step('erase-chats', async () => {
    const count = await eraseOwnedEntries(deps, 'chat', userId)
    const db = deps.firestore()
    if (typeof db.collectionGroup === 'function') {
      await drainQueryBatchDelete(db, db.collectionGroup('messages').where('userId', '==', userId))
    }
    return count
  })

  const erasedCollections: Record<string, number> = {}
  const entries = [...collectionRegistry.entries()].filter(([name, def]) => {
    if (name === 'file' || name === 'chat') return false
    return (def.userRelation?.type ?? '1:N') !== 'global'
  })
  const ordered = [
    ...entries.filter(([, def]) => def.userRelation?.type === 'M:N' && Boolean(def.userRelation?.junction)),
    ...entries.filter(([, def]) => !(def.userRelation?.type === 'M:N' && Boolean(def.userRelation?.junction)))
  ]

  for (const [name, def] of ordered) {
    const rel = def.userRelation?.type ?? '1:N'
    erasedCollections[name] = await step(`erase-${name}`, async () => {
      if (rel === '1:1' || rel === '1:N' || rel === 'N:1') return eraseOwnedEntries(deps, name, userId)
      if (rel === 'M:N' && def.userRelation?.junction) {
        return eraseManyToManyJunction(deps, name, def, userId)
      }
      return eraseManyToManyArray(deps, name, def, userId)
    })
  }

  await step('erase-tasks', () => eraseUserTasksAndIdempotency(deps, userId))

  return { erasedFiles, erasedChats, erasedCollections }
}
