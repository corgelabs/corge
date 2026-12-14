import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve, type ServerType } from '@hono/node-server'
import { z } from 'zod'
import { corge } from '@corgelabs/corge'
import { createDpopProof, generateDpopKeyPair, type DpopKeyPair } from '@corgelabs/corge/dpop'
import { devApp } from '@app-entry'
import { loadGcpSecrets } from '../../src/cli/env'

export type AttachmentTypesMap = corge.types.AttachmentTypesMap
export type RoutesIntrospectionResponse = corge.types.RoutesIntrospectionResponse

export interface CustomRouteMeta {
  auth?: string | boolean
  mcp?: boolean
  output?: z.ZodType
}

export interface GeneratedFixture {
  type: string
  filename: string
  mime: 'application/pdf' | 'image/jpeg'
  bytes: Uint8Array
  dataUrl: string
  schema?: z.ZodType
  expectedKeys: string[]
}

export interface DiscoveredRouteItem {
  id: string
  mode: 'rest' | 'workflow'
  method: string
  path: string
  workflowName?: string
  description: string
  inputSchema?: {
    type?: string
    properties?: Record<string, Record<string, unknown>>
    required?: string[]
  }
}

export interface E2eState {
  tempDir: string
  localServer: ServerType | null
  fixtures: GeneratedFixture[]
  uploadedRefs: Map<string, string>
  discoveredDomainRoutes: DiscoveredRouteItem[]
  testAuthUserId: string
  testAuthCookie: string
  initialEmailCookie: string
  dpopKeyPair: DpopKeyPair | null
  dpopNonce: string
  asyncTaskId: string
  chatId1: string
  userErased: boolean
}

EventEmitter.defaultMaxListeners = 100

await loadGcpSecrets()

export const CORGE_CONFIG = corge.config
const builtinRouteIds = new Set(Object.keys(corge.internals.context.routeDefaults))
export const CUSTOM_ROUTES: Record<string, CustomRouteMeta> = Object.fromEntries(
  [...corge.internals.code.listRegisteredRouteRuntimes()]
    .filter((rt) => !builtinRouteIds.has(rt.key))
    .map((rt) => [rt.key, { auth: rt.cfg.auth, mcp: rt.cfg.mcp, output: rt.cfg.output }])
)

const EXPLICIT_BASE_URL = process.env.BASE_URL
export const PORT = 8791
export const BASE_URL = (EXPLICIT_BASE_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, '')
export const SPAWN_LOCAL = !EXPLICIT_BASE_URL
export const TARGET_IS_DEV = SPAWN_LOCAL || BASE_URL.includes('-dev')

export const ENV = corge.env
export const API_KEY = ENV.SDK_API_KEY
export const WEB_API_KEY = ENV.WEB_API_KEY

const agents = corge.internals.registry.getRegisteredAgents()
export const AGENT_IDS = Object.keys(agents)
export const DEFAULT_AGENT_ID = AGENT_IDS[0] ?? ''
export const DEFAULT_AGENT_NAME = (DEFAULT_AGENT_ID ? agents[DEFAULT_AGENT_ID]?.name : undefined) ?? DEFAULT_AGENT_ID

export const ACTIVE_ATTACHMENT_TYPES: AttachmentTypesMap = (() => {
  const fromAgents: AttachmentTypesMap = {}
  for (const ag of Object.values(agents)) {
    if (ag.attachmentTypes) Object.assign(fromAgents, ag.attachmentTypes)
  }
  return Object.keys(fromAgents).length ? fromAgents : corge.internals.registry.getAttachmentTypes()
})()

export const state: E2eState = {
  tempDir: '',
  localServer: null,
  fixtures: [],
  uploadedRefs: new Map<string, string>(),
  discoveredDomainRoutes: [],
  testAuthUserId: '',
  testAuthCookie: '',
  initialEmailCookie: '',
  dpopKeyPair: null,
  dpopNonce: '',
  asyncTaskId: '',
  chatId1: '',
  userErased: false
}

const sanitizeAscii = (str: string): string =>
  str
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E]/g, ' ')

const wrapText = (text: string, maxLen = 80): string[] => {
  const words = sanitizeAscii(text).split(/\s+/).filter(Boolean)
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    if (current && current.length + 1 + word.length > maxLen) {
      lines.push(current)
      current = word
    } else {
      current = current ? `${current} ${word}` : word
    }
  }
  if (current) lines.push(current)
  return lines
}

export const sampleValueFromJsonSchema = (key: string, prop: Record<string, unknown>): unknown => {
  const desc = String(prop.description ?? '')
  if (prop.type === 'boolean') return true
  if (prop.type === 'number' || prop.type === 'integer') return 1
  if (prop.type === 'array') {
    const items = (prop.items ?? {}) as { properties?: Record<string, Record<string, unknown>>; type?: string }
    if (items.properties) {
      const item: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(items.properties)) item[k] = sampleValueFromJsonSchema(k, v)
      return [item]
    }
    return [`SAMPLE_${key.toUpperCase()}`]
  }
  if (prop.type === 'object') {
    const subProps = (prop.properties ?? {}) as Record<string, Record<string, unknown>>
    const obj: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(subProps)) obj[k] = sampleValueFromJsonSchema(k, v)
    return obj
  }
  const egMatch = /e\.g\.\s*"([^"]+)"/.exec(desc)
  if (egMatch?.[1]) return egMatch[1]
  const orMatch = /^([A-Za-z0-9_-]+)\s+or\s+([A-Za-z0-9_-]+)$/.exec(desc.trim())
  if (orMatch?.[1]) return orMatch[1]
  return `SAMPLE_${key.toUpperCase()}`
}

const formatSchemaLines = (
  properties: Record<string, Record<string, unknown>>,
  sampleObj: Record<string, unknown>
): string[] => {
  const lines: string[] = []
  for (const [key, prop] of Object.entries(properties)) {
    const val = sampleObj[key]
    if (Array.isArray(val)) {
      lines.push(`${key}:`)
      for (const item of val) {
        if (typeof item === 'object' && item !== null) {
          const pairs = Object.entries(item as Record<string, unknown>)
            .map(([k, v]) => `${k}: ${String(v)}`)
            .join(', ')
          lines.push(`  - ${pairs}`)
        } else {
          lines.push(`  - ${String(item)}`)
        }
      }
    } else if (typeof val === 'object' && val !== null) {
      const entries = Object.entries(val as Record<string, unknown>)
      const summary = entries.map(([k, v]) => `${k}: ${String(v)} (granted / authorized)`).join(', ')
      lines.push(`${key}: ${summary}`)
      if (typeof prop.description === 'string') lines.push(...wrapText(`  (${prop.description})`, 78))
    } else {
      lines.push(`${key}: ${String(val)}`)
    }
  }
  return lines
}

const escapePdfLiteral = (s: string): string =>
  sanitizeAscii(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')

const buildSimplePdf = (lines: { text: string; bold?: boolean; size?: number }[]): Uint8Array => {
  let y = 790
  const ops: string[] = ['BT']
  for (const line of lines) {
    const size = line.size ?? 11
    if (y < 40) break
    ops.push(`1 0 0 1 45 ${y} Tm /F${line.bold ? 2 : 1} ${size} Tf (${escapePdfLiteral(line.text)}) Tj`)
    y -= size + 6
  }
  ops.push('ET')
  const streamContent = ops.join('\n')

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'ascii')} >>\nstream\n${streamContent}\nendstream\nendobj\n`
  ]

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'))
    pdf += obj
  }
  const xrefStart = Buffer.byteLength(pdf, 'ascii')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return new Uint8Array(Buffer.from(pdf, 'ascii'))
}

export const buildSimpleJpeg = (quantVal = 16): Uint8Array => {
  const soi = [0xff, 0xd8]
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]
  const dqt = [0xff, 0xdb, 0x00, 0x43, 0x00, ...Array(64).fill(quantVal)]
  const sof0 = [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x40, 0x00, 0x40, 0x01, 0x01, 0x11, 0x00]
  const dhtDc = [0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, ...Array(15).fill(0), 0x00]
  const dhtAc = [0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, ...Array(15).fill(0), 0x00]
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]
  const scanData = Array(16).fill(0x00)
  const eoi = [0xff, 0xd9]
  return new Uint8Array([...soi, ...app0, ...dqt, ...sof0, ...dhtDc, ...dhtAc, ...sos, ...scanData, ...eoi])
}

const generatePdfForAttachmentType = async (
  type: string,
  cfg: { description: string; schema: z.ZodType },
  outDir: string
): Promise<GeneratedFixture> => {
  const jsonSchema = z.toJSONSchema(cfg.schema, { io: 'output' }) as {
    properties?: Record<string, Record<string, unknown>>
  }
  const properties = jsonSchema.properties ?? {}
  const sampleObj: Record<string, unknown> = {}
  for (const [k, prop] of Object.entries(properties)) sampleObj[k] = sampleValueFromJsonSchema(k, prop)
  cfg.schema.parse(sampleObj)

  const pdfLines: { text: string; bold?: boolean; size?: number }[] = [
    { text: `OFFICIAL DOCUMENT - ${type.toUpperCase().replaceAll('_', ' ')}`, bold: true, size: 15 },
    { text: `Document Classification Type: ${type}`, bold: true, size: 12 },
    ...wrapText(`Document Description: ${cfg.description}`, 80).map((t) => ({ text: t, bold: false, size: 10 })),
    { text: 'EXTRACTED DOCUMENT FIELDS:', bold: true, size: 12 },
    ...formatSchemaLines(properties, sampleObj).flatMap((fieldLine) =>
      wrapText(fieldLine, 82).map((t) => ({ text: t, bold: false, size: 11 }))
    )
  ]

  const bytes = buildSimplePdf(pdfLines)
  const filename = `${type}.pdf`
  writeFileSync(join(outDir, filename), bytes)
  return {
    type,
    filename,
    mime: 'application/pdf',
    bytes,
    dataUrl: `data:application/pdf;base64,${Buffer.from(bytes).toString('base64')}`,
    schema: cfg.schema,
    expectedKeys: Object.keys(properties).sort()
  }
}

const generateOtherJpeg = async (outDir: string): Promise<GeneratedFixture> => {
  const bytes = buildSimpleJpeg(16)
  const filename = 'other.jpeg'
  writeFileSync(join(outDir, filename), bytes)
  return {
    type: 'other',
    filename,
    mime: 'image/jpeg',
    bytes,
    dataUrl: `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`,
    expectedKeys: []
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export const adminHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  authorization: `Bearer ${API_KEY}`,
  ...extra
})

export const userHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  cookie: state.testAuthCookie,
  origin: BASE_URL,
  ...extra
})

export const extractCookieHeader = (res: Response): string => {
  const cookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? '']
  return cookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ')
}

export const ensureDpopKeyPair = async (): Promise<DpopKeyPair> => {
  if (!state.dpopKeyPair) state.dpopKeyPair = await generateDpopKeyPair('ES256')
  return state.dpopKeyPair
}

export const req = async (path: string, init: RequestInit = {}, label?: string): Promise<Response> => {
  const method = (init.method ?? 'GET').toUpperCase()
  const fullUrl = `${BASE_URL}${path}`
  const baseHeaders = new Headers(init.headers)
  const isAdminBearer = baseHeaders.get('authorization')?.startsWith(`Bearer ${API_KEY}`)
  const hasExplicitDpop = baseHeaders.has('dpop')
  const shouldAttachDpop = !isAdminBearer && !hasExplicitDpop && (baseHeaders.has('cookie') || path.startsWith('/api/auth/sign-') || path === '/api/auth/session' || path === '/api/auth/refresh' || path === '/api/auth/account-recovery/complete')
  const sendOnce = async (): Promise<Response> => {
    const h = new Headers(baseHeaders)
    if (shouldAttachDpop) {
      const kp = await ensureDpopKeyPair()
      const proof = await createDpopProof({ keyPair: kp, method, url: fullUrl, ...(state.dpopNonce ? { nonce: state.dpopNonce } : {}) })
      h.set('dpop', proof)
    }
    const r = await fetch(fullUrl, { ...init, headers: h, signal: init.signal ?? AbortSignal.timeout(240_000) })
    const freshNonce = r.headers.get('dpop-nonce')?.trim()
    if (freshNonce) state.dpopNonce = freshNonce
    return r
  }
  const t0 = performance.now()
  let res = await sendOnce()
  if (shouldAttachDpop && (res.status === 400 || res.status === 401) && res.headers.get('dpop-nonce')) {
    const www = res.headers.get('www-authenticate') ?? ''
    if (www.includes('use_dpop_nonce') || res.status === 400) res = await sendOnce()
  }
  const rttMs = performance.now() - t0
  const authHeader = res.headers.get('x-auth-time-ms')
  const authSuffix = authHeader !== null ? ` | auth: ${Number(authHeader).toFixed(3)}ms` : ''
  const tag = label ? `${method} ${path} (${label})` : `${method} ${path}`
  console.log(`[http] ${tag.padEnd(54)} -> ${res.status} | ${rttMs.toFixed(1).padStart(7)}ms${authSuffix}`)
  return res
}

export const apiJson = async <T = unknown>(
  path: string,
  init: RequestInit = {},
  useAdmin = false,
  label?: string
): Promise<{ status: number; data: T; headers: Headers }> => {
  const baseHeaders = useAdmin ? adminHeaders() : userHeaders()
  const res = await req(
    path,
    { ...init, headers: { ...baseHeaders, ...(init.headers as Record<string, string> | undefined) } },
    label
  )
  const text = await res.text()
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T, headers: res.headers }
}

export const postJson = <T = unknown>(
  path: string,
  body: unknown,
  opts: { admin?: boolean; headers?: Record<string, string>; label?: string } = {}
): Promise<{ status: number; data: T; headers: Headers }> =>
  apiJson<T>(
    path,
    { method: 'POST', headers: { 'content-type': 'application/json', ...opts.headers }, body: JSON.stringify(body) },
    Boolean(opts.admin),
    opts.label
  )

export const postRaw = (
  path: string,
  body: unknown,
  opts: { headers?: Record<string, string>; label?: string; signal?: AbortSignal } = {}
): Promise<Response> =>
  req(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...opts.headers },
      body: JSON.stringify(body),
      ...(opts.signal ? { signal: opts.signal } : {})
    },
    opts.label
  )

export const mcpCall = async <T = unknown>(method: string, params: Record<string, unknown> = {}, id = 1): Promise<T> => {
  const label = params.name ? `mcp:${method}:${String(params.name)}` : `mcp:${method}`
  const res = await postRaw(
    '/api/mcp',
    { jsonrpc: '2.0', id, method, params },
    { headers: userHeaders({ accept: 'application/json, text/event-stream' }), label }
  )
  assert.equal(res.status, 200)
  const raw = await res.text()
  const jsonText = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? raw.split('\n').map((l) => l.trim()).find((l) => l.startsWith('data: '))?.slice(6)
    : raw
  if (!jsonText) throw new Error(`No SSE data line in MCP response: ${raw}`)
  const parsed = JSON.parse(jsonText) as { result?: T; error?: unknown }
  if (parsed.error) throw new Error(`MCP error: ${JSON.stringify(parsed.error)}`)
  return parsed.result as T
}

export const synthesizeDomainInput = (route: DiscoveredRouteItem): Record<string, unknown> => {
  const props = route.inputSchema?.properties ?? {}
  const payload: Record<string, unknown> = {}
  const uploadedValues = [...state.uploadedRefs.values()]
  const sampleRefs = [uploadedValues[0]!, uploadedValues[1] ?? uploadedValues[0]!]
  for (const [k, prop] of Object.entries(props)) {
    if (k === 'refs') payload[k] = sampleRefs
    else if (k === 'ref') payload[k] = sampleRefs[0]
    else payload[k] = sampleValueFromJsonSchema(k, prop)
  }
  return payload
}

const eraseUserSilently = (userId: string) =>
  fetch(`${BASE_URL}/api/erase-user`, {
    method: 'POST',
    headers: adminHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ userId, backupBeforeErase: false })
  }).catch(() => {})

export const setupE2e = async (): Promise<void> => {
  if (!API_KEY || !WEB_API_KEY) throw new Error('SDK_API_KEY and WEB_API_KEY are required from GCP Secret Manager')

  state.tempDir = mkdtempSync(join(tmpdir(), 'ai-sdk-e2e-'))
  const pdfEntries = await Promise.all(
    Object.entries(ACTIVE_ATTACHMENT_TYPES).map(([type, cfg]) => generatePdfForAttachmentType(type, cfg, state.tempDir))
  )
  state.fixtures.push(...pdfEntries, await generateOtherJpeg(state.tempDir))

  if (SPAWN_LOCAL) {
    state.localServer = serve({ fetch: devApp.fetch, port: PORT })
    let ready = false
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`${BASE_URL}/api/routes`, { headers: adminHeaders() })).ok) {
          ready = true
          break
        }
      } catch {}
      await sleep(250)
    }
    if (!ready) throw new Error('Local server failed to become ready in time')
  }

  const existingUsers = await corge.auth.listUsers(true).catch(() => [])
  for (const u of existingUsers) {
    if (u.email?.endsWith('@test.local')) await eraseUserSilently(u.id)
  }
}

export const teardownE2e = async (): Promise<void> => {
  if (!state.userErased && state.testAuthUserId) await eraseUserSilently(state.testAuthUserId)
  if (state.localServer) state.localServer.close()
  if (state.tempDir) rmSync(state.tempDir, { recursive: true, force: true })
}
