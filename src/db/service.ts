import { getApp } from 'firebase-admin/app'
import type { Firestore } from 'firebase-admin/firestore'
import type { DbAction, DbRole } from '../config'
import type { Corge } from '../index'
import type { StepRunner } from '../tasks'
import { cascadeEraseUserCollections } from './erasure'
import {
  getCollectionDef,
  type CollectionName,
  type DbCallContext,
  type DbListOptions,
  type DbListPage,
  type EntryId,
  type InsertData,
  type SelectModel,
  type UpdateData
} from './schema'
import {
  buildScopedCollectionQuery,
  ensureFirebaseApp,
  executeFilteredListQuery,
  filterAndOrderInMemoryDocs,
  fromFirestoreDoc,
  getBucketInstance,
  getFirestoreInstance,
  inspectWhereFilters,
  isCreateOwnScopeAllowed,
  isFirestoreAlreadyExistsError,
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

  #effectiveCtx = (ctx?: DbCallContext): DbCallContext => ({
    userId: this.#corge.userId,
    userRole: this.#corge.role,
    ...ctx
  })

  #resolveRole = (ctx?: DbCallContext): DbRole =>
    this.#corge.internals.auth.resolveUserRole(ctx?.userId, ctx?.userRole)

  #isEntryOwner = async (collection: CollectionName, doc: Record<string, any>, userId: EntryId): Promise<boolean> => {
    if (!userId) return false
    if (userId === this.#corge.config.auth.adminUserId) return true
    const def = getCollectionDef(collection)
    const rel = def.userRelation?.type ?? '1:N'
    if (rel === 'global') return false
    if (rel === '1:1') return doc[def.userRelation?.userField ?? 'id'] === userId
    if (rel === '1:N' || rel === 'N:1') return doc[def.userRelation?.userField ?? 'userId'] === userId
    if (rel === 'M:N' && def.userRelation?.junction) {
      const { collection: jCol, userField, targetField } = resolveJunction(collection, def.userRelation.junction)
      const jSnap = await this.firestore()
        .collection(jCol)
        .where(userField, '==', userId)
        .where(targetField, '==', doc.id)
        .limit(1)
        .get()
      return !jSnap.empty
    }
    const arr = doc[def.userRelation?.userIdsField ?? 'userIds']
    return Array.isArray(arr) && arr.includes(userId)
  }

  #fetchRawEntry = async <T extends CollectionName>(collection: T, id: string): Promise<SelectModel<T> | undefined> => {
    if (!id) return undefined
    await this.#corge.internals.resilience.acquireLimit('firestore')
    const snap = await this.firestore().collection(collection).doc(id).get()
    if (!snap.exists) return undefined
    const doc = fromFirestoreDoc(collection, snap.id, snap.data() ?? {})
    return doc.deleted ? undefined : doc
  }

  canAccess = async <N extends CollectionName>(
    collection: N,
    docOrId: string | Record<string, any> | undefined,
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
        : (docOrId as Record<string, any> | undefined)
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
      if (scope === 'own' && !isCreateOwnScopeAllowed(collection, effective.userId, data as Record<string, any>)) {
        this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
    }
    await this.#corge.internals.resilience.acquireLimit('firestore')
    const def = getCollectionDef(collection)
    const col = this.firestore().collection(collection)
    const docRef = data.id ? col.doc(String(data.id)) : col.doc()
    const now = new Date()
    const fullDoc = def.schema.parse({ deleted: false, ...data, id: docRef.id, createdAt: now, updatedAt: now })
    if (data.id && !effective.bypassRbac) {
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
    await this.#corge.internals.resilience.acquireLimit('firestore')
    const snap = await this.firestore().collection(collection).doc(id).get()
    if (!snap.exists) return undefined
    const doc = fromFirestoreDoc(collection, snap.id, snap.data() ?? {})
    if (!includeDeleted && doc.deleted) return undefined
    const effective = this.#effectiveCtx(ctx)
    if (!effective.bypassRbac) {
      const scope = resolveAllowedScope(collection, this.#resolveRole(effective), 'read')
      if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      if (scope === 'own' && (!effective.userId || !(await this.#isEntryOwner(collection, doc, effective.userId)))) {
        this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
    }
    return doc
  }

  #batchReadByIds = async <T extends CollectionName>(
    collection: T,
    ids: string[],
    includeDeleted = false,
    hasSelect = false
  ): Promise<SelectModel<T>[]> => {
    const uniqueIds = [...new Set(ids.filter(Boolean))]
    if (!uniqueIds.length) return []
    const byId = new Map<string, SelectModel<T>>()
    const db = this.firestore()
    for (let i = 0; i < uniqueIds.length; i += 100) {
      await this.#corge.internals.resilience.acquireLimit('firestore')
      const snaps = await db.getAll(...uniqueIds.slice(i, i + 100).map((id) => db.collection(collection).doc(id)))
      for (const s of snaps) {
        if (!s.exists) continue
        const doc = fromFirestoreDoc(collection, s.id, s.data() ?? {}, hasSelect)
        if (includeDeleted || !doc.deleted) byId.set(s.id, doc)
      }
    }
    return ids.map((id) => byId.get(id)).filter((d): d is SelectModel<T> => Boolean(d))
  }

  #resolveScopedListUser = (
    collection: CollectionName,
    requestedUserId: EntryId | undefined,
    ctx?: DbCallContext
  ): EntryId | undefined => {
    const effective = this.#effectiveCtx(ctx)
    if (effective.bypassRbac) return requestedUserId
    const scope = resolveAllowedScope(collection, this.#resolveRole(effective), 'read')
    if (scope === 'none') this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    if (scope === 'own') {
      if (!effective.userId) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      if (requestedUserId && requestedUserId !== effective.userId) {
        this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      }
      return effective.userId
    }
    return requestedUserId
  }

  list = async <N extends CollectionName>(
    collection: N,
    opts?: DbListOptions<SelectModel<N>>,
    ctx?: DbCallContext
  ): Promise<SelectModel<N>[]> => {
    const scopedUserId = this.#resolveScopedListUser(collection, opts?.userId, ctx)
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
    const maxDocs = opts?.limit ?? this.#corge.config.limits.defaultListLimit
    const hasSelect = Boolean(opts?.select?.length)

    if (opts?.ids) {
      const docs = await this.#batchReadByIds(collection, opts.ids, opts.includeDeleted, hasSelect)
      if (!scopedUserId || rel === 'global') return filterAndOrderInMemoryDocs(collection, docs, opts, maxDocs)
      const ownership = await Promise.all(docs.map((doc) => this.#isEntryOwner(collection, doc, scopedUserId)))
      return filterAndOrderInMemoryDocs(collection, docs.filter((_, i) => ownership[i]), opts, maxDocs)
    }

    await this.#corge.internals.resilience.acquireLimit('firestore')

    if (scopedUserId) {
      if (rel === '1:1' && (def.userRelation?.userField ?? 'id') === 'id') {
        const single = await this.read(collection, scopedUserId, opts?.includeDeleted, { bypassRbac: true })
        return single ? filterAndOrderInMemoryDocs(collection, [single], opts, maxDocs) : []
      }
      if (rel === 'M:N' && def.userRelation?.junction) {
        const { collection: jCol, userField, targetField } = resolveJunction(collection, def.userRelation.junction)
        const jSnap = await db.collection(jCol).where(userField, '==', scopedUserId).get()
        const targetIds = jSnap.docs.map((d) => String(d.data()[targetField] ?? '')).filter(Boolean)
        const docs = await this.#batchReadByIds(collection, targetIds, opts?.includeDeleted, hasSelect)
        return filterAndOrderInMemoryDocs(collection, docs, opts, maxDocs)
      }
    }

    const baseQuery = buildScopedCollectionQuery(
      db.collection(collection),
      collection,
      scopedUserId,
      opts?.where as Record<string, unknown> | undefined,
      opts?.select
    )
    const docs = await executeFilteredListQuery(
      db, collection, baseQuery, opts, maxDocs, hasSelect, this.#corge.config.limits.defaultListLimit
    )
    return docs.slice(0, maxDocs)
  }

  listPage = async <N extends CollectionName>(
    collection: N,
    opts?: DbListOptions<SelectModel<N>>,
    ctx?: DbCallContext
  ): Promise<DbListPage<SelectModel<N>>> => {
    const maxDocs = opts?.limit ?? this.#corge.config.limits.defaultListLimit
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
    if (!effective.bypassRbac) {
      const allowed = await this.canAccess(collection, id, effective.userId ?? '', 'write', effective.userRole)
      if (!allowed) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    const cleanPatch = stripImmutableUpdateFields(collection, data, Boolean(effective.bypassRbac))
    await this.#corge.internals.resilience.acquireLimit('firestore')
    await this.firestore().collection(collection).doc(id).update({ ...cleanPatch, updatedAt: new Date() })
    return { id, updated: true }
  }

  delete = async <N extends CollectionName>(
    collection: N,
    id: EntryId,
    ctx?: DbCallContext
  ): Promise<{ id: EntryId; deleted: true }> => {
    const existing = await this.read(collection, id, false, { bypassRbac: true })
    if (!existing) throw new Error(`Not found: ${collection}/${id}`)
    const effective = this.#effectiveCtx(ctx)
    if (!effective.bypassRbac) {
      const allowed = await this.canAccess(collection, existing, effective.userId ?? '', 'delete', effective.userRole)
      if (!allowed) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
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
    const existing =
      def.onHardDelete || !effective.bypassRbac
        ? await this.read(collection, id, true, { bypassRbac: true }).catch((err) => {
            if (!effective.bypassRbac) throw err
            return undefined
          })
        : undefined
    if (!effective.bypassRbac) {
      if (!existing) throw new Error(`Not found: ${collection}/${id}`)
      const allowed = await this.canAccess(collection, existing, effective.userId ?? '', 'delete', effective.userRole)
      if (!allowed) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    await this.#corge.internals.resilience.acquireLimit('firestore')
    await this.firestore().collection(collection).doc(id).delete()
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
