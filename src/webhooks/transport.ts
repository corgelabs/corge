import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import type { Corge } from '../index'
import { isSafePublicUrl, resolveScopedEnvMap, resolveSafePublicUrl } from '../utils'
import type { DeliverWebhookOptions, DeliverWebhookResult, WebhookHttpTransport } from './schema'
import { defaultFetchTransport, resolveHmacSecret, signHmacRequest } from './utils'

const MAX_ERROR_BODY_CHARS = 250
const DEFAULT_BACKOFF_MS = [250, 900] as const

const readLimitedNodeResponse = (res: http.IncomingMessage, maxChars: number): Promise<string> =>
  new Promise((resolve) => {
    let total = ''
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => {
      if (total.length < maxChars) total += chunk.slice(0, maxChars - total.length)
      if (total.length >= maxChars) {
        res.destroy()
        resolve(total)
      }
    })
    res.on('end', () => resolve(total))
    res.on('error', () => resolve(total))
  })

const buildPinnedLookup = (pinnedAddress: string) => {
  const family = isIP(pinnedAddress) === 6 ? 6 : 4
  return (
    _hostname: string,
    options: unknown,
    callback: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
  ) => {
    if (options && typeof options === 'object' && (options as { all?: boolean }).all) {
      callback(null, [{ address: pinnedAddress, family }])
      return
    }
    callback(null, pinnedAddress, family)
  }
}

export const createPinnedHttpTransport = (pinnedAddresses: readonly string[]): WebhookHttpTransport => {
  const pinnedAddress = pinnedAddresses.find((a) => isIP(a) !== 0)
  return async (rawUrl, init) => {
    if (!pinnedAddress) return defaultFetchTransport(rawUrl, init)
    const parsed = new URL(rawUrl)
    const isHttps = parsed.protocol === 'https:'
    const client = isHttps ? https : http
    const headers: Record<string, string> = {
      ...init.headers,
      Host: parsed.host,
      'Content-Length': String(Buffer.byteLength(init.body, 'utf8'))
    }
    const reqOpts: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: init.method,
      headers,
      lookup: buildPinnedLookup(pinnedAddress) as unknown as https.RequestOptions['lookup'],
      ...(isHttps ? { servername: parsed.hostname, rejectUnauthorized: true } : {})
    }
    return new Promise((resolve, reject) => {
      if (init.signal.aborted) {
        reject(init.signal.reason instanceof Error ? init.signal.reason : new Error('Request aborted'))
        return
      }
      const onAbort = () => req.destroy(init.signal.reason instanceof Error ? init.signal.reason : new Error('Request aborted'))
      const req = client.request(reqOpts, async (res) => {
        init.signal.removeEventListener('abort', onAbort)
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          res.destroy()
          reject(Object.assign(new Error(`Webhook redirect blocked (HTTP ${status})`), { noRetry: true, webhookHttpStatus: status }))
          return
        }
        if (status >= 200 && status < 300) {
          res.resume()
          resolve({ ok: true, status, text: async () => '' })
          return
        }
        const errText = await readLimitedNodeResponse(res, MAX_ERROR_BODY_CHARS)
        resolve({ ok: false, status, text: async () => errText })
      })
      req.on('error', (err) => {
        init.signal.removeEventListener('abort', onAbort)
        reject(err)
      })
      init.signal.addEventListener('abort', onAbort, { once: true })
      req.end(init.body)
    })
  }
}

const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

const buildDynamicHeaders = (corge: Corge, opts: DeliverWebhookOptions, rawBody: string): Record<string, string> => {
  const isDev = opts.isDev ?? Boolean(corge.env.isDev)
  let hmacHeaders: Record<string, string> = {}
  if (opts.hmac) {
    const secret = resolveHmacSecret(opts.hmac, isDev, resolveScopedEnvMap(corge.env))
    if (!secret) throw new Error('Webhook signing secret is not configured')
    hmacHeaders = signHmacRequest({ method: 'POST', url: opts.url, rawBody, secret, spec: opts.hmac })
  }
  const hmacLower = new Set(Object.keys(hmacHeaders).map((k) => k.toLowerCase()))
  const safeCustom = Object.fromEntries(
    Object.entries(opts.headers ?? {}).filter(([k]) => !hmacLower.has(k.toLowerCase()))
  )
  return { 'Content-Type': 'application/json', ...safeCustom, ...hmacHeaders }
}

export const deliverDynamicWebhook = async (
  corge: Corge,
  opts: DeliverWebhookOptions,
  testTransport?: WebhookHttpTransport
): Promise<DeliverWebhookResult> => {
  if (!isSafePublicUrl(opts.url, { allowHttp: opts.allowHttp })) {
    return { delivered: false, attempts: 0, error: `Unsafe or non-public webhook URL rejected: ${opts.url}` }
  }
  let addresses: string[]
  try {
    const resolved = await resolveSafePublicUrl(opts.url, {
      skipDns: Boolean(testTransport),
      allowHttp: opts.allowHttp
    })
    addresses = resolved.addresses
  } catch (err) {
    return { delivered: false, attempts: 0, error: err instanceof Error ? err.message : String(err) }
  }

  const rawBody = typeof opts.payload === 'string' ? opts.payload : JSON.stringify(opts.payload)
  const headers = buildDynamicHeaders(corge, opts, rawBody)
  const transport =
    testTransport ?? (addresses.length > 0 ? createPinnedHttpTransport(addresses) : defaultFetchTransport)
  const maxAttempts = Math.max(1, Math.min(5, opts.maxAttempts ?? 3))
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS
  const timeoutMs = opts.timeoutMs ?? 10_000

  let lastStatus: number | undefined
  let lastError: string | undefined
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await transport(opts.url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(timeoutMs)
      })
      lastStatus = res.status
      if (res.ok) return { delivered: true, attempts: attempt, httpStatus: res.status }
      const body = await res.text().catch(() => '')
      lastError = `Webhook HTTP ${res.status}${body ? `: ${body.slice(0, MAX_ERROR_BODY_CHARS)}` : ''}`
      if (!isRetryableStatus(res.status)) {
        return { delivered: false, attempts: attempt, httpStatus: res.status, error: lastError }
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      const status =
        err && typeof err === 'object' && typeof (err as { webhookHttpStatus?: unknown }).webhookHttpStatus === 'number'
          ? (err as { webhookHttpStatus: number }).webhookHttpStatus
          : undefined
      if (status !== undefined) lastStatus = status
      if (err && typeof err === 'object' && (err as { noRetry?: boolean }).noRetry) {
        return { delivered: false, attempts: attempt, ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}), error: lastError }
      }
    }
    if (attempt < maxAttempts) await sleepMs(backoff[attempt - 1] ?? backoff[backoff.length - 1] ?? 250)
  }
  return {
    delivered: false,
    attempts: maxAttempts,
    ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
    ...(lastError ? { error: lastError } : {})
  }
}
