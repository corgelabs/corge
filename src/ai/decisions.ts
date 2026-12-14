import { generateText, Output } from 'ai'
import type { Corge } from '../index'
import type { AiProvidersEngine } from './providers'
import {
  envelopeSchema,
  type AiProvider,
  type DecideResult,
  type DecisionQuestion,
  type GeminiDecisionsWireResponse,
  type OpenAiDecisionsWireResponse
} from './schema'
import {
  buildStructuredDecideSpec,
  httpStatusError,
  normalizeGeminiDecisionAnswers,
  normalizeOpenAiDecisionAnswers,
  normalizeUsage,
  parseStructuredDecideOutput,
  toGeminiDecisionQuestions,
  toOpenAiDecisionQuestions,
  withSignalTimeout
} from './utils'

const geminiDecisionsUnavailableUntil: [number, number] = [0, 0]

export class AiDecisionsEngine {
  readonly #corge: Corge
  readonly #providers: AiProvidersEngine

  constructor(corgeClient: Corge, providers: AiProvidersEngine) {
    this.#corge = corgeClient
    this.#providers = providers
  }

  #structuredDecideOnProvider = async (
    provider: AiProvider,
    state: unknown,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal
  ): Promise<DecideResult> => {
    await this.#corge.internals.resilience.acquireLimit('ai')
    const aiCfg = this.#corge.config.ai
    const modelId =
      provider === 'anthropic'
        ? aiCfg.anthropic.decisionsModel
        : provider === 'openai'
          ? aiCfg.openai.decisionsModel
          : aiCfg.vertex.defaultModel
    const { schema, promptBlock } = buildStructuredDecideSpec(questions)
    const stateText = typeof state === 'string' ? state : JSON.stringify(state)
    const res = await generateText({
      model: this.#providers.languageModel(modelId, provider, true),
      system: 'Evaluate every question accurately against the input state and return calibrated probabilities/choices.',
      prompt: `State:\n${stateText.slice(0, 120_000)}\n\nQuestions:\n${promptBlock}`,
      maxRetries: 0,
      output: Output.object({ schema }),
      abortSignal: withSignalTimeout(15_000, signal)
    })
    const rawOut = (res.output ?? {}) as Record<string, Record<string, unknown>>
    const answers = parseStructuredDecideOutput(questions, rawOut)
    const usage = normalizeUsage(modelId, res.usage)
    await this.#providers.trackUsage(usage, 'decide')
    return { ...envelopeSchema.parse({ model: modelId, answers }), usage }
  }

  #decideViaVertex = async (
    state: unknown,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal
  ): Promise<DecideResult> => {
    const modelId = this.#corge.config.ai.vertex.decisionsModel
    const apiKey = this.#corge.env.GEMINI_API_KEY?.trim()
    const envSlot = this.#corge.env.isDev ? 1 : 0
    if (!apiKey || Date.now() < geminiDecisionsUnavailableUntil[envSlot]) {
      return this.#structuredDecideOnProvider('vertex', state, questions, signal)
    }

    return this.#corge.internals.resilience.circuitBreaker(
      'decisions-vertex',
      async () => {
        const { wireQuestions, trivialAnswers } = toGeminiDecisionQuestions(questions)
        if (Object.keys(wireQuestions).length === 0) {
          return envelopeSchema.parse({ model: modelId, answers: trivialAnswers })
        }

        await this.#corge.internals.resilience.acquireLimit('decisions')
        const inputText = typeof state === 'string' ? state : JSON.stringify(state)
        const res = await fetch('https://generativelanguage.googleapis.com/v1beta/decisions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({
            model: modelId,
            input: inputText.slice(0, 500_000),
            questions: wireQuestions
          }),
          signal: withSignalTimeout(12_000, signal)
        })
        if (res.status === 401 || res.status === 402 || res.status === 403) {
          geminiDecisionsUnavailableUntil[envSlot] = Date.now() + 5 * 60_000
          return this.#structuredDecideOnProvider('vertex', state, questions, signal)
        }
        if (!res.ok) {
          throw httpStatusError(`Gemini Decisions HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status)
        }
        const raw = (await res.json()) as GeminiDecisionsWireResponse
        const normalizedAnswers = normalizeGeminiDecisionAnswers(questions, raw.answers, trivialAnswers)
        const parsed = envelopeSchema.safeParse({ model: raw.model || modelId, answers: normalizedAnswers })
        if (!parsed.success || !Object.keys(questions).every((q) => parsed.data.answers[q]?.type === questions[q]?.type)) {
          throw new Error('Gemini Decisions API returned an incomplete answer envelope')
        }
        const usage = normalizeUsage(raw.model || modelId, {
          inputTokens: raw.usage?.total_input_tokens ?? 0,
          outputTokens: raw.usage?.total_output_tokens ?? 0,
          totalTokens: raw.usage?.total_tokens ?? raw.usage?.total_input_tokens ?? 0
        })
        await this.#providers.trackUsage(usage, 'decide')
        return { ...parsed.data, usage }
      },
      () => this.#structuredDecideOnProvider('vertex', state, questions, signal),
      { isDev: this.#corge.env.isDev }
    )
  }

  #decideViaOpenAi = async (
    state: unknown,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal
  ): Promise<DecideResult> => {
    const oCfg = this.#corge.config.ai.openai
    const modelId = oCfg.decisionsModel
    const apiKey = this.#corge.env.OPENAI_API_KEY?.trim()
    if (!apiKey) {
      throw httpStatusError('Missing OPENAI_API_KEY for OpenAI Decisions API', 500)
    }

    return this.#corge.internals.resilience.circuitBreaker(
      'decisions-openai',
      async () => {
        const { wireQuestions, trivialAnswers } = toOpenAiDecisionQuestions(questions)
        if (wireQuestions.length === 0) {
          return envelopeSchema.parse({ model: modelId, answers: trivialAnswers })
        }

        await this.#corge.internals.resilience.acquireLimit('decisions')
        const inputText = (typeof state === 'string' ? state : JSON.stringify(state)).slice(0, 500_000)
        const res = await fetch(`${oCfg.baseUrl.replace(/\/+$/, '')}/decisions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: modelId,
            input: [{ role: 'user', content: [{ type: 'input_text', text: inputText }] }],
            questions: wireQuestions
          }),
          signal: withSignalTimeout(12_000, signal)
        })
        if (!res.ok) {
          throw httpStatusError(`OpenAI Decisions HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status)
        }
        const raw = (await res.json()) as OpenAiDecisionsWireResponse
        const normalizedAnswers = normalizeOpenAiDecisionAnswers(questions, raw.answers, trivialAnswers)
        const parsed = envelopeSchema.safeParse({ model: raw.model || modelId, answers: normalizedAnswers })
        if (!parsed.success || !Object.keys(questions).every((q) => parsed.data.answers[q]?.type === questions[q]?.type)) {
          throw new Error('OpenAI Decisions API returned an incomplete answer envelope')
        }
        const inTok = raw.usage?.input_tokens ?? raw.usage?.prompt_tokens ?? 0
        const outTok = raw.usage?.output_tokens ?? raw.usage?.completion_tokens ?? 0
        const usage = normalizeUsage(raw.model || modelId, {
          inputTokens: inTok,
          outputTokens: outTok,
          totalTokens: raw.usage?.total_tokens ?? inTok + outTok
        })
        await this.#providers.trackUsage(usage, 'decide')
        return { ...parsed.data, usage }
      },
      undefined,
      { isDev: this.#corge.env.isDev }
    )
  }

  decide = async (
    state: unknown,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal
  ): Promise<DecideResult> => {
    const aiCfg = this.#corge.config.ai
    if (Object.keys(questions).length === 0) {
      const defaultDecisionModel =
        aiCfg.provider === 'openai'
          ? aiCfg.openai.decisionsModel
          : aiCfg.provider === 'anthropic'
            ? aiCfg.anthropic.decisionsModel
            : aiCfg.vertex.decisionsModel
      return { model: defaultDecisionModel, answers: {} }
    }
    await this.#corge.internals.payments.enforceAiQuota()

    return this.#providers.runWithFailover(undefined, (provider) => {
      if (provider === 'vertex') return this.#decideViaVertex(state, questions, signal)
      if (provider === 'openai') return this.#decideViaOpenAi(state, questions, signal)
      return this.#structuredDecideOnProvider('anthropic', state, questions, signal)
    })
  }
}
