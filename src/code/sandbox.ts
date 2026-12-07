import type {
  QuickJSAsyncContext,
  QuickJSAsyncRuntime,
  QuickJSAsyncWASMModule,
  QuickJSDeferredPromise,
  QuickJSHandle
} from 'quickjs-emscripten-core'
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
  maxRpcCalls: number
  maxResultBytes: number
  maxLogs: number
  signal?: AbortSignal
}

interface SandboxRunState {
  timedOut: boolean
  aborted: boolean
  disposed: boolean
  callsUsed: number
  logs: string[]
  pendingDeferreds: Set<QuickJSDeferredPromise>
  handlesToDispose: QuickJSHandle[]
}

let sharedModulePromise: Promise<QuickJSAsyncWASMModule> | undefined

const getQuickJsModule = (): Promise<QuickJSAsyncWASMModule> => {
  sharedModulePromise ??= Promise.all([
    import('quickjs-emscripten-core'),
    import('@jitl/quickjs-wasmfile-release-asyncify')
  ])
    .then(([core, wasm]) => {
      const variant = (wasm.default as { default?: typeof wasm.default } | undefined)?.default ?? wasm.default
      return core.newQuickJSAsyncWASMModuleFromVariant(variant)
    })
    .catch((err) => {
      sharedModulePromise = undefined
      throw err
    })
  return sharedModulePromise
}

const GUEST_BOOTSTRAP_JS = `
(() => {
  const __rpc = globalThis.__corgeRpc
  const __log = globalThis.__corgeLog
  delete globalThis.__corgeRpc
  delete globalThis.__corgeLog
  const makeProxy = (prefix) => new Proxy(function () {}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop === 'then' || prop === 'catch' || prop === 'finally' || prop === 'toJSON') return undefined
      if (prop === 'constructor' || prop === '__proto__' || prop === 'prototype') return undefined
      const next = prefix ? prefix + '.' + prop : prop
      return makeProxy(next)
    },
    apply(_target, _thisArg, args) {
      if (!prefix) throw new Error('corge is not directly callable')
      return __rpc(prefix, JSON.stringify(args ?? [])).then((resJson) => {
        if (resJson === undefined || resJson === '') return undefined
        const envelope = JSON.parse(resJson)
        if (envelope && envelope.__corgeErr) {
          const err = new Error(envelope.message || 'Corge RPC error')
          err.code = envelope.code
          err.status = envelope.status
          err.body = envelope.body
          throw err
        }
        return envelope.value
      })
    }
  })
  const corgeProxy = Object.freeze(makeProxy(''))
  Object.defineProperty(globalThis, 'corge', { value: corgeProxy, writable: false, configurable: false })
  Object.defineProperty(globalThis, '__corgeModule', {
    value: Object.freeze({ corge: corgeProxy, useCorge: () => corgeProxy }),
    writable: false,
    configurable: false
  })
  const formatArg = (v) => {
    if (typeof v === 'string') return v
    try { return JSON.stringify(v) } catch { return String(v) }
  }
  const emitLog = (level, args) => {
    __log(level, args.map(formatArg).join(' '))
  }
  Object.defineProperty(globalThis, 'console', {
    value: Object.freeze({
      log: (...args) => emitLog('log', args),
      info: (...args) => emitLog('info', args),
      warn: (...args) => emitLog('warn', args),
      error: (...args) => emitLog('error', args)
    }),
    writable: false,
    configurable: false
  })
})()
`

const formatHostErrorForGuest = (err: unknown): Record<string, unknown> => {
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; code?: unknown; status?: unknown; body?: unknown }
    return {
      __corgeErr: true,
      message: typeof e.message === 'string' ? e.message : String(err),
      ...(typeof e.code === 'string' ? { code: e.code } : {}),
      ...(typeof e.status === 'number' ? { status: e.status } : {}),
      ...(e.body && typeof e.body === 'object' ? { body: e.body } : {})
    }
  }
  return { __corgeErr: true, message: String(err) }
}

const initSandboxRuntime = (
  mod: QuickJSAsyncWASMModule,
  opts: RunSandboxOptions
): { runtime: QuickJSAsyncRuntime; vm: QuickJSAsyncContext; state: SandboxRunState } => {
  const runtime = mod.newRuntime()
  runtime.setMemoryLimit(opts.memoryLimitBytes)
  runtime.setMaxStackSize(512 * 1024)
  const deadlineMs = Date.now() + opts.timeoutMs
  const state: SandboxRunState = {
    timedOut: false,
    aborted: false,
    disposed: false,
    callsUsed: 0,
    logs: [],
    pendingDeferreds: new Set<QuickJSDeferredPromise>(),
    handlesToDispose: []
  }
  runtime.setInterruptHandler(() => {
    if (opts.signal?.aborted) {
      state.aborted = true
      return true
    }
    if (Date.now() > deadlineMs) {
      state.timedOut = true
      return true
    }
    return false
  })
  return { runtime, vm: runtime.newContext(), state }
}

const createRpcBridge = (
  runtime: QuickJSAsyncRuntime,
  vm: QuickJSAsyncContext,
  opts: RunSandboxOptions,
  state: SandboxRunState
): QuickJSHandle =>
  vm.newFunction('__corgeRpc', (pathHandle, argsJsonHandle) => {
    const rpcPath = vm.getString(pathHandle)
    const argsJson = argsJsonHandle ? vm.getString(argsJsonHandle) : '[]'
    const deferred = vm.newPromise()
    state.pendingDeferreds.add(deferred)

    const finishWithEnvelope = (envelope: Record<string, unknown>) => {
      if (state.disposed || !state.pendingDeferreds.has(deferred)) return
      state.pendingDeferreds.delete(deferred)
      let strHandle: QuickJSHandle | undefined
      try {
        let payload = JSON.stringify(envelope) ?? '{}'
        if (Buffer.byteLength(payload, 'utf8') > opts.maxResultBytes * 2) {
          payload = JSON.stringify({
            __corgeErr: true,
            code: 'CODE_RPC_PAYLOAD_TOO_LARGE',
            status: 413,
            message: `RPC response payload exceeds sandbox limit (${opts.maxResultBytes * 2} bytes)`
          })
        }
        strHandle = vm.newString(payload)
        deferred.resolve(strHandle)
        strHandle.dispose()
        strHandle = undefined
        runtime.executePendingJobs()
      } catch {
        try { strHandle?.dispose() } catch {}
        try { deferred.dispose() } catch {}
      }
    }

    if (state.callsUsed >= opts.maxRpcCalls) {
      finishWithEnvelope({
        __corgeErr: true,
        code: 'CODE_RPC_LIMIT_EXCEEDED',
        status: 429,
        message: `Exceeded maximum RPC calls (${opts.maxRpcCalls}) in a single Code Mode execution`
      })
      return deferred.handle
    }
    state.callsUsed += 1

    let parsedArgs: unknown[] = []
    try {
      const parsed = JSON.parse(argsJson)
      parsedArgs = Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      parsedArgs = []
    }

    void Promise.resolve()
      .then(() => opts.onRpc(rpcPath, parsedArgs))
      .then(
        (value) => finishWithEnvelope({ value: value === undefined ? null : value }),
        (err) => finishWithEnvelope(formatHostErrorForGuest(err))
      )
    return deferred.handle
  })

const bindSandboxHostBridges = (
  runtime: QuickJSAsyncRuntime,
  vm: QuickJSAsyncContext,
  opts: RunSandboxOptions,
  state: SandboxRunState
): void => {
  const rpcFn = createRpcBridge(runtime, vm, opts, state)
  vm.setProp(vm.global, '__corgeRpc', rpcFn)
  state.handlesToDispose.push(rpcFn)

  const logFn = vm.newFunction('__corgeLog', (levelHandle, msgHandle) => {
    if (state.logs.length >= opts.maxLogs) return
    const level = vm.getString(levelHandle)
    const msg = vm.getString(msgHandle).slice(0, 1_000)
    state.logs.push(level === 'log' ? msg : `[${level}] ${msg}`)
  })
  vm.setProp(vm.global, '__corgeLog', logFn)
  state.handlesToDispose.push(logFn)

  const ctxJsonHandle = vm.newString(JSON.stringify(opts.context))
  vm.setProp(vm.global, '__corgeCtxJson', ctxJsonHandle)
  state.handlesToDispose.push(ctxJsonHandle)

  const bootRes = vm.evalCode(
    `${GUEST_BOOTSTRAP_JS}\nObject.defineProperty(globalThis, 'ctx', { value: Object.freeze(JSON.parse(globalThis.__corgeCtxJson)), writable: false, configurable: false }); delete globalThis.__corgeCtxJson;`,
    'corge-bootstrap.js'
  )
  if (bootRes.error) {
    const bootErr = vm.dump(bootRes.error)
    bootRes.error.dispose()
    throw new Error(`Sandbox bootstrap failed: ${JSON.stringify(bootErr)}`)
  }
  bootRes.value.dispose()
}

const raceSandboxSettlement = async (
  runtime: QuickJSAsyncRuntime,
  vm: QuickJSAsyncContext,
  promiseHandle: QuickJSHandle,
  opts: RunSandboxOptions,
  state: SandboxRunState
): Promise<string> => {
  const resolvedPromise = vm.resolvePromise(promiseHandle)
  resolvedPromise.catch(() => {})
  runtime.executePendingJobs()

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutTimer = setTimeout(() => {
      state.timedOut = true
      reject(Object.assign(new Error(`Code Mode execution timed out after ${opts.timeoutMs}ms`), { code: 'CODE_TIMEOUT', status: 408 }))
    }, opts.timeoutMs)
    timeoutTimer.unref?.()
  })
  const abortPromise = opts.signal
    ? new Promise<never>((_resolve, reject) => {
        const fail = () => {
          state.aborted = true
          reject(Object.assign(new Error('Code Mode execution aborted'), { code: 'CODE_ABORTED', status: 499 }))
        }
        if (opts.signal!.aborted) return fail()
        onAbort = fail
        opts.signal!.addEventListener('abort', onAbort, { once: true })
      })
    : undefined

  try {
    const racers: Array<Promise<unknown>> = [resolvedPromise, timeoutPromise]
    if (abortPromise) racers.push(abortPromise)
    const settled = (await Promise.race(racers)) as Awaited<typeof resolvedPromise>
    if (settled.error) {
      const rawErr = vm.dump(settled.error)
      settled.error.dispose()
      throw toSandboxError(rawErr, state.timedOut, state.aborted, opts.timeoutMs)
    }
    const rawJson = vm.getString(settled.value)
    settled.value.dispose()
    return rawJson
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort)
  }
}

export const runCodeInWasmSandbox = async (opts: RunSandboxOptions): Promise<CodeExecuteResult> => {
  const startedAt = performance.now()
  const preparedBody = prepareSandboxSource(opts.code)
  const mod = await getQuickJsModule()
  const { runtime, vm, state } = initSandboxRuntime(mod, opts)

  try {
    bindSandboxHostBridges(runtime, vm, opts, state)
    const wrapped = `(async () => {\n${preparedBody}\n})().then(async (out) => (typeof out === 'function' ? await out(ctx) : out)).then((v) => JSON.stringify({ value: v === undefined ? null : v }))`
    const evalRes = vm.evalCode(wrapped, 'corge-code-mode.js')
    if (evalRes.error) {
      const rawErr = vm.dump(evalRes.error)
      evalRes.error.dispose()
      throw toSandboxError(rawErr, state.timedOut, state.aborted, opts.timeoutMs)
    }
    state.handlesToDispose.push(evalRes.value)

    const rawJson = await raceSandboxSettlement(runtime, vm, evalRes.value, opts, state)
    const durationMs = Math.round(performance.now() - startedAt)
    if (Buffer.byteLength(rawJson, 'utf8') > opts.maxResultBytes) {
      return {
        result: `${rawJson.slice(0, Math.min(rawJson.length, 4_000))}... [truncated > ${opts.maxResultBytes} bytes]`,
        logs: state.logs,
        callsUsed: state.callsUsed,
        durationMs,
        truncated: true
      }
    }
    const parsed = rawJson ? (JSON.parse(rawJson) as { value?: unknown }) : { value: null }
    return { result: parsed.value ?? null, logs: state.logs, callsUsed: state.callsUsed, durationMs }
  } finally {
    state.disposed = true
    for (const deferred of state.pendingDeferreds) {
      try { deferred.dispose() } catch {}
    }
    state.pendingDeferreds.clear()
    for (const h of state.handlesToDispose) {
      try { h.dispose() } catch {}
    }
    try { vm.dispose() } catch {}
    try { runtime.dispose() } catch {}
  }
}

const toSandboxError = (rawErr: unknown, timedOut: boolean, aborted: boolean, timeoutMs: number): Error => {
  if (timedOut) {
    return Object.assign(new Error(`Code Mode execution timed out after ${timeoutMs}ms`), { code: 'CODE_TIMEOUT', status: 408 })
  }
  if (aborted) return Object.assign(new Error('Code Mode execution aborted'), { code: 'CODE_ABORTED', status: 499 })
  if (rawErr && typeof rawErr === 'object') {
    const obj = rawErr as { message?: unknown; code?: unknown; status?: unknown; body?: unknown }
    const msg = typeof obj.message === 'string' ? obj.message : JSON.stringify(rawErr)
    const isOom = /out of memory/i.test(msg)
    const isInterrupt = /interrupted/i.test(msg)
    const err = new Error(isInterrupt ? `Code Mode execution timed out after ${timeoutMs}ms` : msg)
    Object.assign(err, {
      code: typeof obj.code === 'string' ? obj.code : isOom ? 'CODE_MEMORY_LIMIT' : isInterrupt ? 'CODE_TIMEOUT' : 'CODE_EXECUTION_ERROR',
      status: typeof obj.status === 'number' ? obj.status : isOom ? 413 : isInterrupt ? 408 : 400,
      ...(obj.body && typeof obj.body === 'object' ? { body: obj.body } : {})
    })
    return err
  }
  return Object.assign(new Error(String(rawErr)), { code: 'CODE_EXECUTION_ERROR', status: 400 })
}
