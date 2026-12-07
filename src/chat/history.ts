import type { DocumentReference } from 'firebase-admin/firestore'
import type { z } from 'zod'
import { CORGE_CONFIG } from '../config'
import { entryId, type EntryId } from '../db'
import type { FileRef } from '../files'
import type { Corge } from '../index'
import type { ChatMessagePublic, ListChatMessagesOptions, PersistTurnCompletionOpts, streamChatBody } from './schema'
import {
  buildCompletedTurnWriteBatch,
  extractToolInvocations,
  mapFirestoreMessageDoc,
  PUBLIC_MESSAGE_FIELDS
} from './utils'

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
  signal: AbortSignal
  unsubCancelWatch: (() => void) | undefined
  key: string
  getAccumulatedText: () => string
  onFinally?: () => void
}

export class ChatHistoryEngine {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  assertChatAccess = async (chatId: EntryId): Promise<void> => {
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
      chatDocRef, chatId, userId, resolvedAgentId, title, selectedModel, signal,
      unsubCancelWatch, key, getAccumulatedText, onFinally
    } = params
    const finalUserText = rawUserText || 'Attached files.'
    const embedUserText = [rawUserText, ...stagedAttachmentSummaries].filter(Boolean).join('\n\n').slice(0, 8_000)
    const msgCol = chatDocRef.collection('messages')
    const userMsgId = body.message.id && entryId.safeParse(body.message.id).success ? body.message.id : msgCol.doc().id
    const userPartsForStorage = body.message.parts?.length ? body.message.parts : [{ type: 'text', text: rawUserText }]
    return this.persistTurnCompletion({
      turn, getAccumulatedText, signal,
      userVecPromise: this.#corge.ai.embed(embedUserText).catch(() => null),
      chatDocRef, chatId, userId, resolvedAgentId, title, selectedModel,
      userMsgId, assistantMsgId: msgCol.doc().id, userCreatedAtMs, finalUserText,
      userPartsForStorage, stagedRefs, unsubCancelWatch, key, onFinally
    })
  }

  persistTurnCompletion = async (opts: PersistTurnCompletionOpts): Promise<void> => {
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
        this.#corge.ai.embed(finalAssistantText).catch(() => null)
      ])

      const batch = buildCompletedTurnWriteBatch(this.#corge.db.firestore(), {
        ...opts,
        finalAssistantText,
        toolInvocations,
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        cancelled: opts.signal.aborted,
        userVector,
        assistantVector
      })

      await this.#corge.internals.resilience.acquireLimit('firestore')
      await batch.commit().catch((err) => console.error('[chat] failed to commit turn batch:', err))
    } finally {
      try {
        opts.unsubCancelWatch?.()
      } catch {}
      opts.onFinally?.()
    }
  }
}
