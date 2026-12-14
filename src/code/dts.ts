import { z } from 'zod'
import { CORGE_CONFIG, type DbRole } from '../config'
import { buildUnifiedToolSchema } from '../router'
import { isScopeMatch } from '../utils'
import type { CodeSearchInput, CodeSearchResult, CodeSearchRouteItem, RegisteredRouteRuntime } from './schema'

const jsonSchemaToTs = (schema: Record<string, unknown> | undefined, depth = 0): string => {
  if (!schema || depth > 4) return 'unknown'
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((v) => JSON.stringify(v)).join(' | ')
  }
  if ('const' in schema) return JSON.stringify(schema.const)
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((s) => jsonSchemaToTs(s as Record<string, unknown>, depth + 1)).join(' | ')
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.map((s) => jsonSchemaToTs(s as Record<string, unknown>, depth + 1)).join(' | ')
  }
  const type = schema.type
  if (type === 'string') return 'string'
  if (type === 'number' || type === 'integer') return 'number'
  if (type === 'boolean') return 'boolean'
  if (type === 'null') return 'null'
  if (type === 'array') {
    const itemTs = jsonSchemaToTs(schema.items as Record<string, unknown> | undefined, depth + 1)
    return `Array<${itemTs}>`
  }
  if (type === 'object' || schema.properties) {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
    const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
    const entries = Object.entries(props)
    if (entries.length === 0) return 'Record<string, unknown>'
    const fields = entries.map(
      ([k, v]) =>
        `${/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k)}${required.has(k) ? '' : '?'}: ${jsonSchemaToTs(v, depth + 1)}`
    )
    return `{ ${fields.join('; ')} }`
  }
  return 'unknown'
}

const routeInputToTs = (rt: RegisteredRouteRuntime): string => {
  try {
    const { schema } = buildUnifiedToolSchema(rt.cfg)
    const raw = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>
    return jsonSchemaToTs(raw, 0)
  } catch {
    return 'Record<string, unknown>'
  }
}

export const isRouteCallableInCodeMode = (
  rt: RegisteredRouteRuntime,
  role: DbRole,
  callerScopes: readonly string[] | undefined
): boolean => {
  if (rt.key === 'code.search' || rt.key === 'code.execute') return false
  if (rt.cfg.codeMode === false) return false
  if (rt.key.startsWith('cloud.tasks.') && role !== 'admin' && !CORGE_CONFIG.codeMode.allowUserCloudTasks) return false
  if (rt.cfg.auth === 'strict' && role !== 'admin') return false
  const allowedBySurface = rt.cfg.codeMode === true || rt.cfg.mcp === true || role === 'admin'
  if (!allowedBySurface) return false
  if (rt.cfg.auth === 'admin' && role !== 'admin') return false
  if ((rt.cfg.auth ?? 'user') !== 'public' && role === 'anon') return false
  return isScopeMatch(rt.cfg.scopes, callerScopes)
}

const scoreMatch = (queryTokens: string[], item: CodeSearchRouteItem): number => {
  if (queryTokens.length === 0) return 1
  const haystack = `${item.name} ${item.path} ${item.description} ${(item.scopes ?? []).join(' ')}`.toLowerCase()
  let score = 0
  for (const token of queryTokens) {
    if (item.name.toLowerCase().includes(token)) score += 3
    else if (haystack.includes(token)) score += 1
  }
  return score
}

export const buildCodeSearchResult = (opts: {
  input: CodeSearchInput
  role: DbRole
  scopes: readonly string[]
  routes: Iterable<RegisteredRouteRuntime>
  sdkNamespaces: string[]
}): CodeSearchResult => {
  const query = opts.input.query?.trim().toLowerCase() ?? ''
  const tokens = query.split(/\s+/).filter(Boolean)
  const limit = opts.input.limit ?? 30
  const nsFilter = opts.input.namespace ?? 'all'

  const permitted: CodeSearchRouteItem[] = []
  if (nsFilter === 'all' || nsFilter === 'routes') {
    for (const rt of opts.routes) {
      if (!isRouteCallableInCodeMode(rt, opts.role, opts.scopes)) continue
      const inputTs = routeInputToTs(rt)
      const safeName = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rt.key) ? rt.key : `[${JSON.stringify(rt.key)}]`
      permitted.push({
        name: rt.key,
        method: (rt.cfg.method ?? 'POST').toUpperCase(),
        path: rt.cfg.path ?? `/${rt.key}`,
        description: rt.cfg.description ?? rt.key,
        ...(rt.cfg.scopes ? { scopes: rt.cfg.scopes } : {}),
        signature: `${safeName}(input${inputTs === '{  }' || inputTs === 'Record<string, unknown>' ? '?' : ''}: ${inputTs}): Promise<unknown>`
      })
    }
  }

  const matchedRoutes = permitted
    .map((item) => ({ item, score: scoreMatch(tokens, item) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, limit)
    .map((x) => x.item)

  const includeDts = opts.input.includeDts !== false
  const dts = includeDts ? renderScopedDts(matchedRoutes, opts.sdkNamespaces, opts.role) : ''

  return {
    role: opts.role,
    scopes: opts.scopes,
    routes: matchedRoutes,
    sdkNamespaces: opts.sdkNamespaces,
    dts
  }
}

const renderScopedDts = (
  routes: readonly CodeSearchRouteItem[],
  sdkNamespaces: readonly string[],
  role: DbRole
): string => {
  const routeLines = routes.map(
    (r) => `    /** ${r.description.replace(/\*\//g, '* /').slice(0, 180)} */\n    ${r.signature}`
  )
  const blocks: string[] = [
    'declare const ctx: { userId: string; role: "admin" | "user" | "anon"; scopes: string[]; isDev: boolean; input: unknown; chainDepth: number; taskId?: string; now: string }',
    'declare const corge: {',
    '  call(routeName: string, input?: Record<string, unknown>): Promise<unknown>',
    `  routes: {\n${routeLines.join('\n')}\n  }`
  ]

  if (sdkNamespaces.includes('db')) {
    blocks.push(
      '  db: { read(col: string, id: string): Promise<unknown>; list(col: string, opts?: Record<string, unknown>): Promise<unknown[]>; listPage(col: string, opts?: Record<string, unknown>): Promise<{ items: unknown[]; nextCursor: string | null }>; create(col: string, data: Record<string, unknown>): Promise<unknown>; update(col: string, id: string, patch: Record<string, unknown>): Promise<{ id: string; updated: true }>; delete(col: string, id: string): Promise<{ id: string; deleted: true }> }'
    )
  }
  if (sdkNamespaces.includes('files')) {
    blocks.push(
      '  files: { list(opts?: Record<string, unknown>): Promise<unknown[]>; get(ref: string): Promise<unknown>; getSignedDownloadUrl(ref: string, expiresInMs?: number): Promise<unknown> }'
    )
  }
  if (sdkNamespaces.includes('tasks')) {
    blocks.push(
      '  tasks: { status(taskId: string): Promise<unknown>; signal(taskId: string, name: string, payload?: unknown): Promise<unknown>; cancel(taskId: string): Promise<unknown> }'
    )
  }
  if (sdkNamespaces.includes('cloud.tasks') || sdkNamespaces.includes('cloud.push')) {
    const cloudParts: string[] = []
    if (sdkNamespaces.includes('cloud.tasks')) {
      cloudParts.push(
        'tasks: { schedule(input: { kind: "route" | "handler" | "code" | "http"; route?: string; handler?: string; code?: string; url?: string; params?: Record<string, unknown>; query?: Record<string, unknown>; input?: unknown; executeAt?: string | number; delaySeconds?: number; dedupeTaskId?: string; idempotencyKey?: string }): Promise<{ taskId: string; status: string; executeAt: string; scheduledFor: string; hopsRemaining: number; queue: string; deduplicated?: boolean }>; status(taskId: string): Promise<unknown>; list(opts?: { status?: string; kind?: "route" | "handler" | "code" | "http"; limit?: number }): Promise<unknown[]>; cancel(taskId: string): Promise<{ taskId: string; status: string }> }'
      )
    }
    if (sdkNamespaces.includes('cloud.push')) {
      cloudParts.push(
        'push: { send(input: { token: string; title?: string; body?: string; link?: string; badge?: number; silent?: boolean; data?: Record<string, string> }): Promise<{ delivered: boolean; messageId?: string; permanentTokenError: boolean; status: number }>; sendBatch(inputs: Array<{ token: string; title?: string; body?: string; link?: string; badge?: number; silent?: boolean; data?: Record<string, string> }>): Promise<{ total: number; delivered: number; failed: number; permanentTokenErrors: number; results: Array<{ delivered: boolean; messageId?: string; permanentTokenError: boolean; status: number }> }> }'
      )
    }
    blocks.push(`  cloud: { ${cloudParts.join('; ')} }`)
  }
  if (role === 'admin') {
    if (sdkNamespaces.includes('ai')) {
      blocks.push(
        '  ai: { generate(prompt: string, opts?: Record<string, unknown>): Promise<unknown>; decide(state: unknown, questions: Record<string, unknown>): Promise<unknown>; embed(text: string): Promise<number[] | null> }'
      )
    }
    if (sdkNamespaces.includes('emails')) {
      blocks.push(
        '  emails: { send(input: Record<string, unknown>): Promise<unknown>; sendBatch(inputs: Record<string, unknown>[]): Promise<unknown> }'
      )
    }
    if (sdkNamespaces.includes('payments')) {
      blocks.push(
        '  payments: { getSubscription(userId?: string): Promise<unknown>; getUsage(userId?: string): Promise<unknown>; checkQuota(metric?: string, requiredAmount?: number, userId?: string, throwOnExceeded?: boolean): Promise<unknown> }'
      )
    }
    if (sdkNamespaces.includes('webhooks')) {
      blocks.push(
        '  webhooks: { emit(eventType: string, payload: Record<string, unknown>, opts?: { eventId?: string; wait?: boolean }): Promise<unknown> }'
      )
    }
  }

  blocks.push('}')
  return blocks.join('\n')
}
