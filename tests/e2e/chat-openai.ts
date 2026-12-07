import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  AGENT_IDS,
  apiJson,
  DEFAULT_AGENT_ID,
  DEFAULT_AGENT_NAME,
  postJson,
  postRaw,
  req,
  sleep,
  state,
  userHeaders
} from './helpers'

export const registerChatOpenAiSuite = (): void => {
  describe('7. Chat Streaming & Chat CRUD (/api/chats/:chatId, /api/chats)', () => {
    test('POST /api/chats/:chatId & validation — reject unknown agent (404), legacy messages array (400), empty message (400) & bad data URL (400)', async () => {
      const tempChatId = `chat_${Date.now().toString(36)}`
      assert.equal(
        (
          await postRaw(
            `/api/chats/${tempChatId}`,
            { agentId: 'unknown-agent', message: { role: 'user', content: 'Hello' } },
            { headers: userHeaders() }
          )
        ).status,
        404
      )
      assert.equal(
        (
          await postRaw(
            `/api/chats/${tempChatId}`,
            { messages: [{ role: 'user', content: 'Legacy history array must be rejected' }] },
            { headers: userHeaders() }
          )
        ).status,
        400
      )
      assert.equal(
        (
          await postRaw(
            `/api/chats/${tempChatId}`,
            { message: { role: 'user', content: '   ' } },
            { headers: userHeaders() }
          )
        ).status,
        400
      )
      assert.equal(
        (
          await postRaw(
            `/api/chats/${tempChatId}`,
            {
              message: {
                role: 'user',
                parts: [
                  { type: 'text', text: 'Check this file' },
                  { type: 'file', mediaType: 'text/plain', filename: 'bad.txt', url: 'data:text/plain;base64,SGVsbG8=' }
                ]
              }
            },
            { headers: userHeaders() }
          )
        ).status,
        400
      )
    })

    test('POST /api/chats/:chatId — stream single-attachment chat & auto-persist to subcollection', async () => {
      const pdfFixture = state.fixtures[0]!
      const targetChatId = `chat_${Date.now().toString(36)}_1`
      const singleChatRes = await postRaw(
        `/api/chats/${targetChatId}`,
        {
          agentId: DEFAULT_AGENT_ID,
          message: {
            role: 'user',
            parts: [
              { type: 'text', text: 'What type of document is attached? Reply briefly in one sentence.' },
              { type: 'file', mediaType: pdfFixture.mime, filename: pdfFixture.filename, url: pdfFixture.dataUrl }
            ]
          }
        },
        { headers: userHeaders(), label: 'single-attachment', signal: AbortSignal.timeout(180_000) }
      )
      assert.equal(singleChatRes.status, 200)
      assert.ok((singleChatRes.headers.get('content-type') ?? '').includes('text/event-stream'))
      state.chatId1 = singleChatRes.headers.get('x-chat-id') ?? ''
      assert.equal(state.chatId1, targetChatId)
      const singleStreamText = await singleChatRes.text()
      assert.ok(singleStreamText.includes('data: '))
      assert.ok(singleStreamText.length > 20)
      await sleep(600)
    })

    test('GET /api/chats/:chatId, GET /api/chats/:chatId/messages & GET /api/chats — read metadata & subcollection messages', async () => {
      const getChat1 = await apiJson<{
        id: string
        title: string
        agentId: string
        model: string
        messageCount: number
        activeGenerationId: string | null
        messages?: unknown
        deleted: boolean
        userId: string
      }>(`/api/chats/${state.chatId1}`)
      assert.equal(getChat1.status, 200)
      assert.equal(getChat1.data.id, state.chatId1)
      assert.equal(getChat1.data.userId, state.testAuthUserId)
      assert.equal(getChat1.data.deleted, false)
      assert.equal(getChat1.data.messages, undefined)
      assert.equal(getChat1.data.messageCount, 2)
      assert.equal(getChat1.data.activeGenerationId, null)

      const getMessages1 = await apiJson<
        {
          id: string
          chatId: string
          userId: string
          role: string
          content: string
          parts: unknown[]
          embedding?: unknown
        }[]
      >(`/api/chats/${state.chatId1}/messages`)
      assert.equal(getMessages1.status, 200)
      assert.equal(getMessages1.data.length, 2)
      assert.equal(getMessages1.data[0]?.role, 'user')
      assert.equal(getMessages1.data[1]?.role, 'assistant')
      assert.equal(getMessages1.data[0]?.embedding, undefined)
      assert.equal(getMessages1.data[1]?.embedding, undefined)
      assert.ok((getMessages1.data[1]?.content ?? '').length > 0)

      const listChatsRes = await apiJson<{ id: string; messageCount: number }[]>('/api/chats')
      assert.equal(listChatsRes.status, 200)
      assert.ok(listChatsRes.data.some((c) => c.id === state.chatId1 && c.messageCount === 2))
    })

    test('POST /api/chats & POST /api/chats/:chatId/cancel — rename chat metadata & cancel endpoint', async () => {
      const updateChatRes = await postJson<{ id: string; title: string }>('/api/chats', {
        id: state.chatId1,
        title: 'Renamed E2E Chat'
      })
      assert.equal(updateChatRes.status, 200)
      assert.equal(updateChatRes.data.title, 'Renamed E2E Chat')

      const cancelChatRes = await apiJson<{ chatId: string; cancelled: boolean }>(
        `/api/chats/${state.chatId1}/cancel`,
        { method: 'POST' },
        false,
        'cancel-chat'
      )
      assert.equal(cancelChatRes.status, 200)
      assert.deepEqual(cancelChatRes.data, { chatId: state.chatId1, cancelled: true })
    })

    test('DELETE /api/chats/:chatId — soft-delete chat & verify 404', async () => {
      const delChatRes = await apiJson<{ id: string; deleted: boolean }>(`/api/chats/${state.chatId1}`, {
        method: 'DELETE'
      })
      assert.equal(delChatRes.status, 200)
      assert.deepEqual(delChatRes.data, { id: state.chatId1, deleted: true })

      assert.equal((await req(`/api/chats/${state.chatId1}`, { headers: userHeaders() }, 'deleted-chat')).status, 404)
    })

    test('POST /api/chats/:chatId — stream multi-attachment chat (inline dataUrl + /api/files/:ref)', async () => {
      const secondPdf = state.fixtures[1]!
      const otherFixture = state.fixtures.find((f) => f.type === 'other')!
      const existingRef = state.uploadedRefs.get(otherFixture.type)!
      const multiChatId = `chat_${Date.now().toString(36)}_2`
      const multiChatRes = await postRaw(
        `/api/chats/${multiChatId}`,
        {
          agentId: DEFAULT_AGENT_ID,
          message: {
            role: 'user',
            parts: [
              { type: 'text', text: 'How many attachments did I include? Reply in one short sentence.' },
              { type: 'file', mediaType: secondPdf.mime, filename: secondPdf.filename, url: secondPdf.dataUrl },
              { type: 'file', mediaType: otherFixture.mime, filename: otherFixture.filename, url: `/api/files/${existingRef}` }
            ]
          }
        },
        { headers: userHeaders(), label: 'multi-attachment', signal: AbortSignal.timeout(180_000) }
      )
      assert.equal(multiChatRes.status, 200)
      assert.ok((multiChatRes.headers.get('content-type') ?? '').includes('text/event-stream'))
      const multiStreamText = await multiChatRes.text()
      assert.ok(multiStreamText.includes('data: '))
      assert.ok(multiStreamText.length > 20)
      await sleep(600)
    })
  })

  describe('8. OpenAI-Compatible Endpoints (/api/v1/models, /api/v1/chat/completions)', () => {
    test('GET /api/v1/models — list registered agent models', async () => {
      const modelsRes = await apiJson<{ object: string; data: { id: string; object: string; owned_by: string }[] }>(
        '/api/v1/models'
      )
      assert.equal(modelsRes.status, 200)
      assert.equal(modelsRes.data.object, 'list')
      for (const agentId of AGENT_IDS) {
        assert.ok(modelsRes.data.data.some((m) => m.id === agentId && m.object === 'model'))
      }

      assert.equal(
        (await postRaw('/api/v1/chat/completions', { model: DEFAULT_AGENT_ID, messages: [] }, { headers: userHeaders() }))
          .status,
        400
      )
    })

    test('POST /api/v1/chat/completions (stream: false) — non-streaming completion with attached PDF', async () => {
      const pdfFixture = state.fixtures[0]!
      const completionRes = await postJson<{
        id: string
        object: string
        model: string
        choices: { index: number; message: { role: string; content: string }; finish_reason: string }[]
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
      }>(
        '/api/v1/chat/completions',
        {
          model: DEFAULT_AGENT_ID,
          stream: false,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'What document type is attached? Answer in a few words.' },
                { type: 'file', file: { file_data: pdfFixture.dataUrl, filename: pdfFixture.filename } }
              ]
            }
          ]
        },
        { label: 'json' }
      )
      assert.equal(completionRes.status, 200)
      assert.ok(completionRes.data.id.startsWith('chatcmpl-'))
      assert.equal(completionRes.data.object, 'chat.completion')
      assert.equal(completionRes.data.model, DEFAULT_AGENT_NAME)
      assert.equal(completionRes.data.choices[0]?.message.role, 'assistant')
      assert.ok((completionRes.data.choices[0]?.message.content ?? '').length > 0)
      assert.equal(completionRes.data.choices[0]?.finish_reason, 'stop')
      assert.equal(typeof completionRes.data.usage.total_tokens, 'number')
    })

    test('POST /api/v1/chat/completions (stream: true) — streaming SSE completion with PDF + JPEG attachments', async () => {
      const pdfFixture = state.fixtures[0]!
      const otherFixture = state.fixtures.find((f) => f.type === 'other')!
      const streamRes = await postRaw(
        '/api/v1/chat/completions',
        {
          model: DEFAULT_AGENT_ID,
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'How many attachments did I include? Reply in one short sentence.' },
                { type: 'file', file: { file_data: pdfFixture.dataUrl, filename: pdfFixture.filename } },
                { type: 'image_url', image_url: { url: otherFixture.dataUrl } }
              ]
            }
          ]
        },
        { headers: userHeaders(), label: 'sse', signal: AbortSignal.timeout(180_000) }
      )
      assert.equal(streamRes.status, 200)
      assert.ok((streamRes.headers.get('content-type') ?? '').startsWith('text/event-stream'))
      const frames = (await streamRes.text())
        .split('\n\n')
        .map((f) => f.trim())
        .filter(Boolean)
      assert.equal(frames.at(-1), 'data: [DONE]')

      const chunks = frames.slice(0, -1).map(
        (f) =>
          JSON.parse(f.replace(/^data:\s*/, '')) as {
            object?: string
            choices?: { index: number; delta: { role?: string; content?: string }; finish_reason: string | null }[]
            usage?: { total_tokens: number }
          }
      )
      assert.equal(chunks[0]?.object, 'chat.completion.chunk')
      assert.equal(chunks[0]?.choices?.[0]?.delta.role, 'assistant')
      assert.ok(chunks.map((c) => c.choices?.[0]?.delta.content ?? '').join('').length > 0)
      assert.ok(chunks.some((c) => c.choices?.[0]?.finish_reason === 'stop'))
      assert.ok(chunks.some((c) => c.usage !== undefined))
    })
  })
}
