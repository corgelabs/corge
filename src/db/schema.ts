import type { z } from 'zod'
import {
  CORGE_CONFIG,
  type DbAccessScope,
  type DbAction,
  type DbRole,
  type RbacConfig,
  type RbacRoleScopes
} from '../config'
import type { Corge, Register } from '../index'
import {
  CORGE_COLLECTION_NAMES,
  corgeCollections,
  defineCollection,
  defineCollections,
  entryId,
  fileRef,
  fileScan,
  fileScanError,
  unparseableReason,
  type AuthRelationType,
  type BaseEntryFields,
  type CollectionDefinition,
  type EntryId,
  type FileRef,
  type FileScan,
  type FileScanError,
  type UnparseableReason,
  type UserRelationConfig,
  type WithBaseFields
} from './collections'

export {
  CORGE_COLLECTION_NAMES,
  corgeCollections,
  defineCollection,
  defineCollections,
  entryId,
  fileRef,
  fileScan,
  fileScanError,
  unparseableReason,
  type AuthRelationType,
  type BaseEntryFields,
  type CollectionDefinition,
  type DbAccessScope,
  type DbAction,
  type DbRole,
  type EntryId,
  type FileRef,
  type FileScan,
  type FileScanError,
  type RbacConfig,
  type RbacRoleScopes,
  type Register,
  type UnparseableReason,
  type UserRelationConfig,
  type WithBaseFields
}

export interface DbCallContext {
  userId?: EntryId
  userRole?: DbRole
  bypassRbac?: boolean
  corge?: Corge
}

export interface DbListOptions<M = Record<string, unknown>> {
  ids?: string[]
  userId?: EntryId
  where?: Partial<{ [K in keyof M]: M[K] | readonly M[K][] }>
  orderBy?: { field: keyof M & string; direction?: 'asc' | 'desc' }
  includeDeleted?: boolean
  limit?: number
  cursor?: string
  select?: (keyof M & string)[]
}

export interface DbListPage<T> {
  items: T[]
  nextCursor: string | null
}

export const collectionRegistry = new Map<string, CollectionDefinition<any>>(
  CORGE_COLLECTION_NAMES.map((name) => [name, corgeCollections[name]])
)

export const registerCollections = (defs: Record<string, CollectionDefinition<any>>, reset = false) => {
  if (reset) {
    collectionRegistry.clear()
    for (const name of CORGE_COLLECTION_NAMES) {
      collectionRegistry.set(name, corgeCollections[name])
    }
  }
  for (const [k, def] of Object.entries(defs)) {
    const normalized = defineCollection({ ...def, name: def.name ?? k })
    collectionRegistry.set(normalized.name!, normalized)
  }
}

export const unregisterCollections = (names: string[]) => {
  for (const name of names) {
    if (!CORGE_COLLECTION_NAMES.includes(name as (typeof CORGE_COLLECTION_NAMES)[number])) {
      collectionRegistry.delete(name)
    }
  }
}

export const getRegisteredCollectionNames = (): string[] => [...collectionRegistry.keys()]

export const getCollectionDef = (name: string): CollectionDefinition<any> => {
  const def = collectionRegistry.get(name)
  if (!def) throw new Error(`Unregistered collection: ${name}`)
  return def
}

export const getEffectiveRbac = (collection: string): RbacConfig => {
  const def = getCollectionDef(collection)
  return {
    admin: def.rbac?.admin ?? CORGE_CONFIG.db.rbac.admin,
    user: def.rbac?.user ?? CORGE_CONFIG.db.rbac.user,
    anon: def.rbac?.anon ?? CORGE_CONFIG.db.rbac.anon
  }
}

export type CorgeCollections = typeof corgeCollections

export type RegisteredCollections = Register extends { collections: infer C extends Record<string, CollectionDefinition<any>> }
  ? CorgeCollections & C
  : CorgeCollections

export type CollectionName = keyof RegisteredCollections | (string & {})

export type SelectModel<T extends CollectionName> = T extends keyof RegisteredCollections
  ? WithBaseFields<z.infer<RegisteredCollections[T]['schema']>>
  : Record<string, unknown> & BaseEntryFields

export type InsertData<T extends CollectionName> = Omit<SelectModel<T>, 'id' | 'deleted' | 'createdAt' | 'updatedAt'> & {
  id?: string
  deleted?: boolean
}

export type UpdateData<T extends CollectionName> = Partial<Omit<SelectModel<T>, 'id' | 'createdAt'>>
