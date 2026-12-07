import { stepCountIs, streamText, tool as aiTool, type ModelMessage, type SystemModelMessage, type ToolSet } from 'ai'
import { registerAttachmentTypes } from '../attachments'
import { codeExecuteInput, codeSearchInput } from '../code'
import { CORGE_CONFIG } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { ChatContextEngine } from './context'
import {
  ReasoningExpertInputDto, ReasoningExpertOutputDto, webSearchInput,
  type AgentConfig, type AskAgentOptions, type ChatMessagePublic, type ContextEntry, type ContextItemSpec,
  type GetContextOptions, type HybridRetrievalOptions, type HybridRetrievalResult, type ListChatMessagesOptions,
  type RunAgentOptions, type VerifiedAgentToolContext, type WorkflowToolSpec
} from './schema'
import { ChatStreamEngine } from './stream'
import {
  assertSafePublicUrl, buildDynamicContextBlock, extractLatestUserPrompt, extractMessageText,
  FORBIDDEN_TOOL_SCHEMA_KEYS, readTruncatedBody, sanitizeToolInputSchema
} from './utils'

const toolRegistry = new Map<string, WorkflowToolSpec>()
const agentRegistry = new Map<string, AgentConfig>()

export class ChatService {
  readonly #corge: Corge
  readonly #contextEngine: ChatContextEngine
  readonly #streamEngine: ChatStreamEngine

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
    this.#contextEngine = new ChatContextEngine(corgeClient)
    this.#streamEngine = new ChatStreamEngine(corgeClient, agentRegistry)
  }

  #registerWorkflowTool = (name: string, spec: WorkflowToolSpec): void => {
    toolRegistry.set(name, {
      ...spec,
      mcp: spec.mcp === true,
      tool: spec.tool !== false,
      input: sanitizeToolInputSchema(spec.input)
    })
  }

  #clearWorkflowTools = (): void => {
    toolRegistry.clear()
  }

  #getMcpTools = (): Map<string, WorkflowToolSpec> =>
    new Map([...toolRegistry.entries()].filter(([, spec]) => spec.mcp === true))

  #registerAgents = (defs: Record<string, AgentConfig>, reset = false): void => {
    if (reset) {
      agentRegistry.clear()
      registerAttachmentTypes(undefined, true)
    }
    for (const [id, cfg] of Object.entries(defs)) {
      agentRegistry.set(id, { ...cfg, name: cfg.name ?? id })
      if (cfg.attachmentTypes) registerAttachmentTypes(cfg.attachmentTypes)
    }
  }

  #getRegisteredAgents = (): Record<string, AgentConfig> => Object.fromEntries(agentRegistry)
  #getAgentRegistry = (): Map<string, AgentConfig> => agentRegistry

  getContext = (
    prompt: string,
    catalog?: readonly ContextItemSpec[],
    options?: GetContextOptions
  ): Promise<ContextEntry[]> => this.#contextEngine.getContext(prompt, catalog, options)

  retrieveContext = (opts: HybridRetrievalOptions): Promise<HybridRetrievalResult> =>
    this.#contextEngine.retrieveContext(opts)

  messages = (chatId: EntryId, opts?: ListChatMessagesOptions): Promise<ChatMessagePublic[]> =>
    this.#streamEngine.messages(chatId, opts)

  cancel = (chatId: EntryId): Promise<{ chatId: string; cancelled: true }> =>
    this.#streamEngine.cancel(chatId)

  #webSearchTool = (abortSignal?: AbortSignal) =>
    aiTool({
      description: 'Search the web (DuckDuckGo) or open a URL and read it as markdown. Use for current information.',
      inputSchema: webSearchInput,
      execute: async ({ query, url }) => {
        const rawUrl = url?.trim()
        const rawQuery = query?.trim()
        let useUrl = false
        if (rawUrl) {
          try {
            await assertSafePublicUrl(rawUrl)
            useUrl = true
          } catch {
            if (!rawQuery) return { text: 'Refused to fetch unsafe or non-public URL.' }
          }
        }
        if (!useUrl && !rawQuery) return { text: 'Please provide a search query or a valid public URL.' }
        const target = useUrl ? rawUrl! : `https://html.duckduckgo.com/html/?q=${encodeURIComponent(rawQuery!)}`
        const maxChars = useUrl ? 6000 : 4000
        try {
          const text = await this.#corge.internals.resilience.circuitBreaker(
            'ai-jina',
            async () => {
              const timeoutSignal = AbortSignal.timeout(20_000)
              const signal = abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal
              const jinaKey = this.#corge.env.JINA_API_KEY
              const res = await fetch(`https://r.jina.ai/${target}`, {
                headers: {
                  Accept: 'text/plain, text/markdown;q=0.9, */*;q=0.8',
                  ...(jinaKey ? { Authorization: `Bearer ${jinaKey}` } : {})
                },
                signal
              })
              if (res.status === 429 || res.status >= 500) {
                throw Object.assign(new Error(`Jina Reader HTTP ${res.status}`), { status: res.status })
              }
              if (!res.ok) return `Web ${useUrl ? 'page' : 'search'} failed (HTTP ${res.status}).`
              return readTruncatedBody(res, maxChars)
            },
            undefined,
            { isDev: this.#corge.env.isDev }
          )
          return { text }
        } catch (err) {
          const status =
            typeof err === 'object' && err && 'status' in err ? Number((err as { status: unknown }).status) : undefined
          return {
            text: status
              ? `Web ${useUrl ? 'page' : 'search'} failed (HTTP ${status}).`
              : `Web ${useUrl ? 'page' : 'search'} failed.`
          }
        }
      }
    })

  #runWithTurnCtx = <T>(ctx: VerifiedAgentToolContext, fn: () => Promise<T>): Promise<T> =>
    this.#corge.internals.context.run(
      { env: ctx.corge.env, userId: ctx.corge.userId, role: ctx.corge.role, step: ctx.corge.step },
      fn
    )

  #createReasoningExpertTool = (ctx: VerifiedAgentToolContext) =>
    aiTool({
      description:
        'Delegate complex architectural, legal, financial, or multi-constraint reasoning problems to a frontier reasoning model. Use only when standard analysis is insufficient.',
      inputSchema: ReasoningExpertInputDto,
      execute: async ({ problemStatement, constraintsAndContext }) =>
        (
          await ctx.corge.ai.generate(`Problem:\n${problemStatement}\n\nConstraints & Context:\n${constraintsAndContext}`, {
            schema: ReasoningExpertOutputDto,
            model: 'expert',
            signal: ctx.abortSignal
          })
        ).output
    })

  #createCodeSearchTool = (ctx: VerifiedAgentToolContext) =>
    aiTool({
      description:
        'Search permitted Corge routes and SDK primitives available to the current user and return compact TypeScript signatures (.d.ts) for use inside corge_execute.',
      inputSchema: codeSearchInput,
      execute: (rawInput) =>
        this.#runWithTurnCtx(ctx, () =>
          ctx.corge.code.search(rawInput, { userId: ctx.corge.userId, role: ctx.corge.role, signal: ctx.abortSignal })
        )
    })

  #createCodeExecuteTool = (ctx: VerifiedAgentToolContext) =>
    aiTool({
      description:
        'Execute a JavaScript snippet inside a secure WASM sandbox with the caller-scoped `corge` SDK (`corge.routes.*`, `corge.call(...)`, `corge.db.*`, `corge.cloud.tasks.schedule(...)`) and `ctx`. Supports `import { corge } from "@corgelabs/corge"`, top-level `await`, and `return`. Pass dryRun: true to preview mutations safely.',
      inputSchema: codeExecuteInput,
      execute: (rawInput) =>
        this.#runWithTurnCtx(ctx, () =>
          ctx.corge.code.execute(rawInput, {
            userId: ctx.corge.userId,
            role: ctx.corge.role,
            isDev: Boolean(ctx.corge.env.isDev),
            signal: ctx.abortSignal
          })
        )
    })

  #buildAgentToolsForTurn = (
    toolKeys: string[] = [],
    ctx: VerifiedAgentToolContext,
    enableCodeMode = false
  ): ToolSet => {
    const tools: ToolSet = {}
    const { corge: turnCore, abortSignal } = ctx
    const effectiveKeys =
      enableCodeMode && CORGE_CONFIG.codeMode.enabled
        ? [...new Set([...toolKeys, 'corge_search', 'corge_execute'])]
        : toolKeys

    for (const name of effectiveKeys) {
      if (name === 'web_search') tools[name] = this.#webSearchTool(abortSignal)
      else if (name === 'consult_reasoning_expert') tools[name] = this.#createReasoningExpertTool(ctx)
      else if (name === 'corge_search') {
        if (CORGE_CONFIG.codeMode.enabled) tools[name] = this.#createCodeSearchTool(ctx)
      } else if (name === 'corge_execute') {
        if (CORGE_CONFIG.codeMode.enabled) tools[name] = this.#createCodeExecuteTool(ctx)
      } else {
        const wf = toolRegistry.get(name)
        if (!wf || wf.tool === false || (wf.auth === 'admin' && turnCore.role !== 'admin')) continue
        tools[name] = aiTool({
          description: wf.description,
          inputSchema: sanitizeToolInputSchema(wf.input),
          execute: (rawInput) =>
            this.#runWithTurnCtx(ctx, async () => {
              const safeInput =
                rawInput && typeof rawInput === 'object'
                  ? Object.fromEntries(
                      Object.entries(rawInput as Record<string, unknown>).filter(([k]) => !FORBIDDEN_TOOL_SCHEMA_KEYS.has(k))
                    )
                  : rawInput
              return wf.execute(safeInput, turnCore.userId, { ...(abortSignal ? { signal: abortSignal } : {}), role: turnCore.role })
            })
        })
      }
    }
    return tools
  }

  #resolveStaticSystemPrompt = async (agent: AgentConfig): Promise<string> => {
    const raw =
      typeof agent.systemPrompt === 'function' ? await agent.systemPrompt({ env: this.#corge.env }) : agent.systemPrompt
    return raw.trim()
  }

  #resolveStepActiveTools = (agent: AgentConfig, allToolNames: string[], stepNumber: number): string[] => {
    if (allToolNames.length === 0) return []
    const presets = agent.toolPresets
    if (!presets) return allToolNames
    const codeTools =
      agent.codeMode && CORGE_CONFIG.codeMode.enabled
        ? ['corge_search', 'corge_execute'].filter((k) => allToolNames.includes(k))
        : []
    if (stepNumber === 0 && presets.discovery?.length && presets.workflow?.length) {
      return [...new Set([...presets.discovery, ...presets.workflow, ...codeTools])].filter((k) =>
        allToolNames.includes(k)
      )
    }
    if (stepNumber > 0 && presets.workflow?.length) {
      return [...new Set([...presets.workflow, ...codeTools])].filter((k) => allToolNames.includes(k))
    }
    return allToolNames
  }

  #buildStreamMeteringCallbacks = (
    userId: EntryId,
    selectedModel: string,
    systemInstructions: readonly SystemModelMessage[],
    messagesForLlm: readonly ModelMessage[],
    onFinishHook?: RunAgentOptions['onFinish']
  ) => {
    let metered = false
    let streamedOutputChars = 0
    const estimateInputChars = (): number =>
      systemInstructions.reduce((n, s) => n + s.content.length, 0) +
      messagesForLlm.reduce((n, m) => n + extractMessageText(m as { content?: unknown }).length, 0)

    return {
      onChunk: ({ chunk }: { chunk: { type: string; text?: string } }) => {
        if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && typeof chunk.text === 'string') {
          streamedOutputChars += chunk.text.length
        }
      },
      onFinish: async (event: Parameters<NonNullable<RunAgentOptions['onFinish']>>[0]) => {
        metered = true
        const u = event.totalUsage
        await this.#corge.internals.payments.trackAiUsage({
          userId,
          model: selectedModel,
          inputTokens: u?.inputTokens ?? 0,
          outputTokens: u?.outputTokens ?? 0,
          ...(typeof u?.totalTokens === 'number' ? { totalTokens: u.totalTokens } : {}),
          source: 'chat'
        })
        await onFinishHook?.(event)
      },
      onAbort: async (event: {
        steps: readonly { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }[]
      }) => {
        if (metered) return
        metered = true
        let inputTokens = 0
        let outputTokens = 0
        let totalTokens = 0
        for (const step of event.steps) {
          inputTokens += step.usage?.inputTokens ?? 0
          outputTokens += step.usage?.outputTokens ?? 0
          totalTokens += step.usage?.totalTokens ?? (step.usage?.inputTokens ?? 0) + (step.usage?.outputTokens ?? 0)
        }
        if (totalTokens === 0) {
          inputTokens = Math.ceil(estimateInputChars() / 4)
          outputTokens = Math.ceil(streamedOutputChars / 4)
          totalTokens = inputTokens + outputTokens
        }
        if (totalTokens > 0) {
          await this.#corge.internals.payments
            .trackAiUsage({ userId, model: selectedModel, inputTokens, outputTokens, totalTokens, source: 'chat' })
            .catch(() => {})
        }
      }
    }
  }

  stream = async (
    agent: AgentConfig,
    messages: ModelMessage[],
    userId: EntryId = this.#corge.userId,
    opts?: RunAgentOptions
  ): Promise<ReturnType<typeof streamText>> => {
    await this.#corge.internals.payments.enforceAiQuota(userId)
    const [, staticCoreAgentInstructions] = await Promise.all([
      this.#corge.internals.resilience.acquireLimit('ai'),
      this.#resolveStaticSystemPrompt(agent)
    ])

    const role = opts?.corge?.role ?? this.#corge.internals.auth.resolveUserRole(userId, this.#corge.role)
    const verifiedCore = opts?.corge ?? this.#corge.withState({ env: this.#corge.env, userId, role })
    const tools = this.#buildAgentToolsForTurn(
      agent.tools ?? [],
      { corge: verifiedCore, chatId: opts?.chatId, abortSignal: opts?.abortSignal },
      Boolean(agent.codeMode)
    )
    const allToolNames = Object.keys(tools)
    const dynamicBlock = buildDynamicContextBlock({
      currentTimeIso: opts?.dynamicContext?.currentTimeIso ?? new Date().toISOString(),
      recalledMemories: opts?.dynamicContext?.recalledMemories,
      infobaseContextEntries: opts?.dynamicContext?.infobaseContextEntries,
      stagedAttachmentSummaries: opts?.dynamicContext?.stagedAttachmentSummaries,
      userContext: opts?.dynamicContext?.userContext
    })

    const systemInstructions: SystemModelMessage[] = [
      {
        role: 'system',
        content: staticCoreAgentInstructions,
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } }, vertex: { cacheControl: { type: 'ephemeral' } } }
      },
      { role: 'system', content: dynamicBlock }
    ]

    const messagesForLlm: ModelMessage[] = messages.filter((m) => m.role !== 'system')
    const selectedModel = opts?.modelOverride || agent.model || 'default'
    const metering = this.#buildStreamMeteringCallbacks(userId, selectedModel, systemInstructions, messagesForLlm, opts?.onFinish)

    return streamText({
      model: this.#corge.ai.languageModel(selectedModel),
      system: systemInstructions,
      messages: messagesForLlm,
      tools,
      ...(allToolNames.length > 0
        ? {
            activeTools: allToolNames,
            prepareStep: ({ stepNumber, messages: stepMessages }) => ({
              activeTools: this.#resolveStepActiveTools(agent, allToolNames, stepNumber),
              ...(stepNumber > 2 && stepMessages.length > CORGE_CONFIG.limits.chatMessagesLimit
                ? { messages: stepMessages.slice(-CORGE_CONFIG.limits.chatMessagesLimit) }
                : {})
            })
          }
        : {}),
      stopWhen: stepCountIs(agent.maxSteps ?? CORGE_CONFIG.ai.defaultAgentMaxSteps),
      ...(opts?.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      ...metering
    })
  }

  ask = async (
    agentOrId: string | AgentConfig,
    prompt: string | ModelMessage[],
    options?: AskAgentOptions
  ): Promise<{ text: string; messages: ModelMessage[] }> => {
    const agent = typeof agentOrId === 'string' ? agentRegistry.get(agentOrId) : agentOrId
    if (!agent) return this.#corge.errors.httpError(404, `Unknown agent: ${String(agentOrId)}`, 'NOT_FOUND')

    const userId = options?.userId ?? this.#corge.userId ?? CORGE_CONFIG.auth.adminUserId
    const rawMessages: ModelMessage[] =
      typeof prompt === 'string' ? [{ role: 'user', content: [{ type: 'text', text: prompt }] }] : [...prompt]
    const latestPrompt = typeof prompt === 'string' ? prompt : extractLatestUserPrompt(rawMessages)

    const hybrid =
      options?.includeContext !== false
        ? await this.retrieveContext({
            userId,
            prompt: latestPrompt,
            useContext: agent.useContext !== false,
            agent,
            abortSignal: options?.abortSignal
          })
        : { recalledMemories: [], infobaseContextEntries: [], userContext: undefined }

    const turn = await this.stream(agent, rawMessages.slice(-15), userId, {
      abortSignal: options?.abortSignal,
      dynamicContext: {
        recalledMemories: hybrid.recalledMemories,
        infobaseContextEntries: hybrid.infobaseContextEntries,
        userContext: hybrid.userContext
      }
    })
    const [text, res] = await Promise.all([turn.text, turn.response])
    return { text, messages: [...rawMessages, ...(res.messages as unknown as ModelMessage[])] }
  }

  get internals() {
    return {
      registerWorkflowTool: this.#registerWorkflowTool,
      clearWorkflowTools: this.#clearWorkflowTools,
      getMcpTools: this.#getMcpTools,
      registerAgents: this.#registerAgents,
      getRegisteredAgents: this.#getRegisteredAgents,
      getAgentRegistry: this.#getAgentRegistry,
      registerContextCatalog: this.#contextEngine.registerContextCatalog,
      enforceAgentAccess: this.#streamEngine.enforceAgentAccess,
      stageAndScanAttachments: this.#streamEngine.stageAndScanAttachments,
      startChatStreamTurn: this.#streamEngine.startChatStreamTurn,
      saveChat: this.#streamEngine.saveChat,
      streamChatSse: this.#streamEngine.streamChatSse
    }
  }
}
