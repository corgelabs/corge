import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool, QueryResultRow } from 'pg'
import type { EnvScopedString } from '../../config'
import type { CircuitBreakerKey } from '../../utils'

export type CloudDbProvider = 'cloud-sql-postgres' | 'postgres'

export type CloudDbSslMode = 'auto' | 'mtls' | 'require' | 'disable'

export interface CloudDbEnvKeys {
  host?: EnvScopedString
  cloudHost?: EnvScopedString
  port?: EnvScopedString
  user?: EnvScopedString
  password?: EnvScopedString
  database?: EnvScopedString
  connectionString?: EnvScopedString
  sslEnabled?: EnvScopedString
  sslCa?: EnvScopedString
  sslCert?: EnvScopedString
  sslKey?: EnvScopedString
}

export interface CloudDbPoolConfig {
  max: number
  idleTimeoutMs: number
  connectionTimeoutMs: number
  statementTimeoutMs?: number
}

export interface CloudDbSslConfig {
  mode: CloudDbSslMode
  rejectUnauthorized?: boolean
}

export interface CloudDbEnvOverride {
  port?: number
  ssl?: Partial<CloudDbSslConfig>
  pool?: Partial<CloudDbPoolConfig>
}

export interface CloudDbAliasConfig {
  enabled?: boolean
  provider?: CloudDbProvider
  port?: number
  ssl?: Partial<CloudDbSslConfig>
  pool?: Partial<CloudDbPoolConfig>
  env?: CloudDbEnvKeys
  breakerKey?: CircuitBreakerKey
  prod?: CloudDbEnvOverride
  dev?: CloudDbEnvOverride
}

export type CloudDbConfig = Record<string, CloudDbAliasConfig>

export interface CloudDbDefinition<TSchema extends Record<string, unknown> = Record<string, unknown>>
  extends CloudDbAliasConfig {
  schema?: TSchema
}

export type CloudDbsMap = Record<string, CloudDbDefinition<any>>

/**
 * Augmentable registry interface so apps can declare typed aliases for `corge.cloud.db.<alias>`:
 * ```ts
 * declare module '@corgelabs/corge' {
 *   interface CloudDbRegistry {
 *     club: typeof pgSchema
 *   }
 * }
 * ```
 */
export interface CloudDbRegistry {}

export interface CloudDbTransactionOptions {
  isDev?: boolean
  advisoryLock?: { namespace: string; key: string | number }
}

export interface CloudDbQueryOptions {
  isDev?: boolean
  signal?: AbortSignal
}

export interface CloudDbHealthResult {
  alias: string
  isDev: boolean
  ok: boolean
  latencyMs: number
  error?: string
}

export type CloudDbTx<TSchema extends Record<string, unknown> = Record<string, unknown>> = Parameters<
  Parameters<NodePgDatabase<TSchema>['transaction']>[0]
>[0]

export interface CloudDbHandle<TSchema extends Record<string, unknown> = Record<string, unknown>> {
  readonly alias: string
  isConfigured: (isDev?: boolean) => boolean
  pool: (isDev?: boolean) => Pool
  drizzle: (isDev?: boolean) => NodePgDatabase<TSchema>
  transaction: <TResult>(
    fn: (tx: CloudDbTx<TSchema>) => Promise<TResult>,
    opts?: CloudDbTransactionOptions
  ) => Promise<TResult>
  advisoryLock: (tx: { execute: (query: any) => Promise<any> }, namespace: string, key: string | number) => Promise<void>
  query: <TRow extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
    opts?: CloudDbQueryOptions
  ) => Promise<TRow[]>
  health: (isDev?: boolean) => Promise<CloudDbHealthResult>
  close: () => Promise<void>
}

export type CloudDbProxy = {
  readonly [K in keyof CloudDbRegistry]: CloudDbRegistry[K] extends Record<string, unknown>
    ? CloudDbHandle<CloudDbRegistry[K]>
    : CloudDbHandle<Record<string, unknown>>
} & {
  readonly [alias: string]: CloudDbHandle<any>
}

export const DEFAULT_CLOUD_DB_ENV_KEYS: Required<CloudDbEnvKeys> = {
  host: 'DB_HOST',
  cloudHost: 'DB_CLOUD',
  port: 'DB_PORT',
  user: 'DB_USER',
  password: 'DB_PASSWORD',
  database: { prod: 'DB_NAME', dev: 'DB_NAME_DEV' },
  connectionString: { prod: 'DATABASE_URL', dev: 'DATABASE_DEV_URL' },
  sslEnabled: 'DB_SSL',
  sslCa: 'DB_SSL_CA',
  sslCert: 'DB_SSL_CERT',
  sslKey: 'DB_SSL_KEY'
}

export const DEFAULT_CLOUD_DB_POOL: CloudDbPoolConfig = {
  max: 5,
  idleTimeoutMs: 600_000,
  connectionTimeoutMs: 5_000
}

export const defineCloudDb = <TSchema extends Record<string, unknown>>(
  def: CloudDbDefinition<TSchema>
): CloudDbDefinition<TSchema> => def

export const defineCloudDbs = <T extends CloudDbsMap>(defs: T): T => defs
