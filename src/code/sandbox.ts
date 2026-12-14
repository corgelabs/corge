import { randomBytes, randomUUID } from 'node:crypto'
import { prepareSandboxSource } from './scanner'
import type { CodeExecuteResult, CodeSandboxContext } from './schema'

export { prepareSandboxSource }

export type SandboxRpcDispatcher = (path: string, args: unknown[]) => Promise<unknown>

export interface RunSandboxOptions {
  code: string
  context: CodeSandboxContext
  onRpc: SandboxRpcDispatcher
  memoryLimitBytes: number
  timeoutMs: number
  cpuTimeoutMs?: number
  maxRpcCalls: number
  maxInFlightRpcCalls?: number
  maxResultBytes: number
  maxLogs: number
  maxWorkers?: number
  signal?: AbortSignal
}

interface TrustedHostError {
  message: string
  code?: string
  status?: number
  body?: Record<string, unknown>
}

type RunModule = typeof import('run')

const SANDBOX_STACK_LIMIT_BYTES = 512 * 1024
const DEFAULT_MAX_WORKERS = 8

let runModulePromise: Promise<RunModule> | undefined
let activeMaxWorkers: number | undefined

const loadRunModule = (): Promise<RunModule> => {
  runModulePromise ??= import('run').catch((err) => {
    runModulePromise = undefined
    throw err
  })
  return runModulePromise
}

const extractTrustedHostError = (err: unknown): TrustedHostError => {
  if (!err || typeof err !== 'object') return { message: String(err) }
  const e = err as { message?: unknown; code?: unknown; status?: unknown; body?: unknown }
  let safeBody: Record<string, unknown> | undefined
  if (e.body && typeof e.body === 'object' && !Array.isArray(e.body)) {
    try {
      safeBody = JSON.parse(JSON.stringify(e.body)) as Record<string, unknown>
    } catch {}
  }
  return {
    message: typeof e.message === 'string' ? e.message : String(err),
    ...(typeof e.code === 'string' ? { code: e.code } : {}),
    ...(typeof e.status === 'number' ? { status: e.status } : {}),
    ...(safeBody ? { body: safeBody } : {})
  }
}

const makeSandboxError = (
  message: string,
  code: string,
  status: number,
  body?: Record<string, unknown>
): Error => Object.assign(new Error(message), { code, status, ...(body ? { body } : {}) })

const createHostRpcBridge = (
  opts: RunSandboxOptions,
  hostErrors: Map<string, TrustedHostError>,
  state: { callsUsed: number }
) => {
  const maxRpcBytes = opts.maxResultBytes * 2
  const recordErr = (snap: TrustedHostError): string => {
    const errId = randomUUID()
    hostErrors.set(errId, snap)
    const base = {
      __corgeErr: true,
      errId,
      message: snap.message,
      ...(snap.code ? { code: snap.code } : {}),
      ...(snap.status ? { status: snap.status } : {})
    }
    const withBody = snap.body ? JSON.stringify({ ...base, body: snap.body }) : JSON.stringify(base)
    return Buffer.byteLength(withBody, 'utf8') > maxRpcBytes ? JSON.stringify(base) : withBody
  }

  return async (rawPath: unknown, rawArgsJson: unknown): Promise<string> => {
    const rpcPath = typeof rawPath === 'string' ? rawPath : ''
    const argsJson = typeof rawArgsJson === 'string' ? rawArgsJson : '[]'
    if (state.callsUsed >= opts.maxRpcCalls) {
      return recordErr({
        code: 'CODE_RPC_LIMIT_EXCEEDED',
        status: 429,
        message: `Exceeded maximum RPC calls (${opts.maxRpcCalls}) in a single Code Mode execution`
      })
    }
    state.callsUsed += 1
    let parsedArgs: unknown[] = []
    try {
      const parsed = JSON.parse(argsJson)
      parsedArgs = Array.isArray(parsed) ? parsed : [parsed]
    } catch {}
    try {
      const value = await opts.onRpc(rpcPath, parsedArgs)
      let payload: string
      try {
        payload = JSON.stringify({ value: value === undefined ? null : value }) ?? '{}'
      } catch (serErr) {
        return recordErr({
          code: 'CODE_RPC_SERIALIZE_ERROR',
          status: 500,
          message: serErr instanceof Error ? serErr.message : 'Failed to serialize RPC response'
        })
      }
      if (Buffer.byteLength(payload, 'utf8') > maxRpcBytes) {
        return recordErr({
          code: 'CODE_RPC_PAYLOAD_TOO_LARGE',
          status: 413,
          message: `RPC response payload exceeds sandbox limit (${maxRpcBytes} bytes)`
        })
      }
      return payload
    } catch (err) {
      return recordErr(extractTrustedHostError(err))
    }
  }
}

const buildGuestPrelude = (ctxJson: string, maxLogs: number): string => `const __rpc = __corgeBridge.rpc
const __stringify = JSON.stringify, __parse = JSON.parse, __apply = Reflect.apply, __hasOwn = Object.hasOwn
const __Proxy = Proxy, __freeze = Object.freeze, __defineProp = Object.defineProperty
const __arrMap = Array.prototype.map, __arrJoin = Array.prototype.join
const __arrPush = Array.prototype.push, __strSlice = String.prototype.slice
const __String = String, __Error = Error, __hostErrors = new WeakMap()
const __wmGet = WeakMap.prototype.get, __wmSet = WeakMap.prototype.set
const __utf8Bytes = (s) => {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 128) n += 1
    else if (c < 2048) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i += 1 }
    else n += 3
  }
  return n
}
const __decodeRpc = (resJson) => {
  if (resJson === undefined || resJson === '') return undefined
  const env = __parse(resJson)
  if (env && typeof env === 'object' && __hasOwn(env, '__corgeErr') && env.__corgeErr === true) {
    const err = new __Error(__hasOwn(env, 'message') && typeof env.message === 'string' ? env.message : 'Corge RPC error')
    if (__hasOwn(env, 'code') && typeof env.code === 'string') err.code = env.code
    if (__hasOwn(env, 'status') && typeof env.status === 'number') err.status = env.status
    if (__hasOwn(env, 'body') && env.body && typeof env.body === 'object') err.body = env.body
    if (__hasOwn(env, 'errId') && typeof env.errId === 'string') __apply(__wmSet, __hostErrors, [err, env.errId])
    throw err
  }
  return __hasOwn(env, 'value') ? env.value : undefined
}
const __makeProxy = (prefix) => new __Proxy(function () {}, {
  get(_t, prop) {
    if (typeof prop !== 'string') return undefined
    if (prop === 'then' || prop === 'catch' || prop === 'finally' || prop === 'toJSON') return undefined
    if (prop === 'constructor' || prop === '__proto__' || prop === 'prototype') return undefined
    return __makeProxy(prefix ? prefix + '.' + prop : prop)
  },
  apply(_t, _thisArg, args) {
    if (!prefix) throw new __Error('corge is not directly callable')
    const p = __rpc(prefix, __stringify(args ?? []))
    let chained
    const get = () => (chained ??= p.then(__decodeRpc))
    return __freeze({
      then: (onF, onR) => get().then(onF, onR),
      catch: (onR) => get().catch(onR),
      finally: (onFin) => get().finally(onFin)
    })
  }
})
const __corgeProxy = __freeze(__makeProxy(''))
__defineProp(globalThis, 'corge', { value: __corgeProxy, writable: false, configurable: false })
__defineProp(globalThis, '__corgeModule', { value: __freeze({ corge: __corgeProxy, useCorge: () => __corgeProxy }), writable: false, configurable: false })
__defineProp(globalThis, 'ctx', { value: __freeze(__parse(${ctxJson})), writable: false, configurable: false })
const __logs = []
const __fmt = (v) => { if (typeof v === 'string') return v; try { return __stringify(v) } catch { return __String(v) } }
const __emit = (lvl, args) => {
  if (__logs.length >= ${maxLogs}) return
  const m = __apply(__strSlice, __apply(__arrJoin, __apply(__arrMap, args, [__fmt]), [' ']), [0, 1000])
  __apply(__arrPush, __logs, [lvl === 'log' ? m : '[' + lvl + '] ' + m])
}
const __console = __freeze({
  log: (...a) => __emit('log', a), info: (...a) => __emit('info', a),
  warn: (...a) => __emit('warn', a), error: (...a) => __emit('error', a)
})`

const buildGuestProgram = (preparedBody: string, opts: RunSandboxOptions, envelopeKey: string): string => {
  const ctxJson = JSON.stringify(JSON.stringify(opts.context))
  const keyLit = JSON.stringify(envelopeKey)
  const maxLogs = Math.max(0, Math.floor(opts.maxLogs))
  const maxResultBytes = Math.max(1, Math.floor(opts.maxResultBytes))
  return `${buildGuestPrelude(ctxJson, maxLogs)}
{
  const console = __console
  const __corgeUser = async () => {
${preparedBody}
  }
  try {
    const __rawOut = await __corgeUser()
    const __val = typeof __rawOut === 'function' ? await __rawOut(globalThis.ctx) : __rawOut
    const __raw = __stringify({ value: __val === undefined ? null : __val })
    if (__utf8Bytes(__raw) > ${maxResultBytes}) {
      return { [${keyLit}]: 'truncated', preview: __apply(__strSlice, __raw, [0, 4000]), logs: __logs }
    }
    return { [${keyLit}]: 'ok', raw: __raw, logs: __logs }
  } catch (__err) {
    const __eid = __err && (typeof __err === 'object' || typeof __err === 'function') ? __apply(__wmGet, __hostErrors, [__err]) : undefined
    if (__eid) return { [${keyLit}]: 'err', errId: __eid, logs: __logs }
    let __msg = 'Code Mode execution error'
    try {
      if (__err && typeof __err === 'object' && typeof __err.message === 'string') __msg = __err.message
      else if (typeof __err === 'string') __msg = __err
      else __msg = __String(__err)
    } catch {}
    return { [${keyLit}]: 'err', message: __msg, logs: __logs }
  }
}`
}

const mapRunError = (err: unknown, timeoutMs: number, cpuTimeoutMs: number): Error => {
  const obj = err && typeof err === 'object' ? (err as { code?: unknown; message?: unknown }) : undefined
  const code = typeof obj?.code === 'string' ? obj.code : ''
  const msg = typeof obj?.message === 'string' ? obj.message : String(err)
  if (code === 'RUN_ABORTED') return makeSandboxError('Code Mode execution aborted', 'CODE_ABORTED', 499)
  if (code === 'RUN_CPU_TIMEOUT') {
    return makeSandboxError(`Code Mode CPU time limit exceeded after ${cpuTimeoutMs}ms`, 'CODE_TIMEOUT', 408)
  }
  if (code === 'RUN_TIMEOUT') {
    return makeSandboxError(`Code Mode execution timed out after ${timeoutMs}ms`, 'CODE_TIMEOUT', 408)
  }
  if (code === 'RUN_CONCURRENCY_LIMIT') {
    return makeSandboxError('Code Mode worker concurrency limit exceeded', 'CONCURRENCY_LIMIT_EXCEEDED', 429)
  }
  if (code === 'RUN_SOURCE_TOO_LARGE') return makeSandboxError(msg, 'CODE_TOO_LARGE', 400)
  if (code === 'RUN_DETACHED_BRIDGE_REQUEST') {
    return makeSandboxError(
      'Code Mode script returned while an RPC call was still in flight; await all corge.* calls before returning',
      'CODE_EXECUTION_ERROR',
      400
    )
  }
  if (code === 'RUN_BRIDGE_LIMIT') {
    if (/byte|size|payload|output|argument/i.test(msg)) return makeSandboxError(msg, 'CODE_RPC_PAYLOAD_TOO_LARGE', 413)
    return makeSandboxError(msg, 'CODE_RPC_LIMIT_EXCEEDED', 429)
  }
  if (/out of memory/i.test(msg)) return makeSandboxError(msg, 'CODE_MEMORY_LIMIT', 413)
  return makeSandboxError(msg || 'Code Mode execution error', 'CODE_EXECUTION_ERROR', 400)
}

const unpackGuestEnvelope = (
  value: unknown,
  envelopeKey: string,
  hostErrors: Map<string, TrustedHostError>,
  opts: RunSandboxOptions,
  callsUsed: number,
  durationMs: number
): CodeExecuteResult => {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, envelopeKey)) {
    throw makeSandboxError('Code Mode returned an invalid execution envelope', 'CODE_EXECUTION_ERROR', 400)
  }
  const env = value as Record<string, unknown>
  const kind = env[envelopeKey]
  const logs = Array.isArray(env.logs) ? env.logs.filter((x): x is string => typeof x === 'string').slice(0, opts.maxLogs) : []
  if (kind === 'err') {
    const errId = typeof env.errId === 'string' ? env.errId : ''
    const trusted = errId ? hostErrors.get(errId) : undefined
    if (trusted) {
      const status = typeof trusted.status === 'number' && trusted.status >= 400 && trusted.status < 600 ? trusted.status : 400
      throw makeSandboxError(trusted.message, trusted.code ?? 'CODE_EXECUTION_ERROR', status, trusted.body)
    }
    const msg = typeof env.message === 'string' && env.message ? env.message : 'Code Mode execution error'
    throw makeSandboxError(msg, /out of memory/i.test(msg) ? 'CODE_MEMORY_LIMIT' : 'CODE_EXECUTION_ERROR', /out of memory/i.test(msg) ? 413 : 400)
  }
  if (kind === 'truncated') {
    const preview = typeof env.preview === 'string' ? env.preview.slice(0, 4_000) : ''
    return {
      result: `${preview}... [truncated > ${opts.maxResultBytes} bytes]`,
      logs,
      callsUsed,
      durationMs,
      truncated: true
    }
  }
  const raw = typeof env.raw === 'string' ? env.raw : ''
  if (Buffer.byteLength(raw, 'utf8') > opts.maxResultBytes) {
    return {
      result: `${raw.slice(0, Math.min(raw.length, 4_000))}... [truncated > ${opts.maxResultBytes} bytes]`,
      logs,
      callsUsed,
      durationMs,
      truncated: true
    }
  }
  const parsed = raw ? (JSON.parse(raw) as { value?: unknown }) : { value: null }
  return { result: parsed.value ?? null, logs, callsUsed, durationMs }
}

export const runCodeInWasmSandbox = async (opts: RunSandboxOptions): Promise<CodeExecuteResult> => {
  const startedAt = performance.now()
  const preparedBody = prepareSandboxSource(opts.code)
  const runMod = await loadRunModule()
  const targetWorkers = Math.max(1, Math.floor(opts.maxWorkers ?? DEFAULT_MAX_WORKERS))
  if (activeMaxWorkers !== targetWorkers) {
    runMod.setMaxWorkers(targetWorkers)
    activeMaxWorkers = targetWorkers
  }
  const cpuTimeoutMs = Math.max(1, Math.min(Math.floor(opts.cpuTimeoutMs ?? opts.timeoutMs), Math.floor(opts.timeoutMs)))
  const maxInFlight = Math.max(1, Math.min(Math.floor(opts.maxInFlightRpcCalls ?? 10), Math.max(1, opts.maxRpcCalls)))
  const envelopeKey = `__corgeRes_${randomBytes(16).toString('hex')}`
  const wrappedSource = buildGuestProgram(preparedBody, opts, envelopeKey)
  const hostErrors = new Map<string, TrustedHostError>()
  const state = { callsUsed: 0 }
  const rpc = createHostRpcBridge(opts, hostErrors, state)
  const maxLogBytes = Math.min(Math.max(0, opts.maxLogs), 200) * 1_200
  const maxSourceBytes = Buffer.byteLength(wrappedSource, 'utf8') + 1_024

  try {
    const res = await runMod.run({
      source: wrappedSource,
      sourceType: 'function-body',
      hostFunctions: { __corgeBridge: { rpc } },
      ...(opts.signal ? { abortSignal: opts.signal } : {}),
      limits: {
        timeoutMs: Math.max(1, Math.floor(opts.timeoutMs)),
        cpuTimeoutMs,
        memoryLimitBytes: Math.max(1, Math.floor(opts.memoryLimitBytes)),
        maxStackSizeBytes: SANDBOX_STACK_LIMIT_BYTES,
        maxSourceBytes,
        maxResultBytes: opts.maxResultBytes + maxLogBytes + 16_384,
        maxConsoleOutputBytes: 4_096,
        maxHostFunctionArgumentsBytes: Math.max(opts.maxResultBytes, 256 * 1024),
        maxHostFunctionOutputBytes: opts.maxResultBytes * 2 + 4_096,
        maxBridgeRequests: Math.max(1, opts.maxRpcCalls) + 2,
        maxInFlightBridgeRequests: maxInFlight
      }
    })
    if (res.status !== 'completed') {
      throw makeSandboxError('Code Mode execution interrupted unexpectedly', 'CODE_EXECUTION_ERROR', 400)
    }
    return unpackGuestEnvelope(res.value, envelopeKey, hostErrors, opts, state.callsUsed, Math.round(performance.now() - startedAt))
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown }
    if (typeof e?.code === 'string' && typeof e?.status === 'number' && !e.code.startsWith('RUN_')) throw err
    throw mapRunError(err, opts.timeoutMs, cpuTimeoutMs)
  }
}
