import type { ModelMessage, streamText } from 'ai'
import type { Context } from 'hono'
import type { z } from 'zod'
import type { AttachmentTypesMap, ProcessedAttachment } from '../attachments'
import { CORGE_CONFIG, type AppEnv, type DbRole } from '../config'
import { entryId, type EntryId, type SelectModel } from '../db'
import type { FileRef, FileType } from '../files'
import type { Corge } from '../index'
import { normalizeDate, parseBoundedDataUrl, resolveTargetRole } from '../utils'
import { ChatHistoryEngine } from './history'
import {
  saveChatBody, streamChatBody, type AgentConfig, type ChatMessagePublic,
  type ListChatMessagesOptions, type RawAttachmentPart, type TurnLockParams
} from './schema'
import {
  buildUIMessageResponse, deriveTitle, extractMessageText, extractTurnAttachmentParts,
  formatAttachmentLine, mergePriorMessagesWithAttachments, tryBumpMaxListeners
} from './utils'

interface ActiveGenerationEntry {
  generationId: string
  controller: AbortController
  partialText: () => string
  completionPromise?: Promise<void>
}

const activeGenerations = new Map<string, ActiveGenerationEntry>()
const genKey = (isDev: boolean, chatId: string): string => `${isDev ? 'dev' : 'prod'}:${chatId}`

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
    if (agent.auth && !(agent.auth === 'public' && c.get('userId'))) {
      await this.#corge.internals.context.authenticateRequest(c, agent.auth)
    }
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
    const effectiveRole = resolveTargetRole(
      this.#corge.userId,
      this.#corge.role,
      userId,
      role,
      this.#corge.internals.auth.resolveUserRole
    )
    const scoped = this.#corge.withState({ env: this.#corge.env, userId, role: effectiveRole })
    const staged = await Promise.all(
      parts.map(async (part) => {
        if (part.ref) {
          if (!scoped.files.canAccess(part.ref, userId, effectiveRole)) {
            this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
          }
          return { ref: part.ref, filename: part.filename }
        }
        const parsed = parseBoundedDataUrl(part.dataUrl ?? '', CORGE_CONFIG.limits.maxFileBytes)
        if (!parsed) {
          return this.#corge.errors.httpError(400, 'Invalid base64 data URL for attachment', 'INVALID_FILE')
        }
        const { ref } = await scoped.files.upload(
          { type: parsed.mediaType as FileType, name: part.filename, bytes: parsed.bytes },
          userId
        )
        return { ref, filename: part.filename }
      })
    )
    const { attachments } = await scoped.attachments.process({ refs: staged.map((s) => s.ref) }, { types })
    return { staged, attachments }
  }

  saveChat = async ({
    userId = this.#corge.userId,
    input
  }: {
    userId?: EntryId
    input: z.infer<typeof saveChatBody>
  }): Promise<SelectModel<'chat'>> => {
    const role = resolveTargetRole(this.#corge.userId, this.#corge.role, userId, undefined, this.#corge.internals.auth.resolveUserRole)
    const isAdmin = role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId
    const defaultAgentId = this.#agentRegistry.keys().next().value ?? 'chat'
    const targetId = input.id

    if (!targetId) {
      const agentId = input.agentId ?? defaultAgentId
      const agent = this.#agentRegistry.get(agentId)
      if (!agent) return this.#corge.errors.httpError(404, `Unknown agent: ${agentId}`, 'NOT_FOUND')
      if (agent.auth === 'admin' && !isAdmin) return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      return this.#corge.db.create(
        'chat',
        {
          userId, agentId, title: input.title ?? 'New Chat', model: input.model ?? 'default',
          messageCount: 0, summary: input.summary ?? null, activeGenerationId: null
        },
        { bypassRbac: true }
      )
    }

    const db = this.#corge.db.firestore()
    const chatRef = db.collection('chat').doc(targetId)
    await this.#corge.internals.resilience.acquireLimit('firestore')
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(chatRef)
      const now = new Date()
      if (snap.exists) {
        const existing = snap.data() as SelectModel<'chat'>
        if (!isAdmin && existing.userId !== userId) return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
        if (input.agentId && input.agentId !== existing.agentId) {
          return this.#corge.errors.httpError(400, 'Cannot switch agentId on an existing chat', 'AGENT_IMMUTABLE')
        }
        const agent = this.#agentRegistry.get(existing.agentId)
        if (!agent) return this.#corge.errors.httpError(404, `Unknown agent: ${existing.agentId}`, 'NOT_FOUND')
        if (agent.auth === 'admin' && !isAdmin) return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
        const patch = {
          title: input.title ?? existing.title ?? 'New Chat',
          model: input.model ?? existing.model ?? 'default',
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          deleted: false,
          updatedAt: now
        }
        tx.update(chatRef, patch)
        return { ...existing, ...patch, id: targetId, createdAt: normalizeDate(existing.createdAt) }
      }
      const agentId = input.agentId ?? defaultAgentId
      const agent = this.#agentRegistry.get(agentId)
      if (!agent) return this.#corge.errors.httpError(404, `Unknown agent: ${agentId}`, 'NOT_FOUND')
      if (agent.auth === 'admin' && !isAdmin) return this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
      const doc: SelectModel<'chat'> = {
        id: targetId, userId, agentId, title: input.title ?? 'New Chat', model: input.model ?? 'default',
        messageCount: 0, summary: input.summary ?? null, activeGenerationId: null, deleted: false,
        createdAt: now, updatedAt: now
      }
      tx.set(chatRef, doc)
      return doc
    })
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
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            localGen.completionPromise,
            new Promise<void>((r) => {
              timer = setTimeout(r, 2_500)
              timer.unref?.()
            })
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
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
    const existing = await this.#corge.db.read('chat', chatId, true, { bypassRbac: true })
    if (existing && body.agentId && body.agentId !== existing.agentId) {
      this.#corge.errors.httpError(400, 'Cannot switch agentId on an existing chat', 'AGENT_IMMUTABLE')
    }
    const resolvedAgentId = existing ? existing.agentId : (body.agentId ?? defaultAgentId)
    const agent = this.#agentRegistry.get(resolvedAgentId)
    if (!agent) return this.#corge.errors.httpError(404, `Unknown agent: ${resolvedAgentId}`, 'NOT_FOUND')
    await this.enforceAgentAccess(c, agent, 'chat.stream')

    const effectiveUserId = (c.get('userId') as EntryId | undefined) ?? userId
    const effectiveRole = resolveTargetRole(
      this.#corge.userId,
      this.#corge.role,
      effectiveUserId,
      c.get('userRole') as DbRole | undefined,
      this.#corge.internals.auth.resolveUserRole
    )
    const isAdmin = effectiveRole === 'admin' || effectiveUserId === CORGE_CONFIG.auth.adminUserId
    if (existing && !isAdmin && existing.userId !== effectiveUserId) {
      this.#corge.errors.httpError(403, 'Forbidden', 'FORBIDDEN')
    }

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
    return { chatId, existing, effectiveUserId, effectiveRole, isAdmin, resolvedAgentId, agent, attachmentParts, rawUserText, key }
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
  }): Promise<{
    turn: ReturnType<typeof streamText>
    stagedRefs: FileRef[]
    stagedAttachmentSummaries: string[]
    userCreatedAtMs: number
  }> => {
    const { userId, role, agent, attachmentParts, rawUserText, signal, chatId, messageCount, chatAttachmentRefs, selectedModel, priorMessages } = opts
    tryBumpMaxListeners(signal)
    const scopedCore = this.#corge.withState({ env: this.#corge.env, userId, role })
    const [{ staged, attachments }, hybrid] = await Promise.all([
      this.stageAndScanAttachments(userId, attachmentParts, agent.attachmentTypes ?? {}, role),
      scopedCore.chat.retrieveContext({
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

    const turn = await scopedCore.chat.stream(agent, messagesForTurn, userId, {
      ...(selectedModel ? { modelOverride: selectedModel } : {}),
      ...(chatId ? { chatId } : {}),
      abortSignal: signal,
      corge: scopedCore,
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
    const {
      chatId, existing, effectiveUserId, effectiveRole, isAdmin, resolvedAgentId, agent, attachmentParts, rawUserText, key
    } = await this.#resolveStreamTurnTarget(c, userId, body)

    const generationId = `gen_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
    const generationController = new AbortController()
    tryBumpMaxListeners(generationController.signal)
    let accumulatedText = ''
    const activeEntry: ActiveGenerationEntry = {
      generationId,
      controller: generationController,
      partialText: () => accumulatedText
    }

    const title = body.title ?? existing?.title ?? deriveTitle(body.message)
    const selectedModel = body.model ?? existing?.model ?? agent.model ?? 'default'
    const chatDocRef = this.#corge.db.firestore().collection('chat').doc(chatId)
    let unsubCancelWatch: (() => void) | undefined
    let lockAcquired = false

    try {
      unsubCancelWatch = await this.#upsertChatTurnLock({
        chatDocRef, chatId, userId: effectiveUserId, isAdmin, resolvedAgentId,
        ...(body.agentId ? { requestedAgentId: body.agentId } : {}),
        title, selectedModel, generationId, generationController
      })
      lockAcquired = true
      activeGenerations.set(key, activeEntry)

      const started = await this.startChatStreamTurn({
        userId: effectiveUserId, role: effectiveRole, chatId,
        messageCount: existing?.messageCount ?? 0,
        ...(existing?.attachmentRefs?.length ? { chatAttachmentRefs: existing.attachmentRefs } : {}),
        agent, selectedModel, attachmentParts, rawUserText,
        signal: generationController.signal
      })

      const persistCore = this.#corge.withState({ env: this.#corge.env, userId: effectiveUserId, role: effectiveRole })
      const completionPromise = this.#history.persistStreamTurn({
        ...started, body, rawUserText, chatDocRef, chatId, userId: effectiveUserId, resolvedAgentId, title, selectedModel,
        generationId, signal: generationController.signal, unsubCancelWatch, key, corge: persistCore,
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
