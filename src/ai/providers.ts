import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleVertex } from '@ai-sdk/google-vertex'
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { embed } from 'ai'
import type { Corge } from '../index'
import { isTransientProviderError, runProviderFailover } from '../utils'
import type {
  AiByokCredentials,
  AiProvider,
  AiUsageSource,
  AiUsageSummary,
  CorgeLanguageModel,
  JinaEmbeddingsWireResponse
} from './schema'
import { estimatePromptTokens, httpStatusError, isAiFailoverEligible, normalizeUsage, resolveModelForProvider, withSignalTimeout } from './utils'

export const byokLanguageModel = (creds: AiByokCredentials): CorgeLanguageModel => {
  const apiKey = creds.apiKey.trim()
  const model = creds.model.trim()
  if (!apiKey) throw new Error('BYOK apiKey is required')
  if (!model) throw new Error('BYOK model is required')
  const headers = creds.headers && Object.keys(creds.headers).length > 0 ? creds.headers : undefined
  if (creds.provider === 'anthropic') {
    const baseURL = creds.baseUrl?.trim().replace(/\/+$/, '') || undefined
    return createAnthropic({ apiKey, ...(baseURL ? { baseURL } : {}), ...(headers ? { headers } : {}) })(model)
  }
  if (creds.provider === 'openrouter') {
    const baseURL = (creds.baseUrl?.trim() || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')
    return createOpenAI({ apiKey, baseURL, ...(headers ? { headers } : {}) }).chat(model)
  }
  const baseURL = creds.baseUrl?.trim().replace(/\/+$/, '') || undefined
  return createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}), ...(headers ? { headers } : {}) })(model)
}

let cachedVertexKey = ''
let cachedVertexAnthropic: ReturnType<typeof createVertexAnthropic> | undefined
let cachedVertexGoogle: ReturnType<typeof createGoogleVertex> | undefined
let cachedVertexEmbedding: ReturnType<typeof createGoogleVertex> | undefined

let cachedAnthropicKey = ''
let cachedAnthropic: ReturnType<typeof createAnthropic> | undefined

let cachedOpenAiKey = ''
let cachedOpenAi: ReturnType<typeof createOpenAI> | undefined

export class AiProvidersEngine {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #vertexProviders = () => {
    const project = this.#corge.config.gcpProject
    const location = this.#corge.config.ai.vertex.location
    const key = `${project}:${location}`
    if (!cachedVertexAnthropic || !cachedVertexGoogle || !cachedVertexEmbedding || cachedVertexKey !== key) {
      cachedVertexKey = key
      cachedVertexAnthropic = createVertexAnthropic({ project, location })
      cachedVertexGoogle = createGoogleVertex({ project, location })
      cachedVertexEmbedding = createGoogleVertex({
        project,
        location: location === 'global' ? 'us-central1' : location
      })
    }
    return {
      vertexAnthropic: cachedVertexAnthropic,
      vertexGoogle: cachedVertexGoogle,
      vertexEmbeddingProvider: cachedVertexEmbedding
    }
  }

  #anthropicProvider = () => {
    const apiKey = this.#corge.env.ANTHROPIC_API_KEY?.trim() ?? ''
    const baseURL = this.#corge.config.ai.anthropic.baseUrl.replace(/\/+$/, '')
    const key = `${baseURL}:${apiKey}`
    if (!cachedAnthropic || cachedAnthropicKey !== key) {
      cachedAnthropicKey = key
      cachedAnthropic = createAnthropic({ apiKey, baseURL })
    }
    return cachedAnthropic
  }

  #openAiProvider = () => {
    const apiKey = this.#corge.env.OPENAI_API_KEY?.trim() ?? ''
    const baseURL = this.#corge.config.ai.openai.baseUrl.replace(/\/+$/, '')
    const key = `${baseURL}:${apiKey}`
    if (!cachedOpenAi || cachedOpenAiKey !== key) {
      cachedOpenAiKey = key
      cachedOpenAi = createOpenAI({ apiKey, baseURL })
    }
    return cachedOpenAi
  }

  #hasProviderCreds = (provider: AiProvider): boolean => {
    if (provider === 'vertex') return Boolean(this.#corge.config.gcpProject)
    if (provider === 'anthropic') return Boolean(this.#corge.env.ANTHROPIC_API_KEY?.trim())
    return Boolean(this.#corge.env.OPENAI_API_KEY?.trim())
  }

  #resolveProviderChain = (override?: AiProvider): AiProvider[] => {
    if (override) return [override]
    const aiCfg = this.#corge.config.ai
    const ordered = [...new Set<AiProvider>([aiCfg.provider, ...(aiCfg.fallbackProviders ?? []).slice(0, 2)])]
    const ready = ordered.filter((p) => this.#hasProviderCreds(p))
    return ready.length > 0 ? ready : [aiCfg.provider]
  }

  runWithFailover = <T>(
    override: AiProvider | undefined,
    fn: (provider: AiProvider) => Promise<T>
  ): Promise<T> =>
    runProviderFailover(
      this.#resolveProviderChain(override),
      (err) => isTransientProviderError(err) || isAiFailoverEligible(err),
      fn
    )

  trackUsage = async (usage: AiUsageSummary, source: AiUsageSource): Promise<void> => {
    await this.#corge.internals.payments.trackAiUsage({
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      source
    })
  }

  #rawLanguageModel = (provider: AiProvider, modelOrTier?: string): CorgeLanguageModel => {
    const resolvedId = resolveModelForProvider(provider, modelOrTier, this.#corge.config.ai)
    if (provider === 'vertex') {
      const { vertexGoogle, vertexAnthropic } = this.#vertexProviders()
      return (resolvedId.startsWith('gemini-') ? vertexGoogle(resolvedId) : vertexAnthropic(resolvedId)) as CorgeLanguageModel
    }
    if (provider === 'anthropic') {
      return this.#anthropicProvider()(resolvedId)
    }
    return this.#openAiProvider()(resolvedId)
  }

  #wrapMeteredStream = <S extends ReadableStream<unknown>>(
    stream: S,
    initialModelId: string,
    billingCorge: Corge,
    estimatedInputTokens: number
  ): S => {
    let usedModelId = initialModelId
    let outputChars = 0
    let metered = false
    const record = async (inTok: number, outTok: number): Promise<void> => {
      if (metered) return
      metered = true
      const finalIn = inTok > 0 ? inTok : estimatedInputTokens
      const finalOut = outTok > 0 ? outTok : outputChars > 0 ? Math.max(1, Math.ceil(outputChars / 4)) : 0
      if (finalIn + finalOut > 0) {
        const usage = normalizeUsage(usedModelId, { inputTokens: finalIn, outputTokens: finalOut })
        await billingCorge.internals.payments
          .trackAiUsage({
            userId: billingCorge.userId,
            model: usage.model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
            source: 'generate'
          })
          .catch(() => {})
      }
    }
    const reader = stream.getReader()
    return new ReadableStream({
      pull: async (controller) => {
        let chunk: ReadableStreamReadResult<unknown>
        try {
          chunk = await reader.read()
        } catch (err) {
          await record(0, 0)
          controller.error(err)
          return
        }
        if (chunk.done) {
          await record(0, 0)
          controller.close()
          return
        }
        const value = chunk.value
        if (value && typeof value === 'object') {
          const part = value as Record<string, unknown>
          if (part.type === 'response-metadata' && typeof part.modelId === 'string' && part.modelId) {
            usedModelId = part.modelId
          } else if (part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-input-delta') {
            const txt =
              typeof part.delta === 'string'
                ? part.delta
                : typeof part.text === 'string'
                  ? part.text
                  : typeof part.argsTextDelta === 'string'
                    ? part.argsTextDelta
                    : ''
            outputChars += txt.length
          } else if (part.type === 'finish' && part.usage && typeof part.usage === 'object') {
            const u = part.usage as { inputTokens?: { total?: number } | number; outputTokens?: { total?: number } | number }
            const inTok = typeof u.inputTokens === 'number' ? u.inputTokens : (u.inputTokens?.total ?? 0)
            const outTok = typeof u.outputTokens === 'number' ? u.outputTokens : (u.outputTokens?.total ?? 0)
            await record(inTok, outTok)
          }
        }
        controller.enqueue(value)
      },
      cancel: async (reason) => {
        await record(0, 0)
        await reader.cancel(reason).catch(() => {})
      }
    }) as S
  }

  languageModel = (modelOrTier?: string, providerOverride?: AiProvider, meteredByCaller = false): CorgeLanguageModel => {
    const chain = this.#resolveProviderChain(providerOverride)
    const primary = chain[0]!
    const primaryModelId = resolveModelForProvider(primary, modelOrTier, this.#corge.config.ai)

    return {
      specificationVersion: 'v4',
      provider: `corge.${primary}`,
      modelId: primaryModelId,
      supportedUrls: {},
      doGenerate: async (options) => {
        if (!meteredByCaller) {
          await this.#corge.internals.payments.enforceAiQuota()
          await this.#corge.internals.resilience.acquireLimit('ai')
        }
        let usedModelId = primaryModelId
        const res = await this.runWithFailover(providerOverride, (prov) =>
          this.#corge.internals.resilience.circuitBreaker(
            `ai-${prov}`,
            () => {
              const rawModel = this.#rawLanguageModel(prov, modelOrTier)
              usedModelId = rawModel.modelId || primaryModelId
              return Promise.resolve(rawModel.doGenerate(options))
            },
            undefined,
            { isDev: this.#corge.env.isDev }
          )
        )
        if (!meteredByCaller && res && typeof res === 'object' && 'usage' in res) {
          const u = res.usage as { inputTokens?: { total?: number } | number; outputTokens?: { total?: number } | number } | undefined
          const inTok = typeof u?.inputTokens === 'number' ? u.inputTokens : (u?.inputTokens?.total ?? 0)
          const outTok = typeof u?.outputTokens === 'number' ? u.outputTokens : (u?.outputTokens?.total ?? 0)
          if (inTok + outTok > 0) {
            await this.trackUsage(normalizeUsage(usedModelId, { inputTokens: inTok, outputTokens: outTok }), 'generate')
          }
        }
        return res
      },
      doStream: async (options) => {
        const billingCorge = !meteredByCaller
          ? this.#corge.withState({ env: this.#corge.env, userId: this.#corge.userId, role: this.#corge.role })
          : undefined
        if (!meteredByCaller) {
          await this.#corge.internals.payments.enforceAiQuota()
          await this.#corge.internals.resilience.acquireLimit('ai')
        }
        let usedModelId = primaryModelId
        const res = await this.runWithFailover(providerOverride, (prov) =>
          this.#corge.internals.resilience.circuitBreaker(
            `ai-${prov}`,
            () => {
              const rawModel = this.#rawLanguageModel(prov, modelOrTier)
              usedModelId = rawModel.modelId || primaryModelId
              return Promise.resolve(rawModel.doStream(options))
            },
            undefined,
            { isDev: this.#corge.env.isDev }
          )
        )
        if (!meteredByCaller && res?.stream) {
          const estIn = estimatePromptTokens((options as { prompt?: unknown } | undefined)?.prompt)
          return { ...res, stream: this.#wrapMeteredStream(res.stream, usedModelId, billingCorge!, estIn) }
        }
        return res
      }
    }
  }

  #embedViaJina = async (text: string, signal?: AbortSignal): Promise<number[] | null> => {
    const jinaKey = this.#corge.env.JINA_API_KEY?.trim()
    if (!jinaKey) return null
    const jCfg = this.#corge.config.ai.jina
    return this.#corge.internals.resilience.circuitBreaker(
      'ai-jina',
      async () => {
        await this.#corge.internals.resilience.acquireLimit('ai')
        const res = await fetch(`${jCfg.baseUrl.replace(/\/+$/, '')}/embeddings`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jinaKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: jCfg.embeddingModel,
            dimensions: 768,
            task: 'retrieval.passage',
            input: [text]
          }),
          signal: withSignalTimeout(15_000, signal)
        })
        if (!res.ok) {
          throw httpStatusError(`Jina Embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`, res.status)
        }
        const json = (await res.json()) as JinaEmbeddingsWireResponse
        const vec = json.data?.[0]?.embedding
        return Array.isArray(vec) && vec.length === 768 ? vec : null
      },
      undefined,
      { isDev: this.#corge.env.isDev }
    )
  }

  #embedOnSlot = async (provider: AiProvider, text: string, signal?: AbortSignal): Promise<number[] | null> => {
    const aiCfg = this.#corge.config.ai
    if (provider === 'anthropic') return this.#embedViaJina(text, signal)
    if (provider === 'openai') {
      if (!this.#corge.env.OPENAI_API_KEY?.trim()) return null
      return this.#corge.internals.resilience.circuitBreaker(
        'ai-openai',
        async () => {
          await this.#corge.internals.resilience.acquireLimit('ai')
          const { embedding } = await embed({
            model: this.#openAiProvider().embeddingModel(aiCfg.openai.embeddingModel),
            value: text,
            dimensions: 768,
            maxRetries: 0,
            abortSignal: withSignalTimeout(15_000, signal),
            providerOptions: { openai: { dimensions: 768 } }
          })
          return Array.isArray(embedding) && embedding.length === 768 ? embedding : null
        },
        undefined,
        { isDev: this.#corge.env.isDev }
      )
    }
    if (!this.#corge.config.gcpProject) return null
    return this.#corge.internals.resilience.circuitBreaker(
      'ai-vertex',
      async () => {
        await this.#corge.internals.resilience.acquireLimit('ai')
        const embeddingModel = this.#vertexProviders().vertexEmbeddingProvider.textEmbeddingModel(
          aiCfg.vertex.embeddingModel
        )
        const { embedding } = await embed({
          model: embeddingModel,
          value: text,
          dimensions: 768,
          maxRetries: 0,
          abortSignal: withSignalTimeout(15_000, signal),
          providerOptions: { vertex: { outputDimensionality: 768 } }
        })
        return Array.isArray(embedding) && embedding.length === 768 ? embedding : null
      },
      undefined,
      { isDev: this.#corge.env.isDev }
    )
  }

  embed = async (text: string, signal?: AbortSignal): Promise<number[] | null> => {
    const normalized = text.trim()
    if (normalized.length < 15) return null
    await this.#corge.internals.payments.enforceAiQuota()
    const sliced = normalized.slice(0, 8000)
    const aiCfg = this.#corge.config.ai
    const ordered = [...new Set<AiProvider>([aiCfg.provider, ...(aiCfg.fallbackProviders ?? []).slice(0, 2)])]

    for (let i = 0; i < ordered.length; i++) {
      const provider = ordered[i]!
      try {
        const vec = await this.#embedOnSlot(provider, sliced, signal)
        if (vec) {
          const embedModel =
            provider === 'anthropic'
              ? aiCfg.jina.embeddingModel
              : provider === 'openai'
                ? aiCfg.openai.embeddingModel
                : aiCfg.vertex.embeddingModel
          const estTokens = Math.max(1, Math.ceil(sliced.length / 4))
          await this.trackUsage(
            normalizeUsage(embedModel, { inputTokens: estTokens, outputTokens: 0, totalTokens: estTokens }),
            'embed'
          ).catch(() => {})
          return vec
        }
      } catch (err) {
        if (i === ordered.length - 1 || (!isTransientProviderError(err) && !isAiFailoverEligible(err))) return null
      }
    }
    return null
  }
}
