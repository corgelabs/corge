import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, describe, test } from 'node:test'
import { Corge, corge } from '../src/index'

interface CapturedReq {
  url: string
  headers: Record<string, string | string[] | undefined>
  body: string
}

describe('AI BYOK credentials and skipQuota', () => {
  let server: Server
  let baseUrl = ''
  const captured: CapturedReq[] = []

  before(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const body = Buffer.concat(chunks).toString('utf8')
      const url = req.url ?? '/'
      captured.push({ url, headers: req.headers, body })
      res.setHeader('content-type', 'application/json')

      if (url.endsWith('/chat/completions')) {
        res.end(
          JSON.stringify({
            id: 'chatcmpl_test',
            object: 'chat.completion',
            created: 1700000000,
            model: 'openai/gpt-4o-mini',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok-from-chat' },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
          })
        )
        return
      }
      if (url.endsWith('/responses')) {
        res.end(
          JSON.stringify({
            id: 'resp_test',
            object: 'response',
            created_at: 1700000000,
            model: 'gpt-4o-mini',
            output: [
              {
                type: 'message',
                id: 'msg_1',
                status: 'completed',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'ok-from-responses', annotations: [] }]
              }
            ],
            usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 }
          })
        )
        return
      }
      if (url.endsWith('/messages')) {
        res.end(
          JSON.stringify({
            id: 'msg_anth',
            type: 'message',
            role: 'assistant',
            model: 'claude-3-5-haiku-latest',
            content: [{ type: 'text', text: 'ok-from-anthropic' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 7, output_tokens: 4 }
          })
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: `unexpected url ${url}` }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  test('validates required apiKey and model and sets OpenRouter default baseURL', () => {
    assert.throws(
      () => corge.ai.byokLanguageModel({ provider: 'openai', apiKey: '   ', model: 'gpt-4o-mini' }),
      /apiKey is required/
    )
    assert.throws(
      () => corge.ai.byokLanguageModel({ provider: 'anthropic', apiKey: 'sk-ant', model: '' }),
      /model is required/
    )
    const orModel = corge.ai.byokLanguageModel({
      provider: 'openrouter',
      apiKey: 'sk-or-test',
      model: 'openai/gpt-4o-mini'
    })
    assert.equal(orModel.modelId, 'openai/gpt-4o-mini')
    assert.equal(orModel.provider, 'openai.chat')
  })

  test('generate with byok forwards caller key/headers and skips quota and usage tracking', async () => {
    captured.length = 0
    const client = new Corge({
      env: { ...corge.env, OPENAI_API_KEY: 'env-key-must-not-be-used', isDev: true },
      userId: 'user_byok_1',
      role: 'user'
    })
    let quotaCalls = 0
    let usageCalls = 0
    const prevPaymentsEnabled = corge.config.payments.enabled
    const prevAutoTrack = corge.config.payments.autoTrackAiTokens
    corge.config.payments.enabled = true
    corge.config.payments.autoTrackAiTokens = true
    client.payments.checkQuota = (async () => {
      quotaCalls++
      throw new Error('checkQuota must not be called for BYOK')
    }) as typeof client.payments.checkQuota
    client.payments.recordUsage = (async () => {
      usageCalls++
      throw new Error('recordUsage must not be called for BYOK')
    }) as typeof client.payments.recordUsage

    try {
      const orRes = await client.ai.generate('ping', {
        byok: {
          provider: 'openrouter',
          apiKey: 'sk-or-caller-123',
          model: 'openai/gpt-4o-mini',
          baseUrl: `${baseUrl}/or`,
          headers: { 'HTTP-Referer': 'https://ledgertray.example' }
        }
      })
      assert.equal(orRes.text, 'ok-from-chat')
      const orReq = captured.find((r) => r.url === '/or/chat/completions')
      assert.ok(orReq)
      assert.equal(orReq.headers.authorization, 'Bearer sk-or-caller-123')
      assert.equal(orReq.headers['http-referer'], 'https://ledgertray.example')

      const anthRes = await client.ai.generate('ping', {
        byok: {
          provider: 'anthropic',
          apiKey: 'sk-ant-caller-456',
          model: 'claude-3-5-haiku-latest',
          baseUrl: `${baseUrl}/anth`
        }
      })
      assert.equal(anthRes.text, 'ok-from-anthropic')
      const anthReq = captured.find((r) => r.url === '/anth/messages')
      assert.ok(anthReq)
      assert.equal(anthReq.headers['x-api-key'], 'sk-ant-caller-456')

      const oaiRes = await client.ai.generate('ping', {
        byok: {
          provider: 'openai',
          apiKey: 'sk-oai-caller-789',
          model: 'gpt-4o-mini',
          baseUrl: `${baseUrl}/oai`
        }
      })
      assert.equal(oaiRes.text, 'ok-from-responses')
      const oaiReq = captured.find((r) => r.url === '/oai/responses')
      assert.ok(oaiReq)
      assert.equal(oaiReq.headers.authorization, 'Bearer sk-oai-caller-789')

      assert.equal(quotaCalls, 0)
      assert.equal(usageCalls, 0)
    } finally {
      corge.config.payments.enabled = prevPaymentsEnabled
      corge.config.payments.autoTrackAiTokens = prevAutoTrack
    }
  })

  test('generate with skipQuota bypasses quota and usage tracking on env provider', async () => {
    captured.length = 0
    const prevBase = corge.config.ai.openai.baseUrl
    const prevPaymentsEnabled = corge.config.payments.enabled
    const prevAutoTrack = corge.config.payments.autoTrackAiTokens
    corge.config.ai.openai.baseUrl = `${baseUrl}/env-oai`
    corge.config.payments.enabled = true
    corge.config.payments.autoTrackAiTokens = true
    const client = new Corge({
      env: { ...corge.env, OPENAI_API_KEY: 'sk-env-999', isDev: true },
      userId: 'user_skip_quota',
      role: 'user'
    })
    let quotaCalls = 0
    let usageCalls = 0
    client.payments.checkQuota = (async () => {
      quotaCalls++
      throw new Error('checkQuota must not be called when skipQuota is true')
    }) as typeof client.payments.checkQuota
    client.payments.recordUsage = (async () => {
      usageCalls++
      throw new Error('recordUsage must not be called when skipQuota is true')
    }) as typeof client.payments.recordUsage

    try {
      const res = await client.ai.generate('hello', { provider: 'openai', model: 'gpt-4o-mini', skipQuota: true })
      assert.equal(res.text, 'ok-from-responses')
      assert.equal(quotaCalls, 0)
      assert.equal(usageCalls, 0)
    } finally {
      corge.config.ai.openai.baseUrl = prevBase
      corge.config.payments.enabled = prevPaymentsEnabled
      corge.config.payments.autoTrackAiTokens = prevAutoTrack
    }
  })
})
