import type { Corge } from '../index'
import { isTransientProviderError } from '../utils'
import type { EmailProvider, NormalizedEmailRequest } from './schema'
import { formatEmailFromHeader, sanitizeHeaderValue } from './utils'

export const isEmailFailoverEligible = (err: unknown): boolean => {
  if (isTransientProviderError(err)) return true
  if (!err || typeof err !== 'object') return false
  const rec = err as Record<string, unknown>
  const status =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.statusCode === 'number'
        ? rec.statusCode
        : undefined
  if (status !== undefined) return status === 408 || status === 429 || status >= 500
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return lower.includes('timed out') || lower.includes('timeout') || lower.includes('fetch failed')
}

export const buildResendPayload = (req: NormalizedEmailRequest): Record<string, unknown> => ({
  from: formatEmailFromHeader(req.fromEmail, req.fromName),
  to: req.to,
  ...(req.cc?.length ? { cc: req.cc } : {}),
  ...(req.bcc?.length ? { bcc: req.bcc } : {}),
  ...(req.replyTo ? { reply_to: req.replyTo } : {}),
  subject: sanitizeHeaderValue(req.subject ?? req.template ?? 'Notification'),
  ...(req.html ? { html: req.html } : {}),
  ...(req.text ? { text: req.text } : {}),
  ...(!req.html && !req.text ? { text: req.subject ?? 'Notification' } : {}),
  ...(req.attachments.length
    ? {
        attachments: req.attachments.map((a) => ({
          filename: a.filename,
          content: a.contentBase64,
          content_type: a.contentType
        }))
      }
    : {}),
  ...(req.headers && Object.keys(req.headers).length ? { headers: req.headers } : {}),
  ...(req.tags ? { tags: Object.entries(req.tags).map(([name, value]) => ({ name, value })) } : {})
})

export const buildPostmarkPayload = (
  req: NormalizedEmailRequest,
  messageStream = 'outbound'
): Record<string, unknown> => ({
  From: formatEmailFromHeader(req.fromEmail, req.fromName),
  To: req.to.join(', '),
  ...(req.cc?.length ? { Cc: req.cc.join(', ') } : {}),
  ...(req.bcc?.length ? { Bcc: req.bcc.join(', ') } : {}),
  ...(req.replyTo ? { ReplyTo: req.replyTo } : {}),
  Subject: sanitizeHeaderValue(req.subject ?? req.template ?? 'Notification'),
  ...(req.html ? { HtmlBody: req.html } : {}),
  ...(req.text ? { TextBody: req.text } : {}),
  ...(!req.html && !req.text ? { TextBody: req.subject ?? 'Notification' } : {}),
  MessageStream: messageStream,
  ...(req.category ? { Tag: req.category.slice(0, 64) } : {}),
  ...(req.headers && Object.keys(req.headers).length
    ? { Headers: Object.entries(req.headers).map(([Name, Value]) => ({ Name, Value })) }
    : {}),
  ...(req.tags ? { Metadata: req.tags } : {}),
  ...(req.attachments.length
    ? {
        Attachments: req.attachments.map((a) => ({
          Name: a.filename,
          Content: a.contentBase64,
          ContentType: a.contentType
        }))
      }
    : {})
})

export const buildMailtrapPayload = (req: NormalizedEmailRequest): Record<string, unknown> => {
  const headers =
    req.replyTo || (req.headers && Object.keys(req.headers).length)
      ? { ...(req.headers ?? {}), ...(req.replyTo ? { 'Reply-To': req.replyTo } : {}) }
      : undefined
  return {
    from: { email: sanitizeHeaderValue(req.fromEmail), ...(req.fromName ? { name: sanitizeHeaderValue(req.fromName) } : {}) },
    to: req.to.map((email) => ({ email })),
    ...(req.cc?.length ? { cc: req.cc.map((email) => ({ email })) } : {}),
    ...(req.bcc?.length ? { bcc: req.bcc.map((email) => ({ email })) } : {}),
    ...(headers ? { headers } : {}),
    subject: sanitizeHeaderValue(req.subject ?? req.template ?? 'Notification'),
    ...(req.html ? { html: req.html } : {}),
    ...(req.text ? { text: req.text } : {}),
    ...(!req.html && !req.text ? { text: req.subject ?? 'Notification' } : {}),
    ...(req.category ? { category: req.category.slice(0, 255) } : {}),
    ...(req.tags ? { custom_variables: req.tags } : {}),
    ...(req.attachments.length
      ? {
          attachments: req.attachments.map((a) => ({
            filename: a.filename,
            content: a.contentBase64,
            type: a.contentType,
            disposition: 'attachment'
          }))
        }
      : {})
  }
}

const postEmailJson = async <T>(
  label: string,
  url: string,
  headers: Record<string, string>,
  payload: unknown,
  timeoutMs: number
): Promise<T> => {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) {
    const err = new Error(`${label} HTTP ${res.status}: ${await res.text().catch(() => '')}`)
    ;(err as { status?: number }).status = res.status
    throw err
  }
  return (await res.json().catch(() => ({}))) as T
}

export const postResendEmail = async (
  baseUrl: string,
  apiKey: string,
  req: NormalizedEmailRequest
): Promise<{ externalId: string }> => {
  const data = await postEmailJson<{ id?: string }>(
    'Resend',
    `${baseUrl.replace(/\/+$/, '')}/emails`,
    {
      Authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      ...(req.idempotencyKey ? { 'Idempotency-Key': req.emailId } : {})
    },
    buildResendPayload(req),
    15_000
  )
  return { externalId: data.id || `re_${req.emailId}` }
}

export const postResendBatch = async (
  baseUrl: string,
  apiKey: string,
  reqs: NormalizedEmailRequest[]
): Promise<{ externalIds: string[] }> => {
  const raw = await postEmailJson<{ data?: { id?: string }[] } | { id?: string }[]>(
    'Resend Batch',
    `${baseUrl.replace(/\/+$/, '')}/emails/batch`,
    { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    reqs.map(buildResendPayload),
    20_000
  )
  const items = Array.isArray(raw) ? raw : (raw.data ?? [])
  return { externalIds: reqs.map((r, idx) => items[idx]?.id || `re_${r.emailId}`) }
}

export const postPostmarkEmail = async (
  baseUrl: string,
  apiKey: string,
  messageStream: string,
  req: NormalizedEmailRequest
): Promise<{ externalId: string }> => {
  const data = await postEmailJson<{ MessageID?: string }>(
    'Postmark',
    `${baseUrl.replace(/\/+$/, '')}/email`,
    { 'X-Postmark-Server-Token': apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
    buildPostmarkPayload(req, messageStream),
    15_000
  )
  return { externalId: data.MessageID || `pm_${req.emailId}` }
}

export const postPostmarkBatch = async (
  baseUrl: string,
  apiKey: string,
  messageStream: string,
  reqs: NormalizedEmailRequest[]
): Promise<{ externalIds: string[]; itemErrors?: (string | undefined)[] }> => {
  const raw = await postEmailJson<{ MessageID?: string; ErrorCode?: number; Message?: string }[]>(
    'Postmark Batch',
    `${baseUrl.replace(/\/+$/, '')}/email/batch`,
    { 'X-Postmark-Server-Token': apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
    reqs.map((r) => buildPostmarkPayload(r, messageStream)),
    20_000
  )
  const items = Array.isArray(raw) ? raw : []
  const itemErrors = reqs.map((_, idx) => {
    const item = items[idx]
    if (!item) return 'Missing Postmark batch response item'
    if (typeof item.ErrorCode === 'number' && item.ErrorCode !== 0) {
      return item.Message || `Postmark ErrorCode ${item.ErrorCode}`
    }
    return undefined
  })
  return {
    externalIds: reqs.map((r, idx) => items[idx]?.MessageID || `pm_${r.emailId}`),
    ...(itemErrors.some(Boolean) ? { itemErrors } : {})
  }
}

export const postMailtrapEmail = async (
  sendUrl: string,
  apiKey: string,
  req: NormalizedEmailRequest
): Promise<{ externalId: string }> => {
  const data = await postEmailJson<{ success?: boolean; errors?: string[]; message_ids?: string[] }>(
    'Mailtrap',
    sendUrl,
    { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    buildMailtrapPayload(req),
    15_000
  )
  if (data.success === false) {
    throw new Error(`Mailtrap delivery rejected: ${data.errors?.join('; ') || 'unknown error'}`)
  }
  return { externalId: data.message_ids?.[0] || `mt_${req.emailId}` }
}

export const postMailtrapBatch = async (
  batchUrl: string,
  apiKey: string,
  reqs: NormalizedEmailRequest[]
): Promise<{ externalIds: string[]; itemErrors?: (string | undefined)[] }> => {
  const data = await postEmailJson<{
    success?: boolean
    errors?: string[]
    responses?: { success?: boolean; message_ids?: string[]; errors?: string[] }[]
  }>(
    'Mailtrap Batch',
    batchUrl,
    { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    { requests: reqs.map(buildMailtrapPayload) },
    20_000
  )
  if (data.success === false) {
    throw new Error(`Mailtrap batch rejected: ${data.errors?.join('; ') || 'unknown error'}`)
  }
  const items = Array.isArray(data.responses) ? data.responses : []
  const itemErrors = reqs.map((_, idx) => {
    const item = items[idx]
    if (!item) return 'Missing Mailtrap batch response item'
    if (item.success === false) {
      return item.errors?.join('; ') || 'Mailtrap batch delivery failed'
    }
    return undefined
  })
  return {
    externalIds: reqs.map((r, idx) => items[idx]?.message_ids?.[0] || `mt_${r.emailId}`),
    ...(itemErrors.some(Boolean) ? { itemErrors } : {})
  }
}

export const getEmailProviderApiKey = (corge: Corge, provider: EmailProvider): string => {
  const env = corge.env
  const isDev = Boolean(env.isDev)
  if (provider === 'resend') {
    return (isDev ? env.RESEND_SANDBOX_API_KEY : env.RESEND_API_KEY)?.trim() ?? ''
  }
  if (provider === 'postmark') {
    return (isDev ? env.POSTMARK_SANDBOX_API_KEY : env.POSTMARK_API_KEY)?.trim() ?? ''
  }
  return (isDev ? env.MAILTRAP_SANDBOX_API_KEY : env.MAILTRAP_API_KEY)?.trim() ?? ''
}

export const getMailtrapUrls = (corge: Corge): { sendUrl: string; batchUrl: string } => {
  const env = corge.env
  const mtCfg = corge.config.emails.mailtrap
  if (env.isDev) {
    if (!mtCfg.sandboxInboxId) {
      return corge.errors.httpError(
        500,
        'emails.mailtrap.sandboxInboxId is required when sending via Mailtrap in dev mode',
        'CONFIG_ERROR'
      )
    }
    const sbBase = mtCfg.sandboxBaseUrl.replace(/\/+$/, '')
    return { sendUrl: `${sbBase}/api/send/${mtCfg.sandboxInboxId}`, batchUrl: `${sbBase}/api/batch/${mtCfg.sandboxInboxId}` }
  }
  const base = mtCfg.baseUrl.replace(/\/+$/, '')
  return { sendUrl: `${base}/api/send`, batchUrl: `${base}/api/batch` }
}

export const resolveEmailProviderChain = (corge: Corge, override?: EmailProvider): (EmailProvider | 'dev')[] => {
  if (override) {
    if (getEmailProviderApiKey(corge, override)) return [override]
    if (corge.env.isDev) return ['dev']
    return corge.errors.httpError(500, `Missing API key for configured email provider "${override}"`, 'CONFIG_ERROR')
  }
  const emailsCfg = corge.config.emails
  const ordered = [...new Set<EmailProvider>([emailsCfg.provider, ...(emailsCfg.fallbackProviders ?? []).slice(0, 2)])]
  const ready = ordered.filter((p) => Boolean(getEmailProviderApiKey(corge, p)))
  if (ready.length > 0) return ready
  if (corge.env.isDev) return ['dev']
  return corge.errors.httpError(500, `Missing API key for configured email provider "${emailsCfg.provider}"`, 'CONFIG_ERROR')
}

const withEmailBreaker = async <T>(corge: Corge, provider: EmailProvider, cost: number, fn: () => Promise<T>): Promise<T> => {
  await corge.internals.resilience.acquireLimit('emails', cost)
  return corge.internals.resilience.circuitBreaker(`emails-${provider}`, fn, undefined, { isDev: corge.env.isDev })
}

export const dispatchSingleEmail = (
  corge: Corge,
  provider: EmailProvider | 'dev',
  req: NormalizedEmailRequest
): Promise<{ externalId: string }> => {
  if (provider === 'dev') return Promise.resolve({ externalId: `dev_${req.emailId}` })
  const apiKey = getEmailProviderApiKey(corge, provider)
  const emailsCfg = corge.config.emails
  if (provider === 'resend') {
    return withEmailBreaker(corge, 'resend', 1, () => postResendEmail(emailsCfg.resend.baseUrl, apiKey, req))
  }
  if (provider === 'postmark') {
    return withEmailBreaker(corge, 'postmark', 1, () =>
      postPostmarkEmail(emailsCfg.postmark.baseUrl, apiKey, emailsCfg.postmark.messageStream, req)
    )
  }
  const { sendUrl } = getMailtrapUrls(corge)
  return withEmailBreaker(corge, 'mailtrap', 1, () => postMailtrapEmail(sendUrl, apiKey, req))
}

export const dispatchBatchEmail = (
  corge: Corge,
  provider: EmailProvider | 'dev',
  reqs: NormalizedEmailRequest[]
): Promise<{ externalIds: string[]; itemErrors?: (string | undefined)[] }> => {
  if (provider === 'dev') return Promise.resolve({ externalIds: reqs.map((r) => `dev_${r.emailId}`) })
  const apiKey = getEmailProviderApiKey(corge, provider)
  const emailsCfg = corge.config.emails
  if (provider === 'resend') {
    return withEmailBreaker(corge, 'resend', reqs.length, () => postResendBatch(emailsCfg.resend.baseUrl, apiKey, reqs))
  }
  if (provider === 'postmark') {
    return withEmailBreaker(corge, 'postmark', reqs.length, () =>
      postPostmarkBatch(emailsCfg.postmark.baseUrl, apiKey, emailsCfg.postmark.messageStream, reqs)
    )
  }
  const { batchUrl } = getMailtrapUrls(corge)
  return withEmailBreaker(corge, 'mailtrap', reqs.length, () => postMailtrapBatch(batchUrl, apiKey, reqs))
}
