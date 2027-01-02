import { generateText, Output, type ModelMessage } from 'ai'
import type { Corge } from '../index'
import { AiDecisionsEngine } from './decisions'
import { AiProvidersEngine, byokLanguageModel } from './providers'
import type {
  AiByokCredentials,
  AiGenerateOptions,
  AiGenerateResult,
  AiProvider,
  CorgeLanguageModel,
  DecideResult,
  DecisionQuestion,
  VisionOptions,
  VisionResult
} from './schema'
import { normalizeUsage } from './utils'
import { AiVisionEngine } from './vision'

export class AiService {
  readonly #corge: Corge
  readonly #providers: AiProvidersEngine
  readonly #vision: AiVisionEngine
  readonly #decisions: AiDecisionsEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#providers = new AiProvidersEngine(corgeClient)
    this.#vision = new AiVisionEngine(corgeClient, this.#providers)
    this.#decisions = new AiDecisionsEngine(corgeClient, this.#providers)
  }

  languageModel = (modelOrTier?: string, providerOverride?: AiProvider): CorgeLanguageModel =>
    this.#providers.languageModel(modelOrTier, providerOverride)

  byokLanguageModel = (creds: AiByokCredentials): CorgeLanguageModel => byokLanguageModel(creds)

  describeImage = (documentUrl: string, signal?: AbortSignal): Promise<string> =>
    this.#vision.describeImage(documentUrl, signal)

  vision = (documentUrl: string, opts?: VisionOptions): Promise<VisionResult> =>
    this.#vision.vision(documentUrl, opts)

  decide = (state: unknown, questions: Record<string, DecisionQuestion>, signal?: AbortSignal): Promise<DecideResult> =>
    this.#decisions.decide(state, questions, signal)

  generate = async <O = string>(
    promptOrMessages: string | ModelMessage[],
    opts?: AiGenerateOptions<O>
  ): Promise<AiGenerateResult<O>> => {
    const skipBilling = Boolean(opts?.byok || opts?.skipQuota)
    if (!skipBilling) await this.#corge.internals.payments.enforceAiQuota()
    await this.#corge.internals.resilience.acquireLimit('ai')
    const model = opts?.byok
      ? byokLanguageModel(opts.byok)
      : this.#providers.languageModel(opts?.model ?? 'default', opts?.provider, true)
    const messages: ModelMessage[] =
      typeof promptOrMessages === 'string'
        ? [{ role: 'user', content: [{ type: 'text', text: promptOrMessages }] }]
        : promptOrMessages

    if (opts?.schema) {
      const res = await generateText({
        model,
        system: opts.system,
        messages,
        maxRetries: 0,
        output: Output.object({ schema: opts.schema }),
        abortSignal: opts.signal
      })
      const usage = normalizeUsage(res.response.modelId || model.modelId, res.usage)
      if (!skipBilling) await this.#providers.trackUsage(usage, 'generate')
      return { text: res.text, output: res.output as O, usage }
    }

    const res = await generateText({
      model,
      system: opts?.system,
      messages,
      maxRetries: 0,
      abortSignal: opts?.signal
    })
    const usage = normalizeUsage(res.response.modelId || model.modelId, res.usage)
    if (!skipBilling) await this.#providers.trackUsage(usage, 'generate')
    return { text: res.text, output: res.text as O, usage }
  }

  embed = (text: string, signal?: AbortSignal): Promise<number[] | null> => this.#providers.embed(text, signal)

  get internals() {
    return {
      languageModel: this.#providers.languageModel
    }
  }
}
