import type { z } from 'zod'
import type { DbListOptions, EntryId, SelectModel } from '../db'
import type { Corge } from '../index'
import { resolveTargetRole, runProviderFailover } from '../utils'
import { dispatchBatchEmail, dispatchSingleEmail, isEmailFailoverEligible, resolveEmailProviderChain } from './providers'
import {
  getEmailTemplate,
  sendEmailInputSchema,
  type AuthEmailPurpose,
  type AuthEmailVariables,
  type EmailAttachmentInput,
  type EmailCallOptions,
  type EmailLogStatus,
  type EmailProvider,
  type NormalizedEmailRequest,
  type ResolvedAttachment,
  type SendBatchEmailResult,
  type SendEmailInput,
  type SendEmailResult,
  type TransactionalEmailPayload
} from './schema'
import {
  buildAuthActionUrl,
  buildNormalizedEmailRequest,
  claimIdempotentEmail,
  formatEmailFromHeader,
  idempotencyEmailDocId,
  normalizeEmail,
  patchFailedEmailLease,
  renderDefaultAuthEmail,
  sanitizeHeaderValue,
  summarizeBatchEmailResults,
  suppressionDocId
} from './utils'
import { verifyAndProcessEmailWebhook } from './webhooks'

const MAX_INLINE_EMAIL_ATTACHMENT_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_EMAIL_ATTACHMENTS_BYTES = 25 * 1024 * 1024
const MAX_BATCH_EMAIL_ATTACHMENTS_BYTES = 50 * 1024 * 1024
const BLOCKED_ATTACHMENT_EXT_RE = /\.(exe|bat|cmd|com|scr|msi|sh|bash|zsh|ps1|vbs|js|mjs|cjs|dll|so|dylib|jar)$/i
const BLOCKED_ATTACHMENT_MIME_RE = /^(application\/(x-msdownload|x-sh|x-executable|x-dosexec|x-mach-binary|javascript)|text\/javascript)$/i

const isBlockedExecutableBytes = (buf: Buffer): boolean => {
  if (buf.length < 2) return false
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true
  if (buf[0] === 0x23 && buf[1] === 0x21) return true
  if (buf.length < 4) return false
  const magic = buf.readUInt32BE(0)
  return (
    magic === 0x7f454c46 || // ELF
    magic === 0xcffaedfe || // Mach-O 64 LE
    magic === 0xfeedfacf || // Mach-O 64 BE
    magic === 0xcefaedfe || // Mach-O 32 LE
    magic === 0xfeedface || // Mach-O 32 BE
    magic === 0xcafebabe || // Mach-O Fat / Java class
    magic === 0xbebafeca // Mach-O Fat LE
  )
}

export class EmailsService {
  readonly #corge: Corge
  readonly #devEmailOutbox = new Map<string, TransactionalEmailPayload>()

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #validateAttachment = (rawFilename: string, rawContentType: string, buf: Buffer): { filename: string; contentType: string } => {
    const filename = sanitizeHeaderValue(rawFilename).trim()
    const baseMime = sanitizeHeaderValue(rawContentType).split(';')[0]!.trim().toLowerCase() || 'application/octet-stream'
    if (!filename || BLOCKED_ATTACHMENT_EXT_RE.test(filename) || BLOCKED_ATTACHMENT_MIME_RE.test(baseMime)) {
      this.#corge.errors.httpError(400, `Blocked email attachment type: ${rawFilename}`, 'INVALID_ATTACHMENT')
    }
    if (buf.byteLength > MAX_INLINE_EMAIL_ATTACHMENT_BYTES) {
      this.#corge.errors.httpError(413, 'Email attachment exceeds 10MiB limit', 'PAYLOAD_TOO_LARGE')
    }
    if (isBlockedExecutableBytes(buf)) {
      this.#corge.errors.httpError(400, `Blocked executable email attachment: ${filename}`, 'INVALID_ATTACHMENT')
    }
    return { filename, contentType: baseMime }
  }

  #resolveAttachments = async (
    attachments?: EmailAttachmentInput[],
    targetUserId?: EntryId,
    batchBudget?: { usedBytes: number }
  ): Promise<ResolvedAttachment[]> => {
    if (!attachments?.length) return []
    const filesClient =
      targetUserId && targetUserId !== this.#corge.userId
        ? this.#corge.withState({
            env: this.#corge.env,
            userId: targetUserId,
            role: resolveTargetRole(this.#corge.userId, this.#corge.role, targetUserId, undefined, this.#corge.internals.auth.resolveUserRole)
          }).files
        : this.#corge.files
    let totalBytes = 0
    const resolved: ResolvedAttachment[] = []
    for (const att of attachments) {
      let buf: Buffer
      let rawType: string
      if (att.contentBase64) {
        const cleanB64 = att.contentBase64.replace(/\s+/g, '')
        const pad = cleanB64.endsWith('==') ? 2 : cleanB64.endsWith('=') ? 1 : 0
        const estBytes = Math.max(0, Math.floor((cleanB64.length * 3) / 4) - pad)
        if (estBytes > MAX_INLINE_EMAIL_ATTACHMENT_BYTES) {
          this.#corge.errors.httpError(413, 'Email attachment exceeds 10MiB limit', 'PAYLOAD_TOO_LARGE')
        }
        if (totalBytes + estBytes > MAX_TOTAL_EMAIL_ATTACHMENTS_BYTES) {
          this.#corge.errors.httpError(413, 'Total email attachments exceed 25MiB limit', 'PAYLOAD_TOO_LARGE')
        }
        if (batchBudget && batchBudget.usedBytes + estBytes > MAX_BATCH_EMAIL_ATTACHMENTS_BYTES) {
          this.#corge.errors.httpError(413, 'Total batch email attachments exceed 50MiB limit', 'PAYLOAD_TOO_LARGE')
        }
        buf = Buffer.from(cleanB64, 'base64')
        rawType = att.contentType ?? 'application/octet-stream'
      } else {
        const { bytes, type } = await filesClient.get(att.fileRef!)
        buf = Buffer.from(bytes)
        rawType = att.contentType ?? type
      }
      const clean = this.#validateAttachment(att.filename, rawType, buf)
      totalBytes += buf.byteLength
      if (totalBytes > MAX_TOTAL_EMAIL_ATTACHMENTS_BYTES) {
        this.#corge.errors.httpError(413, 'Total email attachments exceed 25MiB limit', 'PAYLOAD_TOO_LARGE')
      }
      if (batchBudget) {
        batchBudget.usedBytes += buf.byteLength
        if (batchBudget.usedBytes > MAX_BATCH_EMAIL_ATTACHMENTS_BYTES) {
          this.#corge.errors.httpError(413, 'Total batch email attachments exceed 50MiB limit', 'PAYLOAD_TOO_LARGE')
        }
      }
      resolved.push({ filename: clean.filename, contentBase64: buf.toString('base64'), contentType: clean.contentType })
    }
    return resolved
  }

  #prepareEmailRequest = async (
    parsed: z.infer<typeof sendEmailInputSchema>,
    opts?: EmailCallOptions,
    batchBudget?: { usedBytes: number }
  ): Promise<{ req: NormalizedEmailRequest; cancelled: boolean }> => {
    const toList = (Array.isArray(parsed.to) ? parsed.to : [parsed.to]).map(normalizeEmail)
    const tmpl = parsed.template ? getEmailTemplate(parsed.template) : undefined
    if (parsed.template && !tmpl && !parsed.html && !parsed.text) {
      return this.#corge.errors.httpError(400, `Unregistered email template: ${parsed.template}`, 'INVALID_TEMPLATE')
    }

    let vars: Record<string, unknown> = { ...(parsed.variables ?? {}) }
    if (tmpl?.variables) vars = tmpl.variables.parse(vars) as Record<string, unknown>
    const userId = opts?.userId ?? (this.#corge.userId || undefined)
    const emailId = parsed.idempotencyKey
      ? idempotencyEmailDocId(parsed.idempotencyKey, userId ?? '')
      : `em_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
    const emailsCfg = this.#corge.config.emails

    if (tmpl?.onBeforeSend) {
      const hookResult = await tmpl.onBeforeSend(vars, toList[0]!)
      if (hookResult === false) {
        return {
          cancelled: true,
          req: {
            emailId,
            to: toList,
            fromEmail: parsed.fromEmail ?? tmpl.fromEmail ?? emailsCfg.fromEmail,
            fromName: parsed.fromName ?? tmpl.fromName ?? emailsCfg.fromName,
            variables: vars,
            attachments: []
          }
        }
      }
      vars = hookResult as Record<string, unknown>
    }

    const attachments = await this.#resolveAttachments(parsed.attachments, opts?.userId, batchBudget)
    return {
      cancelled: false,
      req: buildNormalizedEmailRequest(emailId, toList, parsed, tmpl, vars, emailsCfg, attachments, userId)
    }
  }

  #recordEmailLog = async (
    req: NormalizedEmailRequest,
    provider: EmailProvider | 'dev',
    status: EmailLogStatus,
    externalMessageId?: string,
    errorMessage?: string
  ): Promise<SendEmailResult> => {
    await this.#corge.db.create(
      'email_log',
      {
        id: req.emailId,
        ...(req.userId ? { userId: req.userId } : {}),
        provider,
        ...(externalMessageId ? { externalMessageId } : {}),
        to: req.to[0]!,
        from: formatEmailFromHeader(req.fromEmail, req.fromName),
        ...(req.subject ? { subject: req.subject } : {}),
        ...(req.template ? { template: req.template } : {}),
        ...(req.purpose ? { purpose: req.purpose } : {}),
        status,
        ...(errorMessage ? { errorMessage } : {}),
        sentAt: new Date().toISOString()
      },
      { bypassRbac: true }
    )
    return { emailId: req.emailId, ...(externalMessageId ? { externalMessageId } : {}), status, provider }
  }

  isSuppressed = async (email: string): Promise<boolean> =>
    Boolean(await this.#corge.db.read('email_suppression', suppressionDocId(email), false, { bypassRbac: true }))

  #isRecipientListSuppressed = async (recipients: string[]): Promise<boolean> =>
    this.#corge.config.emails.enforceSuppressionList
      ? (await Promise.all(recipients.map((addr) => this.isSuppressed(addr)))).some(Boolean)
      : false

  getLog = async (emailId: EntryId): Promise<SelectModel<'email_log'> | undefined> =>
    this.#corge.db.read('email_log', emailId, false)

  listLogs = async (options?: DbListOptions<SelectModel<'email_log'>>): Promise<SelectModel<'email_log'>[]> =>
    this.#corge.db.list('email_log', options)

  #allRecipients = (req: NormalizedEmailRequest): string[] => [
    ...req.to,
    ...(req.cc ?? []),
    ...(req.bcc ?? [])
  ]

  #sendOnce = async <T = Record<string, unknown>>(input: SendEmailInput<T>, opts?: EmailCallOptions): Promise<SendEmailResult> => {
    const parsed = sendEmailInputSchema.parse(input)
    const chain = resolveEmailProviderChain(this.#corge, opts?.provider)
    let claimed: { emailId: string; leaseId: string } | undefined
    if (parsed.idempotencyKey) {
      const claim = await claimIdempotentEmail(this.#corge, parsed, chain[0]!, opts)
      if (claim.deduplicated) return claim.result
      claimed = { emailId: claim.emailId, leaseId: claim.leaseId }
    }

    let req: NormalizedEmailRequest | undefined
    let lastProvider: EmailProvider | 'dev' = chain[0]!
    let dispatched: { provider: EmailProvider | 'dev'; externalId: string } | undefined
    try {
      const prep = await this.#prepareEmailRequest(parsed, opts)
      req = prep.req
      if (prep.cancelled || (await this.#isRecipientListSuppressed(this.#allRecipients(req)))) {
        return await this.#recordEmailLog(req, chain[0]!, 'suppressed')
      }

      dispatched = await runProviderFailover(chain, isEmailFailoverEligible, async (provider) => {
        lastProvider = provider
        const { externalId } = await dispatchSingleEmail(this.#corge, provider, req!)
        return { provider, externalId }
      })
      return await this.#recordEmailLog(req, dispatched.provider, 'sent', dispatched.externalId)
    } catch (err) {
      if (!dispatched) {
        const msg = err instanceof Error ? err.message : String(err)
        if (claimed) await patchFailedEmailLease(this.#corge, claimed.emailId, msg, claimed.leaseId)
        else if (req) await this.#recordEmailLog(req, lastProvider, 'failed', undefined, msg).catch(() => {})
      }
      throw err
    }
  }

  send = async <T = Record<string, unknown>>(input: SendEmailInput<T>, opts?: EmailCallOptions): Promise<SendEmailResult> =>
    input.idempotencyKey
      ? this.#corge.internals.resilience.singleflight(
          `email_send:${idempotencyEmailDocId(input.idempotencyKey, opts?.userId ?? this.#corge.userId ?? '')}`,
          () => this.#sendOnce(input, opts),
          { scope: 'tenant' }
        )
      : this.#sendOnce(input, opts)

  #dispatchActiveBatch = async (
    chain: (EmailProvider | 'dev')[],
    activeReqs: { idx: number; req: NormalizedEmailRequest }[]
  ): Promise<{ sentProvider: EmailProvider | 'dev'; externalIds: string[]; itemErrors?: (string | undefined)[] }> => {
    let lastProvider: EmailProvider | 'dev' = chain[0]!
    try {
      return await runProviderFailover(chain, isEmailFailoverEligible, async (provider) => {
        lastProvider = provider
        const { externalIds, itemErrors } = await dispatchBatchEmail(this.#corge, provider, activeReqs.map((a) => a.req))
        return { sentProvider: provider, externalIds, ...(itemErrors ? { itemErrors } : {}) }
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await Promise.all(
        activeReqs.map(({ req }) => this.#recordEmailLog(req, lastProvider, 'failed', undefined, msg).catch(() => {}))
      )
      throw err
    }
  }

  sendBatch = async (inputs: SendEmailInput[], opts?: EmailCallOptions): Promise<SendBatchEmailResult> => {
    if (!inputs.length) return summarizeBatchEmailResults([])
    const chain = resolveEmailProviderChain(this.#corge, opts?.provider)
    const results: SendEmailResult[] = []
    const activeReqs: { idx: number; req: NormalizedEmailRequest }[] = []
    const pendingClaimed = new Map<string, string>()
    const batchBudget = { usedBytes: 0 }
    let batchDispatched = false

    try {
      for (let i = 0; i < inputs.length; i++) {
        const parsed = sendEmailInputSchema.parse(inputs[i]!)
        if (parsed.idempotencyKey) {
          const claim = await claimIdempotentEmail(this.#corge, parsed, chain[0]!, opts)
          if (claim.deduplicated) {
            results[i] = claim.result
            continue
          }
          pendingClaimed.set(claim.emailId, claim.leaseId)
        }
        const { req, cancelled } = await this.#prepareEmailRequest(parsed, opts, batchBudget)
        if (cancelled || (await this.#isRecipientListSuppressed(this.#allRecipients(req)))) {
          results[i] = await this.#recordEmailLog(req, chain[0]!, 'suppressed')
          pendingClaimed.delete(req.emailId)
        } else {
          activeReqs.push({ idx: i, req })
        }
      }

      if (activeReqs.length > 0) {
        const { sentProvider, externalIds, itemErrors } = await this.#dispatchActiveBatch(chain, activeReqs)
        batchDispatched = true
        await Promise.all(
          activeReqs.map(async ({ idx, req }, k) => {
            const itemErr = itemErrors?.[k]
            results[idx] = itemErr
              ? await this.#recordEmailLog(req, sentProvider, 'failed', undefined, itemErr)
              : await this.#recordEmailLog(req, sentProvider, 'sent', externalIds[k])
            pendingClaimed.delete(req.emailId)
          })
        )
      }
      return summarizeBatchEmailResults(results)
    } catch (err) {
      if (!batchDispatched) {
        const msg = err instanceof Error ? err.message : String(err)
        await Promise.all([...pendingClaimed.entries()].map(([id, leaseId]) => patchFailedEmailLease(this.#corge, id, msg, leaseId)))
      }
      throw err
    }
  }

  sendAuthEmail = async (
    purpose: AuthEmailPurpose,
    to: string,
    vars?: Partial<AuthEmailVariables>,
    opts?: EmailCallOptions
  ): Promise<SendEmailResult> =>
    this.#dispatchAuthEmail(
      {
        to,
        purpose,
        code: vars?.code ?? '',
        token: vars?.token ?? '',
        expiresInMinutes: vars?.expiresInMinutes ?? this.#corge.config.emails.otpTtlMinutes,
        userId: vars?.userId ?? opts?.userId ?? this.#corge.userId
      },
      vars,
      opts
    )

  #getLastDevEmail = (to: string, purpose: AuthEmailPurpose): TransactionalEmailPayload | undefined =>
    this.#devEmailOutbox.get(`${purpose}:${normalizeEmail(to)}`)

  #runAuthFlowHooks = async (initialVars: AuthEmailVariables, purpose: AuthEmailPurpose): Promise<AuthEmailVariables | false> => {
    const emailsCfg = this.#corge.config.emails
    const flowCfg = emailsCfg.authFlows[purpose]
    let authVars = initialVars
    for (const hook of [emailsCfg.onAuthEmail, flowCfg?.onSend]) {
      if (!hook) continue
      const hookOut = await hook(authVars, { corge: this.#corge, env: this.#corge.env })
      if (hookOut === false) return false
      if (hookOut && typeof hookOut === 'object') authVars = { ...authVars, ...hookOut }
    }
    return authVars
  }

  #dispatchAuthEmail = async (
    payload: TransactionalEmailPayload,
    extraVars?: Partial<AuthEmailVariables>,
    opts?: EmailCallOptions
  ): Promise<SendEmailResult> => {
    const normalizedTo = normalizeEmail(payload.to)
    const normalizedPayload: TransactionalEmailPayload = { ...payload, to: normalizedTo }
    if (this.#corge.env.isDev) {
      const outboxKey = `${payload.purpose}:${normalizedTo}`
      if (!this.#devEmailOutbox.has(outboxKey) && this.#devEmailOutbox.size >= 500) {
        this.#devEmailOutbox.delete(this.#devEmailOutbox.keys().next().value!)
      }
      this.#devEmailOutbox.set(outboxKey, normalizedPayload)
    }

    const emailsCfg = this.#corge.config.emails
    const flowCfg = emailsCfg.authFlows[payload.purpose]
    const actionUrl = buildAuthActionUrl(emailsCfg.actionBaseUrl, flowCfg?.actionPath ?? '/', normalizedPayload)
    const authVars = await this.#runAuthFlowHooks(
      {
        appName: this.#corge.config.appName || emailsCfg.fromName || 'App',
        userId: payload.userId,
        email: normalizedTo,
        purpose: payload.purpose,
        code: payload.code,
        token: payload.token,
        actionUrl,
        expiresInMinutes: payload.expiresInMinutes,
        ...extraVars
      },
      payload.purpose
    )
    if (authVars === false) return { emailId: `em_hook_${Date.now()}`, status: 'sent', provider: 'dev' }
    const callOpts = { ...opts, userId: opts?.userId ?? (payload.userId || undefined) }

    const registeredTmpl = getEmailTemplate(payload.purpose)
    if (registeredTmpl) {
      return this.send(
        {
          to: normalizedTo,
          template: payload.purpose,
          ...(!registeredTmpl.subject && flowCfg?.subject ? { subject: flowCfg.subject } : {}),
          variables: authVars,
          purpose: payload.purpose
        },
        callOpts
      )
    }
    return this.send({ to: normalizedTo, ...renderDefaultAuthEmail(authVars, flowCfg?.subject), variables: authVars, purpose: payload.purpose }, callOpts)
  }

  #verifyAndProcessWebhook = (
    provider: EmailProvider,
    rawBody: string,
    headers: Record<string, string | undefined>
  ): Promise<{ received: true; processed: number }> =>
    verifyAndProcessEmailWebhook(this.#corge, provider, rawBody, headers)

  get internals() {
    return {
      dispatchAuthEmail: this.#dispatchAuthEmail,
      verifyAndProcessWebhook: this.#verifyAndProcessWebhook,
      getLastDevEmail: this.#getLastDevEmail
    }
  }
}
