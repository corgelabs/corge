import { createHash, randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { Corge } from '../index'
import type {
  AuthEmailVariables,
  EmailCallOptions,
  EmailLogStatus,
  EmailProvider,
  EmailsConfig,
  EmailTemplateDefinition,
  NormalizedEmailRequest,
  ResolvedAttachment,
  SendBatchEmailResult,
  SendEmailResult,
  TransactionalEmailPayload,
  sendEmailInputSchema
} from './schema'

const EMAIL_IDEM_LEASE_MS = 60_000
const EMAIL_HEADER_NAME_RE = /^[A-Za-z0-9-]+$/
const RESERVED_EMAIL_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'reply-to',
  'content-type',
  'mime-version',
  'authorization',
  'dkim-signature',
  'return-path'
])

export const sanitizeCustomEmailHeaders = (
  headers?: Record<string, string>
): Record<string, string> | undefined => {
  if (!headers) return undefined
  const out: Record<string, string> = {}
  for (const [rawName, rawVal] of Object.entries(headers)) {
    const name = rawName.trim()
    if (!EMAIL_HEADER_NAME_RE.test(name) || RESERVED_EMAIL_HEADERS.has(name.toLowerCase())) continue
    const cleanVal = sanitizeHeaderValue(rawVal)
    if (cleanVal) out[name] = cleanVal
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export const normalizeEmail = (email: string): string => email.trim().toLowerCase()

export const suppressionDocId = (email: string): string =>
  createHash('sha256').update(normalizeEmail(email)).digest('hex')

export const idempotencyEmailDocId = (idempotencyKey: string, userId = ''): string =>
  `em_${createHash('sha256').update(`${userId}\0${idempotencyKey.trim()}`).digest('hex').slice(0, 40)}`

export const summarizeBatchEmailResults = (results: SendEmailResult[]): SendBatchEmailResult => ({
  total: results.length,
  sent: results.filter((r) => r.status === 'sent').length,
  suppressed: results.filter((r) => r.status === 'suppressed').length,
  failed: results.filter((r) => r.status === 'failed').length,
  results
})

export const sanitizeHeaderValue = (val: string): string => val.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim()

export const formatEmailFromHeader = (fromEmail: string, fromName?: string): string => {
  const cleanEmail = sanitizeHeaderValue(fromEmail)
  const cleanName = fromName ? sanitizeHeaderValue(fromName) : ''
  if (!cleanName) return cleanEmail
  const needsQuote = /["\\,;<>()@:\[\]]/.test(cleanName)
  const display = needsQuote ? `"${cleanName.replace(/["\\]/g, '\\$&')}"` : cleanName
  return `${display} <${cleanEmail}>`
}

const escapeHtmlEntities = (str: string): string =>
  str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const lookupVarPath = (vars: Record<string, unknown>, rawPath: string): string => {
  let cur: unknown = vars
  for (const part of rawPath.trim().split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return ''
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur === null || cur === undefined ? '' : String(cur)
}

export const interpolateEmailTemplate = (
  template: string | ((vars: Record<string, unknown>) => string) | undefined,
  vars: Record<string, unknown>,
  escapeHtml = false
): string | undefined => {
  if (template === undefined) return undefined
  if (typeof template === 'function') return template(vars)
  return template.replace(
    /\{\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}\}|\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g,
    (_, rawKey: string | undefined, escapedKey: string | undefined) => {
      if (rawKey !== undefined) return lookupVarPath(vars, rawKey)
      const val = lookupVarPath(vars, escapedKey!)
      return escapeHtml ? escapeHtmlEntities(val) : val
    }
  )
}

export const resolveTemplateFields = (
  parsed: z.infer<typeof sendEmailInputSchema>,
  tmpl: EmailTemplateDefinition<any> | undefined,
  vars: Record<string, unknown>,
  emailsCfg: EmailsConfig
) => {
  const rawSubject = parsed.subject ?? interpolateEmailTemplate(tmpl?.subject, vars, false)
  const rawFromName = parsed.fromName ?? tmpl?.fromName ?? emailsCfg.fromName
  return {
    subject: rawSubject !== undefined ? sanitizeHeaderValue(rawSubject) : undefined,
    html: parsed.html ?? interpolateEmailTemplate(tmpl?.html, vars, true),
    text: parsed.text ?? interpolateEmailTemplate(tmpl?.text, vars, false),
    fromEmail: sanitizeHeaderValue(parsed.fromEmail ?? tmpl?.fromEmail ?? emailsCfg.fromEmail),
    fromName: rawFromName ? sanitizeHeaderValue(rawFromName) : '',
    replyTo: parsed.replyTo ?? tmpl?.replyTo ?? emailsCfg.replyTo,
    category: tmpl?.category ?? parsed.template ?? parsed.purpose
  }
}

export const buildNormalizedEmailRequest = (
  emailId: string,
  toList: string[],
  parsed: z.infer<typeof sendEmailInputSchema>,
  tmpl: EmailTemplateDefinition<any> | undefined,
  vars: Record<string, unknown>,
  emailsCfg: EmailsConfig,
  attachments: ResolvedAttachment[],
  userId?: string
): NormalizedEmailRequest => {
  const f = resolveTemplateFields(parsed, tmpl, vars, emailsCfg)
  const headers = sanitizeCustomEmailHeaders(parsed.headers)
  return {
    emailId,
    to: toList,
    fromEmail: f.fromEmail,
    fromName: f.fromName,
    ...(f.replyTo ? { replyTo: f.replyTo } : {}),
    ...(parsed.cc?.length ? { cc: parsed.cc.map(normalizeEmail) } : {}),
    ...(parsed.bcc?.length ? { bcc: parsed.bcc.map(normalizeEmail) } : {}),
    ...(f.subject ? { subject: f.subject } : {}),
    ...(f.html ? { html: f.html } : {}),
    ...(f.text ? { text: f.text } : {}),
    ...(parsed.template ? { template: parsed.template } : {}),
    ...(f.category ? { category: f.category } : {}),
    variables: vars,
    attachments,
    ...(headers ? { headers } : {}),
    ...(parsed.tags ? { tags: parsed.tags } : {}),
    ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}),
    ...(parsed.purpose ? { purpose: parsed.purpose } : {}),
    ...(userId ? { userId } : {})
  }
}

export const buildAuthActionUrl = (
  baseUrl: string,
  actionPath: string,
  payload: TransactionalEmailPayload
): string => {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  const cleanPath = actionPath.startsWith('/') ? actionPath : `/${actionPath}`
  const url = new URL(`${cleanBase}${cleanPath}`)
  if (payload.token) url.searchParams.set('token', payload.token)
  if (payload.code) url.searchParams.set('code', payload.code)
  url.searchParams.set('email', payload.to)
  return url.toString()
}

export const renderDefaultAuthEmail = (
  vars: AuthEmailVariables,
  customSubject?: string
): { subject: string; html: string; text: string } => {
  const subject = customSubject || `${vars.appName} — ${vars.purpose.replace(/_/g, ' ')}`
  if (vars.purpose === 'welcome') {
    return {
      subject,
      html: `<p>Welcome to <strong>${escapeHtmlEntities(vars.appName)}</strong>!</p><p><a href="${escapeHtmlEntities(vars.actionUrl)}">Open ${escapeHtmlEntities(vars.appName)}</a></p>`,
      text: `Welcome to ${vars.appName}! Open: ${vars.actionUrl}`
    }
  }
  return {
    subject,
    html: [
      `<p>Your <strong>${escapeHtmlEntities(vars.appName)}</strong> verification code is:</p>`,
      `<p style="font-size:24px;font-weight:bold;letter-spacing:2px">${escapeHtmlEntities(vars.code)}</p>`,
      `<p>Or click the link below (expires in ${vars.expiresInMinutes} minutes):</p>`,
      `<p><a href="${escapeHtmlEntities(vars.actionUrl)}">${escapeHtmlEntities(vars.actionUrl)}</a></p>`
    ].join('\n'),
    text: `Your ${vars.appName} code is ${vars.code} (expires in ${vars.expiresInMinutes} minutes).\nLink: ${vars.actionUrl}`
  }
}

export const claimIdempotentEmail = async (
  corge: Corge,
  parsed: z.infer<typeof sendEmailInputSchema>,
  defaultProvider: EmailProvider | 'dev',
  opts?: EmailCallOptions
): Promise<{ deduplicated: true; result: SendEmailResult } | { deduplicated: false; emailId: string; leaseId: string }> => {
  const userId = opts?.userId ?? (corge.userId || undefined)
  const emailId = idempotencyEmailDocId(parsed.idempotencyKey!, userId ?? '')
  const db = corge.db.firestore()
  const docRef = db.collection('email_log').doc(emailId)
  const firstTo = normalizeEmail(Array.isArray(parsed.to) ? parsed.to[0]! : parsed.to)
  const emailsCfg = corge.config.emails
  const fromEmail = parsed.fromEmail ?? emailsCfg.fromEmail
  const fromName = parsed.fromName ?? emailsCfg.fromName

  await corge.internals.resilience.acquireLimit('firestore')
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef)
    const existing = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined
    const status = typeof existing?.status === 'string' ? (existing.status as EmailLogStatus) : undefined
    const now = Date.now()

    if (status && status !== 'failed' && status !== 'queued') {
      return {
        deduplicated: true as const,
        result: {
          emailId,
          ...(typeof existing?.externalMessageId === 'string' ? { externalMessageId: existing.externalMessageId } : {}),
          status,
          provider: (existing?.provider as EmailProvider | 'dev') ?? defaultProvider,
          deduplicated: true
        }
      }
    }
    if (status === 'queued' && typeof existing?.leaseUntilMs === 'number' && existing.leaseUntilMs > now) {
      return corge.errors.httpError(409, 'Email with this idempotencyKey is already in progress', 'IDEMPOTENCY_CONFLICT')
    }

    const leaseId = randomUUID()
    const nowDate = new Date(now)
    tx.set(docRef, {
      id: emailId,
      ...(userId ? { userId } : {}),
      provider: defaultProvider,
      to: firstTo,
      from: formatEmailFromHeader(fromEmail, fromName),
      ...(parsed.subject ? { subject: sanitizeHeaderValue(parsed.subject) } : {}),
      ...(parsed.template ? { template: parsed.template } : {}),
      ...(parsed.purpose ? { purpose: parsed.purpose } : {}),
      status: 'queued',
      leaseId,
      leaseUntilMs: now + EMAIL_IDEM_LEASE_MS,
      sentAt: nowDate.toISOString(),
      deleted: false,
      createdAt: existing?.createdAt ?? nowDate,
      updatedAt: nowDate
    })
    return { deduplicated: false as const, emailId, leaseId }
  })
}

export const patchFailedEmailLease = async (
  corge: Corge,
  emailId: string,
  errorMessage?: string,
  leaseId?: string
): Promise<void> => {
  const db = corge.db.firestore()
  const docRef = db.collection('email_log').doc(emailId)
  await db
    .runTransaction(async (tx) => {
      const snap = await tx.get(docRef)
      const existing = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined
      if (existing && existing.status !== 'queued') return
      if (leaseId && existing?.leaseId && existing.leaseId !== leaseId) return
      tx.set(
        docRef,
        { status: 'failed', leaseUntilMs: 0, ...(errorMessage ? { errorMessage } : {}), updatedAt: new Date() },
        { merge: true }
      )
    })
    .catch(() => {})
}
