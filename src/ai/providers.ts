import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleVertex } from '@ai-sdk/google-vertex'
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { embed } from 'ai'
import type { Corge } from '../index'
import { isTransientProviderError } from '../utils'
import type {
  AiProvider,
  AiUsageSource,
  AiUsageSummary,
  CorgeLanguageModel,
  JinaEmbeddingsWireResponse
} from './schema'
import { httpStatusError, isAiFailoverEligible, resolveModelForProvider } from './utils'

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

  runWithFailover = async <T>(
    override: AiProvider | undefined,
    fn: (provider: AiProvider) => Promise<T>
  ): Promise<T> => {
    const chain = this.#resolveProviderChain(override)
    let lastErr: unknown
    for (let i = 0; i < chain.length; i++) {
      const provider = chain[i]!
      try {
        return await fn(provider)
      } catch (err) {
        lastErr = err
        if (i === chain.length - 1 || (!isTransientProviderError(err) && !isAiFailoverEligible(err))) throw err
      }
    }
    throw lastErr
  }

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

  languageModel = (modelOrTier?: string, providerOverride?: AiProvider): CorgeLanguageModel => {
    const chain = this.#resolveProviderChain(providerOverride)
    const primary = chain[0]!
    const primaryModelId = resolveModelForProvider(primary, modelOrTier, this.#corge.config.ai)

    return {
      specificationVersion: 'v4',
      provider: `corge.${primary}`,
      modelId: primaryModelId,
      supportedUrls: {},
      doGenerate: (options) =>
        this.runWithFailover(providerOverride, (prov) =>
          this.#corge.internals.resilience.circuitBreaker(
            `ai-${prov}`,
            () => Promise.resolve(this.#rawLanguageModel(prov, modelOrTier).doGenerate(options)),
            undefined,
            { isDev: this.#corge.env.isDev }
          )
        ),
      doStream: (options) =>
        this.runWithFailover(providerOverride, (prov) =>
          this.#corge.internals.resilience.circuitBreaker(
            `ai-${prov}`,
            () => Promise.resolve(this.#rawLanguageModel(prov, modelOrTier).doStream(options)),
            undefined,
            { isDev: this.#corge.env.isDev }
          )
        )
    }
  }

  #embedViaJina = async (text: string): Promise<number[] | null> => {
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
          signal: AbortSignal.timeout(15_000)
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

  #embedOnSlot = async (provider: AiProvider, text: string): Promise<number[] | null> => {
    const aiCfg = this.#corge.config.ai
    if (provider === 'anthropic') return this.#embedViaJina(text)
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
            abortSignal: AbortSignal.timeout(15_000),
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
          abortSignal: AbortSignal.timeout(15_000),
          providerOptions: { vertex: { outputDimensionality: 768 } }
        })
        return Array.isArray(embedding) && embedding.length === 768 ? embedding : null
      },
      undefined,
      { isDev: this.#corge.env.isDev }
    )
  }

  embed = async (text: string): Promise<number[] | null> => {
    const normalized = text.trim()
    if (normalized.length < 15) return null
    const sliced = normalized.slice(0, 8000)
    const aiCfg = this.#corge.config.ai
    const ordered = [...new Set<AiProvider>([aiCfg.provider, ...(aiCfg.fallbackProviders ?? []).slice(0, 2)])]

    for (let i = 0; i < ordered.length; i++) {
      try {
        const vec = await this.#embedOnSlot(ordered[i]!, sliced)
        if (vec) return vec
      } catch (err) {
        if (i === ordered.length - 1 || (!isTransientProviderError(err) && !isAiFailoverEligible(err))) return null
      }
    }
    return null
  }
}
