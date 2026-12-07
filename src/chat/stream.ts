import { setMaxListeners } from 'node:events'
import type { ModelMessage } from 'ai'
import type { Context } from 'hono'
import type { z } from 'zod'
import type { AttachmentTypesMap, ProcessedAttachment } from '../attachments'
import { CORGE_CONFIG, type AppEnv, type DbRole } from '../config'
import { entryId, type EntryId, type SelectModel } from '../db'
import type { FileRef, FileType } from '../files'
import type { Corge } from '../index'
import { normalizeDate } from '../utils'
import { ChatHistoryEngine } from './history'
import {
  saveChatBody, streamChatBody, type AgentConfig, type ChatMessagePublic,
  type ListChatMessagesOptions, type RawAttachmentPart, type TurnLockParams
} from './schema'
import {
  buildUIMessageResponse, deriveTitle, extractMessageText, extractTurnAttachmentParts,
  formatAttachmentLine, mergePriorMessagesWithAttachments
} from './utils'

interface ActiveGenerationEntry {
  generationId: string
  controller: AbortController
  partialText: () => string
  completionPromise?: Promise<void>
}

const activeGenerations = new Map<string, ActiveGenerationEntry>()
const genKey = (isDev: boolean, chatId: string): string => `${isDev ? 'dev' : 'prod'}:${chatId}`

const tryBumpMaxListeners = (signal?: AbortSignal): void => {
  if (!signal) return
  try {
    setMaxListeners(100, signal)
  } catch {}
}

export class ChatStreamEngine {
  readonly #corge: Corge
  readonly #agentRegistry: Map<string, AgentConfig>
  readonly #history: ChatHistoryEngine

  constructor(corgeClient: Corge, agentRegistry: Map<string, AgentConfig>) {
    this.#corge = corgeClient
    this.#agentRegistry = agentRegistry
    this.#history = new ChatHistoryEngine(corgeClient)
  }

  enforceAgentAccess = async (c: Context<AppEnv>, agent: AgentConfig, scopeKey: string): Promise<void> => {
    if (agent.auth) await this.#corge.internals.context.authenticateRequest(c, agent.auth)
    if (agent.rateLimit !== undefined) {
      this.#corge.internals.context.applyRateLimit(c, agent.rateLimit, `${scopeKey}:${agent.name ?? 'agent'}`)
    }
  }

  stageAndScanAttachments = async (
    userId: EntryId,
    parts: RawAttachmentPart[],
    types?: AttachmentTypesMap,
    role?: DbRole
  ): Promise<{ staged: { ref: FileRef; filename: string }[]; attachments: ProcessedAttachment[] }> => {
    if (parts.length === 0) return { staged: [], attachments: [] }
    if (parts.length > CORGE_CONFIG.limits.maxChatAttachments) {
      this.#corge.errors.httpError(
        400,
        `Too many attachments (max ${CORGE_CONFIG.limits.maxChatAttachments})`,
        'TOO_MANY_ATTACHMENTS'
      )
    }
    const staged = await Promise.all(
      parts.map(async (part) => {
        if (part.ref) {
          if (!this.#corge.files.canAccess(part.ref, userId, role)) {
            this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
          }
          return { ref: part.ref, filename: part.filename }
        }
        if ((part.dataUrl?.length ?? 0) > 28 * 1024 * 1024) {
          this.#corge.errors.httpError(413, 'Attachment exceeds 20MiB limit', 'PAYLOAD_TOO_LARGE')
        }
        const match = /^data:([^;,]+);base64,(.+)$/.exec(part.dataUrl ?? '')
        if (!match?.[1] || !match[2]) {
          return this.#corge.errors.httpError(400, 'Invalid base64 data URL for attachment', 'INVALID_FILE')
        }
        const bytes = new Uint8Array(Buffer.from(match[2], 'base64'))
        const { ref } = await this.#corge.files.upload({ type: match[1] as FileType, name: part.filename, bytes }, userId)
        return { ref, filename: part.filename }
      })
    )
    const { attachments } = await this.#corge.attachments.process({ refs: staged.map((s) => s.ref) }, { types })
    return { staged, attachments }
  }

  saveChat = async ({
    userId = this.#corge.userId,
    input
  }: {
    userId?: EntryId
    input: z.infer<typeof saveChatBody>
  }): Promise<SelectModel<'chat'>> => {
    const targetId = input.id
    const existing = targetId ? await this.#corge.db.read('chat', targetId, true, { bypassRbac: true }) : undefined
    if (existing && this.#corge.role !== 'admin' && userId !== CORGE_CONFIG.auth.adminUserId && existing.userId !== userId) {
      return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    const defaultAgentId = this.#agentRegistry.keys().next().value ?? 'chat'
    if (existing && input.agentId && input.agentId !== existing.agentId) {
      return this.#corge.errors.httpError(400, 'Cannot switch agentId on an existing chat', 'AGENT_IMMUTABLE')
    }
    const title = input.title ?? existing?.title ?? 'New Chat'
    const agentId = existing ? existing.agentId : (input.agentId ?? defaultAgentId)
    if (!this.#agentRegistry.has(agentId)) {
      return this.#corge.errors.httpError(404, `Unknown agent: ${agentId}`, 'NOT_FOUND')
    }
    const model = input.model ?? existing?.model ?? 'default'

    if (existing && targetId) {
      const patch = { title, model, ...(input.summary !== undefined ? { summary: input.summary } : {}), deleted: false }
      await this.#corge.db.update('chat', targetId, patch, { bypassRbac: true })
      return { ...existing, ...patch, updatedAt: new Date() }
    }

    return this.#corge.db.create(
      'chat',
      {
        ...(targetId ? { id: targetId } : {}),
        userId,
        agentId,
        title,
        model,
        messageCount: 0,
        summary: input.summary ?? null,
        activeGenerationId: null
      },
      { bypassRbac: true }
    )
  }

  messages = (chatId: EntryId, opts?: ListChatMessagesOptions): Promise<ChatMessagePublic[]> =>
    this.#history.messages(chatId, opts)

  cancel = async (chatId: EntryId): Promise<{ chatId: string; cancelled: true }> => {
    await this.#history.assertChatAccess(chatId)
    const key = genKey(Boolean(this.#corge.env.isDev), chatId)
    const localGen = activeGenerations.get(key)

    await this.#corge.db.update('chat', chatId, { activeGenerationId: null }, { bypassRbac: true }).catch(() => {})

    if (localGen) {
      localGen.controller.abort(new Error('Cancelled by user'))
      if (localGen.completionPromise) {
        await Promise.race([localGen.completionPromise, new Promise((r) => setTimeout(r, 2_500))])
      }
    }
    return { chatId, cancelled: true }
  }

  #resolveStreamTurnTarget = async (c: Context<AppEnv>, userId: EntryId, body: z.infer<typeof streamChatBody>) => {
    const parsedChatId = entryId.safeParse(c.req.param('chatId') ?? '')
    if (!parsedChatId.success) {
      return this.#corge.errors.httpError(400, 'Invalid chatId parameter', 'VALIDATION_ERROR')
    }
    const chatId = parsedChatId.data
    const defaultAgentId = this.#agentRegistry.keys().next().value ?? 'chat'
    const isAdmin =
      this.#corge.role === 'admin' || c.get('userRole') === 'admin' || userId === CORGE_CONFIG.auth.adminUserId

    const existing = await this.#corge.db.read('chat', chatId, true, { bypassRbac: true })
    if (existing && !isAdmin && existing.userId !== userId) {
      this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }
    if (existing && body.agentId && body.agentId !== existing.agentId) {
      this.#corge.errors.httpError(400, 'Cannot switch agentId on an existing chat', 'AGENT_IMMUTABLE')
    }
    const resolvedAgentId = existing ? existing.agentId : (body.agentId ?? defaultAgentId)
    const agent = this.#agentRegistry.get(resolvedAgentId)
    if (!agent) return this.#corge.errors.httpError(404, `Unknown agent: ${resolvedAgentId}`, 'NOT_FOUND')
    await this.enforceAgentAccess(c, agent, 'chat.stream')

    const attachmentParts = extractTurnAttachmentParts(body.message)
    const rawUserText = extractMessageText(body.message)
    if (!rawUserText && attachmentParts.length === 0) {
      this.#corge.errors.httpError(400, 'message must contain non-empty text or attachments', 'VALIDATION_ERROR')
    }

    const key = genKey(Boolean(this.#corge.env.isDev), chatId)
    const activeTimeoutMs = CORGE_CONFIG.cloudRun.http.timeoutSeconds * 1000
    const hasFreshRemoteLock =
      Boolean(existing?.activeGenerationId) &&
      Date.now() - (existing?.updatedAt instanceof Date ? existing.updatedAt.getTime() : 0) < activeTimeoutMs

    if (activeGenerations.has(key) || hasFreshRemoteLock) {
      this.#corge.errors.httpError(409, 'A generation is already in progress for this chat', 'GENERATION_IN_PROGRESS')
    }
    return { chatId, existing, isAdmin, resolvedAgentId, agent, attachmentParts, rawUserText, key }
  }

  #upsertChatTurnLock = async (opts: TurnLockParams): Promise<() => void> => {
    const { chatDocRef, chatId, userId, isAdmin, resolvedAgentId, requestedAgentId, title, selectedModel, generationId, generationController } = opts
    const db = this.#corge.db.firestore()
    const activeTimeoutMs = CORGE_CONFIG.cloudRun.http.timeoutSeconds * 1000

    await this.#corge.internals.resilience.acquireLimit('firestore')
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(chatDocRef)
      const now = new Date()
      if (snap.exists) {
        const data = snap.data() ?? {}
        if (!isAdmin && data.userId !== userId) this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
        if (requestedAgentId && typeof data.agentId === 'string' && requestedAgentId !== data.agentId) {
          this.#corge.errors.httpError(400, 'Cannot switch agentId on an existing chat', 'AGENT_IMMUTABLE')
        }
        const updatedAtMs = data.updatedAt ? normalizeDate(data.updatedAt).getTime() : 0
        if (Boolean(data.activeGenerationId) && Date.now() - updatedAtMs < activeTimeoutMs) {
          this.#corge.errors.httpError(409, 'A generation is already in progress for this chat', 'GENERATION_IN_PROGRESS')
        }
        tx.update(chatDocRef, {
          title,
          agentId: typeof data.agentId === 'string' ? data.agentId : resolvedAgentId,
          model: selectedModel,
          activeGenerationId: generationId,
          deleted: false,
          updatedAt: now
        })
      } else {
        tx.set(chatDocRef, {
          id: chatId, userId, agentId: resolvedAgentId, title, model: selectedModel,
          messageCount: 0, summary: null, activeGenerationId: generationId, deleted: false, createdAt: now, updatedAt: now
        })
      }
    })

    return chatDocRef.onSnapshot(
      (snap) => {
        if (snap.data()?.activeGenerationId !== generationId && !generationController.signal.aborted) {
          generationController.abort(new Error('Generation cancelled via Firestore state'))
        }
      },
      () => {}
    )
  }

  startChatStreamTurn = async (opts: {
    userId: EntryId
    role: DbRole
    agent: AgentConfig
    attachmentParts: RawAttachmentPart[]
    rawUserText: string
    signal: AbortSignal
    chatId?: string
    messageCount?: number
    chatAttachmentRefs?: readonly FileRef[]
    selectedModel?: string
    priorMessages?: ModelMessage[]
  }) => {
    const { userId, role, agent, attachmentParts, rawUserText, signal, chatId, messageCount, chatAttachmentRefs, selectedModel, priorMessages } = opts
    tryBumpMaxListeners(signal)
    const [{ staged, attachments }, hybrid] = await Promise.all([
      this.stageAndScanAttachments(userId, attachmentParts, agent.attachmentTypes ?? {}, role),
      this.#corge.chat.retrieveContext({
        userId,
        ...(chatId ? { chatId } : {}),
        ...(messageCount !== undefined ? { messageCount } : {}),
        ...(chatAttachmentRefs?.length ? { chatAttachmentRefs } : {}),
        ...(priorMessages?.length ? { priorMessages } : {}),
        prompt: rawUserText,
        useContext: agent.useContext !== false,
        agent,
        role,
        abortSignal: signal
      })
    ])

    const stagedAttachmentSummaries = attachments.map((item, idx) =>
      formatAttachmentLine(staged[idx]?.filename ?? 'file', item).trim()
    )
    const allDynamicAttachments = [...(hybrid.historicalAttachmentSummaries ?? []), ...stagedAttachmentSummaries]
    const userCreatedAtMs = Date.now()
    const messagesForTurn = priorMessages
      ? mergePriorMessagesWithAttachments(priorMessages, attachmentParts, stagedAttachmentSummaries, CORGE_CONFIG.limits.chatMessagesLimit)
      : [
          ...hybrid.slidingWindowMessages,
          {
            role: 'user' as const,
            content: [{ type: 'text' as const, text: [rawUserText, ...stagedAttachmentSummaries].filter(Boolean).join('\n\n') || 'Attached files.' }]
          }
        ]

    const turn = await this.#corge.chat.stream(agent, messagesForTurn, userId, {
      ...(selectedModel ? { modelOverride: selectedModel } : {}),
      ...(chatId ? { chatId } : {}),
      abortSignal: signal,
      corge: this.#corge.withState({ env: this.#corge.env, userId, role }),
      dynamicContext: {
        currentTimeIso: new Date(userCreatedAtMs).toISOString(),
        recalledMemories: hybrid.recalledMemories,
        infobaseContextEntries: hybrid.infobaseContextEntries,
        stagedAttachmentSummaries: allDynamicAttachments,
        userContext: hybrid.userContext
      }
    })
    return { turn, stagedRefs: staged.map((s) => s.ref), stagedAttachmentSummaries, userCreatedAtMs }
  }

  streamChatSse = async ({
    c,
    userId = this.#corge.userId,
    input: body
  }: {
    c: Context<AppEnv>
    userId?: EntryId
    input: z.infer<typeof streamChatBody>
  }): Promise<Response> => {
    const { chatId, existing, isAdmin, resolvedAgentId, agent, attachmentParts, rawUserText, key } =
      await this.#resolveStreamTurnTarget(c, userId, body)

    const generationId = `gen_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
    const generationController = new AbortController()
    setMaxListeners(100, generationController.signal)
    let accumulatedText = ''
    const activeEntry: ActiveGenerationEntry = {
      generationId,
      controller: generationController,
      partialText: () => accumulatedText
    }
    activeGenerations.set(key, activeEntry)

    const title = body.title ?? existing?.title ?? deriveTitle(body.message)
    const selectedModel = body.model ?? existing?.model ?? agent.model ?? 'default'
    const chatDocRef = this.#corge.db.firestore().collection('chat').doc(chatId)
    let unsubCancelWatch: (() => void) | undefined
    let lockAcquired = false

    try {
      unsubCancelWatch = await this.#upsertChatTurnLock({
        chatDocRef, chatId, userId, isAdmin, resolvedAgentId,
        ...(body.agentId ? { requestedAgentId: body.agentId } : {}),
        title, selectedModel, generationId, generationController
      })
      lockAcquired = true

      const role = this.#corge.internals.auth.resolveUserRole(userId, c.get('userRole'))
      const started = await this.startChatStreamTurn({
        userId, role, chatId,
        messageCount: existing?.messageCount ?? 0,
        ...(existing?.attachmentRefs?.length ? { chatAttachmentRefs: existing.attachmentRefs } : {}),
        agent, selectedModel, attachmentParts, rawUserText,
        signal: generationController.signal
      })

      const completionPromise = this.#history.persistStreamTurn({
        ...started, body, rawUserText, chatDocRef, chatId, userId, resolvedAgentId, title, selectedModel,
        signal: generationController.signal, unsubCancelWatch, key,
        getAccumulatedText: () => accumulatedText,
        onFinally: () => {
          if (activeGenerations.get(key) === activeEntry) activeGenerations.delete(key)
        }
      })
      activeEntry.completionPromise = completionPromise
      return buildUIMessageResponse(started.turn, chatId, generationId, completionPromise, (d) => {
        accumulatedText += d
      })
    } catch (err) {
      try {
        unsubCancelWatch?.()
      } catch {}
      if (activeGenerations.get(key) === activeEntry) activeGenerations.delete(key)
      if (lockAcquired) await this.#history.releaseChatTurnLock(chatDocRef, generationId)
      throw err
    }
  }
}
