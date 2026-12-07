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
  spam: 'complained'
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
  for (const ev of events) {
    if (typeof ev.timestamp !== 'number' || !Number.isFinite(ev.timestamp)) {
      throw new Error('Mailtrap webhook event missing valid timestamp')
    }
    if (Math.abs(nowSeconds - ev.timestamp) > toleranceSeconds) {
      throw new Error('Mailtrap webhook timestamp outside replay tolerance')
    }
  }
  return events
}

export const parseAndVerifyEmailWebhook = (
  provider: EmailProvider,
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  toleranceSeconds: number
): { processed: number; updates: NormalizedWebhookUpdate[] } => {
  if (provider === 'resend') {
    const event = verifyResendWebhookHmac(rawBody, headers, secret, toleranceSeconds)
    const status = RESEND_STATUS_MAP[event.type]
    const recipient = Array.isArray(event.data?.to) ? event.data.to[0] : event.data?.to
    return {
      processed: 1,
      updates: status
        ? [{ ...(event.data?.email_id ? { externalId: event.data.email_id } : {}), ...(recipient ? { recipient } : {}), status, rawEvent: rawBody }]
        : []
    }
  }

  if (provider === 'postmark') {
    const events = verifyPostmarkWebhookAuth(rawBody, headers, secret)
    const updates: NormalizedWebhookUpdate[] = []
    for (const ev of events) {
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
      rawEvent: JSON.stringify(ev)
    })
  }
  return { processed: events.length, updates }
}

export const claimEmailWebhookEvent = async (corge: Corge, eventKey: string): Promise<boolean> => {
  let db: ReturnType<Corge['db']['firestore']> | undefined
  try {
    db = typeof corge.db?.firestore === 'function' ? corge.db.firestore() : undefined
  } catch {
    return true
  }
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') return true

  const docId = `email_wh_${createHash('sha256').update(eventKey).digest('hex').slice(0, 40)}`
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

  const patch = {
    status: update.status,
    ...(update.status === 'delivered' ? { deliveredAt: nowIso } : {}),
    ...(update.status === 'bounced' || update.status === 'complained' ? { bouncedAt: nowIso } : {})
  }
  await Promise.all(logs.map((log) => corge.db.update('email_log', log.id, patch, { bypassRbac: true })))
}

const getEmailWebhookSecret = (corge: Corge, provider: EmailProvider): string => {
  const env = corge.env
  if (provider === 'resend') return env.RESEND_WEBHOOK_SECRET?.trim() ?? ''
  if (provider === 'postmark') return env.POSTMARK_WEBHOOK_SECRET?.trim() ?? ''
  return env.MAILTRAP_WEBHOOK_SECRET?.trim() ?? ''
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
    await applyEmailWebhookStatus(corge, provider, u)
  }
  return { received: true, processed: parsed.processed }
}
