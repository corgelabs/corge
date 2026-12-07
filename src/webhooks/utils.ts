import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import type { AppEnv, EnvScopedString } from '../config'
import type { HmacVerifyResult, WebhookHmacSpec, WebhookTargetDefinition, WebhookTargetsMap } from './schema'

const DEFAULT_TOLERANCE_SECONDS = 300

export const resolveWebhookEnvScoped = (spec: EnvScopedString | undefined, isDev: boolean): string | undefined => {
  if (!spec) return undefined
  const raw = typeof spec === 'string' ? spec : isDev ? spec.dev : spec.prod
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const resolveHmacSecret = (
  spec: WebhookHmacSpec,
  isDev: boolean,
  envMap: Record<string, string | undefined> = process.env
): string | undefined => {
  if (spec.secret?.trim()) return spec.secret.trim()
  const key = resolveWebhookEnvScoped(spec.secretEnv, isDev)
  if (!key) return undefined
  const val = envMap[key]?.trim()
  return val && val.toUpperCase() !== 'DISABLED' ? val : undefined
}

export const resolveWebhookTargetUrl = (
  target: WebhookTargetDefinition,
  isDev: boolean,
  envMap: Record<string, string | undefined> = process.env
): string | undefined => {
  let base = resolveWebhookEnvScoped(target.url, isDev)
  if (!base && target.urlEnv) {
    const key = resolveWebhookEnvScoped(target.urlEnv, isDev)
    const raw = key ? envMap[key]?.trim() : undefined
    if (raw && raw.toUpperCase() !== 'DISABLED') base = raw
  }
  if (!base) return undefined
  if (!target.path) return base
  const cleanBase = base.replace(/\/+$/, '')
  const cleanPath = target.path.startsWith('/') ? target.path : `/${target.path}`
  return `${cleanBase}${cleanPath}`
}

export const collectWebhookSecrets = (targets: WebhookTargetsMap, isDev: boolean): string[] => {
  const names = new Set<string>()
  for (const target of Object.values(targets)) {
    if (!target || target.enabled === false) continue
    const urlKey = resolveWebhookEnvScoped(target.urlEnv, isDev)
    if (urlKey) names.add(urlKey)
    const secretKey = resolveWebhookEnvScoped(target.hmac?.secretEnv, isDev)
    if (secretKey) names.add(secretKey)
  }
  return [...names]
}

export const matchesEventPattern = (eventType: string, patterns: readonly string[]): boolean => {
  for (const pattern of patterns) {
    if (pattern === '*' || pattern === eventType) return true
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1)
      if (eventType.startsWith(prefix)) return true
    } else if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1)
      if (eventType.startsWith(prefix)) return true
    }
  }
  return false
}

export const buildCanonicalSigningInput = (opts: {
  preset: WebhookHmacSpec['preset']
  timestamp: string
  method: string
  url: string
  rawBody: string
}): string => {
  if (opts.preset === 'timestamp-body') {
    return `${opts.timestamp}.${opts.rawBody}`
  }
  const parsed = new URL(opts.url, 'http://localhost')
  const signedPath = `${parsed.pathname}${parsed.search}`
  return `${opts.timestamp}\n${opts.method.toUpperCase()}\n${signedPath}\n${opts.rawBody}`
}

export const signHmacRequest = (opts: {
  method: string
  url: string
  rawBody: string
  secret: string
  spec: WebhookHmacSpec
  timestampSec?: number
}): Record<string, string> => {
  const ts = String(Math.floor(opts.timestampSec ?? Date.now() / 1000))
  const signingInput = buildCanonicalSigningInput({
    preset: opts.spec.preset,
    timestamp: ts,
    method: opts.method,
    url: opts.url,
    rawBody: opts.rawBody
  })
  const hex = createHmac('sha256', opts.secret).update(signingInput).digest('hex')
  const tsHeader = opts.spec.timestampHeader ?? 'X-Timestamp'
  const sigHeader = opts.spec.signatureHeader ?? 'X-Signature'
  const prefix = opts.spec.signaturePrefix ?? ''
  return {
    [tsHeader]: ts,
    [sigHeader]: `${prefix}${hex}`,
    ...(opts.spec.versionHeader && opts.spec.version ? { [opts.spec.versionHeader]: opts.spec.version } : {})
  }
}

export const readRequestHeader = (
  source: Context<AppEnv> | Headers | Record<string, string | undefined> | undefined,
  name: string
): string | undefined => {
  if (!source) return undefined
  if (source instanceof Headers) return source.get(name) ?? undefined
  if (
    'req' in source &&
    source.req &&
    typeof source.req === 'object' &&
    'header' in source.req &&
    typeof source.req.header === 'function'
  ) {
    return source.req.header(name)
  }
  const map = source as Record<string, string | undefined>
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === target) return v
  }
  return undefined
}

export const verifyHmacRequest = (opts: {
  method: string
  url: string
  rawBody: string
  headers: Context<AppEnv> | Headers | Record<string, string | undefined>
  secret: string | undefined
  spec: WebhookHmacSpec
  nowMs?: number
}): HmacVerifyResult => {
  if (!opts.secret) return { valid: false, reason: 'MISSING_SECRET' }
  const tsHeader = opts.spec.timestampHeader ?? 'X-Timestamp'
  const sigHeader = opts.spec.signatureHeader ?? 'X-Signature'
  const rawTs = readRequestHeader(opts.headers, tsHeader)?.trim()
  const rawSig = readRequestHeader(opts.headers, sigHeader)?.trim()
  if (!rawTs || !rawSig) return { valid: false, reason: 'MISSING_HEADERS' }

  const tsNum = Number(rawTs)
  if (!Number.isFinite(tsNum) || tsNum <= 0) return { valid: false, reason: 'INVALID_TIMESTAMP' }
  const tsSec = tsNum > 1e12 ? Math.floor(tsNum / 1000) : Math.floor(tsNum)
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000)
  const tolerance = opts.spec.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS
  if (Math.abs(nowSec - tsSec) > tolerance) {
    return { valid: false, reason: 'TIMESTAMP_EXPIRED', timestampSec: tsSec }
  }

  const prefix = opts.spec.signaturePrefix ?? ''
  let providedHex = rawSig
  if (prefix) {
    if (!rawSig.toLowerCase().startsWith(prefix.toLowerCase())) {
      return { valid: false, reason: 'INVALID_SIGNATURE', timestampSec: tsSec }
    }
    providedHex = rawSig.slice(prefix.length)
  }
  if (!/^[a-f0-9]{64}$/i.test(providedHex)) {
    return { valid: false, reason: 'INVALID_SIGNATURE', timestampSec: tsSec }
  }

  const signingInput = buildCanonicalSigningInput({
    preset: opts.spec.preset,
    timestamp: rawTs,
    method: opts.method,
    url: opts.url,
    rawBody: opts.rawBody
  })
  const expectedHex = createHmac('sha256', opts.secret).update(signingInput).digest('hex')
  const providedBuf = Buffer.from(providedHex.toLowerCase(), 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'INVALID_SIGNATURE', timestampSec: tsSec }
  }
  return { valid: true, timestampSec: tsSec }
}

export const buildWebhookDeliveryDocId = (eventId: string, target: string): string => {
  const raw = `${eventId}__${target}`
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_')
  if (cleaned.length <= 128) return cleaned
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 24)
  return `${cleaned.slice(0, 102)}__${hash}`
}
