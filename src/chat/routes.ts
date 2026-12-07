import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import type { Context } from 'hono'
import type { z } from 'zod'
import { codeExecuteInput, codeSearchInput } from '../code'
import { CORGE_CONFIG, type AppEnv, type DbRole, type McpMode } from '../config'
import type { EntryId } from '../db'
import type { Corge } from '../index'
import { isScopeMatch } from '../utils'
import { listOpenaiModelsService, openaiCompletionsService } from './openai'
import {
  listChatMessagesQuery,
  openaiCompletionsBody,
  saveChatBody,
  streamChatBody,
  type WorkflowToolSpec
} from './schema'
import { sanitizeToolInputSchema } from './utils'

export const isScopeAllowed = isScopeMatch

export interface McpRouteOptions {
  corge: Corge
  callerScopes?: readonly string[]
  signal?: AbortSignal
  role?: DbRole
  mode?: McpMode
}

const wrapMcpToolError = (corge: Corge, err: unknown) => {
  const structured = corge.errors.extractHttpErrorBody(err)
  if (structured) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(structured) }], isError: true }
  }
  const httpErr = corge.errors.toHttpError(err)
  const body =
    corge.errors.extractHttpErrorBody(httpErr) ??
    corge.errors.buildErrorBody(err instanceof Error ? err.message : String(err), 500, 'INTERNAL_SERVER_ERROR')
  return { content: [{ type: 'text' as const, text: JSON.stringify(body) }], isError: true }
}

const registerWorkflowMcpTools = (
  server: McpServer,
  corge: Corge,
  mcpTools: Map<string, WorkflowToolSpec>,
  userId: EntryId,
  role: DbRole,
  effectiveScopes: readonly string[] | undefined,
  signal?: AbortSignal
): void => {
  for (const [name, toolSpec] of mcpTools) {
    if (toolSpec.mcp !== true) continue
    if (toolSpec.auth === 'admin' && role !== 'admin') continue
    if (!isScopeMatch(toolSpec.scopes, effectiveScopes)) continue
    server.registerTool(
      name,
      {
        description: (toolSpec.description || name).slice(0, 1024),
        inputSchema: sanitizeToolInputSchema(toolSpec.input)
      },
      async (input) => {
        try {
          if (toolSpec.auth === 'admin' && role !== 'admin') {
            corge.errors.httpError(403, `Forbidden: admin role required for ${name}`, 'FORBIDDEN')
          }
          if (!isScopeMatch(toolSpec.scopes, effectiveScopes)) {
            corge.errors.httpError(403, `Forbidden: missing required scope for ${name}`, 'FORBIDDEN')
          }
          const step = corge.internals.workflows.createStepRunner('rest')
          const result = await corge.internals.context.run({ env: corge.env, userId, role, step }, () =>
            toolSpec.execute(input, userId, { ...(signal ? { signal } : {}), role })
          )
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
        } catch (err) {
          return wrapMcpToolError(corge, err)
        }
      }
    )
  }
}

const registerCodeModeMcpTools = (
  server: McpServer,
  corge: Corge,
  userId: EntryId,
  role: DbRole,
  effectiveScopes: readonly string[] | undefined,
  signal?: AbortSignal
): void => {
  server.registerTool(
    'corge_search',
    {
      description:
        'Discover permitted Corge routes and SDK capabilities for the authenticated caller and return compact TypeScript (.d.ts) signatures for corge_execute.',
      inputSchema: sanitizeToolInputSchema(codeSearchInput)
    },
    async (input) => {
      try {
        const result = await corge.internals.context.run({ env: corge.env, userId, role }, () =>
          corge.code.search(input as z.infer<typeof codeSearchInput>, {
            userId,
            role,
            callerScopes: effectiveScopes,
            signal
          })
        )
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
      } catch (err) {
        return wrapMcpToolError(corge, err)
      }
    }
  )

  server.registerTool(
    'corge_execute',
    {
      description:
        'Execute a JavaScript snippet inside a WASM QuickJS sandbox with the caller-scoped `corge` SDK (`corge.routes.*`, `corge.call(...)`, `corge.db.*`, `corge.cloud.tasks.schedule(...)`) and `ctx`. Supports `import { corge } from "@corgelabs/corge"`, top-level `await`, and `return`.',
      inputSchema: sanitizeToolInputSchema(codeExecuteInput)
    },
    async (input) => {
      try {
        const result = await corge.internals.context.run({ env: corge.env, userId, role }, () =>
          corge.code.execute(input as z.infer<typeof codeExecuteInput>, {
            userId,
            role,
            callerScopes: effectiveScopes,
            isDev: Boolean(corge.env.isDev),
            signal
          })
        )
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
      } catch (err) {
        return wrapMcpToolError(corge, err)
      }
    }
  )
}

export const mcpRoute = async (
  request: Request,
  userId: EntryId,
  mcpTools: Map<string, WorkflowToolSpec>,
  opts: McpRouteOptions
): Promise<Response> => {
  const { corge } = opts
  const role = opts.role ?? corge.internals.auth.resolveUserRole(userId)
  const effectiveScopes = opts.callerScopes ?? (role === 'admin' ? ['*'] : undefined)
  const mode: McpMode = opts.mode ?? CORGE_CONFIG.mcp.mode
  const server = new McpServer({ name: CORGE_CONFIG.appName || 'corge', version: '1.0.0' })

  if (mode !== 'code') {
    registerWorkflowMcpTools(server, corge, mcpTools, userId, role, effectiveScopes, opts.signal)
  }

  if ((mode === 'code' || mode === 'hybrid') && CORGE_CONFIG.codeMode.enabled) {
    registerCodeModeMcpTools(server, corge, userId, role, effectiveScopes, opts.signal)
  }

  return createMcpHandler(() => server).fetch(request)
}

export const corgeChatRoutes = {
  'chat.list': {
    handler: async ({ c, userId, corge }: { c: Context<AppEnv>; userId: EntryId; corge: Corge }) =>
      corge.db.list(
        'chat',
        {
          userId,
          ...(c?.req.query('full') === 'true'
            ? {}
            : {
                select: [
                  'id',
                  'userId',
                  'agentId',
                  'title',
                  'model',
                  'messageCount',
                  'attachmentRefs',
                  'summary',
                  'activeGenerationId',
                  'deleted',
                  'createdAt',
                  'updatedAt'
                ]
              })
        },
        { bypassRbac: true }
      )
  },
  'chat.get': {
    handler: async ({ c, corge }: { c: Context<AppEnv>; corge: Corge }) => {
      const chat = await corge.db.read('chat', c.req.param('chatId') ?? '', false)
      return chat ?? corge.errors.httpError(404, 'Chat not found', 'NOT_FOUND')
    }
  },
  'chat.messages': {
    handler: async ({ c, corge }: { c: Context<AppEnv>; corge: Corge }) => {
      const chatId = c.req.param('chatId') ?? ''
      const parsedQuery = listChatMessagesQuery.parse(c.req.query())
      return corge.chat.messages(chatId, { limit: parsedQuery.limit, before: parsedQuery.before })
    }
  },
  'chat.save': {
    input: saveChatBody,
    handler: ({ userId, input, corge }: { userId: EntryId; input: z.infer<typeof saveChatBody>; corge: Corge }) =>
      corge.internals.context.saveChat({ userId, input })
  },
  'chat.delete': {
    handler: async ({ c, corge }: { c: Context<AppEnv>; corge: Corge }) => {
      const chatId = c.req.param('chatId') ?? ''
      await corge.db.delete('chat', chatId)
      return { id: chatId, deleted: true }
    }
  },
  'chat.stream': {
    input: streamChatBody,
    handler: ({
      c,
      userId,
      input,
      corge
    }: {
      c: Context<AppEnv>
      userId: EntryId
      input: z.infer<typeof streamChatBody>
      corge: Corge
    }) => corge.internals.context.streamChatSse({ c, userId, input })
  },
  'chat.cancel': {
    handler: ({ c, corge }: { c: Context<AppEnv>; corge: Corge }) => {
      const chatId = c.req.param('chatId') ?? ''
      return corge.chat.cancel(chatId)
    }
  },
  'openai.models': {
    handler: listOpenaiModelsService
  },
  'openai.completions': {
    input: openaiCompletionsBody,
    handler: openaiCompletionsService
  }
}
