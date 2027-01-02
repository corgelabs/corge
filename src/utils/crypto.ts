import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { DbRole, EnvScopedString } from '../config'
import { collectErrorChain, isUpstreamProviderError } from './errors'

const DEFAULT_ENV_BINDINGS_MARKER = Symbol.for('corge.defaultEnvBindings')
const DNS_LOOKUP_TIMEOUT_MS = 3_000

export const constantTimeEqual = (a: string, b: string): boolean => {
  const hashA = createHash('sha256').update(a, 'utf8').digest()
  const hashB = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(hashA, hashB) && a.length === b.length
}

export const constantTimeEqualBytes = (a: Buffer, b: Buffer): boolean => {
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export type HeaderSource =
  | Headers
  | Request
  | { req: { header: (name: string) => string | undefined } }
  | Record<string, string | readonly string[] | undefined>

const pickHeaderVal = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined

export const readRequestHeader = (source: HeaderSource, name: string): string | undefined => {
  if (source instanceof Headers) return source.get(name) ?? undefined
  if (source instanceof Request) return source.headers.get(name) ?? undefined
  if (
    'req' in source &&
    source.req &&
    typeof source.req === 'object' &&
    'header' in source.req &&
    typeof source.req.header === 'function'
  ) {
    return source.req.header(name) ?? source.req.header(name.toLowerCase()) ?? undefined
  }
  const lower = name.toLowerCase()
  const rec = source as Record<string, string | readonly string[] | undefined>
  const direct = pickHeaderVal(rec[name]) ?? pickHeaderVal(rec[lower])
  if (direct !== undefined) return direct
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === lower) return pickHeaderVal(v)
  }
  return undefined
}

export const resolveEnvScopedKey = (spec: EnvScopedString | undefined, isDev: boolean): string | undefined => {
  if (!spec) return undefined
  const raw = typeof spec === 'string' ? spec : isDev ? spec.dev : spec.prod
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const withEnvIsDev = <T extends Record<string, string | boolean | undefined>>(env: T, isDev: boolean): T => {
  const next = { ...env, isDev } as T
  if ((env as Record<symbol, unknown>)[DEFAULT_ENV_BINDINGS_MARKER]) {
    Object.defineProperty(next, DEFAULT_ENV_BINDINGS_MARKER, { value: true, enumerable: false })
  }
  return next
}

export const resolveScopedEnvMap = (
  corgeEnv?: Record<string, string | boolean | undefined>
): Record<string, string | undefined> => {
  const merged: Record<string, string | undefined> = { ...process.env }
  if (!corgeEnv) return merged
  const isDefaultBindings = Boolean((corgeEnv as Record<symbol, unknown>)[DEFAULT_ENV_BINDINGS_MARKER])
  for (const [k, v] of Object.entries(corgeEnv)) {
    if (typeof v !== 'string') continue
    if (!isDefaultBindings || v.length > 0 || !(k in merged)) merged[k] = v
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
  if (keyBytes.length === 0) throw new Error(`Invalid ${providerLabel} webhook secret`)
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
  for (const node of collectErrorChain(err)) {
    if (node.isCircuitBreakerOpen === true || node.name === 'AbortError' || node.name === 'TimeoutError') return true
    if (
      node.code === 'EAI_AGAIN' ||
      node.code === 'UND_ERR_CONNECT_TIMEOUT' ||
      node.code === 'UND_ERR_HEADERS_TIMEOUT' ||
      node.code === 'UND_ERR_BODY_TIMEOUT'
    ) {
      return true
    }
  }
  return false
}

export const isDnsResolutionTransientError = (err: unknown): boolean =>
  collectErrorChain(err).some(
    (node) =>
      node.transientDns === true ||
      node.code === 'EAI_AGAIN' ||
      node.code === 'ETIMEDOUT' ||
      node.name === 'TimeoutError'
  )

export const parseBoundedDataUrl = (
  url: string,
  maxBytes: number
): { mediaType: string; bytes: Uint8Array<ArrayBuffer>; base64: string } | null => {
  const m = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url)
  if (!m?.[1] || !m[2]) return null
  const b64 = m[2].replace(/\s+/g, '')
  const estBytes = Math.floor((b64.length * 3) / 4)
  if (estBytes > maxBytes + 4) {
    throw Object.assign(new Error(`Data URL payload exceeds ${maxBytes} bytes`), { status: 413, code: 'PAYLOAD_TOO_LARGE' })
  }
  const buf = Buffer.from(b64, 'base64')
  if (buf.byteLength > maxBytes) {
    throw Object.assign(new Error(`Data URL payload exceeds ${maxBytes} bytes`), { status: 413, code: 'PAYLOAD_TOO_LARGE' })
  }
  const bytes = new Uint8Array(new ArrayBuffer(buf.byteLength))
  bytes.set(buf)
  return { mediaType: m[1].trim(), bytes, base64: b64 }
}

export const normalizeDate = (val: unknown, fallback = new Date()): Date => {
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? fallback : val
  if (val && typeof val === 'object') {
    if ('toDate' in val && typeof (val as { toDate?: unknown }).toDate === 'function') {
      return (val as { toDate: () => Date }).toDate()
    }
    const raw = val as { _seconds?: unknown; _nanoseconds?: unknown; seconds?: unknown; nanoseconds?: unknown }
    const secs = typeof raw._seconds === 'number' ? raw._seconds : typeof raw.seconds === 'number' ? raw.seconds : undefined
    if (secs !== undefined && Number.isFinite(secs)) {
      const nanos =
        typeof raw._nanoseconds === 'number'
          ? raw._nanoseconds
          : typeof raw.nanoseconds === 'number'
            ? raw.nanoseconds
            : 0
      return new Date(secs * 1000 + Math.floor(nanos / 1_000_000))
    }
  }
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val)
    if (!Number.isNaN(d.getTime())) return d
  }
  return fallback
}

export const resolveTargetRole = (
  callerUserId: string,
  callerRole: DbRole,
  targetUserId: string | undefined,
  explicitRole: DbRole | undefined,
  resolveFallback: (uid: string) => DbRole
): DbRole => {
  if (explicitRole) return explicitRole
  if (targetUserId !== undefined && targetUserId !== callerUserId) return resolveFallback(targetUserId)
  return callerRole
}

export const readTruncatedResponseText = async (
  res: Response,
  maxChars: number,
  opts?: { trimTrailingWord?: boolean }
): Promise<string> => {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < maxChars + 256) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } finally {
    await reader.cancel().catch(() => {})
  }
  const wasTruncated = text.length > maxChars
  const sliced = wasTruncated ? text.slice(0, maxChars) : text
  return wasTruncated && opts?.trimTrailingWord ? sliced.replace(/\s+\S*$/, '') : sliced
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

export const intersectScopes = (a: readonly string[], b: readonly string[]): string[] => {
  if (a.includes('*')) return [...b]
  if (b.includes('*')) return [...a]
  return [...new Set([...a.filter((s) => isScopeMatch([s], b)), ...b.filter((s) => isScopeMatch([s], a))])]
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

const parseIpv6ToGroups = (raw: string): number[] | undefined => {
  const zoneIdx = raw.indexOf('%')
  const ip = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw
  let normalized = ip
  const lastColon = ip.lastIndexOf(':')
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4Parts = ip.slice(lastColon + 1).split('.').map(Number)
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
    const hi = ((v4Parts[0]! << 8) | v4Parts[1]!).toString(16)
    const lo = ((v4Parts[2]! << 8) | v4Parts[3]!).toString(16)
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = normalized.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || missing < 0) return undefined
  const full = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left
  if (full.length !== 8) return undefined
  const groups = full.map((part) => (/^[0-9a-f]{1,4}$/i.test(part) ? parseInt(part, 16) : NaN))
  return groups.some((g) => Number.isNaN(g)) ? undefined : groups
}

const isPrivateIpv6Groups = (g: number[]): boolean => {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
  const lowIpv4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
  const isAllZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (isAllZeroPrefix && g5 === 0) return true // ::/128, ::1/128, IPv4-compatible ::/96
  if (isAllZeroPrefix && g5 === 0xffff) return isPrivateIpv4(lowIpv4) // ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true // SIIT ::ffff:0:0:0/96
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true // NAT64 64:ff9b::/96
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true // Local NAT64 64:ff9b:1::/48
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true // Discard 100::/64
  if (g0 === 0x2001 && g1 === 0x0000) return true // Teredo 2001:0::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true // Documentation 2001:db8::/32
  if (g0 === 0x2002) return true // 6to4 2002::/16
  if ((g0 & 0xfe00) === 0xfc00) return true // ULA fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true // Link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true // Site-local fec0::/10
  if ((g0 & 0xff00) === 0xff00) return true // Multicast ff00::/8
  return false
}

export const isPrivateOrReservedIp = (rawIp: string): boolean => {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (cleaned.includes('%')) return true
  const v = isIP(cleaned)
  if (v === 4) return isPrivateIpv4(cleaned)
  if (v === 6) {
    const groups = parseIpv6ToGroups(cleaned)
    return !groups || isPrivateIpv6Groups(groups)
  }
  return false
}

export const isSafePublicUrl = (raw: string, opts?: { allowHttp?: boolean }): boolean => {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' && !(opts?.allowHttp && u.protocol === 'http:')) return false
    if (u.username || u.password) return false
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    if (!host || host.includes('%')) return false
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'nip.io' ||
      host.endsWith('.nip.io') ||
      host === 'sslip.io' ||
      host.endsWith('.sslip.io') ||
      host === 'xip.io' ||
      host.endsWith('.xip.io') ||
      host === 'localtest.me' ||
      host.endsWith('.localtest.me') ||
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

export const resolveSafePublicUrl = async (
  raw: string,
  opts?: { skipDns?: boolean; allowHttp?: boolean }
): Promise<{ url: URL; addresses: string[] }> => {
  if (!isSafePublicUrl(raw, { allowHttp: opts?.allowHttp })) {
    throw new Error(`Unsafe or non-public URL rejected: ${raw}`)
  }
  const u = new URL(raw)
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (isIP(host) !== 0) return { url: u, addresses: [host] }
  if (opts?.skipDns) return { url: u, addresses: [] }
  const lookupPromise = lookup(host, { all: true })
  lookupPromise.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(`DNS lookup timed out for host: ${host}`), { transientDns: true })),
      DNS_LOOKUP_TIMEOUT_MS
    )
    timer.unref?.()
  })
  let records: { address: string }[]
  try {
    records = await Promise.race([lookupPromise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (records.length === 0 || records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new Error(`URL resolved to private or reserved IP address: ${host}`)
  }
  return { url: u, addresses: records.map((r) => r.address) }
}

export const assertSafePublicUrl = async (
  raw: string,
  opts?: { skipDns?: boolean; allowHttp?: boolean }
): Promise<URL> => (await resolveSafePublicUrl(raw, opts)).url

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
  if (parsed.username || parsed.password) {
    throw new Error(`Redirect URL must not contain credentials: ${candidate}`)
  }
  const origin = parsed.origin
  let fallbackOrigin: string | undefined
  try {
    fallbackOrigin = new URL(fallback).origin
  } catch {}
  const allowed =
    (fallbackOrigin !== undefined && origin === fallbackOrigin) ||
    allowedOrigins.some((entry) => {
      if (typeof entry === 'string') return entry === origin
      entry.lastIndex = 0
      return entry.test(origin)
    })
  if (!allowed) {
    throw new Error(`Redirect URL origin "${origin}" is not in auth.allowedOrigins`)
  }
  return parsed.toString()
}
