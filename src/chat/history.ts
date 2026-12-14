import type { ModelMessage, SystemModelMessage } from 'ai'
import type { DocumentReference } from 'firebase-admin/firestore'
import type { z } from 'zod'
import { CORGE_CONFIG } from '../config'
import { entryId, isSafeFirestoreDocId, type EntryId } from '../db'
import type { FileRef } from '../files'
import type { Corge } from '../index'
import type { ChatMessagePublic, ListChatMessagesOptions, PersistTurnCompletionOpts, RunAgentOptions, streamChatBody } from './schema'
import {
  buildCompletedTurnWriteBatch,
  extractMessageText,
  extractToolInvocations,
  mapFirestoreMessageDoc,
  PUBLIC_MESSAGE_FIELDS,
  sanitizeUserPartsForStorage
} from './utils'

type StepUsageEntry = {
  response?: { modelId?: string }
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
}

const sumStepsUsage = (steps: readonly StepUsageEntry[], fallbackModel: string) => {
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let model = fallbackModel
  for (const step of steps) {
    if (step.response?.modelId) model = step.response.modelId
    const sIn = step.usage?.inputTokens ?? 0
    const sOut = step.usage?.outputTokens ?? 0
    inputTokens += sIn
    outputTokens += sOut
    totalTokens += step.usage?.totalTokens ?? sIn + sOut
  }
  return { inputTokens, outputTokens, totalTokens, model }
}

const extractStreamDeltaChars = (chunk: { type: string; text?: string; delta?: string }): number => {
  if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && typeof chunk.text === 'string') return chunk.text.length
  if (chunk.type === 'tool-input-delta' && typeof chunk.delta === 'string') return chunk.delta.length
  return 0
}

export const buildChatStreamMetering = (
  billingCorge: Corge,
  userId: EntryId,
  selectedModel: string,
  systemInstructions: readonly SystemModelMessage[],
  messagesForLlm: readonly ModelMessage[],
  onFinishHook?: RunAgentOptions['onFinish']
) => {
  let metered = false
  let totalStreamedChars = 0
  let inFlightStepChars = 0
  let completedIn = 0
  let completedOut = 0
  let completedTotal = 0
  let lastModel = selectedModel
  const estimateInputChars = (): number =>
    systemInstructions.reduce((n, s) => n + s.content.length, 0) +
    messagesForLlm.reduce((n, m) => n + extractMessageText(m as { content?: unknown }).length, 0)

  const recordUsage = async (model: string, inputTokens: number, outputTokens: number, explicitTotal?: number) => {
    const totalTokens = typeof explicitTotal === 'number' && explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens
    if (totalTokens <= 0) return
    await billingCorge.internals.payments
      .trackAiUsage({ userId, model, inputTokens, outputTokens, totalTokens, source: 'chat' })
      .catch(() => {})
  }

  return {
    onChunk: ({ chunk }: { chunk: { type: string; text?: string; delta?: string } }) => {
      const len = extractStreamDeltaChars(chunk)
      if (len > 0) { totalStreamedChars += len; inFlightStepChars += len }
    },
    onStepFinish: (step: StepUsageEntry) => {
      if (step.response?.modelId) lastModel = step.response.modelId
      const sIn = step.usage?.inputTokens ?? 0
      const sOut = step.usage?.outputTokens ?? 0
      completedIn += sIn
      completedOut += sOut
      completedTotal += step.usage?.totalTokens ?? sIn + sOut
      inFlightStepChars = 0
    },
    onFinish: async (event: Parameters<NonNullable<RunAgentOptions['onFinish']>>[0]) => {
      if (!metered) {
        metered = true
        const u = event.totalUsage
        const s = sumStepsUsage(event.steps ?? [], lastModel)
        const inputTokens = (u?.inputTokens ?? 0) || s.inputTokens || completedIn || Math.ceil(estimateInputChars() / 4)
        const outputTokens = (u?.outputTokens ?? 0) || s.outputTokens || completedOut || Math.ceil(totalStreamedChars / 4)
        await recordUsage(event.response?.modelId || s.model, inputTokens, outputTokens, u?.totalTokens)
      }
      await onFinishHook?.(event)
    },
    onAbort: async (event: { steps: readonly StepUsageEntry[] }) => {
      if (metered) return
      metered = true
      const s = sumStepsUsage(event.steps, lastModel)
      const inFlightOut = Math.ceil(inFlightStepChars / 4)
      const inputTokens = s.totalTokens === 0 ? (completedIn || Math.ceil(estimateInputChars() / 4)) : s.inputTokens
      const outputTokens =
        s.totalTokens === 0 ? completedOut + (inFlightOut || Math.ceil(totalStreamedChars / 4)) : s.outputTokens + inFlightOut
      const totalTokens = s.totalTokens === 0 ? Math.max(completedTotal, inputTokens + outputTokens) : s.totalTokens + inFlightOut
      await recordUsage(s.model, inputTokens, outputTokens, totalTokens)
    },
    onError: async () => {
      if (metered) return
      metered = true
      const inputTokens = completedIn || Math.ceil(estimateInputChars() / 4)
      const outputTokens = completedOut + Math.ceil(inFlightStepChars / 4)
      await recordUsage(lastModel, inputTokens, outputTokens, Math.max(completedTotal, inputTokens + outputTokens))
    }
  }
}

export interface PersistStreamTurnInput {
  turn: PersistTurnCompletionOpts['turn']
  stagedRefs: FileRef[]
  stagedAttachmentSummaries: string[]
  userCreatedAtMs: number
  body: z.infer<typeof streamChatBody>
  rawUserText: string
  chatDocRef: DocumentReference
  chatId: string
  userId: EntryId
  resolvedAgentId: string
  title: string
  selectedModel: string
  generationId?: string
  signal: AbortSignal
  unsubCancelWatch: (() => void) | undefined
  key: string
  corge?: Corge
  getAccumulatedText: () => string
  onFinally?: () => void
}

export class ChatHistoryEngine {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  assertChatAccess = async (chatId: EntryId): Promise<void> => {
    if (!isSafeFirestoreDocId(chatId)) {
      this.#corge.errors.httpError(400, 'Invalid chatId', 'VALIDATION_ERROR')
    }
    const caller = this.#corge.caller
    if (caller.role !== 'admin' && caller.userId !== CORGE_CONFIG.auth.adminUserId) {
      const chatDoc = await this.#corge.db.read('chat', chatId, false, {
        userId: caller.userId,
        userRole: caller.role
      })
      if (!chatDoc) this.#corge.errors.httpError(404, `Chat not found: ${chatId}`, 'NOT_FOUND')
    }
  }

  messages = async (chatId: EntryId, opts?: ListChatMessagesOptions): Promise<ChatMessagePublic[]> => {
    await this.assertChatAccess(chatId)
    const limit = Math.min(
      Math.max(opts?.limit ?? CORGE_CONFIG.limits.chatMessagesLimit, 1),
      CORGE_CONFIG.limits.defaultListLimit
    )
    const db = this.#corge.db.firestore()
    const messagesCol = db.collection('chat').doc(chatId).collection('messages')

    await this.#corge.internals.resilience.acquireLimit('firestore')
    let query = messagesCol.select(...PUBLIC_MESSAGE_FIELDS).orderBy('createdAt', 'desc').limit(limit)
    if (opts?.before) {
      if (!isSafeFirestoreDocId(opts.before)) {
        return this.#corge.errors.httpError(400, 'Invalid pagination cursor', 'VALIDATION_ERROR')
      }
      const beforeSnap = await messagesCol.doc(opts.before).get()
      if (beforeSnap.exists) query = query.startAfter(beforeSnap)
    }
    const snap = await query.get()
    return snap.docs.map((d) => mapFirestoreMessageDoc(d.id, d.data() ?? {})).reverse()
  }

  releaseChatTurnLock = async (chatDocRef: DocumentReference, generationId: string): Promise<void> => {
    await this.#corge.db
      .firestore()
      .runTransaction(async (tx) => {
        const snap = await tx.get(chatDocRef)
        if (snap.exists && snap.data()?.activeGenerationId === generationId) {
          tx.update(chatDocRef, { activeGenerationId: null, updatedAt: new Date() })
        }
      })
      .catch(() => {})
  }

  persistStreamTurn = (params: PersistStreamTurnInput): Promise<void> => {
    const {
      turn, stagedRefs, stagedAttachmentSummaries, userCreatedAtMs, body, rawUserText,
      chatDocRef, chatId, userId, resolvedAgentId, title, selectedModel, generationId, signal,
      unsubCancelWatch, key, corge: scopedCore, getAccumulatedText, onFinally
    } = params
    const activeCore = scopedCore ?? this.#corge
    const finalUserText = rawUserText || 'Attached files.'
    const embedUserText = [rawUserText, ...stagedAttachmentSummaries].filter(Boolean).join('\n\n').slice(0, 8_000)
    const msgCol = chatDocRef.collection('messages')
    const userMsgId = body.message.id && entryId.safeParse(body.message.id).success ? body.message.id : msgCol.doc().id
    const userPartsForStorage = sanitizeUserPartsForStorage(body.message.parts, rawUserText, stagedRefs)
    return this.persistTurnCompletion({
      turn, getAccumulatedText, signal,
      userVecPromise: activeCore.ai.embed(embedUserText, signal).catch(() => null),
      chatDocRef, chatId, userId, resolvedAgentId, title, selectedModel,
      ...(generationId ? { generationId } : {}),
      userMsgId, assistantMsgId: msgCol.doc().id, userCreatedAtMs, finalUserText,
      userPartsForStorage, stagedRefs, unsubCancelWatch, key, corge: activeCore, onFinally
    })
  }

  persistTurnCompletion = async (opts: PersistTurnCompletionOpts): Promise<void> => {
    const activeCore = opts.corge ?? this.#corge
    let assistantText = ''
    let totalTokens: number | undefined
    const toolInvocations: unknown[] = []
    try {
      try {
        const [text, steps, response, usage] = await Promise.all([
          opts.turn.text,
          opts.turn.steps,
          opts.turn.response,
          opts.turn.usage
        ])
        assistantText = text || opts.getAccumulatedText()
        totalTokens = usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) || undefined)
        toolInvocations.push(...extractToolInvocations(response.messages, steps))
      } catch {
        assistantText = opts.getAccumulatedText()
      }

      const finalAssistantText = assistantText.trim()
      const [userVector, assistantVector] = await Promise.all([
        opts.userVecPromise,
        activeCore.ai.embed(finalAssistantText).catch(() => null)
      ])

      const batch = buildCompletedTurnWriteBatch(activeCore.db.firestore(), {
        ...opts,
        finalAssistantText,
        toolInvocations,
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        cancelled: opts.signal.aborted,
        userVector,
        assistantVector
      })

      await activeCore.internals.resilience.acquireLimit('firestore')
      await batch.commit().catch((err) => console.error('[chat] failed to commit turn batch:', err))
    } finally {
      try {
        opts.unsubCancelWatch?.()
      } catch {}
      if (opts.generationId) await this.releaseChatTurnLock(opts.chatDocRef, opts.generationId)
      opts.onFinally?.()
    }
  }
}
