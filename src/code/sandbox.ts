import RELEASE_ASYNC from '@jitl/quickjs-wasmfile-release-asyncify'
import {
  newQuickJSAsyncWASMModuleFromVariant,
  type QuickJSAsyncWASMModule,
  type QuickJSDeferredPromise,
  type QuickJSHandle
} from 'quickjs-emscripten-core'
import type { CodeExecuteResult, CodeSandboxContext } from './schema'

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

let sharedModulePromise: Promise<QuickJSAsyncWASMModule> | undefined

const getQuickJsModule = (): Promise<QuickJSAsyncWASMModule> => {
  const variant =
    (RELEASE_ASYNC as unknown as { default?: typeof RELEASE_ASYNC })?.default ?? RELEASE_ASYNC
  sharedModulePromise ??= newQuickJSAsyncWASMModuleFromVariant(variant).catch((err) => {
    sharedModulePromise = undefined
    throw err
  })
  return sharedModulePromise
}

/**
 * Normalizes virtual `@corgelabs/corge` imports and optional `export default` into an async function body.
 * Rejects any other static `import` statements fail-closed.
 */
export const prepareSandboxSource = (rawCode: string): string => {
  const lines = rawCode.split(/\r?\n/)
  const rewritten: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    const namedCorgeImport = /^import\s+\{([^}]+)\}\s+from\s+['"](?:@corgelabs\/corge|corge)['"]\s*;?$/.exec(trimmed)
    if (namedCorgeImport?.[1]) {
      const bindings = namedCorgeImport[1]
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('type '))
        .map((s) => s.replace(/\s+as\s+/g, ': '))
      if (bindings.length > 0) {
        rewritten.push(`const { ${bindings.join(', ')} } = globalThis.__corgeModule;`)
      }
      continue
    }
    const defaultCorgeImport = /^import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"](?:@corgelabs\/corge|corge)['"]\s*;?$/.exec(
      trimmed
    )
    if (defaultCorgeImport?.[1]) {
      rewritten.push(`const ${defaultCorgeImport[1]} = globalThis.corge;`)
      continue
    }
    if (/^import\s+type\s+/.test(trimmed)) {
      continue
    }
    if (/^import\s+/.test(trimmed)) {
      throw new Error(`Unsupported import in Code Mode sandbox: "${trimmed}". Only '@corgelabs/corge' is available.`)
    }
    if (/^export\s+default\s+/.test(trimmed)) {
      rewritten.push(trimmed.replace(/^export\s+default\s+/, 'return '))
      continue
    }
    rewritten.push(line)
  }
  return rewritten.join('\n')
}

const GUEST_BOOTSTRAP_JS = `
(() => {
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
      return globalThis.__corgeRpc(prefix, JSON.stringify(args ?? [])).then((resJson) => {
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
    globalThis.__corgeLog(level, args.map(formatArg).join(' '))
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

export const runCodeInWasmSandbox = async (opts: RunSandboxOptions): Promise<CodeExecuteResult> => {
  const startedAt = performance.now()
  const preparedBody = prepareSandboxSource(opts.code)
  const mod = await getQuickJsModule()

  const runtime = mod.newRuntime()
  runtime.setMemoryLimit(opts.memoryLimitBytes)
  runtime.setMaxStackSize(512 * 1024)

  const deadlineMs = Date.now() + opts.timeoutMs
  let timedOut = false
  let aborted = false
  runtime.setInterruptHandler(() => {
    if (opts.signal?.aborted) {
      aborted = true
      return true
    }
    if (Date.now() > deadlineMs) {
      timedOut = true
      return true
    }
    return false
  })

  const vm = runtime.newContext()
  let disposed = false
  let callsUsed = 0
  const logs: string[] = []
  const pendingDeferreds = new Set<QuickJSDeferredPromise>()
  const handlesToDispose: QuickJSHandle[] = []
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined

  try {
    const rpcFn = vm.newFunction('__corgeRpc', (pathHandle, argsJsonHandle) => {
      const rpcPath = vm.getString(pathHandle)
      const argsJson = argsJsonHandle ? vm.getString(argsJsonHandle) : '[]'
      const deferred = vm.newPromise()
      pendingDeferreds.add(deferred)

      const finishWithEnvelope = (envelope: Record<string, unknown>) => {
        if (disposed || !pendingDeferreds.has(deferred)) return
        pendingDeferreds.delete(deferred)
        const strHandle = vm.newString(JSON.stringify(envelope))
        deferred.resolve(strHandle)
        strHandle.dispose()
        try {
          runtime.executePendingJobs()
        } catch {}
      }

      if (callsUsed >= opts.maxRpcCalls) {
        finishWithEnvelope({
          __corgeErr: true,
          code: 'CODE_RPC_LIMIT_EXCEEDED',
          status: 429,
          message: `Exceeded maximum RPC calls (${opts.maxRpcCalls}) in a single Code Mode execution`
        })
        return deferred.handle
      }
      callsUsed += 1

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
    vm.setProp(vm.global, '__corgeRpc', rpcFn)
    handlesToDispose.push(rpcFn)

    const logFn = vm.newFunction('__corgeLog', (levelHandle, msgHandle) => {
      if (logs.length >= opts.maxLogs) return
      const level = vm.getString(levelHandle)
      const msg = vm.getString(msgHandle).slice(0, 1_000)
      logs.push(level === 'log' ? msg : `[${level}] ${msg}`)
    })
    vm.setProp(vm.global, '__corgeLog', logFn)
    handlesToDispose.push(logFn)

    const ctxJsonHandle = vm.newString(JSON.stringify(opts.context))
    vm.setProp(vm.global, '__corgeCtxJson', ctxJsonHandle)
    handlesToDispose.push(ctxJsonHandle)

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

    const wrapped = `(async () => {\n${preparedBody}\n})().then(async (out) => (typeof out === 'function' ? await out(ctx) : out)).then((v) => JSON.stringify({ value: v === undefined ? null : v }))`
    const evalRes = vm.evalCode(wrapped, 'corge-code-mode.js')
    if (evalRes.error) {
      const rawErr = vm.dump(evalRes.error)
      evalRes.error.dispose()
      throw toSandboxError(rawErr, timedOut, aborted, opts.timeoutMs)
    }

    const promiseHandle = evalRes.value
    handlesToDispose.push(promiseHandle)

    const resolvedPromise = vm.resolvePromise(promiseHandle)
    runtime.executePendingJobs()

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        reject(new Error(`Code Mode execution timed out after ${opts.timeoutMs}ms`))
      }, opts.timeoutMs)
      timeoutTimer.unref?.()
    })

    const abortPromise = opts.signal
      ? new Promise<never>((_resolve, reject) => {
          if (opts.signal!.aborted) {
            aborted = true
            reject(new Error('Code Mode execution aborted'))
            return
          }
          opts.signal!.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(new Error('Code Mode execution aborted'))
            },
            { once: true }
          )
        })
      : undefined

    const racers: Array<Promise<unknown>> = [resolvedPromise, timeoutPromise]
    if (abortPromise) racers.push(abortPromise)

    const settled = (await Promise.race(racers)) as Awaited<typeof resolvedPromise>
    if (settled.error) {
      const rawErr = vm.dump(settled.error)
      settled.error.dispose()
      throw toSandboxError(rawErr, timedOut, aborted, opts.timeoutMs)
    }

    const rawJson = vm.getString(settled.value)
    settled.value.dispose()

    const durationMs = Math.round(performance.now() - startedAt)
    if (Buffer.byteLength(rawJson, 'utf8') > opts.maxResultBytes) {
      return {
        result: `${rawJson.slice(0, Math.min(rawJson.length, 4_000))}... [truncated > ${opts.maxResultBytes} bytes]`,
        logs,
        callsUsed,
        durationMs,
        truncated: true
      }
    }

    const parsed = rawJson ? (JSON.parse(rawJson) as { value?: unknown }) : { value: null }
    return {
      result: parsed.value ?? null,
      logs,
      callsUsed,
      durationMs
    }
  } finally {
    disposed = true
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    for (const deferred of pendingDeferreds) {
      try {
        deferred.dispose()
      } catch {}
    }
    pendingDeferreds.clear()
    for (const h of handlesToDispose) {
      try {
        h.dispose()
      } catch {}
    }
    try {
      vm.dispose()
    } catch {}
    try {
      runtime.dispose()
    } catch {}
  }
}

const toSandboxError = (rawErr: unknown, timedOut: boolean, aborted: boolean, timeoutMs: number): Error => {
  if (timedOut) return Object.assign(new Error(`Code Mode execution timed out after ${timeoutMs}ms`), { code: 'CODE_TIMEOUT', status: 408 })
  if (aborted) return Object.assign(new Error('Code Mode execution aborted'), { code: 'CODE_ABORTED', status: 499 })
  if (rawErr && typeof rawErr === 'object') {
    const obj = rawErr as { message?: unknown; name?: unknown; code?: unknown; status?: unknown; body?: unknown }
    const msg = typeof obj.message === 'string' ? obj.message : JSON.stringify(rawErr)
    const isOom = /out of memory/i.test(msg)
    const isInterrupt = /interrupted/i.test(msg)
    const err = new Error(isInterrupt ? `Code Mode execution timed out after ${timeoutMs}ms` : msg)
    Object.assign(err, {
      ...(typeof obj.code === 'string'
        ? { code: obj.code }
        : isOom
          ? { code: 'CODE_MEMORY_LIMIT' }
          : isInterrupt
            ? { code: 'CODE_TIMEOUT' }
            : { code: 'CODE_EXECUTION_ERROR' }),
      ...(typeof obj.status === 'number'
        ? { status: obj.status }
        : isOom
          ? { status: 413 }
          : isInterrupt
            ? { status: 408 }
            : { status: 400 }),
      ...(obj.body && typeof obj.body === 'object' ? { body: obj.body } : {})
    })
    return err
  }
  return Object.assign(new Error(String(rawErr)), { code: 'CODE_EXECUTION_ERROR', status: 400 })
}
