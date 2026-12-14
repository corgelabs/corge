import { generateText, jsonSchema, Output } from 'ai'
import type { Corge } from '../index'
import { assertSafePublicUrl, parseBoundedDataUrl } from '../utils'
import type { AiProvidersEngine } from './providers'

const ALLOWED_VISION_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
  'image/avif',
  'application/pdf'
])
import {
  DEFAULT_EXTRACTION_PROMPT,
  type AiProvider,
  type AiUsageSummary,
  type DocAiProcessResponse,
  type VisionOptions,
  type VisionResult
} from './schema'
import { formatDocAiPages, httpStatusError, normalizeUsage, withSignalTimeout } from './utils'

let cachedDocAiKey = ''
let cachedDocAiProcessorUrl = ''

export class AiVisionEngine {
  readonly #corge: Corge
  readonly #providers: AiProvidersEngine

  constructor(corgeClient: Corge, providers: AiProvidersEngine) {
    this.#corge = corgeClient
    this.#providers = providers
  }

  #resolveDocAiProcessorUrl = async (): Promise<string> => {
    const project = this.#corge.config.gcpProject
    const vCfg = this.#corge.config.ai.vertex
    const loc = vCfg.docAiLocation || 'eu'
    const displayName = vCfg.docAiProcessorDisplayName || 'corge-ocr'
    const explicitId = vCfg.docAiProcessorId
    const baseHost = `https://${loc}-documentai.googleapis.com/v1`

    if (explicitId) return `${baseHost}/projects/${project}/locations/${loc}/processors/${explicitId}`
    const cacheKey = `${project}:${loc}:${displayName}`
    if (cachedDocAiProcessorUrl && cachedDocAiKey === cacheKey) return cachedDocAiProcessorUrl

    return this.#corge.internals.resilience.singleflight(
      `docai:processor:${cacheKey}`,
      async () => {
        if (cachedDocAiProcessorUrl && cachedDocAiKey === cacheKey) return cachedDocAiProcessorUrl
        const token = await this.#corge.internals.registry.getGcpAccessToken()
        const headers = {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'x-goog-user-project': project
        }
        const parentUrl = `${baseHost}/projects/${project}/locations/${loc}/processors`
        const listRes = await fetch(`${parentUrl}?pageSize=100`, {
          headers,
          signal: AbortSignal.timeout(10_000)
        })
        if (!listRes.ok) {
          throw httpStatusError(
            `Document AI list processors HTTP ${listRes.status}: ${await listRes.text()}`,
            listRes.status
          )
        }
        const listData = (await listRes.json()) as {
          processors?: { name?: string; displayName?: string; type?: string; state?: string }[]
        }
        const existing = (listData.processors ?? []).find(
          (p) => p.type === 'OCR_PROCESSOR' && p.displayName === displayName && p.state === 'ENABLED' && p.name
        )
        if (existing?.name) {
          cachedDocAiKey = cacheKey
          return (cachedDocAiProcessorUrl = `${baseHost}/${existing.name}`)
        }

        const createRes = await fetch(parentUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ displayName, type: 'OCR_PROCESSOR' }),
          signal: AbortSignal.timeout(15_000)
        })
        if (!createRes.ok) {
          throw httpStatusError(
            `Document AI create processor HTTP ${createRes.status}: ${await createRes.text()}`,
            createRes.status
          )
        }
        const created = (await createRes.json()) as { name?: string }
        if (!created.name) throw new Error('Document AI create processor returned empty name')
        cachedDocAiKey = cacheKey
        return (cachedDocAiProcessorUrl = `${baseHost}/${created.name}`)
      },
      { scope: 'global' }
    )
  }

  #extractAnnotationFromMarkdown = async (
    markdown: string,
    rawSchema: Record<string, unknown>,
    prompt?: string,
    signal?: AbortSignal
  ): Promise<{ annotation: Record<string, unknown>; usage: AiUsageSummary }> => {
    await this.#corge.internals.resilience.acquireLimit('ai')
    const modelId = this.#corge.config.ai.vertex.extractionModel
    const { $schema: _$schema, ...cleanSchema } = rawSchema
    const res = await generateText({
      model: this.#providers.languageModel(modelId, 'vertex', true),
      system: prompt ?? DEFAULT_EXTRACTION_PROMPT,
      prompt: markdown.slice(0, 120_000),
      maxRetries: 0,
      output: Output.object({ schema: jsonSchema(cleanSchema) }),
      abortSignal: withSignalTimeout(25_000, signal)
    })
    const usage = normalizeUsage(modelId, res.usage)
    await this.#providers.trackUsage(usage, 'vision')
    return { annotation: (res.output as Record<string, unknown>) ?? {}, usage }
  }

  #multimodalVisionWithSchema = async (
    provider: AiProvider,
    modelId: string,
    mimeType: string,
    base64: string,
    opts: VisionOptions & { schema: Record<string, unknown> }
  ): Promise<VisionResult> => {
    const { $schema: _$schema, ...cleanSchema } = opts.schema
    const combinedSchema = {
      type: 'object',
      properties: {
        markdown: {
          type: 'string',
          description:
            'Complete markdown transcription of the document preserving headings, tables, and page breaks (### Page N).'
        },
        annotation: cleanSchema
      },
      required: ['markdown', 'annotation'],
      additionalProperties: false
    }
    const res = await generateText({
      model: this.#providers.languageModel(modelId, provider, true),
      system: opts.prompt ?? DEFAULT_EXTRACTION_PROMPT,
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', data: base64, mediaType: mimeType },
            {
              type: 'text',
              text: 'Transcribe the full document into markdown and extract the structured annotation fields matching the schema.'
            }
          ]
        }
      ],
      output: Output.object({ schema: jsonSchema(combinedSchema) }),
      abortSignal: withSignalTimeout(35_000, opts.signal)
    })
    const out = (res.output ?? {}) as { markdown?: string; annotation?: Record<string, unknown> }
    const usage = normalizeUsage(modelId, res.usage)
    await this.#providers.trackUsage(usage, 'vision')
    return { markdown: (out.markdown ?? '').trim(), annotation: out.annotation ?? {}, usage }
  }

  #multimodalVisionPass = async (
    provider: AiProvider,
    mimeType: string,
    base64: string,
    opts?: VisionOptions
  ): Promise<VisionResult> => {
    await this.#corge.internals.resilience.acquireLimit('ai')
    const aiCfg = this.#corge.config.ai
    const modelId =
      provider === 'anthropic'
        ? aiCfg.anthropic.ocrModel
        : provider === 'openai'
          ? aiCfg.openai.ocrModel
          : aiCfg.vertex.defaultModel

    if (opts?.schema) {
      return this.#multimodalVisionWithSchema(provider, modelId, mimeType, base64, {
        ...opts,
        schema: opts.schema
      })
    }

    const res = await generateText({
      model: this.#providers.languageModel(modelId, provider, true),
      maxRetries: 0,
      abortSignal: withSignalTimeout(30_000, opts?.signal),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', data: base64, mediaType: mimeType },
            {
              type: 'text',
              text: 'Transcribe and describe what is shown in this document/image accurately in markdown, preserving page structure (### Page N) if multi-page.'
            }
          ]
        }
      ]
    })
    const trimmed = res.text.trim()
    if (!trimmed) throw new Error('vision model returned empty description')
    const usage = normalizeUsage(modelId, res.usage)
    await this.#providers.trackUsage(usage, 'vision')
    return { markdown: trimmed, annotation: {}, usage }
  }

  #fetchSafeImageBytes = async (
    rawUrl: string,
    signal?: AbortSignal
  ): Promise<{ data: Uint8Array; mediaType: string }> => {
    const safeUrl = await assertSafePublicUrl(rawUrl)
    const maxBytes = this.#corge.config.limits.maxFileBytes
    const res = await fetch(safeUrl.href, {
      redirect: 'error',
      signal: withSignalTimeout(15_000, signal)
    })
    if (!res.ok) throw httpStatusError(`Image fetch failed (HTTP ${res.status})`, res.status)
    const mediaType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (!ALLOWED_VISION_MEDIA_TYPES.has(mediaType)) {
      await res.body?.cancel().catch(() => {})
      throw httpStatusError(`Unsupported remote media type: ${mediaType || 'unknown'}`, 415)
    }
    const contentLength = Number(res.headers.get('content-length') ?? 0)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw httpStatusError(`Remote image exceeds maxFileBytes (${maxBytes})`, 413)
    }
    const reader = res.body?.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > maxBytes) throw httpStatusError(`Remote image exceeds maxFileBytes (${maxBytes})`, 413)
          chunks.push(value)
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    }
    if (total === 0) throw httpStatusError('Remote image response body is empty', 400)
    const data = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      data.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { data, mediaType }
  }

  describeImage = async (documentUrl: string, signal?: AbortSignal): Promise<string> => {
    await this.#corge.internals.payments.enforceAiQuota()
    await this.#corge.internals.resilience.acquireLimit('ai')
    let mediaType: string
    let fileData: string | Uint8Array
    if (documentUrl.startsWith('data:')) {
      const parsed = parseBoundedDataUrl(documentUrl, this.#corge.config.limits.maxFileBytes)
      if (!parsed) throw httpStatusError('Invalid base64 data URL format', 400)
      mediaType = parsed.mediaType
      fileData = parsed.base64
    } else {
      const fetched = await this.#fetchSafeImageBytes(documentUrl, signal)
      mediaType = fetched.mediaType
      fileData = fetched.data
    }
    const model = this.#providers.languageModel('default', undefined, true)
    const res = await generateText({
      model,
      maxRetries: 0,
      abortSignal: withSignalTimeout(25_000, signal),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', data: fileData, mediaType },
            { type: 'text', text: 'Describe or transcribe what is shown in this document/image concisely in markdown.' }
          ]
        }
      ]
    })
    const usage = normalizeUsage(res.response.modelId || model.modelId, res.usage)
    await this.#providers.trackUsage(usage, 'vision')
    const trimmed = res.text.trim()
    if (!trimmed) throw new Error('vision model returned empty description')
    return trimmed
  }

  #callDocAiProcess = async (
    mimeType: string,
    base64: string,
    signal?: AbortSignal
  ): Promise<{ markdown: string; pagesProcessed: number }> => {
    await this.#corge.internals.resilience.acquireLimit('docai')
    const [processorUrl, token] = await Promise.all([
      this.#resolveDocAiProcessorUrl(),
      this.#corge.internals.registry.getGcpAccessToken()
    ])
    const res = await fetch(`${processorUrl}:process`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-goog-user-project': this.#corge.config.gcpProject
      },
      body: JSON.stringify({
        skipHumanReview: true,
        imagelessMode: true,
        rawDocument: { mimeType, content: base64 },
        ...(mimeType === 'application/pdf' ? { processOptions: { fromStart: 30 } } : {})
      }),
      signal: withSignalTimeout(25_000, signal)
    })
    if (!res.ok) {
      throw httpStatusError(`Document AI OCR HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`, res.status)
    }
    const docRes = (await res.json()) as DocAiProcessResponse
    const pagesProcessed = docRes.document?.pages?.length || 1
    if (pagesProcessed > 1) await this.#corge.internals.resilience.chargeLimit('docai', pagesProcessed - 1)
    return { markdown: formatDocAiPages(docRes), pagesProcessed }
  }

  #vertexDocAiVision = async (
    mimeType: string,
    base64: string,
    documentUrl: string,
    opts?: VisionOptions
  ): Promise<VisionResult> => {
    const hasSchema = Boolean(opts?.schema)
    const allowFallback = opts?.fallbackVision !== false
    let docAiResult: { markdown: string; pagesProcessed: number } | undefined
    let fellBackToMultimodal: VisionResult | undefined

    await this.#corge.internals.resilience.circuitBreaker(
      'docai',
      async () => {
        docAiResult = await this.#callDocAiProcess(mimeType, base64, opts?.signal)
      },
      allowFallback
        ? async () => {
            fellBackToMultimodal = await this.#multimodalVisionPass('vertex', mimeType, base64, opts)
          }
        : undefined,
      { isDev: this.#corge.env.isDev }
    )
    if (fellBackToMultimodal) return fellBackToMultimodal

    let markdown = docAiResult?.markdown ?? ''
    const pagesProcessed = docAiResult?.pagesProcessed ?? 1
    if (!markdown && (opts?.fallbackVision ?? !hasSchema)) {
      markdown = await this.describeImage(documentUrl, opts?.signal)
    }
    const ocrUsage = normalizeUsage('documentai-ocr', null, pagesProcessed)
    await this.#providers.trackUsage(ocrUsage, 'vision')

    let annotation: Record<string, unknown> = {}
    let combinedUsage: AiUsageSummary = ocrUsage
    if (opts?.schema && markdown) {
      const ext = await this.#extractAnnotationFromMarkdown(markdown, opts.schema, opts.prompt, opts?.signal)
      annotation = ext.annotation
      combinedUsage = {
        model: ocrUsage.model,
        inputTokens: ocrUsage.inputTokens + ext.usage.inputTokens,
        outputTokens: ocrUsage.outputTokens + ext.usage.outputTokens,
        totalTokens: ocrUsage.totalTokens + ext.usage.totalTokens,
        ...(ocrUsage.pages !== undefined ? { pages: ocrUsage.pages } : {})
      }
    }
    return { markdown, annotation, usage: combinedUsage }
  }

  vision = async (documentUrl: string, opts?: VisionOptions): Promise<VisionResult> => {
    const parsed = parseBoundedDataUrl(documentUrl, this.#corge.config.limits.maxFileBytes)
    if (!parsed) throw httpStatusError('Invalid base64 data URL format for vision OCR', 400)
    const { mediaType: mimeType, base64 } = parsed
    await this.#corge.internals.payments.enforceAiQuota()

    return this.#providers.runWithFailover(opts?.provider, (provider) =>
      provider === 'vertex'
        ? this.#vertexDocAiVision(mimeType, base64, documentUrl, opts)
        : this.#multimodalVisionPass(provider, mimeType, base64, opts)
    )
  }
}
