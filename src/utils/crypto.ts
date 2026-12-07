import { createHmac, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { EnvScopedString } from '../config'
import { isUpstreamProviderError } from './breaker'

export const constantTimeEqual = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export const constantTimeEqualBytes = (a: Buffer, b: Buffer): boolean => {
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export type HeaderSource =
  | Headers
  | { req: { header: (name: string) => string | undefined } }
  | Record<string, string | undefined>

export const readRequestHeader = (source: HeaderSource, name: string): string | undefined => {
  if (source instanceof Headers) return source.get(name) ?? undefined
  if ('req' in source && source.req && typeof source.req === 'object' && typeof source.req.header === 'function') {
    return source.req.header(name) ?? source.req.header(name.toLowerCase()) ?? undefined
  }
  const lower = name.toLowerCase()
  const rec = source as Record<string, string | undefined>
  if (typeof rec[name] === 'string') return rec[name]
  if (typeof rec[lower] === 'string') return rec[lower]
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v
  }
  return undefined
}

export const resolveEnvScopedKey = (spec: EnvScopedString | undefined, isDev: boolean): string | undefined => {
  if (!spec) return undefined
  const raw = typeof spec === 'string' ? spec : isDev ? spec.dev : spec.prod
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const resolveScopedEnvMap = (
  corgeEnv?: Record<string, string | boolean | undefined>
): Record<string, string | undefined> => {
  const merged: Record<string, string | undefined> = { ...process.env }
  if (!corgeEnv) return merged
  for (const [k, v] of Object.entries(corgeEnv)) {
    if (typeof v !== 'string') continue
    if (v.length > 0 || !(k in merged)) merged[k] = v
  }
  return merged
}

export const readEnvValue = (
  envMap: Record<string, string | undefined>,
  spec: EnvScopedString | undefined,
  isDev: boolean
): string | undefined => {
  const key = resolveEnvScopedKey(spec, isDev)
  if (!key) return undefined
  const raw = envMap[key]?.trim()
  if (!raw || raw.toUpperCase() === 'DISABLED') return undefined
  return raw
}

export interface StandardWebhookVerifyOptions {
  rawBody: string
  msgId?: string
  timestamp?: string
  signatureHeader?: string
  secret: string
  toleranceSeconds: number
  providerLabel: string
  nowMs?: number
}

export const verifyStandardWebhookHmac = (opts: StandardWebhookVerifyOptions): void => {
  const { rawBody, msgId, timestamp, signatureHeader, secret, toleranceSeconds, providerLabel, nowMs = Date.now() } =
    opts
  if (!secret) throw new Error(`Missing ${providerLabel} webhook secret`)
  if (!msgId || !timestamp || !signatureHeader) {
    throw new Error(`Missing ${providerLabel} webhook signature headers`)
  }
  const ts = Number(timestamp)
  if (!Number.isFinite(ts) || Math.abs(Math.floor(nowMs / 1000) - ts) > toleranceSeconds) {
    throw new Error(`${providerLabel} webhook timestamp outside replay tolerance`)
  }
  const secretStr = secret.startsWith('whsec_') ? secret.slice(6) : secret
  const keyBytes = Buffer.from(secretStr, 'base64')
  const expected = createHmac('sha256', keyBytes).update(`${msgId}.${timestamp}.${rawBody}`).digest()
  const candidates = signatureHeader
    .split(/\s+/)
    .map((part) => (part.startsWith('v1,') ? part.slice(3) : part))
    .filter(Boolean)
  const matched = candidates.some((sig) => {
    try {
      return constantTimeEqualBytes(expected, Buffer.from(sig, 'base64'))
    } catch {
      return false
    }
  })
  if (!matched) throw new Error(`Invalid ${providerLabel} webhook signature`)
}

export const isTransientProviderError = (err: unknown): boolean => {
  if (isUpstreamProviderError(err)) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown; isCircuitBreakerOpen?: unknown }
  return (
    e.isCircuitBreakerOpen === true ||
    e.name === 'AbortError' ||
    e.name === 'TimeoutError' ||
    e.code === 'EAI_AGAIN' ||
    e.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    e.code === 'UND_ERR_BODY_TIMEOUT'
  )
}

export const normalizeDate = (val: unknown): Date => {
  if (val instanceof Date) return val
  if (val && typeof val === 'object' && 'toDate' in val && typeof (val as { toDate?: unknown }).toDate === 'function') {
    return (val as { toDate: () => Date }).toDate()
  }
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val)
    if (!Number.isNaN(d.getTime())) return d
  }
  return new Date()
}

export const isScopeMatch = (
  requiredScopes: readonly string[] | undefined,
  callerScopes: readonly string[] | undefined
): boolean => {
  if (!requiredScopes || requiredScopes.length === 0) return true
  if (!callerScopes || callerScopes.length === 0) return false
  if (callerScopes.includes('*')) return true
  return requiredScopes.some((req) =>
    callerScopes.some((held) => {
      if (held === req) return true
      if (held.endsWith(':*')) return req.startsWith(held.slice(0, -1))
      if (held.endsWith('.*')) return req.startsWith(held.slice(0, -1))
      return false
    })
  )
}

const isPrivateIpv4 = (ip: string): boolean => {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts as [number, number, number, number]
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

export const isPrivateOrReservedIp = (rawIp: string): boolean => {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase()
  const v = isIP(ip)
  if (v === 4) return isPrivateIpv4(ip)
  if (v === 6) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb') || ip.startsWith('ff')) {
      return true
    }
    const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
    if (v4Mapped?.[1]) return isPrivateIpv4(v4Mapped[1])
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip)
    if (hexMapped?.[1] && hexMapped[2]) {
      const hi = parseInt(hexMapped[1], 16)
      const lo = parseInt(hexMapped[2], 16)
      return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
    }
    return false
  }
  return false
}

export const isSafePublicUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!host) return false
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal' ||
      host === 'metadata'
    ) {
      return false
    }
    if (isIP(host) !== 0) return !isPrivateOrReservedIp(host)
    return true
  } catch {
    return false
  }
}

export const assertSafePublicUrl = async (raw: string, opts?: { skipDns?: boolean }): Promise<URL> => {
  if (!isSafePublicUrl(raw)) {
    throw new Error(`Unsafe or non-public URL rejected: ${raw}`)
  }
  const u = new URL(raw)
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (!opts?.skipDns && isIP(host) === 0) {
    const records = await lookup(host, { all: true })
    if (records.length === 0 || records.some((r) => isPrivateOrReservedIp(r.address))) {
      throw new Error(`URL resolved to private or reserved IP address: ${host}`)
    }
  }
  return u
}

export const assertAllowedRedirectUrl = (
  url: string | undefined,
  fallback: string,
  allowedOrigins: readonly (string | RegExp)[]
): string => {
  const candidate = url?.trim() || fallback
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid redirect URL: ${candidate}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Redirect URL must use http or https: ${candidate}`)
  }
  const origin = parsed.origin
  let fallbackOrigin: string | undefined
  try {
    fallbackOrigin = new URL(fallback).origin
  } catch {}
  const allowed =
    (fallbackOrigin !== undefined && origin === fallbackOrigin) ||
    allowedOrigins.some((entry) => (typeof entry === 'string' ? entry === origin : entry.test(origin)))
  if (!allowed) {
    throw new Error(`Redirect URL origin "${origin}" is not in auth.allowedOrigins`)
  }
  return parsed.toString()
}
