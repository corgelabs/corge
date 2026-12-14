import { createHash, createHmac } from 'node:crypto'
import { Timestamp } from 'firebase-admin/firestore'
import type { Corge } from '../index'
import { constantTimeEqual, readRequestHeader, verifyStandardWebhookHmac } from '../utils'
import type {
  EmailLogStatus,
  EmailProvider,
  MailtrapWebhookEvent,
  PostmarkWebhookEvent,
  ResendWebhookEvent
} from './schema'

const EMAIL_WEBHOOK_IDEM_TTL_MS = 24 * 60 * 60 * 1000

export const RESEND_STATUS_MAP: Record<string, EmailLogStatus> = {
  'email.sent': 'sent',
  'email.delivered': 'delivered',
  'email.opened': 'opened',
  'email.clicked': 'clicked',
  'email.bounced': 'bounced',
  'email.complained': 'complained'
}

export const POSTMARK_STATUS_MAP: Record<string, EmailLogStatus> = {
  Delivery: 'delivered',
  Open: 'opened',
  Click: 'clicked',
  SpamComplaint: 'complained',
  SubscriptionChange: 'complained',
  Bounce: 'bounced'
}

export const MAILTRAP_STATUS_MAP: Record<string, EmailLogStatus> = {
  delivery: 'delivered',
  open: 'opened',
  click: 'clicked',
  bounce: 'bounced',
  reject: 'bounced',
  suspension: 'bounced',
  'spam complaint': 'complained',
  spam: 'complained',
  unsubscribe: 'complained'
}

const EMAIL_STATUS_RANK: Record<EmailLogStatus, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  opened: 3,
  clicked: 4,
  bounced: 5,
  complained: 5,
  failed: 5,
  suppressed: 5
}

export interface NormalizedWebhookUpdate {
  externalId?: string
  recipient?: string
  status: EmailLogStatus
  rawEvent: string
  eventKey?: string
}

export const verifyResendWebhookHmac = (
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  toleranceSeconds: number
): ResendWebhookEvent => {
  const msgId = (readRequestHeader(headers, 'svix-id') ?? readRequestHeader(headers, 'webhook-id'))?.trim()
  const timestamp = (readRequestHeader(headers, 'svix-timestamp') ?? readRequestHeader(headers, 'webhook-timestamp'))?.trim()
  const signatureHeader = (readRequestHeader(headers, 'svix-signature') ?? readRequestHeader(headers, 'webhook-signature'))?.trim()
  verifyStandardWebhookHmac({ rawBody, msgId, timestamp, signatureHeader, secret, toleranceSeconds, providerLabel: 'Resend' })
  return JSON.parse(rawBody) as ResendWebhookEvent
}

export const verifyPostmarkWebhookAuth = (
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string
): PostmarkWebhookEvent[] => {
  if (!secret) throw new Error('Missing Postmark webhook secret')
  const headerToken = (
    readRequestHeader(headers, 'x-postmark-webhook-secret') ?? readRequestHeader(headers, 'x-webhook-secret')
  )?.trim()
  const authHeader = readRequestHeader(headers, 'authorization')?.trim()

  let matched = Boolean(headerToken && constantTimeEqual(headerToken, secret))
  if (!matched && authHeader) {
    if (authHeader.toLowerCase().startsWith('basic ')) {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8')
      const colonIdx = decoded.indexOf(':')
      const passwordPart = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded
      matched = constantTimeEqual(decoded, secret) || constantTimeEqual(passwordPart, secret)
    } else if (authHeader.toLowerCase().startsWith('bearer ')) {
      matched = constantTimeEqual(authHeader.slice(7).trim(), secret)
    }
  }
  if (!matched) throw new Error('Invalid Postmark webhook secret')

  const parsed = JSON.parse(rawBody) as unknown
  return Array.isArray(parsed) ? (parsed as PostmarkWebhookEvent[]) : [parsed as PostmarkWebhookEvent]
}

export const verifyMailtrapWebhookHmac = (
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  toleranceSeconds = 300
): MailtrapWebhookEvent[] => {
  const sigHeader = readRequestHeader(headers, 'mailtrap-signature')?.trim()
  if (!sigHeader || !secret) throw new Error('Missing Mailtrap-Signature header or webhook secret')
  const cleanSig = sigHeader.startsWith('sha256=') ? sigHeader.slice(7).trim() : sigHeader
  const expectedHex = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  if (!constantTimeEqual(cleanSig, expectedHex)) throw new Error('Invalid Mailtrap webhook HMAC signature')

  const parsed = JSON.parse(rawBody) as
    | { events?: MailtrapWebhookEvent[] }
    | MailtrapWebhookEvent[]
    | MailtrapWebhookEvent
  const events = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && 'events' in parsed && Array.isArray(parsed.events)
      ? parsed.events
      : [parsed as MailtrapWebhookEvent]

  const nowSeconds = Math.floor(Date.now() / 1000)
  const maxEventAgeSeconds = Math.max(toleranceSeconds, 86_400)
  for (const ev of events) {
    if (typeof ev.timestamp !== 'number' || !Number.isFinite(ev.timestamp)) {
      throw new Error('Mailtrap webhook event missing valid timestamp')
    }
    if (nowSeconds - ev.timestamp > maxEventAgeSeconds || ev.timestamp - nowSeconds > toleranceSeconds) {
      throw new Error('Mailtrap webhook timestamp outside replay tolerance')
    }
  }
  return events
}

const parseResendWebhook = (
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  toleranceSeconds: number
): { processed: number; updates: NormalizedWebhookUpdate[] } => {
  const event = verifyResendWebhookHmac(rawBody, headers, secret, toleranceSeconds)
  const status = RESEND_STATUS_MAP[event.type]
  const rawTo = Array.isArray(event.data?.to) ? event.data.to : event.data?.to ? [event.data.to] : []
  const recipients = rawTo.map((r) => String(r).trim()).filter(Boolean)
  const svixId = (readRequestHeader(headers, 'svix-id') ?? readRequestHeader(headers, 'webhook-id'))?.trim()
  const baseKey = svixId ? `resend:${svixId}` : event.data?.email_id ? `resend:${event.data.email_id}:${event.type}` : undefined
  if (!status) return { processed: 1, updates: [] }
  const targets = recipients.length > 0 ? recipients : [undefined]
  return {
    processed: 1,
    updates: targets.map((recipient, idx) => ({
      ...(event.data?.email_id ? { externalId: event.data.email_id } : {}),
      ...(recipient ? { recipient } : {}),
      status,
      rawEvent: rawBody,
      ...(baseKey ? { eventKey: targets.length > 1 ? `${baseKey}:${idx}:${recipient?.toLowerCase() ?? ''}` : baseKey } : {})
    }))
  }
}

export const parseAndVerifyEmailWebhook = (
  provider: EmailProvider,
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  toleranceSeconds: number
): { processed: number; updates: NormalizedWebhookUpdate[] } => {
  if (provider === 'resend') {
    return parseResendWebhook(rawBody, headers, secret, toleranceSeconds)
  }

  if (provider === 'postmark') {
    const events = verifyPostmarkWebhookAuth(rawBody, headers, secret)
    const updates: NormalizedWebhookUpdate[] = []
    const nowMs = Date.now()
    const maxEventAgeMs = Math.max(toleranceSeconds, 86_400) * 1000
    for (const ev of events) {
      const rawEv = ev as Record<string, unknown>
      const rawTs = rawEv.BouncedAt ?? rawEv.DeliveredAt ?? rawEv.ReceivedAt ?? rawEv.ChangedAt
      if (typeof rawTs !== 'string' || !rawTs.trim()) {
        throw new Error('Postmark webhook event missing required timestamp')
      }
      const parsedMs = Date.parse(rawTs)
      if (Number.isNaN(parsedMs)) throw new Error('Postmark webhook event has invalid timestamp')
      if (nowMs - parsedMs > maxEventAgeMs || parsedMs - nowMs > toleranceSeconds * 1000) {
        throw new Error('Postmark webhook timestamp outside replay tolerance')
      }
      if (!ev.RecordType) continue
      if (
        ev.RecordType === 'Bounce' &&
        ev.Type &&
        ev.Type !== 'HardBounce' &&
        ev.Type !== 'BadEmailAddress' &&
        ev.Type !== 'SpamNotification'
      ) {
        continue
      }
      if (ev.RecordType === 'SubscriptionChange' && rawEv.SuppressSending !== true) continue
      const status = POSTMARK_STATUS_MAP[ev.RecordType]
      if (!status) continue
      const recipient = ev.Email ?? ev.Recipient
      updates.push({
        ...(ev.MessageID ? { externalId: ev.MessageID } : {}),
        ...(recipient ? { recipient } : {}),
        status,
        rawEvent: JSON.stringify(ev),
        eventKey: `postmark:${ev.MessageID ?? ''}:${ev.RecordType ?? ''}:${ev.Email ?? ev.Recipient ?? ''}`
      })
    }
    return { processed: events.length, updates }
  }

  const events = verifyMailtrapWebhookHmac(rawBody, headers, secret, toleranceSeconds)
  const updates: NormalizedWebhookUpdate[] = []
  for (const ev of events) {
    const status = MAILTRAP_STATUS_MAP[ev.event?.toLowerCase() ?? '']
    if (!status) continue
    updates.push({
      ...(ev.message_id ? { externalId: ev.message_id } : {}),
      ...(ev.email ? { recipient: ev.email } : {}),
      status,
      rawEvent: JSON.stringify(ev),
      eventKey: `mailtrap:${ev.message_id ?? ''}:${ev.event ?? ''}:${ev.timestamp ?? ''}:${ev.email ? ev.email.trim().toLowerCase() : ''}`
    })
  }
  return { processed: events.length, updates }
}

const emailWebhookDocId = (eventKey: string): string =>
  `email_wh_${createHash('sha256').update(eventKey).digest('hex').slice(0, 40)}`

export const claimEmailWebhookEvent = async (corge: Corge, eventKey: string): Promise<boolean> => {
  let db: ReturnType<Corge['db']['firestore']> | undefined
  try {
    db = typeof corge.db?.firestore === 'function' ? corge.db.firestore() : undefined
  } catch {
    return true
  }
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') return true

  const docId = emailWebhookDocId(eventKey)
  const ref = db.collection('_idempotency').doc(docId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined
    const now = Date.now()
    if (snap.exists && (typeof data?.expiresAtMs !== 'number' || data.expiresAtMs > now)) return false
    const expiresAtMs = now + EMAIL_WEBHOOK_IDEM_TTL_MS
    tx.set(ref, {
      id: docId,
      eventKey,
      createdAt: new Date(now).toISOString(),
      expiresAtMs,
      expiresAt: Timestamp.fromMillis(expiresAtMs)
    })
    return true
  })
}

const releaseEmailWebhookEvent = async (corge: Corge, eventKey: string): Promise<void> => {
  try {
    const db = typeof corge.db?.firestore === 'function' ? corge.db.firestore() : undefined
    if (!db || typeof db.collection !== 'function') return
    await db.collection('_idempotency').doc(emailWebhookDocId(eventKey)).delete()
  } catch {}
}

export const applyEmailWebhookStatus = async (
  corge: Corge,
  provider: EmailProvider,
  update: NormalizedWebhookUpdate
): Promise<void> => {
  const nowIso = new Date().toISOString()
  const normRecipient = update.recipient ? update.recipient.trim().toLowerCase() : undefined
  if ((update.status === 'bounced' || update.status === 'complained') && normRecipient) {
    const supId = createHash('sha256').update(normRecipient).digest('hex')
    const now = new Date()
    await corge.internals.resilience.acquireLimit('firestore')
    await corge.db.firestore().collection('email_suppression').doc(supId).set(
      {
        id: supId,
        email: normRecipient,
        reason: update.status === 'complained' ? 'spam_complaint' : 'hard_bounce',
        provider,
        rawEvent: update.rawEvent.slice(0, 1000),
        suppressedAt: nowIso,
        deleted: false,
        createdAt: now,
        updatedAt: now
      },
      { merge: true }
    )
  }

  const logs = update.externalId
    ? await corge.db.list('email_log', { where: { externalMessageId: update.externalId }, limit: 5 }, { bypassRbac: true })
    : normRecipient
      ? await corge.db.list('email_log', { where: { to: normRecipient }, limit: 1 }, { bypassRbac: true })
      : []

  const nextRank = EMAIL_STATUS_RANK[update.status] ?? 0
  await Promise.all(
    logs.map((log) => {
      const prevRank = EMAIL_STATUS_RANK[log.status] ?? 0
      const shouldAdvanceStatus = nextRank >= prevRank
      const patch = {
        ...(shouldAdvanceStatus ? { status: update.status } : {}),
        ...(update.status === 'delivered' ? { deliveredAt: nowIso } : {}),
        ...(update.status === 'bounced' || update.status === 'complained' ? { bouncedAt: nowIso } : {})
      }
      return Object.keys(patch).length > 0 ? corge.db.update('email_log', log.id, patch, { bypassRbac: true }) : Promise.resolve()
    })
  )
}

const getEmailWebhookSecret = (corge: Corge, provider: EmailProvider): string => {
  const env = corge.env
  const isDev = Boolean(env.isDev)
  if (provider === 'resend') return (isDev ? env.RESEND_SANDBOX_WEBHOOK_SECRET : env.RESEND_WEBHOOK_SECRET)?.trim() ?? ''
  if (provider === 'postmark') {
    return (isDev ? env.POSTMARK_SANDBOX_WEBHOOK_SECRET : env.POSTMARK_WEBHOOK_SECRET)?.trim() ?? ''
  }
  return (isDev ? env.MAILTRAP_SANDBOX_WEBHOOK_SECRET : env.MAILTRAP_WEBHOOK_SECRET)?.trim() ?? ''
}

export const verifyAndProcessEmailWebhook = async (
  corge: Corge,
  provider: EmailProvider,
  rawBody: string,
  headers: Record<string, string | undefined>
): Promise<{ received: true; processed: number }> => {
  const secret = getEmailWebhookSecret(corge, provider)
  let parsed: ReturnType<typeof parseAndVerifyEmailWebhook>
  try {
    parsed = parseAndVerifyEmailWebhook(
      provider,
      rawBody,
      headers,
      secret,
      corge.config.emails.webhookToleranceSeconds
    )
  } catch (err) {
    return corge.errors.httpError(
      401,
      err instanceof Error ? err.message : `Invalid ${provider} webhook signature`,
      'INVALID_WEBHOOK_SIGNATURE'
    )
  }
  for (const u of parsed.updates) {
    if (u.eventKey && !(await claimEmailWebhookEvent(corge, u.eventKey))) continue
    try {
      await applyEmailWebhookStatus(corge, provider, u)
    } catch (err) {
      if (u.eventKey) await releaseEmailWebhookEvent(corge, u.eventKey)
      throw err
    }
  }
  return { received: true, processed: parsed.processed }
}
