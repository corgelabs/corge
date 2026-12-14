import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type Plugin } from 'esbuild'
import type { CorgeConfig } from '../config'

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

export const corgeAliasPlugin = (cwd = process.cwd()): Plugin => {
  const builtinSet = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])
  const cwdReq = createRequire(join(cwd, 'package.json'))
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
