import { Agent } from 'node:https'
import { getApps, initializeApp } from 'firebase-admin/app'
import { FieldPath, getFirestore, Timestamp, type Firestore } from 'firebase-admin/firestore'
import { getStorage } from 'firebase-admin/storage'
import { CORGE_CONFIG, type DbAction, type DbRole } from '../config'
import type { Corge } from '../index'
import { NonRetryableError } from '../utils'
import {
  collectionRegistry,
  getCollectionDef,
  getEffectiveRbac,
  type CollectionName,
  type DbListOptions,
  type SelectModel,
  type UserRelationConfig
} from './schema'

export type StorageBucket = ReturnType<ReturnType<typeof getStorage>['bucket']>

const dbs: [Firestore | undefined, Firestore | undefined] = [undefined, undefined]
const buckets: [StorageBucket | undefined, StorageBucket | undefined] = [undefined, undefined]

export const ensureFirebaseApp = (): void => {
  if (!getApps().length) {
    initializeApp({
      projectId: CORGE_CONFIG.gcpProject,
      storageBucket: CORGE_CONFIG.storageBuckets.prod,
      serviceAccountId: CORGE_CONFIG.serviceAccount,
      httpAgent: new Agent({ keepAlive: true })
    })
  }
}

export const getFirestoreInstance = (isDev: boolean): Firestore => {
  ensureFirebaseApp()
  const idx = isDev ? 1 : 0
  if (!dbs[idx]) {
    const db = getFirestore(isDev ? CORGE_CONFIG.firestoreDbs.dev : CORGE_CONFIG.firestoreDbs.prod)
    try {
      db.settings({ ignoreUndefinedProperties: true })
    } catch {}
    dbs[idx] = db
  }
  return dbs[idx]!
}

export const getBucketInstance = (isDev: boolean): StorageBucket => {
  ensureFirebaseApp()
  const idx = isDev ? 1 : 0
  if (!buckets[idx]) {
    buckets[idx] = getStorage().bucket(isDev ? CORGE_CONFIG.storageBuckets.dev : CORGE_CONFIG.storageBuckets.prod)
  }
  return buckets[idx]!
}

export const isSafeFirestoreDocId = (id: string): boolean => {
  if (!id || id.length > 256) return false
  if (id === '.' || id === '..' || id.includes('/') || id.includes('\0')) return false
  if (id.startsWith('__') && id.endsWith('__')) return false
  return true
}

export const isFirestoreAlreadyExistsError = (err: unknown): boolean => {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  return (
    code === 6 ||
    (typeof code === 'string' && code.toLowerCase() === 'already-exists') ||
    (err instanceof Error && err.message.includes('ALREADY_EXISTS'))
  )
}

export const isFirestoreNotFoundError = (err: unknown): boolean => {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  return (
    code === 5 ||
    (typeof code === 'string' && code.toLowerCase() === 'not-found') ||
    (err instanceof Error && err.message.includes('NOT_FOUND'))
  )
}

export const isFirestoreFailedPreconditionError = (err: unknown): boolean => {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  return (
    code === 9 ||
    (typeof code === 'string' && code.toLowerCase() === 'failed-precondition') ||
    (err instanceof Error && /FAILED_PRECONDITION|requires an index/i.test(err.message))
  )
}

export const resolveJunction = (collection: string, j: NonNullable<UserRelationConfig['junction']>) => ({
  collection: j.collection,
  userField: j.userField ?? 'userId',
  targetField: j.targetField ?? `${collection}Id`
})

export const hasAction = (actions: readonly DbAction[] | undefined, target: DbAction): boolean =>
  Boolean(actions && (actions.includes('*') || actions.includes(target)))

export const resolveAllowedScope = (collection: string, role: DbRole, action: DbAction): 'any' | 'own' | 'none' => {
  const rbac = getEffectiveRbac(collection)
  const roleScopes = rbac[role]
  if (!roleScopes) return 'none'
  if (hasAction(roleScopes.any, action)) return 'any'
  if (hasAction(roleScopes.own, action)) return 'own'
  return 'none'
}

export const normalizeDates = (val: unknown): unknown => {
  if (val instanceof Timestamp) return val.toDate()
  if (Array.isArray(val)) return val.map(normalizeDates)
  if (val && typeof val === 'object' && !(val instanceof Date)) {
    return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, normalizeDates(v)]))
  }
  return val
}

export const fromFirestoreDoc = <T extends CollectionName>(
  c: T,
  id: string,
  raw: Record<string, unknown>,
  partial = false
): SelectModel<T> => {
  const norm = normalizeDates({ ...raw, id }) as Record<string, unknown>
  const schema = getCollectionDef(c).schema
  if (!partial) return schema.parse(norm) as SelectModel<T>
  const shape = schema.shape as Record<string, unknown>
  const mask: Record<string, true> = {}
  for (const key of Object.keys(norm)) {
    if (key in shape) mask[key] = true
  }
  return schema.pick(mask).partial().parse(norm) as SelectModel<T>
}

export const projectSelectedFields = <T extends Record<string, unknown>>(
  docs: T[],
  select: readonly (string | symbol | number)[] | undefined
): T[] => {
  if (!select?.length) return docs
  const keep = new Set(['id', ...select.map(String)])
  return docs.map((doc) => Object.fromEntries(Object.entries(doc).filter(([k]) => keep.has(k))) as T)
}

export const clampListLimit = (limit: number | undefined, fallback: number): number =>
  typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : fallback

export const stripImmutableUpdateFields = (
  collection: string,
  data: unknown,
  allowSystemFields = false
): Record<string, unknown> => {
  const def = getCollectionDef(collection)
  const ownerField = def.userRelation?.userField ?? 'userId'
  const userIdsField = def.userRelation?.userIdsField ?? 'userIds'
  const raw = (data ?? {}) as Record<string, unknown>
  const {
    id: _id,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    deleted: _deleted,
    userId: _userId,
    [ownerField]: _ownerField,
    ...mutableData
  } = raw
  if (def.userRelation?.type === 'M:N' && !allowSystemFields) {
    delete mutableData[userIdsField]
  }
  if (!allowSystemFields) {
    for (const [targetName, targetDef] of collectionRegistry.entries()) {
      if (targetDef.userRelation?.type !== 'M:N' || !targetDef.userRelation.junction) continue
      const j = resolveJunction(targetName, targetDef.userRelation.junction)
      if (j.collection === collection) {
        delete mutableData[j.targetField]
        delete mutableData[j.userField]
      }
    }
  }
  if (allowSystemFields && raw.deleted !== undefined) {
    mutableData.deleted = raw.deleted
  }
  const parsed = def.schema.partial().parse(mutableData) as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(mutableData)
      .filter((k) => mutableData[k] !== undefined && k in parsed)
      .map((k) => [k, parsed[k]])
  )
}

export const drainQueryBatchDelete = async (
  db: FirebaseFirestore.Firestore,
  query: FirebaseFirestore.Query,
  batchSize = 400
): Promise<number> => {
  let deleted = 0
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | undefined
  while (true) {
    const q = lastDoc ? query.startAfter(lastDoc).limit(batchSize) : query.limit(batchSize)
    const snap = await q.get()
    if (snap.empty) break
    const batch = db.batch()
    for (const doc of snap.docs) batch.delete(doc.ref)
    await batch.commit()
    deleted += snap.size
    if (snap.size < batchSize) break
    lastDoc = snap.docs[snap.docs.length - 1]
  }
  return deleted
}

export const inspectWhereFilters = (
  where: Record<string, unknown> | undefined,
  onTooManyInValues: (field: string, count: number) => never
): { emptyInFilter: boolean } => {
  if (!where) return { emptyInFilter: false }
  let emptyInFilter = false
  for (const [field, value] of Object.entries(where)) {
    if (!Array.isArray(value)) continue
    if (value.length > 30) onTooManyInValues(field, value.length)
    if (value.length === 0) emptyInFilter = true
  }
  return { emptyInFilter }
}

const matchesWhereValue = (docVal: unknown, expected: unknown): boolean => {
  if (Array.isArray(expected)) return expected.some((v) => matchesWhereValue(docVal, v))
  if (docVal instanceof Date && expected instanceof Date) return docVal.getTime() === expected.getTime()
  return docVal === expected
}

const toComparable = (v: unknown): number | string =>
  v instanceof Date ? v.getTime() : typeof v === 'number' || typeof v === 'string' ? v : String(v ?? '')

const compareUtf8 = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export const sortAndSliceFallbackDocs = <T extends Record<string, unknown> & { id: string }>(
  docs: T[],
  sortField: string | undefined,
  sortDir: 'asc' | 'desc',
  cursor: string | undefined,
  sortedInDb: boolean,
  appliedCursorInDb: boolean
): T[] => {
  let result = [...docs]
  if (!sortedInDb) {
    result.sort((a, b) => {
      if (sortField) {
        const va = toComparable(a[sortField])
        const vb = toComparable(b[sortField])
        if (va !== vb) return sortDir === 'asc' ? (va > vb ? 1 : -1) : va < vb ? 1 : -1
        return sortDir === 'asc' ? compareUtf8(a.id, b.id) : compareUtf8(b.id, a.id)
      }
      return compareUtf8(a.id, b.id)
    })
  }
  if (cursor && !appliedCursorInDb) {
    const idx = result.findIndex((d) => d.id === cursor)
    result = idx >= 0 ? result.slice(idx + 1) : []
  }
  return result
}

export const filterAndOrderInMemoryDocs = <N extends CollectionName>(
  collection: N,
  docs: SelectModel<N>[],
  opts: DbListOptions<SelectModel<N>> | undefined,
  maxDocs: number
): SelectModel<N>[] => {
  const def = getCollectionDef(collection)
  const where = opts?.where as Record<string, unknown> | undefined
  const filtered = where
    ? docs.filter((doc) =>
        Object.entries(where).every(([field, expected]) =>
          expected === undefined ? true : matchesWhereValue((doc as Record<string, unknown>)[field], expected)
        )
      )
    : docs
  const sortField = opts?.orderBy?.field ?? (def.sortByUpdated ? 'updatedAt' : undefined)
  const sortDir = opts?.orderBy?.direction ?? 'desc'
  const shouldSort = Boolean(sortField || opts?.cursor)
  return sortAndSliceFallbackDocs(filtered, sortField, sortDir, opts?.cursor, !shouldSort, false).slice(0, maxDocs)
}

export const executeFilteredListQuery = async <N extends CollectionName>(
  db: FirebaseFirestore.Firestore,
  collection: N,
  baseQuery: FirebaseFirestore.Query,
  opts: DbListOptions<SelectModel<N>> | undefined,
  maxDocs: number,
  hasSelect: boolean,
  defaultListLimit: number,
  canUseCursor?: (doc: SelectModel<N>) => Promise<boolean>
): Promise<SelectModel<N>[]> => {
  const def = getCollectionDef(collection)
  const sortField = opts?.orderBy?.field ?? (def.sortByUpdated ? 'updatedAt' : undefined)
  const sortDir = opts?.orderBy?.direction ?? 'desc'
  let cursorSnap: FirebaseFirestore.DocumentSnapshot | undefined
  if (opts?.cursor) {
    if (!isSafeFirestoreDocId(opts.cursor)) {
      throw new NonRetryableError(`Invalid cursor document ID: ${opts.cursor}`, 'VALIDATION_ERROR')
    }
    const snapCandidate = await db.collection(collection).doc(opts.cursor).get()
    if (snapCandidate.exists) {
      const candidateDoc = fromFirestoreDoc(collection, snapCandidate.id, snapCandidate.data() ?? {})
      const visible = opts?.includeDeleted || !candidateDoc.deleted
      if (visible && (!canUseCursor || (await canUseCursor(candidateDoc)))) {
        cursorSnap = snapCandidate
      }
    }
    if (!cursorSnap) return []
  }
  const filteredQuery = !opts?.includeDeleted ? baseQuery.where('deleted', '==', false) : baseQuery

  let snap: FirebaseFirestore.QuerySnapshot
  let sortedInDb = false
  let appliedCursorInDb = false
  try {
    let q = sortField
      ? filteredQuery.orderBy(sortField, sortDir).orderBy(FieldPath.documentId(), sortDir)
      : filteredQuery.orderBy(FieldPath.documentId(), 'asc')
    if (cursorSnap?.exists) q = q.startAfter(cursorSnap)
    snap = await q.limit(maxDocs).get()
    sortedInDb = true
    appliedCursorInDb = Boolean(cursorSnap?.exists)
  } catch (err) {
    if (!isFirestoreFailedPreconditionError(err)) throw err
    console.warn(
      `[db] composite index missing for "${collection}" (falling back to filtered query):`,
      err instanceof Error ? err.message : err
    )
    const fallbackLimit = sortField || opts?.cursor ? Math.max(maxDocs * 5, defaultListLimit) : maxDocs
    try {
      snap = await filteredQuery.limit(fallbackLimit).get()
    } catch (innerErr) {
      if (!isFirestoreFailedPreconditionError(innerErr)) throw innerErr
      snap = await baseQuery.limit(fallbackLimit).get()
    }
  }

  const docs = snap.docs
    .map((s) => fromFirestoreDoc(collection, s.id, s.data() ?? {}, hasSelect))
    .filter((d) => opts?.includeDeleted || !d.deleted)

  return sortAndSliceFallbackDocs(docs, sortField, sortDir, opts?.cursor, sortedInDb, appliedCursorInDb)
}

export const runChunked = async <T>(
  items: readonly T[],
  fn: (item: T) => Promise<unknown>,
  concurrency = 25
): Promise<void> => {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn))
  }
}

export const isCreateOwnScopeAllowed = (
  collection: string,
  userId: string | undefined,
  data: Record<string, unknown>
): boolean => {
  if (!userId) return false
  const def = getCollectionDef(collection)
  for (const [targetName, targetDef] of collectionRegistry.entries()) {
    if (targetDef.userRelation?.type !== 'M:N' || !targetDef.userRelation.junction) continue
    if (resolveJunction(targetName, targetDef.userRelation.junction).collection === collection) return false
  }
  const rel = def.userRelation?.type ?? '1:N'
  if (rel === 'global') return false
  if (rel === '1:1' || rel === '1:N' || rel === 'N:1') {
    const uf = def.userRelation?.userField ?? (rel === '1:1' ? 'id' : 'userId')
    const ownerVal = data[uf] ?? (uf === 'id' ? data.id : undefined)
    return typeof ownerVal === 'string' && ownerVal === userId
  }
  if (rel === 'M:N') {
    const uif = def.userRelation?.userIdsField ?? 'userIds'
    if (!def.userRelation?.junction) {
      const ownerIds = data[uif]
      return Array.isArray(ownerIds) && ownerIds.includes(userId)
    }
    const uf = def.userRelation.userField
    if (uf) return typeof data[uf] === 'string' && data[uf] === userId
    if (uif in data) {
      const ownerIds = data[uif]
      return Array.isArray(ownerIds) && ownerIds.includes(userId)
    }
    return false
  }
  return false
}

export const buildScopedCollectionQuery = (
  baseQuery: FirebaseFirestore.Query,
  collection: string,
  scopedUserId: string | undefined,
  where: Record<string, unknown> | undefined,
  select: readonly (string | symbol | number)[] | undefined,
  includeDeleted = false,
  sortField?: string
): FirebaseFirestore.Query => {
  const def = getCollectionDef(collection)
  const rel = def.userRelation?.type ?? '1:N'
  let q = baseQuery
  if (scopedUserId && rel !== 'global') {
    q =
      rel === '1:1' || rel === '1:N' || rel === 'N:1'
        ? q.where(def.userRelation?.userField ?? 'userId', '==', scopedUserId)
        : q.where(def.userRelation?.userIdsField ?? 'userIds', 'array-contains', scopedUserId)
  }
  if (where) {
    for (const [field, value] of Object.entries(where)) {
      if (value === undefined) continue
      q = Array.isArray(value) ? q.where(field, 'in', value) : q.where(field, '==', value)
    }
  }
  if (select?.length) {
    const fields = [...new Set(select.map(String))]
    if (!includeDeleted && !fields.includes('deleted')) fields.push('deleted')
    if (sortField && !fields.includes(sortField)) fields.push(sortField)
    q = q.select(...fields)
  }
  return q
}

export const wireCorgeCollectionHooks = (): void => {
  const chatDef = collectionRegistry.get('chat')
  if (chatDef && !chatDef.onHardDelete) {
    chatDef.onHardDelete = async (doc: { id?: string }, corge: Corge) => {
      if (!doc.id) return
      const db = corge.db.firestore()
      await corge.internals.resilience.acquireLimit('firestore')
      await drainQueryBatchDelete(db, db.collection('chat').doc(doc.id).collection('messages'))
    }
  }
  const fileDef = collectionRegistry.get('file')
  if (fileDef && !fileDef.onHardDelete) {
    fileDef.onHardDelete = async (doc: { id?: string }, corge: Corge) => {
      if (!doc.id) return
      await corge.internals.resilience.acquireLimit('storage')
      await corge.files.bucket().file(doc.id).delete({ ignoreNotFound: true }).catch(() => {})
    }
  }
}
