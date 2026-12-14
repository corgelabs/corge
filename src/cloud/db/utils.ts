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

const PG_DUMMY_BASE = 'postgres://corge-base'

const parsePgUrl = (connStr: string): { parsed: URL; hasDummyHost: boolean; isRelative: boolean } | undefined => {
  if (connStr.startsWith('/')) return undefined
  const encoded = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(connStr)
    ? encodeURI(connStr).replace(/%25(\d\d)/g, '%$1')
    : connStr
  const isRelative = !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(encoded)
  try {
    return { parsed: new URL(encoded, PG_DUMMY_BASE), hasDummyHost: false, isRelative }
  } catch {
    if (!/@\//.test(encoded)) return undefined
    try {
      return {
        parsed: new URL(encoded.replace('@/', '@___corge_dummy___/'), PG_DUMMY_BASE),
        hasDummyHost: true,
        isRelative
      }
    } catch {
      return undefined
    }
  }
}

const extractHostFromConnStr = (connStr: string): string | undefined => {
  if (connStr.startsWith('/')) return connStr.split(' ')[0] || undefined
  const res = parsePgUrl(connStr)
  if (!res) return undefined
  const queryHost = res.parsed.searchParams.get('host')?.trim()
  if (queryHost) return queryHost.replace(/^\[|\]$/g, '')
  if (res.hasDummyHost || res.isRelative) return undefined
  const host = res.parsed.hostname
  return host ? host.replace(/^\[|\]$/g, '') : undefined
}

const toCloudSqlCertCn = (instanceConnectionName: string): string => {
  const parts = instanceConnectionName.split(':')
  return parts.length === 3 ? `${parts[0]}:${parts[2]}` : instanceConnectionName
}

const maybeAttachCloudSqlIdentityCheck = (
  ssl: PoolConfig['ssl'],
  targetHost: string | undefined,
  cfg: CloudDbAliasConfig,
  isDev: boolean,
  envMap: Record<string, string | undefined>
): PoolConfig['ssl'] => {
  if (!ssl || typeof ssl !== 'object' || ssl.rejectUnauthorized !== true) return ssl
  if ((cfg.provider ?? 'cloud-sql-postgres') !== 'cloud-sql-postgres') return ssl
  const cleanHost = targetHost?.trim().replace(/^\[|\]$/g, '')
  if (!cleanHost || isIP(cleanHost) === 0) return ssl
  const rawExpected = resolveExpectedInstanceCn(cfg, isDev, envMap)
  if (!rawExpected) return ssl // Defer to Node's default RFC 6125 checkServerIdentity
  const expectedCn = toCloudSqlCertCn(rawExpected)
  return {
    ...ssl,
    checkServerIdentity: (_host, cert) => {
      const rawCn = cert.subject?.CN
      const actualCn = (Array.isArray(rawCn) ? rawCn[0] : rawCn)?.trim()
      if (!actualCn || (actualCn !== expectedCn && actualCn !== rawExpected)) {
        return new Error(
          `Cloud SQL server certificate CN "${actualCn ?? ''}" does not match expected instance "${expectedCn}"`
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
      rejectUnauthorized: sslCfg.rejectUnauthorized ?? true,
      ...(ca ? { ca } : {}),
      ...(cert ? { cert } : {}),
      ...(key ? { key } : {})
    }
  }
  if (sslCfg.mode === 'require' || (sslCfg.mode === 'auto' && sslExplicitlyOn)) {
    return {
      rejectUnauthorized: sslCfg.rejectUnauthorized ?? true,
      ...(ca ? { ca } : {})
    }
  }
  return false
}

const SSL_QUERY_PARAMS = ['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'ssl', 'sslnegotiation', 'uselibpqcompat'] as const

const stripSslQueryParams = (connStr: string): string => {
  const res = parsePgUrl(connStr)
  if (!res) return connStr
  for (const key of [...res.parsed.searchParams.keys()]) {
    if ((SSL_QUERY_PARAMS as readonly string[]).includes(key.toLowerCase())) {
      res.parsed.searchParams.delete(key)
    }
  }
  let out = res.parsed.toString()
  if (res.isRelative && out.startsWith(`${PG_DUMMY_BASE}/`)) out = out.slice(PG_DUMMY_BASE.length + 1)
  return res.hasDummyHost ? out.replace('@___corge_dummy___/', '@/') : out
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
    const sslFlag = readEnvValue(envMap, keys.sslEnabled, isDev)?.toLowerCase()
    const sslExplicitlyOff =
      sslCfg.mode === 'disable' || (sslCfg.mode === 'auto' && (sslFlag === 'false' || sslFlag === '0' || sslFlag === 'disable'))
    const ssl = maybeAttachCloudSqlIdentityCheck(baseSsl, extractHostFromConnStr(connStr), cfg, isDev, envMap)
    const cleanConnStr = (ssl && typeof ssl === 'object') || sslExplicitlyOff ? stripSslQueryParams(connStr) : connStr
    return { ...basePool, ssl, connectionString: cleanConnStr }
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

export const buildAdvisoryLockKey = (namespace: string, key: string | number): string => {
  const ns = namespace.trim().replace(/\0/g, '')
  const k = String(key).trim().replace(/\0/g, '')
  return `${ns.length}:${ns}:${k}`
}
