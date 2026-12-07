import * as sqlOps from 'drizzle-orm'
import { drizzle as drizzlePg, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg, { type Pool, type QueryResultRow } from 'pg'
import { CORGE_CONFIG } from '../../config'
import type { Corge } from '../../index'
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

const cloudDbRegistry = new Map<string, RegisteredCloudDb>()
const poolCache = new Map<string, Pool>()
const drizzleCache = new Map<string, NodePgDatabase<any>>()
const testDbOverrides = new Map<string, NodePgDatabase<any>>()

export const registerCloudDbs = (defs: CloudDbsMap, reset = false): void => {
  if (reset) {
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
    const poolConfig = resolveCloudDbPoolConfig(cfg, isDev, process.env)
    if (!poolConfig) {
      return this.#corge.errors.httpError(
        503,
        `Cloud DB "${alias}" (${isDev ? 'dev' : 'prod'}) credentials are not configured`,
        'CLOUD_DB_NOT_CONFIGURED'
      )
    }
    const pool = new pg.Pool(poolConfig)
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
    const db = drizzlePg(pool, { schema }) as unknown as NodePgDatabase<TSchema>
    drizzleCache.set(key, db)
    return db
  }

  #advisoryLock = async (
    tx: { execute: (query: any) => Promise<any> },
    namespace: string,
    key: string | number
  ): Promise<void> => {
    const lockKey = buildAdvisoryLockKey(namespace, key)
    await tx.execute(sqlOps.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`)
  }

  handle = <TSchema extends Record<string, unknown> = Record<string, unknown>>(
    alias: string
  ): CloudDbHandle<TSchema> => ({
    alias,
    isConfigured: (isDev = Boolean(this.#corge.env.isDev)): boolean => {
      const key = cacheKey(alias, isDev)
      if (testDbOverrides.has(key) || testDbOverrides.has(`${alias}:any`)) return true
      const entry = this.#resolveEntry(alias)
      if (!entry) return false
      return Boolean(resolveCloudDbPoolConfig(entry.cfg, isDev, process.env))
    },
    pool: (isDev = Boolean(this.#corge.env.isDev)): Pool => this.#getPool(alias, isDev),
    drizzle: (isDev = Boolean(this.#corge.env.isDev)): NodePgDatabase<TSchema> =>
      this.#getDrizzle<TSchema>(alias, isDev),
    transaction: async <TResult>(
      fn: (tx: CloudDbTx<TSchema>) => Promise<TResult>,
      opts?: CloudDbTransactionOptions
    ): Promise<TResult> => {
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
      return this.#corge.internals.resilience.circuitBreaker(this.#breakerKey(alias, entry.cfg), runTx)
    },
    advisoryLock: this.#advisoryLock,
    query: async <TRow extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: readonly unknown[],
      opts?: CloudDbQueryOptions
    ): Promise<TRow[]> => {
      const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
      const { cfg } = this.#assertEntry(alias)
      const pool = this.#getPool(alias, isDev)
      const res = await this.#corge.internals.resilience.circuitBreaker(this.#breakerKey(alias, cfg), () =>
        pool.query<TRow>(text, params ? [...params] : undefined)
      )
      return res.rows
    },
    health: async (isDev = Boolean(this.#corge.env.isDev)): Promise<CloudDbHealthResult> => {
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
    },
    close: async (): Promise<void> => {
      for (const flag of [false, true]) {
        const key = cacheKey(alias, flag)
        const pool = poolCache.get(key)
        poolCache.delete(key)
        drizzleCache.delete(key)
        if (pool) await pool.end().catch(() => {})
      }
    }
  })

  createProxy = (): CloudDbProxy =>
    new Proxy({} as CloudDbProxy, {
      get: (_target, prop) => {
        if (typeof prop !== 'string') return undefined
        return this.handle(prop)
      },
      ownKeys: () => [...new Set([...Object.keys(CORGE_CONFIG.cloud.db), ...cloudDbRegistry.keys()])],
      getOwnPropertyDescriptor: (_target, prop) =>
        typeof prop === 'string' && (prop in CORGE_CONFIG.cloud.db || cloudDbRegistry.has(prop))
          ? { enumerable: true, configurable: true }
          : undefined
    })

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
