import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { ZodError } from 'zod'
import {
  CircuitBreakerOpenError,
  errorBodySchema,
  NonRetryableError,
  StaleWorkerEpochError,
  type Duration,
  type ErrorBody,
  type HttpErrorOptions
} from './schema'

export class CorgeHttpException extends HTTPException {
  readonly code?: string
  readonly body: ErrorBody

  constructor(status: ContentfulStatusCode, body: ErrorBody, headers: Record<string, string>) {
    super(status, {
      message: body.message ?? body.error,
      res: new Response(JSON.stringify(body), { status, headers })
    })
    this.name = 'CorgeHttpException'
    this.code = body.code
    this.body = body
  }
}

const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000
}

export const collectErrorChain = (err: unknown, maxDepth = 5): Record<string, unknown>[] => {
  const nodes: Record<string, unknown>[] = []
  const seen = new Set<unknown>()
  let cur: unknown = err
  while (cur && typeof cur === 'object' && !seen.has(cur) && nodes.length < maxDepth) {
    seen.add(cur)
    const rec = cur as Record<string, unknown>
    nodes.push(rec)
    cur = rec.lastError && typeof rec.lastError === 'object' ? rec.lastError : rec.cause
  }
  return nodes
}

const TRANSIENT_CODES = new Set([
  '08000', '08003', '08006', '53300', '57P01', '57P02', '57P03',
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
])

export const isUpstreamProviderError = (err: unknown): boolean => {
  if (!err) return false
  const chain = collectErrorChain(err)
  let rawStatus: number | undefined
  const msgs: string[] = []
  for (const node of chain) {
    if (rawStatus === undefined) {
      if (typeof node.statusCode === 'number') rawStatus = node.statusCode
      else if (typeof node.status === 'number') rawStatus = node.status
    }
    if (typeof node.message === 'string' && node.message) msgs.push(node.message)
  }
  const msg = msgs.length > 0 ? msgs.join(' ') : String(err)
  const parsedStatusMatch = /\b(?:status(?:\s+code)?|http)\s*[:=]?\s*(\d{3})\b/i.exec(msg)
  const status = rawStatus ?? (parsedStatusMatch?.[1] ? Number(parsedStatusMatch[1]) : undefined)
  if (status !== undefined) {
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) return false
    if (status === 408 || status === 429 || status >= 500) return true
  }
  for (const node of chain) {
    if (node.name === 'TimeoutError') return true
    if (typeof node.code === 'string' && TRANSIENT_CODES.has(node.code.toUpperCase())) return true
  }
  const lower = msg.toLowerCase()
  return (
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('socket hang up') ||
    lower.includes('bad gateway') ||
    lower.includes('service unavailable') ||
    lower.includes('gateway timeout') ||
    /\b(?:http|status|error|gateway)\s*[:=(]?\s*(?:502|503|504)\b/i.test(msg)
  )
}

export class ErrorsService {
  readonly NonRetryableError = NonRetryableError
  readonly StaleWorkerEpochError = StaleWorkerEpochError
  readonly CircuitBreakerOpenError = CircuitBreakerOpenError
  readonly CorgeHttpException = CorgeHttpException

  parseDuration = (d?: Duration, fallbackMs = 0): number => {
    if (d === undefined || d === null) return fallbackMs
    if (typeof d === 'number') {
      if (!Number.isFinite(d)) throw new Error(`Invalid duration: ${d}`)
      return Math.max(0, d)
    }
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(d.trim())
    if (!m) throw new Error(`Invalid duration: ${d}`)
    return Math.round(Number(m[1]) * (DURATION_UNITS[m[2]!] ?? 1))
  }

  buildErrorBody = (
    error: string,
    status?: number,
    code?: string,
    retryAfterOrOpts?: number | HttpErrorOptions
  ): ErrorBody => {
    const opts: HttpErrorOptions =
      typeof retryAfterOrOpts === 'number' ? { retryAfterMs: retryAfterOrOpts } : (retryAfterOrOpts ?? {})
    const extra: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(opts.extra ?? {})) {
      if (k !== 'error' && k !== 'message' && k !== 'status' && k !== 'code' && k !== 'retryAfterMs' && k !== 'details') {
        extra[k] = v
      }
    }
    return errorBodySchema.parse({
      ...extra,
      error,
      message: error,
      ...(code ? { code } : {}),
      ...(status ? { status } : {}),
      ...(opts.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) ? { retryAfterMs: Math.ceil(opts.retryAfterMs) } : {}),
      ...(opts.details !== undefined ? { details: opts.details } : {})
    })
  }

  isCorgeHttpException = (err: unknown): err is CorgeHttpException =>
    err instanceof CorgeHttpException ||
    Boolean(
      err && typeof err === 'object' && (err as { name?: unknown }).name === 'CorgeHttpException' && 'body' in err
    )

  extractHttpErrorBody = (err: unknown): ErrorBody | undefined => {
    if (this.isCorgeHttpException(err)) return err.body
    if (err instanceof HTTPException) {
      return this.buildErrorBody(err.message || `HTTP ${err.status}`, err.status)
    }
    return undefined
  }

  isStaleWorkerEpochError = (err: unknown): err is StaleWorkerEpochError =>
    err instanceof StaleWorkerEpochError ||
    Boolean(
      err &&
        typeof err === 'object' &&
        ((err as { isStaleWorkerEpoch?: unknown }).isStaleWorkerEpoch === true ||
          (err as { name?: unknown }).name === 'StaleWorkerEpochError')
    )

  nonRetryableError = (message: string, code?: string): never => {
    throw new NonRetryableError(message, code)
  }

  #jsonErr = (
    status: ContentfulStatusCode,
    error: string,
    code?: string,
    retryAfterOrOpts?: number | HttpErrorOptions
  ): CorgeHttpException => {
    const opts: HttpErrorOptions =
      typeof retryAfterOrOpts === 'number' ? { retryAfterMs: retryAfterOrOpts } : (retryAfterOrOpts ?? {})
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.headers ?? {}) }
    if (opts.retryAfterMs !== undefined && opts.retryAfterMs > 0) {
      headers['retry-after'] = String(Math.max(1, Math.ceil(opts.retryAfterMs / 1000)))
    }
    return new CorgeHttpException(status, this.buildErrorBody(error, status, code, opts), headers)
  }

  httpError = (
    status: ContentfulStatusCode,
    message: string,
    code?: string,
    retryAfterOrOpts?: number | HttpErrorOptions
  ): never => {
    throw this.#jsonErr(status, message, code, retryAfterOrOpts)
  }

  isNonRetryableError = (err: unknown): boolean => {
    if (
      err instanceof CircuitBreakerOpenError ||
      (err && typeof err === 'object' && (err as { isCircuitBreakerOpen?: unknown }).isCircuitBreakerOpen === true)
    ) {
      return false
    }
    if (err instanceof NonRetryableError || err instanceof ZodError) return true
    if (this.isCorgeHttpException(err) && err.code === 'CLOUD_TASK_CHAIN_DEPTH_EXCEEDED') return true
    if (err instanceof HTTPException) {
      return err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429
    }
    if (
      err &&
      typeof err === 'object' &&
      ((err as { nonRetryable?: unknown }).nonRetryable === true ||
        ('code' in err && (err.code === 'NOT_FOUND' || err.code === 5)))
    ) {
      return true
    }
    const msg = err instanceof Error ? err.message : String(err)
    return (
      msg.startsWith('File not found:') ||
      msg.startsWith('Not found:') ||
      msg.includes('NOT_FOUND') ||
      msg.includes('No document to update')
    )
  }

  toHttpError = (err: unknown): HTTPException => {
    if (err instanceof HTTPException) return err
    if (err instanceof ZodError) {
      return this.#jsonErr(
        400,
        err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
        'VALIDATION_ERROR',
        { details: err.issues }
      )
    }
    if (err instanceof CircuitBreakerOpenError) {
      return this.#jsonErr(503, err.message, 'CIRCUIT_BREAKER_OPEN', 15_000)
    }
    if (err instanceof NonRetryableError) {
      return this.#jsonErr(400, err.message, err.code ?? 'NON_RETRYABLE_ERROR')
    }
    const msg = err instanceof Error ? err.message : ''
    if (msg.startsWith('File not found:') || msg.startsWith('Not found:')) {
      return this.#jsonErr(404, msg, 'NOT_FOUND')
    }
    console.error('[http] unhandled error:', err)
    return this.#jsonErr(500, 'Internal server error', 'INTERNAL_SERVER_ERROR')
  }
}
