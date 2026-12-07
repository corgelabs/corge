import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import type { PoolConfig } from 'pg'
import { readEnvValue, resolveEnvScopedKey } from '../../utils'
import {
  DEFAULT_CLOUD_DB_ENV_KEYS,
  DEFAULT_CLOUD_DB_POOL,
  type CloudDbAliasConfig,
  type CloudDbConfig,
  type CloudDbEnvKeys,
  type CloudDbPoolConfig,
  type CloudDbSslConfig
} from './schema'

export { readEnvValue, resolveEnvScopedKey }

/**
 * Resolves a PEM certificate/key value from either a filesystem path, an inline PEM string,
 * or a Secret Manager `\n`-escaped PEM string.
 */
export const resolvePemValue = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.includes('-----BEGIN ')) {
    return trimmed.replace(/\\n/g, '\n')
  }
  try {
    return readFileSync(trimmed, 'utf8')
  } catch {
    return trimmed.replace(/\\n/g, '\n')
  }
}

export const mergeAliasConfig = (
  base: CloudDbAliasConfig | undefined,
  override: CloudDbAliasConfig | undefined
): CloudDbAliasConfig => ({
  ...base,
  ...override,
  ssl: { ...(base?.ssl ?? {}), ...(override?.ssl ?? {}) },
  pool: { ...(base?.pool ?? {}), ...(override?.pool ?? {}) },
  env: { ...(base?.env ?? {}), ...(override?.env ?? {}) },
  prod: base?.prod || override?.prod ? { ...(base?.prod ?? {}), ...(override?.prod ?? {}) } : undefined,
  dev: base?.dev || override?.dev ? { ...(base?.dev ?? {}), ...(override?.dev ?? {}) } : undefined
})

const effectiveEnvKeys = (cfg: CloudDbAliasConfig): CloudDbEnvKeys => ({
  ...DEFAULT_CLOUD_DB_ENV_KEYS,
  ...(cfg.env ?? {})
})

export const resolveEffectiveSsl = (cfg: CloudDbAliasConfig, isDev: boolean): CloudDbSslConfig => {
  const envOverride = isDev ? cfg.dev?.ssl : cfg.prod?.ssl
  return {
    mode: envOverride?.mode ?? cfg.ssl?.mode ?? 'auto',
    rejectUnauthorized: envOverride?.rejectUnauthorized ?? cfg.ssl?.rejectUnauthorized
  }
}

export const resolveEffectivePool = (cfg: CloudDbAliasConfig, isDev: boolean): CloudDbPoolConfig => {
  const envOverride = isDev ? cfg.dev?.pool : cfg.prod?.pool
  return {
    ...DEFAULT_CLOUD_DB_POOL,
    ...(cfg.pool ?? {}),
    ...(envOverride ?? {})
  }
}

const resolveExpectedInstanceCn = (
  cfg: CloudDbAliasConfig,
  isDev: boolean,
  envMap: Record<string, string | undefined>
): string | undefined => {
  const fromEnv = readEnvValue(envMap, cfg.instanceConnectionName, isDev)
  if (fromEnv) return fromEnv
  const raw = resolveEnvScopedKey(cfg.instanceConnectionName, isDev)
  if (!raw) return undefined
  if (raw.includes(':')) return raw
  return /^[A-Z][A-Z0-9_]*$/.test(raw) ? undefined : raw
}

const extractHostFromConnStr = (connStr: string): string | undefined => {
  try {
    return new URL(connStr).hostname.replace(/^\[|\]$/g, '')
  } catch {
    return undefined
  }
}

const maybeAttachCloudSqlIdentityCheck = (
  ssl: PoolConfig['ssl'],
  targetHost: string | undefined,
  cfg: CloudDbAliasConfig,
  isDev: boolean,
  envMap: Record<string, string | undefined>
): PoolConfig['ssl'] => {
  if (!ssl || typeof ssl !== 'object' || ssl.rejectUnauthorized !== true || !ssl.ca) return ssl
  if ((cfg.provider ?? 'cloud-sql-postgres') !== 'cloud-sql-postgres') return ssl
  const cleanHost = targetHost?.trim().replace(/^\[|\]$/g, '')
  if (!cleanHost || isIP(cleanHost) === 0) return ssl
  const expected = resolveExpectedInstanceCn(cfg, isDev, envMap)
  return {
    ...ssl,
    checkServerIdentity: (_host, cert) => {
      if (expected && cert.subject?.CN && cert.subject.CN !== expected) {
        return new Error(
          `Cloud SQL server certificate CN "${cert.subject.CN}" does not match expected instance "${expected}"`
        )
      }
      return undefined
    }
  }
}

const resolveBaseSsl = (
  sslCfg: CloudDbSslConfig,
  keys: CloudDbEnvKeys,
  isDev: boolean,
  envMap: Record<string, string | undefined>
): PoolConfig['ssl'] => {
  const sslFlag = readEnvValue(envMap, keys.sslEnabled, isDev)?.toLowerCase()
  const sslExplicitlyOff = sslFlag === 'false' || sslFlag === '0' || sslFlag === 'disable'
  const sslExplicitlyOn = sslFlag === 'true' || sslFlag === '1' || sslFlag === 'require'

  const ca = resolvePemValue(readEnvValue(envMap, keys.sslCa, isDev))
  const cert = resolvePemValue(readEnvValue(envMap, keys.sslCert, isDev))
  const key = resolvePemValue(readEnvValue(envMap, keys.sslKey, isDev))

  if (sslCfg.mode === 'disable' || (sslCfg.mode === 'auto' && sslExplicitlyOff)) {
    return false
  }
  if (sslCfg.mode === 'mtls' || (sslCfg.mode === 'auto' && (ca || cert || key))) {
    return {
      rejectUnauthorized: sslCfg.rejectUnauthorized ?? Boolean(ca),
      ...(ca ? { ca } : {}),
      ...(cert ? { cert } : {}),
      ...(key ? { key } : {})
    }
  }
  if (sslCfg.mode === 'require' || (sslCfg.mode === 'auto' && sslExplicitlyOn)) {
    return { rejectUnauthorized: sslCfg.rejectUnauthorized ?? true }
  }
  return false
}

export const resolveCloudDbPoolConfig = (
  cfg: CloudDbAliasConfig,
  isDev: boolean,
  envMap: Record<string, string | undefined> = process.env
): PoolConfig | undefined => {
  if (cfg.enabled === false) return undefined
  const keys = effectiveEnvKeys(cfg)
  const sslCfg = resolveEffectiveSsl(cfg, isDev)
  const poolCfg = resolveEffectivePool(cfg, isDev)
  const baseSsl = resolveBaseSsl(sslCfg, keys, isDev, envMap)

  const basePool: PoolConfig = {
    max: poolCfg.max,
    idleTimeoutMillis: poolCfg.idleTimeoutMs,
    connectionTimeoutMillis: poolCfg.connectionTimeoutMs,
    ...(poolCfg.statementTimeoutMs ? { statement_timeout: poolCfg.statementTimeoutMs } : {})
  }

  const connStr = readEnvValue(envMap, keys.connectionString, isDev)
  if (connStr) {
    const ssl = maybeAttachCloudSqlIdentityCheck(baseSsl, extractHostFromConnStr(connStr), cfg, isDev, envMap)
    return { ...basePool, ssl, connectionString: connStr }
  }

  const useCloudHost = baseSsl === false
  const host = useCloudHost
    ? (readEnvValue(envMap, keys.cloudHost, isDev) ?? readEnvValue(envMap, keys.host, isDev))
    : (readEnvValue(envMap, keys.host, isDev) ?? readEnvValue(envMap, keys.cloudHost, isDev))
  const database = readEnvValue(envMap, keys.database, isDev)
  const user = readEnvValue(envMap, keys.user, isDev)
  const password = readEnvValue(envMap, keys.password, isDev)

  if (!host || !database || !user) return undefined

  const portEnv = readEnvValue(envMap, keys.port, isDev)
  const parsedPort = portEnv ? Number(portEnv) : undefined
  const envOverridePort = isDev ? cfg.dev?.port : cfg.prod?.port
  const port =
    parsedPort && Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : (envOverridePort ?? cfg.port ?? 5432)
  const ssl = maybeAttachCloudSqlIdentityCheck(baseSsl, host, cfg, isDev, envMap)

  return {
    ...basePool,
    ssl,
    host,
    port,
    user,
    ...(password !== undefined ? { password } : {}),
    database
  }
}

/**
 * Collects Secret Manager secret names for all enabled cloud DB aliases scoped to `isDev`.
 * Prod functions mount only `prod` secrets; dev functions mount only `dev` secrets.
 */
export const collectCloudDbSecrets = (cloudDbMap: CloudDbConfig, isDev: boolean): string[] => {
  const secrets = new Set<string>()
  for (const cfg of Object.values(cloudDbMap)) {
    if (!cfg || cfg.enabled === false) continue
    const explicit = cfg.env
    const sslMode = resolveEffectiveSsl(cfg, isDev).mode
    const includeSsl = sslMode !== 'disable'

    if (explicit) {
      const entries: Array<[keyof CloudDbEnvKeys, boolean]> = [
        ['connectionString', true],
        ['host', true],
        ['cloudHost', true],
        ['port', true],
        ['user', true],
        ['password', true],
        ['database', true],
        ['sslEnabled', includeSsl],
        ['sslCa', includeSsl],
        ['sslCert', includeSsl],
        ['sslKey', includeSsl]
      ]
      for (const [field, active] of entries) {
        if (!active) continue
        const name = resolveEnvScopedKey(explicit[field], isDev)
        if (name) secrets.add(name)
      }
    } else {
      const defaults: Array<keyof CloudDbEnvKeys> = [
        'host',
        'cloudHost',
        'user',
        'password',
        'database',
        ...(includeSsl ? (['sslEnabled', 'sslCa', 'sslCert', 'sslKey'] as const) : [])
      ]
      for (const field of defaults) {
        const name = resolveEnvScopedKey(DEFAULT_CLOUD_DB_ENV_KEYS[field], isDev)
        if (name) secrets.add(name)
      }
    }
  }
  return [...secrets]
}

export const buildAdvisoryLockKey = (namespace: string, key: string | number): string =>
  `${namespace.trim()}:${String(key).trim()}`
