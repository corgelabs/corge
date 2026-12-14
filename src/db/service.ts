import { getApp } from 'firebase-admin/app'
import type { Firestore } from 'firebase-admin/firestore'
import type { DbAction, DbRole } from '../config'
import type { Corge } from '../index'
import type { StepRunner } from '../tasks'
import { resolveTargetRole } from '../utils'
import { cascadeEraseUserCollections } from './erasure'
import {
  getCollectionDef, type CollectionName, type DbCallContext, type DbListOptions,
  type DbListPage, type EntryId, type InsertData, type SelectModel, type UpdateData
} from './schema'
import {
  buildScopedCollectionQuery,
  clampListLimit,
  ensureFirebaseApp,
  executeFilteredListQuery,
  filterAndOrderInMemoryDocs,
  fromFirestoreDoc,
  getBucketInstance,
  getFirestoreInstance,
  inspectWhereFilters,
  isCreateOwnScopeAllowed,
  isFirestoreAlreadyExistsError,
  isFirestoreNotFoundError,
  isSafeFirestoreDocId,
  projectSelectedFields,
  resolveAllowedScope,
  resolveJunction,
  stripImmutableUpdateFields,
  wireCorgeCollectionHooks,
  type StorageBucket
} from './utils'

let cachedToken = ''
let cachedTokenExp = 0

export class DbService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    wireCorgeCollectionHooks()
  }

  firestore = (isDev: boolean = this.#corge.env.isDev): Firestore => getFirestoreInstance(isDev)

  bucket = (isDev: boolean = this.#corge.env.isDev): StorageBucket => getBucketInstance(isDev)

  #getGcpAccessToken = async (): Promise<string> => {
    ensureFirebaseApp()
    if (cachedToken && cachedTokenExp > Date.now() + 60_000) return cachedToken
    return this.#corge.internals.resilience.singleflight(
      'gcp:token',
      async () => {
        const token = await getApp().options.credential?.getAccessToken()
        if (!token?.access_token) throw new Error('Unable to acquire GCP ADC access token')
        cachedToken = token.access_token
        cachedTokenExp = Date.now() + (token.expires_in ? token.expires_in * 1000 : 3_000_000)
        return cachedToken
      },
      { scope: 'global' }
    )
  }

  #effectiveCtx = (ctx?: DbCallContext): DbCallContext => {
    const userId = ctx?.userId ?? this.#corge.userId
    const userRole = resolveTargetRole(this.#corge.userId, this.#corge.role, ctx?.userId, ctx?.userRole, (uid) =>
      this.#corge.internals.auth.resolveUserRole(uid)
    )
    return { ...ctx, userId, userRole }
  }

  #resolveRole = (ctx?: DbCallContext): DbRole =>
    this.#corge.internals.auth.resolveUserRole(ctx?.userId, ctx?.userRole)

  #isEntryOwner = async (collection: CollectionName, doc: Record<string, unknown>, userId: EntryId): Promise<boolean> => {
    if (!userId) return false
    if (userId === this.#corge.config.auth.adminUserId) return true
    const def = getCollectionDef(collection)
    const rel = def.userRelation?.type ?? '1:N'
    if (rel === 'global') return false
    if (rel === '1:1') return doc[def.userRelation?.userField ?? 'id'] === userId
    if (rel === '1:N' || rel === 'N:1') return doc[def.userRelation?.userField ?? 'userId'] === userId
    if (rel === 'M:N' && def.userRelation?.junction) {
      if (typeof doc.id !== 'string' || !doc.id) return false
      const { collection: jCol, userField, targetField } = resolveJunction(collection, def.userRelation.junction)
      const jSnap = await this.firestore()
        .collection(jCol)
        .where(userField, '==', userId)
        .where(targetField, '==', doc.id)
        .where('deleted', '==', false)
        .limit(1)
        .get()
      return jSnap.docs.some((d) => d.data()?.deleted !== true)
    }
    const arr = doc[def.userRelation?.userIdsField ?? 'userIds']
    return Array.isArray(arr) && arr.includes(userId)
  }

  #validatedDocRef = (collection: CollectionName, id: string): FirebaseFirestore.DocumentReference => {
    if (!isSafeFirestoreDocId(id)) {
      this.#corge.errors.httpError(400, `Invalid document ID for ${collection}`, 'BAD_REQUEST')
    }
    return this.firestore().collection(collection).doc(id)
  }

  #fetchRawEntry = async <T extends CollectionName>(collection: T, id: string): Promise<SelectModel<T> | undefined> => {
    if (!id) return undefined
    const docRef = this.#validatedDocRef(collection, id)
    await this.#corge.internals.resilience.acquireLimit('firestore')
    const snap = await docRef.get()
    if (!snap.exists) return undefined
    const doc = fromFirestoreDoc(collection, snap.id, snap.data() ?? {})
    return doc.deleted ? undefined : doc
  }

  canAccess = async <N extends CollectionName>(
    collection: N,
    docOrId: string | Record<string, unknown> | undefined,
    userId: EntryId = this.#corge.userId,
    action: DbAction = 'read',
    userRole?: DbRole
  ): Promise<boolean> => {
    const role = this.#resolveRole({
      userId,
      userRole: userRole ?? (userId === this.#corge.userId ? this.#corge.role : undefined)
    })
    const scope = resolveAllowedScope(collection, role, action)
    if (scope === 'none') return false
    if (scope === 'any') {
      if (!docOrId) return true
      return typeof docOrId === 'string' ? Boolean(await this.#fetchRawEntry(collection, docOrId)) : true
    }
    if (!userId) return false
    const doc =
      typeof docOrId === 'string'
        ? await this.#fetchRawEntry(collection, docOrId)
        : docOrId
    return doc ? this.#isEntryOwner(collection, doc, userId) : false
  }

  create = async <N extends CollectionName>(
    collection: N,
    data: InsertData<N>,
    ctx?: DbCallContext
  ): Promise<SelectModel<N>> => {
    const effective = this.#effectiveCtx(ctx)
    if (!effective.bypassRbac) {
      const scope = resolveAllowedScope(collection, this.#resolveRole(effective), 'create')
      if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      if (scope === 'own' && !isCreateOwnScopeAllowed(collection, effective.userId, data as Record<string, unknown>)) {
        this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
    }
    await this.#corge.internals.resilience.acquireLimit('firestore')
    const def = getCollectionDef(collection)
    const col = this.firestore().collection(collection)
    if (data.id !== undefined && typeof data.id !== 'string') {
      this.#corge.errors.httpError(400, 'Document ID must be a string', 'VALIDATION_ERROR')
    }
    const docRef = data.id !== undefined ? this.#validatedDocRef(collection, data.id) : col.doc()
    const now = new Date()
    const fullDoc = def.schema.parse({ deleted: false, ...data, id: docRef.id, createdAt: now, updatedAt: now })
    if (data.id !== undefined && !effective.bypassRbac) {
      try {
        await docRef.create(fullDoc)
      } catch (err) {
        if (isFirestoreAlreadyExistsError(err)) {
          this.#corge.errors.httpError(409, `Document already exists: ${collection}/${docRef.id}`, 'CONFLICT')
        }
        throw err
      }
    } else {
      await docRef.set(fullDoc)
    }
    return fullDoc as SelectModel<N>
  }

  read = async <N extends CollectionName>(
    collection: N,
    id: EntryId,
    includeDeleted = false,
    ctx?: DbCallContext
  ): Promise<SelectModel<N> | undefined> => {
    if (!id) return undefined
    const effective = this.#effectiveCtx(ctx)
    const scope = effective.bypassRbac ? 'any' : resolveAllowedScope(collection, this.#resolveRole(effective), 'read')
    if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    const docRef = this.#validatedDocRef(collection, id)
    await this.#corge.internals.resilience.acquireLimit('firestore')
    const snap = await docRef.get()
    if (!snap.exists) return undefined
    const doc = fromFirestoreDoc(collection, snap.id, snap.data() ?? {})
    if (!includeDeleted && doc.deleted) return undefined
    if (scope === 'own' && (!effective.userId || !(await this.#isEntryOwner(collection, doc, effective.userId)))) {
      return undefined
    }
    return doc
  }

  #batchReadByIds = async <T extends CollectionName>(
    collection: T,
    ids: string[],
    includeDeleted = false
  ): Promise<SelectModel<T>[]> => {
    const uniqueIds = [...new Set(ids.filter(Boolean))]
    if (!uniqueIds.length) return []
    const refs = uniqueIds.map((id) => this.#validatedDocRef(collection, id))
    const byId = new Map<string, SelectModel<T>>()
    const db = this.firestore()
    for (let i = 0; i < refs.length; i += 100) {
      await this.#corge.internals.resilience.acquireLimit('firestore')
      const snaps = await db.getAll(...refs.slice(i, i + 100))
      for (const s of snaps) {
        if (!s.exists) continue
        const doc = fromFirestoreDoc(collection, s.id, s.data() ?? {}, false)
        if (includeDeleted || !doc.deleted) byId.set(s.id, doc)
      }
    }
    return uniqueIds.map((id) => byId.get(id)).filter((d): d is SelectModel<T> => Boolean(d))
  }

  #resolveScopedListUser = (
    collection: CollectionName,
    requestedUserId: EntryId | undefined,
    ctx?: DbCallContext
  ): { scopedUserId: EntryId | undefined; scope: 'any' | 'own' } => {
    const effective = this.#effectiveCtx(ctx)
    if (effective.bypassRbac) return { scopedUserId: requestedUserId, scope: 'any' }
    const scope = resolveAllowedScope(collection, this.#resolveRole(effective), 'read')
    if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    if (scope === 'own') {
      if (!effective.userId) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      if (requestedUserId && requestedUserId !== effective.userId) {
        this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
      return { scopedUserId: effective.userId, scope: 'own' }
    }
    return { scopedUserId: requestedUserId, scope: 'any' }
  }

  #listManyToMany = async <N extends CollectionName>(
    collection: N,
    scopedUserId: string,
    junction: NonNullable<ReturnType<typeof getCollectionDef>['userRelation']>['junction'],
    opts: DbListOptions<SelectModel<N>> | undefined,
    maxDocs: number
  ): Promise<SelectModel<N>[]> => {
    const { collection: jCol, userField, targetField } = resolveJunction(collection, junction!)
    const jSnap = await this.firestore().collection(jCol).where(userField, '==', scopedUserId).where('deleted', '==', false).get()
    const targetIds = [
      ...new Set(
        jSnap.docs
          .filter((d) => d.data()?.deleted !== true)
          .map((d) => String(d.data()[targetField] ?? ''))
          .filter(Boolean)
      )
    ]
    const docs = await this.#batchReadByIds(collection, targetIds, opts?.includeDeleted)
    return projectSelectedFields(filterAndOrderInMemoryDocs(collection, docs, opts, maxDocs), opts?.select)
  }

  list = async <N extends CollectionName>(
    collection: N,
    opts?: DbListOptions<SelectModel<N>>,
    ctx?: DbCallContext
  ): Promise<SelectModel<N>[]> => {
    const { scopedUserId, scope } = this.#resolveScopedListUser(collection, opts?.userId, ctx)
    const { emptyInFilter } = inspectWhereFilters(opts?.where as Record<string, unknown> | undefined, (field, count) =>
      this.#corge.errors.httpError(
        400,
        `Filter "${field}" supports at most 30 values in an "in" query (got ${count})`,
        'VALIDATION_ERROR'
      )
    )
    if (emptyInFilter) return []

    const def = getCollectionDef(collection)
    const db = this.firestore()
    const rel = def.userRelation?.type ?? '1:N'
    if (scope === 'own' && rel === 'global') return []
    const maxDocs = clampListLimit(opts?.limit, this.#corge.config.limits.defaultListLimit)
    const hasSelect = Boolean(opts?.select?.length)
    const sortField = opts?.orderBy?.field ?? (def.sortByUpdated ? 'updatedAt' : undefined)

    if (opts?.ids) {
      const docs = await this.#batchReadByIds(collection, opts.ids, opts.includeDeleted)
      const owned =
        !scopedUserId || rel === 'global'
          ? docs
          : await Promise.all(docs.map((doc) => this.#isEntryOwner(collection, doc, scopedUserId))).then((ok) =>
              docs.filter((_, i) => ok[i])
            )
      return projectSelectedFields(filterAndOrderInMemoryDocs(collection, owned, opts, maxDocs), opts.select)
    }

    await this.#corge.internals.resilience.acquireLimit('firestore')

    if (scopedUserId) {
      if (rel === '1:1' && (def.userRelation?.userField ?? 'id') === 'id') {
        const single = await this.read(collection, scopedUserId, opts?.includeDeleted, { bypassRbac: true })
        return single
          ? projectSelectedFields(filterAndOrderInMemoryDocs(collection, [single], opts, maxDocs), opts?.select)
          : []
      }
      if (rel === 'M:N' && def.userRelation?.junction) {
        return this.#listManyToMany(collection, scopedUserId, def.userRelation.junction, opts, maxDocs)
      }
    }

    const baseQuery = buildScopedCollectionQuery(
      db.collection(collection),
      collection,
      scopedUserId,
      opts?.where as Record<string, unknown> | undefined,
      opts?.select,
      Boolean(opts?.includeDeleted),
      sortField
    )
    const canUseCursor =
      scopedUserId && rel !== 'global'
        ? (doc: SelectModel<N>) => this.#isEntryOwner(collection, doc as Record<string, unknown>, scopedUserId)
        : undefined
    const docs = await executeFilteredListQuery(
      db, collection, baseQuery, opts, maxDocs, hasSelect, this.#corge.config.limits.defaultListLimit, canUseCursor
    )
    return projectSelectedFields(docs.slice(0, maxDocs), opts?.select)
  }

  listPage = async <N extends CollectionName>(
    collection: N,
    opts?: DbListOptions<SelectModel<N>>,
    ctx?: DbCallContext
  ): Promise<DbListPage<SelectModel<N>>> => {
    const maxDocs = clampListLimit(opts?.limit, this.#corge.config.limits.defaultListLimit)
    const raw = await this.list(collection, { ...opts, limit: maxDocs + 1 }, ctx)
    const hasMore = raw.length > maxDocs
    const items = hasMore ? raw.slice(0, maxDocs) : raw
    return { items, nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null }
  }

  update = async <N extends CollectionName>(
    collection: N,
    id: EntryId,
    data: UpdateData<N>,
    ctx?: DbCallContext
  ): Promise<{ id: EntryId; updated: true }> => {
    const effective = this.#effectiveCtx(ctx)
    const scope = effective.bypassRbac ? 'any' : resolveAllowedScope(collection, this.#resolveRole(effective), 'write')
    if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    const docRef = this.#validatedDocRef(collection, id)
    if (scope === 'own') {
      const existing = await this.#fetchRawEntry(collection, id)
      if (!existing || !effective.userId || !(await this.#isEntryOwner(collection, existing, effective.userId))) {
        this.#corge.errors.httpError(404, `Not found: ${collection}/${id}`, 'NOT_FOUND')
      }
    }
    const cleanPatch = stripImmutableUpdateFields(collection, data, Boolean(effective.bypassRbac))
    await this.#corge.internals.resilience.acquireLimit('firestore')
    try {
      await docRef.update({ ...cleanPatch, updatedAt: new Date() })
    } catch (err) {
      if (isFirestoreNotFoundError(err)) {
        this.#corge.errors.httpError(404, `Not found: ${collection}/${id}`, 'NOT_FOUND')
      }
      throw err
    }
    return { id, updated: true }
  }

  delete = async <N extends CollectionName>(
    collection: N,
    id: EntryId,
    ctx?: DbCallContext
  ): Promise<{ id: EntryId; deleted: true }> => {
    const effective = this.#effectiveCtx(ctx)
    const scope = effective.bypassRbac ? 'any' : resolveAllowedScope(collection, this.#resolveRole(effective), 'delete')
    if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    const existing = await this.read(collection, id, false, { bypassRbac: true })
    if (!existing) return this.#corge.errors.httpError(404, `Not found: ${collection}/${id}`, 'NOT_FOUND')
    if (scope === 'own' && (!effective.userId || !(await this.#isEntryOwner(collection, existing, effective.userId)))) {
      return this.#corge.errors.httpError(404, `Not found: ${collection}/${id}`, 'NOT_FOUND')
    }
    await this.update(collection, id, { deleted: true } as UpdateData<N>, { bypassRbac: true })
    return { id, deleted: true }
  }

  hardDelete = async <N extends CollectionName>(
    collection: N,
    id: EntryId,
    ctx?: DbCallContext
  ): Promise<{ id: EntryId; deleted: true; hard: true }> => {
    const def = getCollectionDef(collection)
    const effective = this.#effectiveCtx(ctx)
    const scope = effective.bypassRbac ? 'any' : resolveAllowedScope(collection, this.#resolveRole(effective), 'delete')
    if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    const docRef = this.#validatedDocRef(collection, id)
    const existing =
      def.onHardDelete || !effective.bypassRbac
        ? await this.read(collection, id, true, { bypassRbac: true }).catch((err) => {
            if (!effective.bypassRbac) throw err
            return undefined
          })
        : undefined
    if (!effective.bypassRbac) {
      if (!existing) return this.#corge.errors.httpError(404, `Not found: ${collection}/${id}`, 'NOT_FOUND')
      if (scope === 'own' && (!effective.userId || !(await this.#isEntryOwner(collection, existing, effective.userId)))) {
        return this.#corge.errors.httpError(404, `Not found: ${collection}/${id}`, 'NOT_FOUND')
      }
    }
    await this.#corge.internals.resilience.acquireLimit('firestore')
    await docRef.delete()
    if (def.onHardDelete && (existing || collection === 'chat' || collection === 'file')) {
      const scopedCore =
        effective.corge ??
        this.#corge.withState({
          env: this.#corge.env,
          userId: effective.userId ?? this.#corge.config.auth.adminUserId,
          role: 'admin'
        })
      await def.onHardDelete(existing ?? ({ id } as SelectModel<N>), scopedCore).catch(() => {})
    }
    return { id, deleted: true, hard: true }
  }

  #cascadeEraseUserCollections = (
    userId: EntryId,
    step: StepRunner = this.#corge.step
  ): Promise<{ erasedFiles: number; erasedChats: number; erasedCollections: Record<string, number> }> =>
    cascadeEraseUserCollections(
      { firestore: () => this.firestore(), bucket: () => this.bucket(), hardDelete: (c, id, ctx) => this.hardDelete(c, id, ctx) },
      userId,
      step
    )

  get internals() {
    return {
      ensureFirebaseApp,
      getGcpAccessToken: this.#getGcpAccessToken,
      cascadeEraseUserCollections: this.#cascadeEraseUserCollections
    }
  }
}
