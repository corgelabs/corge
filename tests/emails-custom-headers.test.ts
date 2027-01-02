import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { corge } from '../src/index'
import { buildMailtrapPayload, buildPostmarkPayload, buildResendPayload } from '../src/emails/providers'
import { sendEmailInputSchema } from '../src/emails/schema'
import { buildNormalizedEmailRequest, sanitizeCustomEmailHeaders } from '../src/emails/utils'

const emailsCfg = {
  ...corge.config.emails,
  provider: 'resend' as const,
  fallbackProviders: [],
  fromEmail: 'no-reply@example.com',
  fromName: 'Example App',
  actionBaseUrl: 'https://example.com'
}

describe('emails custom headers', () => {
  test('sanitizes CRLF/control chars and strips reserved or invalid header names', () => {
    const cleaned = sanitizeCustomEmailHeaders({
      'List-Unsubscribe': '<https://example.com/unsub>\r\nBcc: evil@example.com',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click\x00',
      'X-Custom-Ref': '  abc-123  ',
      From: 'spoof@example.com',
      'reply-to': 'spoof@example.com',
      Authorization: 'Bearer secret',
      'DKIM-Signature': 'v=1',
      'Bad Header!': 'nope',
      'X-Empty': '\r\n  '
    })

    assert.deepEqual(cleaned, {
      'List-Unsubscribe': '<https://example.com/unsub> Bcc: evil@example.com',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Custom-Ref': 'abc-123'
    })
  })

  test('validates and forwards custom headers to Resend, Postmark, and Mailtrap payloads', () => {
    const parsed = sendEmailInputSchema.parse({
      to: 'user@example.com',
      subject: 'Monthly summary',
      text: 'Hello',
      replyTo: 'support@example.com',
      headers: {
        'List-Unsubscribe': '<https://example.com/unsub>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'Return-Path': '<bounce@evil.test>',
        Subject: 'Injected'
      }
    })
    const req = buildNormalizedEmailRequest('em_1', ['user@example.com'], parsed, undefined, {}, emailsCfg, [])

    assert.deepEqual(req.headers, {
      'List-Unsubscribe': '<https://example.com/unsub>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    })

    const resend = buildResendPayload(req)
    assert.deepEqual(resend.headers, {
      'List-Unsubscribe': '<https://example.com/unsub>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    })

    const postmark = buildPostmarkPayload(req)
    assert.deepEqual(postmark.Headers, [
      { Name: 'List-Unsubscribe', Value: '<https://example.com/unsub>' },
      { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }
    ])

    const mailtrap = buildMailtrapPayload(req)
    assert.deepEqual(mailtrap.headers, {
      'List-Unsubscribe': '<https://example.com/unsub>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Reply-To': 'support@example.com'
    })
  })

  test('omits headers field when no valid custom headers remain', () => {
    const parsed = sendEmailInputSchema.parse({
      to: 'user@example.com',
      subject: 'No headers',
      text: 'Hello',
      headers: { From: 'spoof@example.com', Cc: 'other@example.com' }
    })
    const req = buildNormalizedEmailRequest('em_2', ['user@example.com'], parsed, undefined, {}, emailsCfg, [])
    assert.equal(req.headers, undefined)
    assert.equal('headers' in buildResendPayload(req), false)
    assert.equal('Headers' in buildPostmarkPayload(req), false)
    assert.equal('headers' in buildMailtrapPayload(req), false)
  })
})
