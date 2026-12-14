import { DEFAULT_EXTRACTION_PROMPT, type DecisionQuestion } from '../ai'
import type { SelectModel } from '../db'
import type { FileRef, FileScan, FileScanError } from '../files'
import type { Corge } from '../index'
import type { StepRunner } from '../tasks'
import {
  getRegisteredAttachmentTypes,
  processAttachmentsOutput,
  scanAttachmentInput,
  scanAttachmentOutput,
  type AttachmentTypesMap,
  type ProcessedAttachment,
  type ProcessAttachmentsInput,
  type ProcessAttachmentsOutput,
  type ScanAttachmentInput,
  type ScanAttachmentOutput
} from './schema'
import {
  buildScanError,
  classifyPermanentScanDefect,
  extractAttachmentTasks,
  parseFields,
  schemaFor,
  validateCachedScan
} from './utils'

const wfStoreIds = new WeakMap<object, number>()
let nextWfStoreId = 1

const getWorkflowStoreTag = (store: object | undefined): number => {
  if (!store) return 0
  let id = wfStoreIds.get(store)
  if (!id) { id = nextWfStoreId++; wfStoreIds.set(store, id) }
  return id
}

export class AttachmentsService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #assertFileAccess = (ref: string): void => {
    if (!this.#corge.files.canAccess(ref)) {
      this.#corge.errors.httpError(403, 'Forbidden file reference', 'FORBIDDEN')
    }
  }

  #wrapScanStep = async <T>(
    fn: () => Promise<T>,
    onDefect: (defect: FileScanError) => void,
    allowRawDefect4xx = false
  ): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      const defect = classifyPermanentScanDefect(err, allowRawDefect4xx)
      if (defect) {
        onDefect(defect)
        return this.#corge.errors.nonRetryableError(defect.agentHint, defect.reason)
      }
      throw err
    }
  }

  #findTenantScanByShaSum = async (
    ref: FileRef,
    userId: string,
    shaSum: string,
    types: AttachmentTypesMap,
    requestedType?: string
  ): Promise<FileScan | undefined> => {
    if (!userId || !shaSum || shaSum.length < 24) return undefined
    try {
      await this.#corge.internals.resilience.acquireLimit('firestore')
      const snap = await this.#corge.db
        .firestore()
        .collection('file')
        .where('userId', '==', userId)
        .where('shaSum', '==', shaSum)
        .limit(5)
        .get()
      for (const doc of snap.docs) {
        if (doc.id === ref) continue
        const data = doc.data()
        if (data.deleted === true) continue
        const valid = validateCachedScan(data.scan, types, requestedType)
        if (valid) return valid
      }
    } catch {}
    return undefined
  }

  classify = async (
    attachmentContent: string,
    types: AttachmentTypesMap = getRegisteredAttachmentTypes()
  ): Promise<{ attachmentType: string; confidence: number }> => {
    const entries = Object.entries(types)
    if (!entries.length) return { attachmentType: 'other', confidence: 1 }
    const questions: Record<string, DecisionQuestion> = {
      documentType: {
        type: 'choice',
        instructions:
          'Classify the attached document (its full text is the state) into exactly one type. Choose "other" when it matches none of the specific types.',
        criteria: {
          ...Object.fromEntries(entries.map(([k, v]) => [k, v.description])),
          other: 'Unrecognized document, plain image/diagram, or none of the specific attachment types'
        }
      }
    }
    const { answers } = await this.#corge.ai.decide({ document: attachmentContent.slice(0, 80_000) }, questions)
    const ans = answers.documentType
    return ans?.type === 'choice'
      ? { attachmentType: ans.choice, confidence: ans.confidence }
      : { attachmentType: 'other', confidence: 0 }
  }

  #extractFields = async (opts: {
    resolvedType: string | undefined
    markdown: string
    types: AttachmentTypesMap
    getDataUrl: () => Promise<string>
    step: StepRunner
    onDefect: (d: FileScanError) => void
  }): Promise<{ fields: Record<string, unknown>; markdown: string }> => {
    const { resolvedType, types, getDataUrl, step, onDefect } = opts
    let markdown = opts.markdown
    let fields: Record<string, unknown> = {}
    const typeSpec = resolvedType && resolvedType !== 'other' ? types[resolvedType] : undefined
    if (!typeSpec || !resolvedType) return { fields, markdown }

    if (markdown) {
      const extracted = await step('extract', ({ signal }) =>
        this.#wrapScanStep(
          async () =>
            (
              await this.#corge.ai.generate(markdown, {
                model: this.#corge.config.ai.vertex.extractionModel,
                system: DEFAULT_EXTRACTION_PROMPT,
                schema: typeSpec.schema,
                signal
              })
            ).output as Record<string, unknown>,
          onDefect
        )
      )
      fields = parseFields(resolvedType, extracted, types)
      return { fields, markdown }
    }

    const schema = schemaFor(resolvedType, types)
    if (schema) {
      const extract = await step('extract', ({ signal }) =>
        this.#wrapScanStep(async () => this.#corge.ai.vision(await getDataUrl(), { schema, signal }), onDefect, true)
      )
      fields = parseFields(resolvedType, extract.annotation, types)
      markdown = extract.markdown
    }
    return { fields, markdown }
  }

  #executeScanOcrAndClassify = async (opts: {
    ref: FileRef
    contentType: string
    initialType?: string
    types: AttachmentTypesMap
    step: StepRunner
    onDefect: (d: FileScanError) => void
  }): Promise<FileScan> => {
    const { ref, contentType, initialType, types, step, onDefect } = opts
    const isImage = contentType.startsWith('image/')
    let dataUrlP: Promise<string> | undefined
    const getDataUrl = () => {
      if (!dataUrlP) {
        dataUrlP = (async () =>
          `data:${contentType};base64,${(await this.#corge.files.download(ref)).toString('base64')}`)().catch((err) => {
          dataUrlP = undefined
          throw err
        })
      }
      return dataUrlP
    }

    const hasTypes = Object.keys(types).length > 0
    let resolvedType: string | undefined = hasTypes ? initialType : 'other'
    let confidence = 1
    let markdown = ''

    if (!resolvedType || resolvedType === 'other') {
      const ocrRes = await step('ocr', ({ signal }) =>
        this.#wrapScanStep(async () => this.#corge.ai.vision(await getDataUrl(), { signal }), onDefect, true)
      )
      markdown = ocrRes.markdown
      if (!markdown) {
        markdown = await step('vision', ({ signal }) =>
          this.#wrapScanStep(async () => this.#corge.ai.describeImage(await getDataUrl(), signal), onDefect, true)
        )
        resolvedType = 'other'
      } else {
        if (!resolvedType) {
          const classified = await step('classify', () =>
            this.#wrapScanStep(() => this.classify(markdown, types), onDefect, false)
          )
          resolvedType = classified.attachmentType
          confidence = classified.confidence
        }
        if (hasTypes && resolvedType === 'other' && isImage) {
          const visionDesc = await step('vision', ({ signal }) =>
            this.#wrapScanStep(async () => this.#corge.ai.describeImage(await getDataUrl(), signal), onDefect, true)
          )
          markdown = `${markdown}\n\n${visionDesc}`.trim()
        }
      }
    }

    const extracted = await this.#extractFields({ resolvedType, markdown, types, getDataUrl, step, onDefect })
    const fields = extracted.fields
    markdown = extracted.markdown

    if (markdown.trim().length < 5 && Object.keys(fields).length === 0) {
      const defect = buildScanError(
        'EMPTY_OR_UNREADABLE',
        'The uploaded document appears blank or unreadable (fewer than 5 characters detected). Please upload a clear, legible scan or photo of the document.'
      )
      onDefect(defect)
      return this.#corge.errors.nonRetryableError(defect.agentHint, defect.reason)
    }

    return { type: resolvedType ?? 'other', confidence, fields, markdown }
  }

  scan = async (
    raw: ScanAttachmentInput,
    opts?: { types?: AttachmentTypesMap; step?: StepRunner; preloadedFile?: SelectModel<'file'> }
  ): Promise<ScanAttachmentOutput> => {
    const step = opts?.step ?? this.#corge.step
    const types = opts?.types ?? getRegisteredAttachmentTypes()
    const preloadedFile = opts?.preloadedFile
    const { ref, type } = scanAttachmentInput.parse(raw)
    this.#assertFileAccess(ref)
    if (type && type !== 'other' && !(type in types)) {
      return this.#corge.errors.httpError(400, `Invalid attachment type: ${type}`, 'VALIDATION_ERROR')
    }
    const typesKey = Object.keys(types).sort().join(',')
    const wfStore = this.#corge.internals.workflows.getActiveWorkflowStore()
    const wfCtx = wfStore?.workflow
    const taskScope = wfCtx ? `task:${wfCtx.taskId}:${wfCtx.startedAt}:${wfCtx.attempt}:${getWorkflowStoreTag(wfStore)}:` : ''
    const sfKey = `scan:${this.#corge.env.isDev ? 'dev' : 'prod'}:${taskScope}${ref}:${type ?? ''}:${typesKey}`

    const runScan = async (): Promise<ScanAttachmentOutput> => {
      const entry =
        preloadedFile ?? (await step('read-meta', () => this.#corge.db.read('file', ref, false, { bypassRbac: true })))
      if (!entry) return this.#corge.errors.httpError(404, `File not found: ${ref}`, 'NOT_FOUND')
      const cachedOwn = validateCachedScan(entry.scan, types, type)
      if (cachedOwn) return scanAttachmentOutput.parse(cachedOwn)
      if (entry.scanError) {
        return this.#corge.errors.nonRetryableError(entry.scanError.agentHint, entry.scanError.reason)
      }

      const tenantCachedScan = await step('cache-lookup', async () =>
        (await this.#findTenantScanByShaSum(ref, entry.userId, entry.shaSum, types, type)) ?? null
      )
      if (tenantCachedScan) {
        await step('persist', () =>
          this.#corge.db.update('file', ref, { scan: tenantCachedScan, scanError: null }, { bypassRbac: true })
        )
        return scanAttachmentOutput.parse(tenantCachedScan)
      }

      let capturedDefect: FileScanError | undefined
      try {
        const scan = await this.#executeScanOcrAndClassify({
          ref,
          contentType: entry.contentType || 'application/pdf',
          initialType: type,
          types,
          step,
          onDefect: (d) => {
            capturedDefect = d
          }
        })
        await step('persist', () =>
          this.#corge.db.update('file', ref, { scan, scanError: null }, { bypassRbac: true })
        )
        return scanAttachmentOutput.parse(scan)
      } catch (err) {
        const defect = capturedDefect ?? classifyPermanentScanDefect(err, false)
        if (defect) {
          await this.#corge.db
            .update('file', ref, { scanError: defect, scan: null }, { bypassRbac: true })
            .catch(() => {})
          if (err instanceof this.#corge.errors.NonRetryableError) throw err
          return this.#corge.errors.nonRetryableError(defect.agentHint, defect.reason)
        }
        throw err
      }
    }

    const res = await this.#corge.internals.resilience.singleflight(sfKey, runScan)
    const revalidated = validateCachedScan(res, types, type)
    return revalidated ? scanAttachmentOutput.parse(revalidated) : runScan()
  }

  #scanShortCircuit = async ({ input }: { input: ScanAttachmentInput }): Promise<ScanAttachmentOutput | undefined> => {
    this.#assertFileAccess(input.ref)
    const entry = await this.#corge.db.read('file', input.ref, false, { bypassRbac: true })
    const valid = validateCachedScan(entry?.scan, getRegisteredAttachmentTypes(), input.type)
    if (valid) return scanAttachmentOutput.parse(valid)
    if (entry?.scanError) {
      return this.#corge.errors.nonRetryableError(entry.scanError.agentHint, entry.scanError.reason)
    }
    return undefined
  }

  #processShortCircuit = async ({
    input
  }: {
    input: ProcessAttachmentsInput
  }): Promise<ProcessAttachmentsOutput | undefined> => {
    const tasks = extractAttachmentTasks(input)
    for (const t of tasks) this.#assertFileAccess(t.ref)
    const types = getRegisteredAttachmentTypes()
    const uniqueRefs = [...new Set(tasks.map((t) => t.ref))]
    const existingFiles = await this.#corge.db.list(
      'file',
      { ids: uniqueRefs, limit: Math.max(1, uniqueRefs.length) },
      { bypassRbac: true }
    )
    if (existingFiles.length < uniqueRefs.length) return undefined
    const fileMap = new Map<FileRef, SelectModel<'file'>>(existingFiles.map((f) => [f.id, f]))
    const attachments: ProcessedAttachment[] = []
    for (const t of tasks) {
      const fileDoc = fileMap.get(t.ref)
      const valid = validateCachedScan(fileDoc?.scan, types, t.type)
      if (valid) {
        attachments.push({ ref: t.ref, scan: scanAttachmentOutput.parse(valid) })
      } else if (fileDoc?.scanError) {
        attachments.push({ ref: t.ref, error: fileDoc.scanError.agentHint })
      } else {
        return undefined
      }
    }
    return processAttachmentsOutput.parse({ attachments })
  }

  #scanTask = async ({
    input,
    step,
    types,
    preloadedFile
  }: {
    input: ScanAttachmentInput
    step: StepRunner
    types?: AttachmentTypesMap
    preloadedFile?: SelectModel<'file'>
  }): Promise<ProcessedAttachment> => {
    try {
      return { ref: input.ref, scan: await this.scan(input, { step, types, preloadedFile }) }
    } catch (err) {
      if (this.#corge.errors.isStaleWorkerEpochError(err)) throw err
      if (this.#corge.errors.isNonRetryableError(err)) {
        return { ref: input.ref, error: err instanceof Error ? err.message : String(err) }
      }
      return { ref: input.ref, error: 'Temporary scanning service unavailability. Please retry.' }
    }
  }

  process = async (
    raw: ProcessAttachmentsInput,
    opts?: { types?: AttachmentTypesMap; step?: StepRunner }
  ): Promise<ProcessAttachmentsOutput> => {
    const tasks = extractAttachmentTasks(raw)
    for (const t of tasks) this.#assertFileAccess(t.ref)
    const step = opts?.step ?? this.#corge.step
    const parentCtx = this.#corge.internals.workflows.getContext()

    const uniqueRefs = [...new Set(tasks.map((t) => t.ref))]
    const existingFiles = await this.#corge.db.list(
      'file',
      { ids: uniqueRefs, limit: Math.max(1, uniqueRefs.length) },
      { bypassRbac: true }
    )
    const fileMap = new Map<FileRef, SelectModel<'file'>>(existingFiles.map((f) => [f.id, f]))

    const attachments = await step.map(
      'process-attachments',
      tasks,
      (taskInput, _idx, ctx) =>
        this.#scanTask({
          input: taskInput,
          step: this.#corge.internals.workflows.createStepRunner('workflow', undefined, {}, undefined, {
            isDev: this.#corge.env.isDev,
            workflowContext: { ...parentCtx, signal: ctx.signal },
            canYield: false
          }),
          types: opts?.types,
          preloadedFile: fileMap.get(taskInput.ref)
        }),
      {
        timeout: `${this.#corge.config.tasks.scanDeadlineSeconds}s`,
        shortCircuit: (taskInput) => {
          const fileDoc = fileMap.get(taskInput.ref)
          const valid = validateCachedScan(fileDoc?.scan, opts?.types ?? getRegisteredAttachmentTypes(), taskInput.type)
          if (valid) return { ref: taskInput.ref, scan: scanAttachmentOutput.parse(valid) }
          if (fileDoc?.scanError) return { ref: taskInput.ref, error: fileDoc.scanError.agentHint }
          return undefined
        }
      }
    )

    return processAttachmentsOutput.parse({ attachments })
  }

  get internals() {
    return {
      scanShortCircuit: this.#scanShortCircuit,
      processShortCircuit: this.#processShortCircuit
    }
  }
}
