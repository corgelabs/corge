import { FieldValue, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore'
import type { StepRunner } from '../tasks'
import { collectionRegistry, getCollectionDef, type CollectionDefinition, type DbCallContext, type EntryId } from './schema'
import { buildScopedCollectionQuery, drainQueryBatchDelete, resolveJunction, runChunked } from './utils'

export interface ErasureDeps {
  firestore: () => Firestore
  bucket: () => { deleteFiles: (opts: { prefix: string }) => Promise<unknown> }
  hardDelete: (collection: string, id: EntryId, ctx?: DbCallContext) => Promise<unknown>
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
        const raw = d.data()
        const currentIds: string[] = Array.isArray(raw[userIdsField]) ? raw[userIdsField] : []
        if (def.userRelation?.deleteWhenEmpty && currentIds.filter((u) => u !== userId).length === 0) {
          await deps.hardDelete(name, d.id, { bypassRbac: true })
        } else {
          await db.collection(name).doc(d.id).update({ [userIdsField]: FieldValue.arrayRemove(userId), updatedAt: new Date() })
        }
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
  await drainQueryBatchDelete(db, db.collection('_idempotency').where('userId', '==', userId))
  return total
}

export const cascadeEraseUserCollections = async (
  deps: ErasureDeps,
  userId: EntryId,
  step: StepRunner
): Promise<{ erasedFiles: number; erasedChats: number; erasedCollections: Record<string, number> }> => {
  const erasedFiles = await step('erase-files', () => eraseOwnedEntries(deps, 'file', userId))
  const erasedChats = await step('erase-chats', async () => {
    const count = await eraseOwnedEntries(deps, 'chat', userId)
    const db = deps.firestore()
    await drainQueryBatchDelete(db, db.collectionGroup('messages').where('userId', '==', userId)).catch(() => 0)
    return count
  })

  const erasedCollections: Record<string, number> = {}
  const db = deps.firestore()

  for (const [name, def] of collectionRegistry) {
    if (name === 'file' || name === 'chat') continue
    const rel = def.userRelation?.type ?? '1:N'
    if (rel === 'global') continue

    erasedCollections[name] = await step(`erase-${name}`, async () => {
      if (rel === '1:1' || rel === '1:N' || rel === 'N:1') return eraseOwnedEntries(deps, name, userId)
      if (rel === 'M:N' && def.userRelation?.junction) {
        const { collection: jCol, userField } = resolveJunction(name, def.userRelation.junction)
        return drainQueryBatchDelete(db, db.collection(jCol).where(userField, '==', userId))
      }
      return eraseManyToManyArray(deps, name, def, userId)
    })
  }

  await step('erase-tasks', () => eraseUserTasksAndIdempotency(deps, userId))

  return { erasedFiles, erasedChats, erasedCollections }
}
