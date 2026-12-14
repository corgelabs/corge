import type { ModelMessage, streamText } from 'ai'
import type { Context } from 'hono'
import type { z } from 'zod'
import { CORGE_CONFIG, type AppEnv } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { resolveTargetRole } from '../utils'
import type { openaiCompletionsBody, RawAttachmentPart } from './schema'
import { extractLatestUserPrompt, formatUsage } from './utils'

export const listOpenaiModelsService = async ({ corge }: { corge: Corge }) => {
  const agents = corge.internals.registry.getRegisteredAgents()
  const isAdmin = corge.role === 'admin' || corge.userId === CORGE_CONFIG.auth.adminUserId
  return {
    object: 'list',
    data: Object.entries(agents)
      .filter(([, cfg]) => isAdmin || cfg.auth !== 'admin')
      .map(([id]) => ({
        id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: CORGE_CONFIG.appName
      }))
  }
}

export const parseOpenaiMessages = (
  messages: z.infer<typeof openaiCompletionsBody>['messages']
): { parts: RawAttachmentPart[]; modelMessages: ModelMessage[] } => {
  const parts: RawAttachmentPart[] = []
  const modelMessages: ModelMessage[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const text =
      typeof message.content === 'string'
        ? message.content
        : (message.content ?? [])
            .filter((p) => p.type === 'text' || p.type === 'input_text')
            .map((p) => p.text ?? '')
            .join('\n\n')
    if (message.role === 'assistant' && text.trim()) {
      modelMessages.push({ role: 'assistant', content: [{ type: 'text', text }] })
    }
    if (message.role !== 'user') continue

    const msgParts: Omit<RawAttachmentPart, 'messageIndex'>[] = []
    for (const p of Array.isArray(message.content) ? message.content : []) {
      const rawUrl = p.image_url?.url ?? p.file?.file_data ?? p.file_data ?? p.url
      if (!rawUrl) continue
      const filename = p.file?.filename ?? p.filename ?? 'file'
      if (/^data:/i.test(rawUrl)) {
        msgParts.push({ dataUrl: rawUrl, filename })
      } else {
        const refMatch = /^\/api\/files\/([A-Za-z0-9_-]+_[a-f0-9]{24})$/.exec(rawUrl)
        if (refMatch?.[1]) msgParts.push({ ref: refMatch[1], filename })
      }
    }

    if (text.trim() || msgParts.length > 0) {
      const messageIndex = modelMessages.length
      modelMessages.push({ role: 'user', content: [{ type: 'text', text: text.trim() }] })
      for (const mp of msgParts) parts.push({ ...mp, messageIndex })
    }
  }
  return { parts, modelMessages }
}

export const createOpenaiSseResponse = (
  turn: ReturnType<typeof streamText>,
  id: string,
  created: number,
  model: string,
  includeUsage: boolean
): Response => {
  const encoder = new TextEncoder()
  let closed = false
  const stream = new ReadableStream({
    async start(controller) {
      const safeEnqueue = (chunk: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          closed = true
        }
      }
      const send = (payload: unknown) => safeEnqueue(`data: ${JSON.stringify(payload)}\n\n`)
      const sendChunk = (choices: unknown[], extra?: Record<string, unknown>) =>
        send({ id, object: 'chat.completion.chunk', created, model, choices, ...extra })

      sendChunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }])
      try {
        for await (const delta of turn.textStream) {
          if (closed) break
          if (delta) sendChunk([{ index: 0, delta: { content: delta }, finish_reason: null }])
        }
        if (!closed) {
          sendChunk([{ index: 0, delta: {}, finish_reason: 'stop' }])
          if (includeUsage) sendChunk([], { usage: formatUsage(await turn.usage) })
        }
      } catch (error) {
        if (!closed) {
          console.error('[openai] stream failed:', error)
          send({ error: { message: 'The agent failed to produce a reply. Please retry.' } })
        }
      }
      if (!closed) {
        safeEnqueue('data: [DONE]\n\n')
        try {
          controller.close()
        } catch {}
      }
    },
    cancel() {
      closed = true
      void Promise.resolve(turn.text).catch(() => {})
      void Promise.resolve(turn.usage).catch(() => {})
    }
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' }
  })
}

export const openaiCompletionsService = async ({
  c,
  userId,
  input: body,
  corge
}: {
  c: Context<AppEnv>
  userId: EntryId
  input: z.infer<typeof openaiCompletionsBody>
  corge: Corge
}) => {
  const agents = corge.internals.registry.getRegisteredAgents()
  const entries = Object.entries(agents)
  if (entries.length === 0) return corge.errors.httpError(404, 'No registered agents', 'NOT_FOUND')
  const [defaultModel, defaultAgent] = entries[0]!
  const modelKey = body.model && Object.hasOwn(agents, body.model) ? body.model : defaultModel
  const agent = agents[modelKey] ?? defaultAgent
  const model = agent.name ?? modelKey

  await corge.internals.context.enforceAgentAccess(c, agent, 'openai.completions')

  const { parts, modelMessages } = parseOpenaiMessages(body.messages)
  if (modelMessages.length === 0 && parts.length === 0) {
    return corge.errors.httpError(400, 'No supported messages', 'VALIDATION_ERROR')
  }

  const latestPrompt = extractLatestUserPrompt(modelMessages)
  const effectiveUserId = c.get('userId') || userId
  const role = resolveTargetRole(corge.userId, corge.role, effectiveUserId, c.get('userRole'), corge.internals.auth.resolveUserRole)
  const { turn, userCreatedAtMs } = await corge.internals.context.startChatStreamTurn({
    userId: effectiveUserId,
    role,
    agent,
    attachmentParts: parts,
    rawUserText: latestPrompt,
    signal: c.req.raw.signal,
    priorMessages: modelMessages
  })
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
  const created = Math.floor(userCreatedAtMs / 1000)

  if (!body.stream) {
    const [text, usage] = await Promise.all([turn.text, turn.usage])
    return {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: formatUsage(usage)
    }
  }

  return createOpenaiSseResponse(turn, id, created, model, Boolean(body.stream_options?.include_usage))
}
