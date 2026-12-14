import { setMaxListeners } from 'node:events'
import { FieldValue, Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore'
import { createUIMessageStreamResponse, toUIMessageStream, type LanguageModelUsage, type ModelMessage, type streamText } from 'ai'
import { z } from 'zod'
import type { ProcessedAttachment } from '../attachments'
import type { EntryId } from '../db'
import type { FileRef } from '../files'
import { normalizeDate } from '../utils'
import type {
  ChatMessagePublic,
  ChatMessageRole,
  ContextEntry,
  ContextItemSpec,
  DynamicContextBlockInput,
  RawAttachmentPart,
  UserContext,
  streamChatBody
} from './schema'

export const FORBIDDEN_TOOL_SCHEMA_KEYS = new Set([
  'userId',
  'chatId',
  'role',
  'userRole',
  'token',
  'idToken',
  'apiKey',
  'session'
])

export const tryBumpMaxListeners = (signal?: AbortSignal): void => {
  if (!signal) return
  try {
    setMaxListeners(100, signal)
  } catch {}
}

export const sanitizeToolInputSchema = (
  schema: z.ZodType<any>,
  preserveKeys?: readonly string[]
): z.ZodType<any> => {
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodType<any>>
    const preserve = preserveKeys?.length ? new Set(preserveKeys) : undefined
    const keysToOmit: Record<string, true> = {}
    let hasForbidden = false
    for (const key of Object.keys(shape)) {
      if (FORBIDDEN_TOOL_SCHEMA_KEYS.has(key) && !preserve?.has(key)) {
        keysToOmit[key] = true
        hasForbidden = true
      }
    }
    if (hasForbidden) return schema.omit(keysToOmit)
  }
  return schema
}

export const isUserContextShape = (value: unknown): value is UserContext =>
  Boolean(value) &&
  typeof value === 'object' &&
  typeof (value as UserContext).state === 'object' &&
  (value as UserContext).state !== null

export const formatAttachmentLine = (filename: string, item: ProcessedAttachment): string =>
  'error' in item
    ? `[attached ${filename} (ref: ${item.ref}) (error: ${item.error})]\n`
    : `[attached ${filename} (ref: ${item.ref}) (type: ${item.scan.type}) (fields: ${JSON.stringify(item.scan.fields ?? {})}) (markdown: ${item.scan.markdown ?? ''})]\n`

const FILE_REF_URL_RE = /^\/api\/files\/([A-Za-z0-9_-]+_[a-f0-9]{24})$/

const collectPartMediaStrings = (p: Record<string, unknown>): string[] => {
  const imgUrl = p.image_url && typeof p.image_url === 'object' ? (p.image_url as { url?: unknown }).url : undefined
  const fileData = p.file && typeof p.file === 'object' ? (p.file as { file_data?: unknown }).file_data : undefined
  return [p.url, p.data, p.image, p.file_data, imgUrl, fileData].filter((v): v is string => typeof v === 'string' && v.length > 0)
}

export const extractPart = (p: Record<string, unknown>): RawAttachmentPart | undefined => {
  if (!p || typeof p !== 'object') return undefined
  const urls = collectPartMediaStrings(p)
  const dataUrl = urls.find((u) => /^data:/i.test(u))
  const ref = urls.map((u) => u.match(FILE_REF_URL_RE)?.[1]).find(Boolean)
  return dataUrl || ref ? { dataUrl, ref, filename: typeof p.filename === 'string' ? p.filename : 'file' } : undefined
}

export const extractTurnAttachmentParts = (msg: z.infer<typeof streamChatBody>['message']): RawAttachmentPart[] => {
  const fromParts = (msg.parts ?? []).map(extractPart).filter((p): p is RawAttachmentPart => Boolean(p))
  const seenRefs = new Set(fromParts.map((p) => p.ref).filter(Boolean))
  const fromRefs: RawAttachmentPart[] = (msg.attachments ?? []).filter((ref) => !seenRefs.has(ref)).map((ref) => ({ ref, filename: ref }))
  return [...fromParts, ...fromRefs]
}

export const sanitizeUserPartsForStorage = (
  parts: readonly Record<string, unknown>[] | undefined,
  rawUserText: string,
  stagedRefs: readonly FileRef[]
): unknown[] => {
  if (!parts?.length) return [{ type: 'text', text: rawUserText }]
  let stagedIdx = 0
  return parts.map((p) => {
    const extracted = extractPart(p)
    if (!extracted) return p
    const ref = stagedRefs[stagedIdx++] ?? extracted.ref
    const { url: _u, data: _d, image: _i, file_data: _f, image_url: _iu, file: _fl, ...rest } = p
    if (extracted.dataUrl || ref) return ref ? { ...rest, url: `/api/files/${ref}`, ref } : rest
    return p
  })
}

export const mergePriorMessagesWithAttachments = (
  priorMessages: readonly ModelMessage[],
  attachmentParts: readonly RawAttachmentPart[],
  stagedAttachmentSummaries: readonly string[],
  limit: number
): ModelMessage[] => {
  const byMsgIdx = new Map<number, string[]>()
  const unindexed: string[] = []
  attachmentParts.forEach((part, idx) => {
    const summary = stagedAttachmentSummaries[idx]
    if (!summary) return
    if (part.messageIndex !== undefined && part.messageIndex >= 0 && part.messageIndex < priorMessages.length) {
      const list = byMsgIdx.get(part.messageIndex) ?? []
      list.push(summary)
      byMsgIdx.set(part.messageIndex, list)
    } else {
      unindexed.push(summary)
    }
  })

  const merged: ModelMessage[] = priorMessages.map((msg, idx) => {
    const attached = byMsgIdx.get(idx)
    if (!attached?.length || msg.role !== 'user') return msg
    const baseText = extractMessageText(msg as { content?: unknown })
    const combined = [baseText, ...attached].filter(Boolean).join('\n\n') || 'Attached files.'
    return { role: 'user' as const, content: [{ type: 'text' as const, text: combined }] }
  })

  if (unindexed.length > 0) {
    merged.push({ role: 'user' as const, content: [{ type: 'text' as const, text: unindexed.join('\n\n') }] })
  }
  return merged.slice(-limit)
}

export const extractMessageText = (msg: { content?: unknown; parts?: readonly unknown[] }): string => {
  if (typeof msg.content === 'string' && msg.content.trim()) return msg.content.trim()
  const items = (Array.isArray(msg.content) ? msg.content : Array.isArray(msg.parts) ? msg.parts : []) as Record<
    string,
    unknown
  >[]
  return items
    .filter((p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
    .map((p) => (p.text as string).trim())
    .filter(Boolean)
    .join('\n')
}

export const deriveTitle = (
  msgOrList: { content?: unknown; parts?: readonly unknown[]; role?: string } | readonly Record<string, unknown>[]
): string => {
  const list = Array.isArray(msgOrList) ? msgOrList : [msgOrList]
  for (const m of list) {
    if (m.role && m.role !== 'user') continue
    const text = extractMessageText(m as { content?: unknown; parts?: readonly unknown[] })
    if (text) return text.slice(0, 80)
  }
  return 'New Chat'
}

export const extractLatestUserPrompt = (messages: readonly (Record<string, unknown> | ModelMessage)[]): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Record<string, unknown>
    if (m?.role !== 'user') continue
    const text = extractMessageText(m as { content?: unknown; parts?: readonly unknown[] })
    if (text) return text
  }
  return ''
}

export const formatUsage = (usage: LanguageModelUsage | null) => ({
  prompt_tokens: usage?.inputTokens ?? 0,
  completion_tokens: usage?.outputTokens ?? 0,
  total_tokens: usage?.totalTokens ?? (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)
})

export const isContextItemVisible = (item: ContextItemSpec, audiences?: readonly string[]): boolean =>
  !audiences || !item.audiences || item.audiences.some((a) => audiences.includes(a))

export const formatContextBlock = (entries: readonly ContextEntry[]): string => {
  if (entries.length === 0) return ''
  const sources = entries
    .map(
      (entry) =>
        `<source path=${JSON.stringify(entry.path)} description=${JSON.stringify(entry.description)}>\n${entry.markdown.trim()}\n</source>`
    )
    .join('\n')
  return `<infobase_context scope="current_turn" note="Selected dynamically for the latest user message only; prior assistant turns were grounded in their own per-turn InfoBase sources and tool runs.">\n${sources}\n</infobase_context>`
}

export const buildDynamicContextBlock = (input: DynamicContextBlockInput): string => {
  const sections: string[] = [`Current UTC Date: ${input.currentTimeIso ?? new Date().toISOString()}`]

  if (input.userContext) {
    sections.push(`<user_state>\n${JSON.stringify(input.userContext.state)}\n</user_state>`)
    if (input.userContext.details && Object.keys(input.userContext.details).length > 0) {
      sections.push(`<user_records>\n${JSON.stringify(input.userContext.details)}\n</user_records>`)
    }
  }

  if (input.recalledMemories && input.recalledMemories.length > 0) {
    const items = input.recalledMemories
      .map(
        (m) =>
          `<memory scope=${JSON.stringify(m.scope)} chatId=${JSON.stringify(m.chatId)} role=${JSON.stringify(m.role)}>\n${m.content.trim()}\n</memory>`
      )
      .join('\n')
    sections.push(`<recalled_memory>\n${items}\n</recalled_memory>`)
  }

  if (input.infobaseContextEntries && input.infobaseContextEntries.length > 0) {
    const block = formatContextBlock(input.infobaseContextEntries)
    if (block) sections.push(block)
  }

  if (input.stagedAttachmentSummaries && input.stagedAttachmentSummaries.length > 0) {
    sections.push(`<staged_attachments>\n${input.stagedAttachmentSummaries.join('\n').trim()}\n</staged_attachments>`)
  }

  return sections.join('\n\n')
}

export const PUBLIC_MESSAGE_FIELDS = [
  'id',
  'chatId',
  'userId',
  'role',
  'content',
  'parts',
  'toolInvocations',
  'attachments',
  'tokenCount',
  'cancelled',
  'createdAt'
] as const

export const RECALL_MESSAGE_FIELDS = ['id', 'chatId', 'role', 'content', 'attachments', 'toolInvocations'] as const

export const mapFirestoreMessageDoc = (
  id: string,
  raw: Record<string, unknown>
): ChatMessagePublic => {
  const createdAt = normalizeDate(raw.createdAt)

  const role: ChatMessageRole =
    raw.role === 'assistant' || raw.role === 'system' || raw.role === 'tool' ? raw.role : 'user'
  const content = typeof raw.content === 'string' ? raw.content : ''
  const parts = Array.isArray(raw.parts) ? raw.parts : content ? [{ type: 'text', text: content }] : []

  return {
    id,
    chatId: typeof raw.chatId === 'string' ? raw.chatId : '',
    userId: typeof raw.userId === 'string' ? raw.userId : '',
    role,
    content,
    parts,
    ...(Array.isArray(raw.toolInvocations) ? { toolInvocations: raw.toolInvocations } : {}),
    ...(Array.isArray(raw.attachments) ? { attachments: raw.attachments as string[] } : {}),
    ...(typeof raw.tokenCount === 'number' ? { tokenCount: raw.tokenCount } : {}),
    ...(typeof raw.cancelled === 'boolean' ? { cancelled: raw.cancelled } : {}),
    createdAt
  }
}

export const summarizeToolItems = (invocations?: readonly unknown[]): string => {
  if (!invocations?.length) return ''
  const lines = invocations
    .map((raw) => {
      if (!raw || typeof raw !== 'object') return ''
      const item = raw as Record<string, unknown>
      const kind = item.type === 'tool-call' ? 'call' : item.type === 'tool-result' ? 'result' : 'tool'
      const name = typeof item.toolName === 'string' ? item.toolName : 'unknown'
      const payload = kind === 'call' ? item.input : item.output
      return `${kind}:${name}=${JSON.stringify(payload ?? null).slice(0, 1_500)}`
    })
    .filter(Boolean)
  return lines.length > 0 ? `[prior_tool_runs:\n${lines.join('\n')}\n]` : ''
}

export const toModelMessageFromDoc = (
  doc: ChatMessagePublic,
  attachmentSummaries?: ReadonlyMap<string, string>
): ModelMessage | undefined => {
  const attLines =
    doc.role === 'user' && doc.attachments?.length && attachmentSummaries
      ? doc.attachments.map((r) => attachmentSummaries.get(r)).filter((s): s is string => Boolean(s))
      : []
  const toolSummary = doc.role === 'assistant' ? summarizeToolItems(doc.toolInvocations) : ''
  const text = [toolSummary, doc.content.trim(), ...attLines].filter(Boolean).join('\n\n')
  if (!text) return undefined
  if (doc.role === 'assistant') {
    return { role: 'assistant', content: [{ type: 'text', text }] }
  }
  if (doc.role === 'user') {
    return { role: 'user', content: [{ type: 'text', text }] }
  }
  return undefined
}

const sanitizeFirestoreJson = <T>(val: T): T => JSON.parse(JSON.stringify(val)) as T

export const extractToolInvocations = (
  messages: readonly { content: unknown }[],
  steps?: readonly { toolCalls?: readonly unknown[]; toolResults?: readonly unknown[] }[]
): unknown[] => {
  const toolInvocations: unknown[] = []
  if (steps?.length) {
    for (const s of steps) {
      for (const tc of s.toolCalls ?? []) toolInvocations.push(tc)
      for (const tr of s.toolResults ?? []) toolInvocations.push(tr)
    }
  }
  if (toolInvocations.length === 0) {
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue
      for (const part of m.content) {
        if (part && typeof part === 'object' && 'type' in part && (part.type === 'tool-call' || part.type === 'tool-result')) {
          toolInvocations.push(part)
        }
      }
    }
  }
  return toolInvocations.length > 0 ? sanitizeFirestoreJson(toolInvocations) : []
}

export const buildUIMessageResponse = (
  turn: ReturnType<typeof streamText>,
  chatId: string,
  generationId: string,
  completionPromise: Promise<void>,
  onDelta: (delta: string) => void
): Response => {
  const baseRes = createUIMessageStreamResponse({ stream: toUIMessageStream({ stream: turn.stream }) })
  const headers = new Headers(baseRes.headers)
  headers.set('x-chat-id', chatId)
  headers.set('x-generation-id', generationId)

  const decoder = new TextDecoder()
  const [clientBranch, monitorBranch] = baseRes.body!.tee()

  void (async () => {
    const reader = monitorBranch.getReader()
    const processLine = (line: string): void => {
      if (!line.startsWith('data: ')) return
      try {
        const payload = JSON.parse(line.slice(6)) as { type?: string; delta?: string }
        if (payload.type === 'text-delta') onDelta(payload.delta ?? '')
      } catch {}
    }
    let lineBuf = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        lineBuf += decoder.decode(value, { stream: true })
        const lines = lineBuf.split('\n')
        lineBuf = lines.pop() ?? ''
        for (const line of lines) processLine(line)
      }
      lineBuf += decoder.decode()
      if (lineBuf) processLine(lineBuf)
    } catch {
    } finally {
      reader.releaseLock()
    }
  })()

  const syncedClientStream = clientBranch.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async flush() {
        await completionPromise.catch(() => {})
      }
    })
  )

  return new Response(syncedClientStream, { status: baseRes.status, headers })
}

export const buildCompletedTurnWriteBatch = (
  db: Firestore,
  opts: {
    chatDocRef: DocumentReference
    chatId: string
    userId: EntryId
    resolvedAgentId: string
    title: string
    selectedModel: string
    userMsgId: string
    assistantMsgId: string
    userCreatedAtMs: number
    finalUserText: string
    userPartsForStorage: unknown[]
    stagedRefs: FileRef[]
    finalAssistantText: string
    toolInvocations: unknown[]
    totalTokens?: number
    cancelled: boolean
    userVector: number[] | null
    assistantVector: number[] | null
  }
) => {
  const messagesCol = opts.chatDocRef.collection('messages')
  const batch = db.batch()
  batch.set(messagesCol.doc(opts.userMsgId), {
    id: opts.userMsgId,
    chatId: opts.chatId,
    userId: opts.userId,
    role: 'user',
    content: opts.finalUserText,
    parts: opts.userPartsForStorage,
    ...(opts.stagedRefs.length > 0 ? { attachments: opts.stagedRefs } : {}),
    createdAt: Timestamp.fromMillis(opts.userCreatedAtMs),
    ...(opts.userVector ? { embedding: FieldValue.vector(opts.userVector) } : {})
  })

  batch.set(messagesCol.doc(opts.assistantMsgId), {
    id: opts.assistantMsgId,
    chatId: opts.chatId,
    userId: opts.userId,
    role: 'assistant',
    content: opts.finalAssistantText,
    parts: opts.finalAssistantText ? [{ type: 'text', text: opts.finalAssistantText }] : [],
    ...(opts.toolInvocations.length > 0 ? { toolInvocations: opts.toolInvocations } : {}),
    ...(opts.totalTokens !== undefined ? { tokenCount: opts.totalTokens } : {}),
    cancelled: opts.cancelled,
    createdAt: Timestamp.fromMillis(Math.max(opts.userCreatedAtMs + 1, Date.now())),
    ...(opts.assistantVector ? { embedding: FieldValue.vector(opts.assistantVector) } : {})
  })

  batch.update(opts.chatDocRef, {
    title: opts.title,
    model: opts.selectedModel,
    messageCount: FieldValue.increment(2),
    ...(opts.stagedRefs.length > 0 ? { attachmentRefs: FieldValue.arrayUnion(...opts.stagedRefs) } : {}),
    updatedAt: FieldValue.serverTimestamp()
  })
  return batch
}
