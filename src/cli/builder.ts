import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type Plugin } from 'esbuild'
import type { CorgeConfig } from '../config'

const findWin32CmdShim = (cmd: string, env: NodeJS.ProcessEnv): string | undefined => {
  if (/[\\/.]/.test(cmd)) return undefined
  const pathVal = env.PATH ?? env.Path ?? ''
  for (const rawDir of pathVal.split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    if (existsSync(join(dir, `${cmd}.exe`)) || existsSync(join(dir, `${cmd}.com`))) return undefined
    for (const ext of ['.cmd', '.bat']) {
      const candidate = join(dir, `${cmd}${ext}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

export const resolveCliCommand = (
  cmd: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[] } => {
  if (platform === 'win32') {
    if (cmd === 'npm' || cmd === 'npx') {
      const cliScript = join(dirname(execPath), 'node_modules', 'npm', 'bin', `${cmd}-cli.js`)
      if (existsSync(cliScript)) return { command: execPath, args: [cliScript, ...args] }
      if (cmd === 'npm' && env.npm_execpath && /\.[cm]?js$/i.test(env.npm_execpath) && existsSync(env.npm_execpath)) {
        return { command: execPath, args: [env.npm_execpath, ...args] }
      }
    }
    const shim = findWin32CmdShim(cmd, env)
    if (shim) return { command: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', shim, ...args] }
  }
  return { command: cmd, args: [...args] }
}

export const getCorgeRootDir = (): string => {
  const currentFile = fileURLToPath(import.meta.url)
  const currentDir = dirname(currentFile)
  for (const candidate of [resolve(currentDir, '../..'), resolve(currentDir, '..')]) {
    if (existsSync(join(candidate, 'package.json')) && existsSync(join(candidate, 'tsconfig.base.json'))) {
      return candidate
    }
  }
  return resolve(currentDir, '../..')
}

export const resolveCorgeEntrypoint = (cwd = process.cwd()): string => {
  try {
    const req = createRequire(join(cwd, 'package.json'))
    return req.resolve('@corgelabs/corge')
  } catch {
    const root = getCorgeRootDir()
    const distEntry = join(root, 'dist/index.js')
    return existsSync(distEntry) ? distEntry : join(root, 'src/index.ts')
  }
}

export const resolveCorgeSqlEntrypoint = (cwd = process.cwd()): string => {
  try {
    const req = createRequire(join(cwd, 'package.json'))
    return req.resolve('@corgelabs/corge/sql')
  } catch {
    const root = getCorgeRootDir()
    const distSql = join(root, 'dist/sql.js')
    return existsSync(distSql) ? distSql : join(root, 'src/sql.ts')
  }
}

export const resolveCorgeDpopEntrypoint = (cwd = process.cwd()): string => {
  try {
    const req = createRequire(join(cwd, 'package.json'))
    return req.resolve('@corgelabs/corge/dpop')
  } catch {
    const root = getCorgeRootDir()
    const distDpop = join(root, 'dist/dpop.js')
    return existsSync(distDpop) ? distDpop : join(root, 'src/dpop.ts')
  }
}

const resolveWithExtensions = (basePath: string): string | undefined => {
  for (const candidate of [
    basePath,
    `${basePath}.ts`,
    `${basePath}.js`,
    join(basePath, 'index.ts'),
    join(basePath, 'index.js')
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return undefined
}

const TS_SOURCE_EXT_RE = /\.(?:[cm]?ts|tsx)$/i

const extractExportTarget = (entry: unknown, key = '.'): string | undefined => {
  if (typeof entry === 'string') return key === '.' ? entry : undefined
  if (!entry || typeof entry !== 'object') return undefined
  const rec = entry as Record<string, unknown>
  const target = key in rec ? rec[key] : key === '.' ? rec : undefined
  if (typeof target === 'string') return target
  if (target && typeof target === 'object') {
    const cond = target as Record<string, unknown>
    for (const k of ['import', 'default', 'node', 'module', 'require']) {
      if (typeof cond[k] === 'string') return cond[k]
    }
  }
  return undefined
}

const isTsPackageEntry = (pkgJson: Record<string, unknown>): boolean => {
  for (const field of [extractExportTarget(pkgJson.exports, '.'), pkgJson.module, pkgJson.main]) {
    if (typeof field === 'string' && TS_SOURCE_EXT_RE.test(field.trim())) return true
  }
  return false
}

const readPackageJson = (filePath: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export const collectWorkspaceTsPackages = (cwd = process.cwd()): string[] => {
  const rootPkg = readPackageJson(join(cwd, 'package.json'))
  if (!rootPkg) return []
  const deps: Record<string, unknown> = {
    ...((rootPkg.dependencies as Record<string, unknown> | undefined) ?? {}),
    ...((rootPkg.devDependencies as Record<string, unknown> | undefined) ?? {})
  }
  const found: string[] = []
  for (const [name, version] of Object.entries(deps)) {
    if (name === '@corgelabs/corge') continue
    const nmPath = join(cwd, 'node_modules', ...name.split('/'))
    if (!existsSync(nmPath)) continue
    const isWorkspace =
      (typeof version === 'string' && version.startsWith('workspace:')) ||
      (() => {
        try {
          return lstatSync(nmPath).isSymbolicLink()
        } catch {
          return false
        }
      })()
    if (!isWorkspace) continue
    const pkgDir = realpathSync(nmPath)
    const pkgJson = readPackageJson(join(pkgDir, 'package.json'))
    if (pkgJson && isTsPackageEntry(pkgJson)) found.push(name)
  }
  return found.sort()
}

const resolveWorkspaceTsImport = (cwd: string, specifier: string, pkgs: ReadonlySet<string>): string | undefined => {
  for (const pkgName of pkgs) {
    if (specifier !== pkgName && !specifier.startsWith(`${pkgName}/`)) continue
    const subpath = specifier === pkgName ? '.' : `./${specifier.slice(pkgName.length + 1)}`
    const nmPath = join(cwd, 'node_modules', ...pkgName.split('/'))
    if (!existsSync(nmPath)) return undefined
    const pkgDir = realpathSync(nmPath)
    const pkgJson = readPackageJson(join(pkgDir, 'package.json'))
    const target =
      (pkgJson ? extractExportTarget(pkgJson.exports, subpath) : undefined) ??
      (subpath === '.' ? ((pkgJson?.module ?? pkgJson?.main) as string | undefined) : subpath)
    if (typeof target === 'string') {
      const resolved = resolveWithExtensions(join(pkgDir, target))
      if (resolved) return resolved
    }
    return resolveWithExtensions(join(pkgDir, subpath === '.' ? 'index' : subpath))
  }
  return undefined
}

/**
 * Shared esbuild resolver for `corge dev`, `corge build`, `corge test`, and `probeConsumerConfig`.
 * Resolves `@corgelabs/corge` subpaths, `@config|@routes|@services|@utils/*` aliases, workspace TS packages,
 * and transitive bare imports: consumer `cwd` first, then `@corgelabs/corge` `realpathSync` root as `file://`
 * in ESM (safe under strict `pnpm` isolation). Do not duplicate per-command `createRequire` hacks.
 */
export const corgeAliasPlugin = (cwd = process.cwd()): Plugin => {
  const builtinSet = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])
  const cwdReq = createRequire(join(cwd, 'package.json'))
  const workspaceTsPkgs = new Set(collectWorkspaceTsPackages(cwd))
  const corgeEntry = resolveCorgeEntrypoint(cwd)
  const corgeSqlEntry = resolveCorgeSqlEntrypoint(cwd)
  const corgeDpopEntry = resolveCorgeDpopEntrypoint(cwd)
  const corgeRealDir = existsSync(corgeEntry) ? dirname(realpathSync(corgeEntry)) : getCorgeRootDir()
  const corgePkgRoot = existsSync(join(corgeRealDir, 'package.json')) ? corgeRealDir : resolve(corgeRealDir, '..')
  const corgeReq = createRequire(join(corgePkgRoot, 'package.json'))

  return {
    name: 'corge-alias',
    setup(b) {
      b.onResolve({ filter: /^@corgelabs\/corge$/ }, () => ({ path: corgeEntry, external: false }))
      b.onResolve({ filter: /^@corgelabs\/corge\/sql$/ }, () => ({ path: corgeSqlEntry, external: false }))
      b.onResolve({ filter: /^@corgelabs\/corge\/dpop$/ }, () => ({ path: corgeDpopEntry, external: false }))

      b.onResolve({ filter: /^@(config|routes|services|utils)\/(.+)$/ }, (args) => {
        const match = /^@(config|routes|services|utils)\/(.+)$/.exec(args.path)
        if (!match) return undefined
        const target = resolveWithExtensions(join(cwd, 'src', match[1]!, match[2]!))
        return target ? { path: target, external: false } : undefined
      })

      b.onResolve({ filter: /^@app-entry$/ }, () => {
        const target = resolveWithExtensions(join(cwd, 'src/index'))
        return target ? { path: target, external: false } : { path: 'corge-fallback-app', namespace: 'corge-virtual' }
      })

      b.onResolve({ filter: /^[^./]/ }, (args) => {
        if (
          builtinSet.has(args.path) ||
          args.path === '@corgelabs/corge' ||
          args.path === '@corgelabs/corge/sql' ||
          args.path === '@corgelabs/corge/dpop' ||
          args.path === '@app-entry' ||
          args.path.startsWith('virtual:') ||
          /^@(config|routes|services|utils)\//.test(args.path)
        ) {
          return undefined
        }
        const wsTarget = resolveWorkspaceTsImport(cwd, args.path, workspaceTsPkgs)
        if (wsTarget) return { path: wsTarget, external: false }
        try {
          cwdReq.resolve(args.path)
          return undefined
        } catch {
          try {
            const resolved = corgeReq.resolve(args.path)
            return {
              path: b.initialOptions.format === 'esm' ? pathToFileURL(resolved).href : args.path,
              external: true
            }
          } catch {
            return undefined
          }
        }
      })

      b.onLoad({ filter: /.*/, namespace: 'corge-virtual' }, () => ({
        contents: [
          "import { corge } from '@corgelabs/corge'",
          'export const { devApp, app, functions } = corge.createApp({})'
        ].join('\n'),
        loader: 'ts',
        resolveDir: cwd
      }))
    }
  }
}

export const buildConsumerApp = async (cwd = process.cwd(), target?: 'prod' | 'dev'): Promise<void> => {
  const distDir = join(cwd, 'dist')
  rmSync(distDir, { recursive: true, force: true })

  await build({
    absWorkingDir: cwd,
    entryPoints: ['src/index.ts'],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    packages: 'external',
    plugins: [corgeAliasPlugin(cwd)],
    ...(target ? { define: { 'process.env.CORGE_DEPLOY_TARGET': JSON.stringify(target) } } : {}),
    footer: { js: 'module.exports = module.exports.functions ?? functions;' },
    outfile: 'dist/index.cjs',
    sourcemap: true
  })

  const srcContext = join(cwd, 'src/context')
  if (existsSync(srcContext)) {
    cpSync(srcContext, join(distDir, 'context'), { recursive: true })
  }
}

const standaloneServerPlugin = (cwd: string): Plugin => ({
  name: 'corge-standalone-server',
  setup(b) {
    b.onResolve({ filter: /^virtual:corge-node-server$/ }, () => ({
      path: 'virtual:corge-node-server',
      namespace: 'corge-server'
    }))
    b.onLoad({ filter: /^virtual:corge-node-server$/, namespace: 'corge-server' }, () => ({
      contents: [
        "import { serve } from '@hono/node-server'",
        "import * as appMod from '@app-entry'",
        "const useDev = process.env.CORGE_USE_DEV_APP === 'true'",
        'const selected = useDev ? (appMod.devApp ?? appMod.app) : (appMod.app ?? appMod.devApp)',
        'const fetch = (req, env, executionCtx) => {',
        "  if (req.method === 'GET' && new URL(req.url).pathname === '/healthz') {",
        "    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })",
        '  }',
        '  if (!selected?.fetch) {',
        "    return new Response(JSON.stringify({ error: 'App entry missing fetch handler' }), { status: 500, headers: { 'content-type': 'application/json' } })",
        '  }',
        '  return selected.fetch(req, env, executionCtx)',
        '}',
        'const port = Number(process.env.PORT ?? 8080)',
        "const hostname = process.env.HOST || '0.0.0.0'",
        'const server = serve({ fetch, port, hostname })',
        'const shutdown = () => { server.close(() => process.exit(0)) }',
        "process.on('SIGTERM', shutdown)",
        "process.on('SIGINT', shutdown)"
      ].join('\n'),
      loader: 'ts',
      resolveDir: cwd
    }))
  }
})

export const buildStandaloneServer = async (cwd = process.cwd(), target?: 'prod' | 'dev'): Promise<void> => {
  const distDir = join(cwd, 'dist')
  rmSync(distDir, { recursive: true, force: true })
  mkdirSync(distDir, { recursive: true })

  await build({
    absWorkingDir: cwd,
    entryPoints: ['virtual:corge-node-server'],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    packages: 'external',
    plugins: [standaloneServerPlugin(cwd), corgeAliasPlugin(cwd)],
    ...(target ? { define: { 'process.env.CORGE_DEPLOY_TARGET': JSON.stringify(target) } } : {}),
    outfile: 'dist/server.mjs',
    sourcemap: true
  })

  const srcContext = join(cwd, 'src/context')
  if (existsSync(srcContext)) {
    cpSync(srcContext, join(distDir, 'context'), { recursive: true })
  }
}

export const probeConsumerConfig = async (
  cwd = process.cwd(),
  target?: 'prod' | 'dev',
  opts?: { strict?: boolean }
): Promise<CorgeConfig | undefined> => {
  const probeDir = join(cwd, '.corge')
  if (opts?.strict && !resolveWithExtensions(join(cwd, 'src/index'))) {
    throw new Error('Deploy blocked: missing consumer entry src/index.ts')
  }
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const probeEntry = join(probeDir, `config-probe-entry-${suffix}.ts`)
  const probeOut = join(probeDir, `config-probe-${suffix}.mjs`)
  const probeJson = join(probeDir, `config-probe-${suffix}.json`)
  mkdirSync(probeDir, { recursive: true })
  try {
    writeFileSync(
      probeEntry,
      [
        "import { writeFileSync } from 'node:fs'",
        "import '@app-entry'",
        "import { corge } from '@corgelabs/corge'",
        `writeFileSync(${JSON.stringify(probeJson)}, JSON.stringify(corge.config), 'utf8')`,
        'process.exit(0)'
      ].join('\n'),
      'utf8'
    )
    await build({
      absWorkingDir: cwd,
      entryPoints: [probeEntry],
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'esm',
      packages: 'external',
      plugins: [corgeAliasPlugin(cwd)],
      ...(target ? { define: { 'process.env.CORGE_DEPLOY_TARGET': JSON.stringify(target) } } : {}),
      outfile: probeOut
    })
    execFileSync(process.execPath, [probeOut], {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, ...(target ? { CORGE_DEPLOY_TARGET: target } : {}) }
    })
    if (!existsSync(probeJson)) {
      throw new Error('Config probe exited without writing resolved config JSON')
    }
    return JSON.parse(readFileSync(probeJson, 'utf8')) as CorgeConfig
  } catch (err) {
    const msg = `failed to probe consumer defineConfig() (${err instanceof Error ? err.message : String(err)})`
    if (opts?.strict) throw new Error(`Deploy blocked: ${msg}`)
    console.warn(`⚠  corge: ${msg}; falling back to defaults`)
    return undefined
  } finally {
    rmSync(probeEntry, { force: true })
    rmSync(probeOut, { force: true })
    rmSync(probeJson, { force: true })
  }
}
