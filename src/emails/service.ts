import type { z } from 'zod'
import type { DbListOptions, EntryId, SelectModel } from '../db'
import type { Corge } from '../index'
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
  idempotencyEmailDocId,
  normalizeEmail,
  patchFailedEmailLease,
  renderDefaultAuthEmail,
  summarizeBatchEmailResults,
  suppressionDocId
} from './utils'
import { verifyAndProcessEmailWebhook } from './webhooks'

export class EmailsService {
  readonly #corge: Corge
  readonly #devEmailOutbox = new Map<string, TransactionalEmailPayload>()

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #resolveAttachments = async (attachments?: EmailAttachmentInput[]): Promise<ResolvedAttachment[]> =>
    attachments?.length
      ? Promise.all(
          attachments.map(async (att) => {
            if (att.contentBase64) {
              return { filename: att.filename, contentBase64: att.contentBase64, contentType: att.contentType ?? 'application/octet-stream' }
            }
            const { bytes, type } = await this.#corge.files.get(att.fileRef!)
            return { filename: att.filename, contentBase64: Buffer.from(bytes).toString('base64'), contentType: att.contentType ?? type }
          })
        )
      : []

  #prepareEmailRequest = async (
    parsed: z.infer<typeof sendEmailInputSchema>,
    opts?: EmailCallOptions
  ): Promise<{ req: NormalizedEmailRequest; cancelled: boolean }> => {
    const toList = (Array.isArray(parsed.to) ? parsed.to : [parsed.to]).map(normalizeEmail)
    const tmpl = parsed.template ? getEmailTemplate(parsed.template) : undefined
    if (parsed.template && !tmpl && !parsed.html && !parsed.text) {
      return this.#corge.errors.httpError(400, `Unregistered email template: ${parsed.template}`, 'INVALID_TEMPLATE')
    }

    let vars: Record<string, unknown> = { ...(parsed.variables ?? {}) }
    if (tmpl?.variables) vars = tmpl.variables.parse(vars) as Record<string, unknown>
    const emailId = parsed.idempotencyKey
      ? idempotencyEmailDocId(parsed.idempotencyKey)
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

    const attachments = await this.#resolveAttachments(parsed.attachments)
    const userId = opts?.userId ?? (this.#corge.userId || undefined)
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
        from: req.fromName ? `${req.fromName} <${req.fromEmail}>` : req.fromEmail,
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

  #sendOnce = async <T = Record<string, unknown>>(input: SendEmailInput<T>, opts?: EmailCallOptions): Promise<SendEmailResult> => {
    const parsed = sendEmailInputSchema.parse(input)
    const chain = resolveEmailProviderChain(this.#corge, opts?.provider)
    let claimedEmailId: string | undefined
    if (parsed.idempotencyKey) {
      const claim = await claimIdempotentEmail(this.#corge, parsed, chain[0]!, opts)
      if (claim.deduplicated) return claim.result
      claimedEmailId = claim.emailId
    }

    let req: NormalizedEmailRequest | undefined
    let lastProvider: EmailProvider | 'dev' = chain[0]!
    try {
      const prep = await this.#prepareEmailRequest(parsed, opts)
      req = prep.req
      if (prep.cancelled || (await this.#isRecipientListSuppressed(req.to))) {
        return await this.#recordEmailLog(req, chain[0]!, 'suppressed')
      }

      let lastErr: unknown
      for (let i = 0; i < chain.length; i++) {
        const provider = chain[i]!
        lastProvider = provider
        try {
          const { externalId } = await dispatchSingleEmail(this.#corge, provider, req)
          return await this.#recordEmailLog(req, provider, 'sent', externalId)
        } catch (err) {
          lastErr = err
          if (i === chain.length - 1 || !isEmailFailoverEligible(err)) break
        }
      }
      throw lastErr
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (req) await this.#recordEmailLog(req, lastProvider, 'failed', undefined, msg).catch(() => {})
      if (claimedEmailId) await patchFailedEmailLease(this.#corge, claimedEmailId, msg)
      throw err
    }
  }

  send = async <T = Record<string, unknown>>(input: SendEmailInput<T>, opts?: EmailCallOptions): Promise<SendEmailResult> =>
    input.idempotencyKey
      ? this.#corge.internals.resilience.singleflight(
          `email_send:${idempotencyEmailDocId(input.idempotencyKey)}`,
          () => this.#sendOnce(input, opts),
          { scope: 'tenant' }
        )
      : this.#sendOnce(input, opts)

  #dispatchActiveBatch = async (
    chain: (EmailProvider | 'dev')[],
    activeReqs: { idx: number; req: NormalizedEmailRequest }[]
  ): Promise<{ sentProvider: EmailProvider | 'dev'; externalIds: string[] }> => {
    let lastErr: unknown
    for (let i = 0; i < chain.length; i++) {
      const provider = chain[i]!
      try {
        const { externalIds } = await dispatchBatchEmail(this.#corge, provider, activeReqs.map((a) => a.req))
        return { sentProvider: provider, externalIds }
      } catch (err) {
        lastErr = err
        if (i === chain.length - 1 || !isEmailFailoverEligible(err)) {
          const msg = err instanceof Error ? err.message : String(err)
          await Promise.all(
            activeReqs.map(({ req }) => this.#recordEmailLog(req, provider, 'failed', undefined, msg).catch(() => {}))
          )
          throw lastErr
        }
      }
    }
    throw lastErr
  }

  sendBatch = async (inputs: SendEmailInput[], opts?: EmailCallOptions): Promise<SendBatchEmailResult> => {
    if (!inputs.length) return summarizeBatchEmailResults([])
    const chain = resolveEmailProviderChain(this.#corge, opts?.provider)
    const results: SendEmailResult[] = []
    const activeReqs: { idx: number; req: NormalizedEmailRequest }[] = []
    const pendingClaimedIds = new Set<string>()

    try {
      for (let i = 0; i < inputs.length; i++) {
        const parsed = sendEmailInputSchema.parse(inputs[i]!)
        if (parsed.idempotencyKey) {
          const claim = await claimIdempotentEmail(this.#corge, parsed, chain[0]!, opts)
          if (claim.deduplicated) {
            results[i] = claim.result
            continue
          }
          pendingClaimedIds.add(claim.emailId)
        }
        const { req, cancelled } = await this.#prepareEmailRequest(parsed, opts)
        if (cancelled || (await this.#isRecipientListSuppressed(req.to))) {
          results[i] = await this.#recordEmailLog(req, chain[0]!, 'suppressed')
          pendingClaimedIds.delete(req.emailId)
        } else {
          activeReqs.push({ idx: i, req })
        }
      }

      if (activeReqs.length > 0) {
        const { sentProvider, externalIds } = await this.#dispatchActiveBatch(chain, activeReqs)
        await Promise.all(
          activeReqs.map(async ({ idx, req }, k) => {
            results[idx] = await this.#recordEmailLog(req, sentProvider, 'sent', externalIds[k])
            pendingClaimedIds.delete(req.emailId)
          })
        )
      }
      return summarizeBatchEmailResults(results)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await Promise.all([...pendingClaimedIds].map((id) => patchFailedEmailLease(this.#corge, id, msg)))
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
        userId: vars?.userId ?? this.#corge.userId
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
    if (this.#corge.env.isDev || !process.env.K_SERVICE) {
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
    const callOpts = { ...opts, userId: payload.userId || opts?.userId }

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
