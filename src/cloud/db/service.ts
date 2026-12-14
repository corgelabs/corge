import { createRequire } from 'node:module'
import type * as DrizzleOrm from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool, PoolConfig, QueryResultRow } from 'pg'
import { CORGE_CONFIG } from '../../config'
import type { Corge } from '../../index'
import { resolveScopedEnvMap } from '../../utils'
import {
  type CloudDbAliasConfig,
  type CloudDbDefinition,
  type CloudDbHandle,
  type CloudDbHealthResult,
  type CloudDbProxy,
  type CloudDbQueryOptions,
  type CloudDbTransactionOptions,
  type CloudDbTx,
  type CloudDbsMap
} from './schema'
import { buildAdvisoryLockKey, mergeAliasConfig, resolveCloudDbPoolConfig } from './utils'

interface RegisteredCloudDb {
  config: CloudDbAliasConfig
  schema: Record<string, unknown>
}

interface LazySqlDeps {
  Pool: new (config?: PoolConfig) => Pool
  drizzlePg: <TSchema extends Record<string, unknown>>(
    client: Pool,
    config?: { schema?: TSchema }
  ) => NodePgDatabase<TSchema>
  sql: typeof DrizzleOrm.sql
}

const cloudDbRegistry = new Map<string, RegisteredCloudDb>()
const poolCache = new Map<string, Pool>()
const drizzleCache = new Map<string, NodePgDatabase<Record<string, unknown>>>()
const testDbOverrides = new Map<string, NodePgDatabase<Record<string, unknown>>>()
let cachedSqlDeps: LazySqlDeps | undefined

const loadSqlDeps = (): LazySqlDeps => {
  if (cachedSqlDeps) return cachedSqlDeps
  const req = createRequire(import.meta.url || `${process.cwd()}/package.json`)
  const pgMod = req('pg') as {
    Pool?: new (config?: PoolConfig) => Pool
    default?: { Pool?: new (config?: PoolConfig) => Pool }
  }
  const drizzleNodePg = req('drizzle-orm/node-postgres') as { drizzle: LazySqlDeps['drizzlePg'] }
  const drizzleOrm = req('drizzle-orm') as { sql: typeof DrizzleOrm.sql }
  const PoolCtor = pgMod.Pool ?? pgMod.default?.Pool
  if (!PoolCtor) throw new Error('Unable to load pg.Pool')
  cachedSqlDeps = { Pool: PoolCtor, drizzlePg: drizzleNodePg.drizzle, sql: drizzleOrm.sql }
  return cachedSqlDeps
}

const toAbortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Cloud DB query aborted'), { name: 'AbortError' })

const runWithAbortSignal = async <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return fn()
  if (signal.aborted) throw toAbortError(signal)
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(toAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const queryPromise = fn()
  queryPromise.catch(() => {})
  try {
    return await Promise.race([queryPromise, abortPromise])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export const registerCloudDbs = (defs: CloudDbsMap, reset = false): void => {
  if (reset) {
    for (const pool of poolCache.values()) void pool.end().catch(() => {})
    poolCache.clear()
    cloudDbRegistry.clear()
    drizzleCache.clear()
  }
  for (const [alias, def] of Object.entries(defs)) {
    const { schema, ...aliasCfg } = def
    const existingCfg = CORGE_CONFIG.cloud.db[alias]
    const merged = mergeAliasConfig(existingCfg, aliasCfg)
    CORGE_CONFIG.cloud.db[alias] = merged
    cloudDbRegistry.set(alias, {
      config: merged,
      schema: (schema ?? {}) as Record<string, unknown>
    })
  }
}

export const getRegisteredCloudDbs = (): Record<string, CloudDbDefinition<any>> => {
  const out: Record<string, CloudDbDefinition<any>> = {}
  const allAliases = new Set([...Object.keys(CORGE_CONFIG.cloud.db), ...cloudDbRegistry.keys()])
  for (const alias of allAliases) {
    const reg = cloudDbRegistry.get(alias)
    const cfg = mergeAliasConfig(reg?.config, CORGE_CONFIG.cloud.db[alias])
    out[alias] = { ...cfg, ...(reg?.schema ? { schema: reg.schema } : {}) }
  }
  return out
}

const cacheKey = (alias: string, isDev: boolean) => `${alias}:${isDev ? 'dev' : 'prod'}`

export class CloudDbService {
  readonly #corge: Corge
  readonly #handles = new Map<string, CloudDbHandle<any>>()

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #resolveEntry = (alias: string): { cfg: CloudDbAliasConfig; schema: Record<string, unknown> } | undefined => {
    const reg = cloudDbRegistry.get(alias)
    const cfgFromGlobal = CORGE_CONFIG.cloud.db[alias]
    if (!reg && !cfgFromGlobal) return undefined
    const cfg = mergeAliasConfig(reg?.config, cfgFromGlobal)
    if (cfg.enabled === false) return undefined
    return { cfg, schema: reg?.schema ?? {} }
  }

  #assertEntry = (alias: string): { cfg: CloudDbAliasConfig; schema: Record<string, unknown> } => {
    const entry = this.#resolveEntry(alias)
    if (!entry) {
      return this.#corge.errors.httpError(
        503,
        `Cloud DB alias "${alias}" is not registered or disabled`,
        'CLOUD_DB_NOT_CONFIGURED'
      )
    }
    return entry
  }

  #breakerKey = (alias: string, cfg: CloudDbAliasConfig): string => cfg.breakerKey ?? `cloud-db-${alias}`

  #getPool = (alias: string, isDev: boolean): Pool => {
    const { cfg } = this.#assertEntry(alias)
    const key = cacheKey(alias, isDev)
    const cached = poolCache.get(key)
    if (cached) return cached
    const envMap = resolveScopedEnvMap(this.#corge.env)
    const poolConfig = resolveCloudDbPoolConfig(cfg, isDev, envMap)
    if (!poolConfig) {
      return this.#corge.errors.httpError(
        503,
        `Cloud DB "${alias}" (${isDev ? 'dev' : 'prod'}) credentials are not configured`,
        'CLOUD_DB_NOT_CONFIGURED'
      )
    }
    const { Pool: PoolCtor } = loadSqlDeps()
    const pool = new PoolCtor(poolConfig)
    pool.on('error', (err) => {
      console.error(`[corge.cloud.db.${alias}:${isDev ? 'dev' : 'prod'}] idle pool error:`, err)
    })
    poolCache.set(key, pool)
    return pool
  }

  #getDrizzle = <TSchema extends Record<string, unknown>>(alias: string, isDev: boolean): NodePgDatabase<TSchema> => {
    const key = cacheKey(alias, isDev)
    const testOverride = testDbOverrides.get(key) ?? testDbOverrides.get(`${alias}:any`)
    if (testOverride) return testOverride as NodePgDatabase<TSchema>
    const cached = drizzleCache.get(key)
    if (cached) return cached as NodePgDatabase<TSchema>
    const { schema } = this.#assertEntry(alias)
    const pool = this.#getPool(alias, isDev)
    const { drizzlePg } = loadSqlDeps()
    const db = drizzlePg<TSchema>(pool, { schema: schema as TSchema })
    drizzleCache.set(key, db)
    return db
  }

  #advisoryLock = async (
    tx: { execute: (query: DrizzleOrm.SQLWrapper) => Promise<unknown> },
    namespace: string,
    key: string | number
  ): Promise<void> => {
    const { sql } = loadSqlDeps()
    const lockKey = buildAdvisoryLockKey(namespace, key)
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`)
  }

  #runTransaction = async <TSchema extends Record<string, unknown>, TResult>(
    alias: string,
    fn: (tx: CloudDbTx<TSchema>) => Promise<TResult>,
    opts?: CloudDbTransactionOptions
  ): Promise<TResult> => {
    await this.#corge.internals.resilience.acquireLimit('cloudDb')
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const entry = this.#resolveEntry(alias)
    const db = this.#getDrizzle<TSchema>(alias, isDev)
    const runTx = () =>
      db.transaction(async (tx) => {
        if (opts?.advisoryLock) {
          await this.#advisoryLock(tx, opts.advisoryLock.namespace, opts.advisoryLock.key)
        }
        return fn(tx)
      })
    const isTest = testDbOverrides.has(cacheKey(alias, isDev)) || testDbOverrides.has(`${alias}:any`)
    if (isTest || !entry) return runTx()
    return this.#corge.internals.resilience.circuitBreaker(this.#breakerKey(alias, entry.cfg), runTx, undefined, { isDev })
  }

  #runQuery = async <TRow extends QueryResultRow>(
    alias: string,
    text: string,
    params?: readonly unknown[],
    opts?: CloudDbQueryOptions
  ): Promise<TRow[]> => {
    if (opts?.signal?.aborted) throw toAbortError(opts.signal)
    await this.#corge.internals.resilience.acquireLimit('cloudDb')
    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const { cfg } = this.#assertEntry(alias)
    const pool = this.#getPool(alias, isDev)
    const res = await runWithAbortSignal(
      () =>
        this.#corge.internals.resilience.circuitBreaker(
          this.#breakerKey(alias, cfg),
          () => pool.query<TRow>(text, params ? [...params] : undefined),
          undefined,
          { isDev }
        ),
      opts?.signal
    )
    return res.rows
  }

  #checkHealth = async (alias: string, isDev: boolean): Promise<CloudDbHealthResult> => {
    const started = performance.now()
    try {
      const key = cacheKey(alias, isDev)
      if (testDbOverrides.has(key) || testDbOverrides.has(`${alias}:any`)) {
        return { alias, isDev, ok: true, latencyMs: Math.round(performance.now() - started) }
      }
      const pool = this.#getPool(alias, isDev)
      await pool.query('SELECT 1')
      return { alias, isDev, ok: true, latencyMs: Math.round(performance.now() - started) }
    } catch (err) {
      return {
        alias,
        isDev,
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  #closeAlias = async (alias: string): Promise<void> => {
    for (const flag of [false, true]) {
      const key = cacheKey(alias, flag)
      const pool = poolCache.get(key)
      poolCache.delete(key)
      drizzleCache.delete(key)
      if (pool) await pool.end().catch(() => {})
    }
  }

  handle = <TSchema extends Record<string, unknown> = Record<string, unknown>>(
    alias: string
  ): CloudDbHandle<TSchema> => {
    const cached = this.#handles.get(alias)
    if (cached) return cached as CloudDbHandle<TSchema>
    const created: CloudDbHandle<TSchema> = {
      alias,
      isConfigured: (isDev = Boolean(this.#corge.env.isDev)): boolean => {
        const key = cacheKey(alias, isDev)
        if (testDbOverrides.has(key) || testDbOverrides.has(`${alias}:any`)) return true
        const entry = this.#resolveEntry(alias)
        if (!entry) return false
        return Boolean(resolveCloudDbPoolConfig(entry.cfg, isDev, resolveScopedEnvMap(this.#corge.env)))
      },
      pool: (isDev = Boolean(this.#corge.env.isDev)): Pool => this.#getPool(alias, isDev),
      drizzle: (isDev = Boolean(this.#corge.env.isDev)): NodePgDatabase<TSchema> =>
        this.#getDrizzle<TSchema>(alias, isDev),
      transaction: <TResult>(fn: (tx: CloudDbTx<TSchema>) => Promise<TResult>, opts?: CloudDbTransactionOptions) =>
        this.#runTransaction<TSchema, TResult>(alias, fn, opts),
      advisoryLock: this.#advisoryLock,
      query: (text, params, opts) => this.#runQuery(alias, text, params, opts),
      health: (isDev = Boolean(this.#corge.env.isDev)) => this.#checkHealth(alias, isDev),
      close: () => this.#closeAlias(alias)
    }
    if (alias in CORGE_CONFIG.cloud.db || cloudDbRegistry.has(alias)) {
      this.#handles.set(alias, created)
    }
    return created
  }

  createProxy = (): CloudDbProxy => {
    const ignored = new Set(['then', 'catch', 'finally', 'toJSON', 'inspect', 'prototype'])
    return new Proxy({} as CloudDbProxy, {
      get: (target, prop, receiver) => {
        if (typeof prop !== 'string') return Reflect.get(target, prop, receiver)
        if (prop in Object.prototype) return Reflect.get(target, prop, receiver)
        if (ignored.has(prop)) return undefined
        return this.handle(prop)
      },
      ownKeys: () => [...new Set([...Object.keys(CORGE_CONFIG.cloud.db), ...cloudDbRegistry.keys()])],
      getOwnPropertyDescriptor: (_target, prop) =>
        typeof prop === 'string' && (prop in CORGE_CONFIG.cloud.db || cloudDbRegistry.has(prop))
          ? { enumerable: true, configurable: true }
          : undefined
    })
  }

  listDbs = (): string[] =>
    [...new Set([...Object.keys(CORGE_CONFIG.cloud.db), ...cloudDbRegistry.keys()])].filter(
      (alias) => CORGE_CONFIG.cloud.db[alias]?.enabled !== false
    )

  closeAllDbs = async (): Promise<void> => {
    const pools = [...poolCache.values()]
    poolCache.clear()
    drizzleCache.clear()
    await Promise.all(pools.map((p) => p.end().catch(() => {})))
  }

  setTestDb = (alias: string, db: NodePgDatabase<any>, isDev?: boolean): void => {
    const key = isDev === undefined ? `${alias}:any` : cacheKey(alias, isDev)
    testDbOverrides.set(key, db)
  }

  clearTestDbs = (): void => {
    testDbOverrides.clear()
  }
}
