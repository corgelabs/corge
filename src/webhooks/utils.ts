import { createHash, createHmac } from 'node:crypto'
import type { Context } from 'hono'
import type { AppEnv } from '../config'
import {
  constantTimeEqualBytes,
  readRequestHeader,
  readTruncatedResponseText,
  resolveEnvScopedKey
} from '../utils'
import type {
  HmacVerifyResult,
  WebhookHmacSpec,
  WebhookHttpTransport,
  WebhookTargetDefinition,
  WebhookTargetsMap
} from './schema'

const DEFAULT_TOLERANCE_SECONDS = 300

export const resolveHmacSecret = (
  spec: WebhookHmacSpec,
  isDev: boolean,
  envMap: Record<string, string | undefined> = process.env
): string | undefined => {
  if (spec.secret?.trim()) return spec.secret.trim()
  const key = resolveEnvScopedKey(spec.secretEnv, isDev)
  if (!key) return undefined
  const val = envMap[key]?.trim()
  return val && val.toUpperCase() !== 'DISABLED' ? val : undefined
}

export const resolveWebhookTargetUrl = (
  target: WebhookTargetDefinition,
  isDev: boolean,
  envMap: Record<string, string | undefined> = process.env
): string | undefined => {
  let base = resolveEnvScopedKey(target.url, isDev)
  if (!base && target.urlEnv) {
    const key = resolveEnvScopedKey(target.urlEnv, isDev)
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
    const urlKey = resolveEnvScopedKey(target.urlEnv, isDev)
    if (urlKey) names.add(urlKey)
    const secretKey = resolveEnvScopedKey(target.hmac?.secretEnv, isDev)
    if (secretKey) names.add(secretKey)
  }
  return [...names]
}

export const matchesEventPattern = (eventType: string, patterns: readonly string[]): boolean => {
  for (const pattern of patterns) {
    if (pattern === '*' || pattern === eventType) return true
    if (pattern.endsWith('.*') || pattern.endsWith('*')) {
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
  if (!constantTimeEqualBytes(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'INVALID_SIGNATURE', timestampSec: tsSec }
  }
  return { valid: true, timestampSec: tsSec }
}

export const buildWebhookDeliveryDocId = (eventId: string, target: string): string => {
  const clean = `${eventId}__${target}`.replace(/[^A-Za-z0-9_-]/g, '_')
  const hash = createHash('sha256').update(`${eventId}\0${target}`).digest('hex').slice(0, 24)
  return `wh_${clean.slice(0, 80)}_${hash}`
}

export const testDeliveredKey = (deliveryId: string, isDev: boolean): string => `${isDev ? 'd' : 'p'}:${deliveryId}`

export const extractWebhookHttpStatus = (err: unknown): number | undefined =>
  err && typeof err === 'object' && typeof (err as { webhookHttpStatus?: unknown }).webhookHttpStatus === 'number'
    ? (err as { webhookHttpStatus: number }).webhookHttpStatus
    : undefined

export const defaultFetchTransport: WebhookHttpTransport = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: 'error' })
  if (res.ok) {
    await res.body?.cancel().catch(() => {})
    return { ok: true, status: res.status, text: async () => '' }
  }
  const errText = await readTruncatedResponseText(res, 250)
  return { ok: false, status: res.status, text: async () => errText }
}
