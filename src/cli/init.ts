import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { corgeAliasPlugin, getCorgeRootDir } from './builder'
import { loadGcpSecrets } from './env'

export const runTypeCheck = (cwd = process.cwd()): void => {
  const res = spawnSync('npx', ['tsc', '--noEmit'], { cwd, stdio: 'inherit' })
  process.exitCode = res.status ?? 1
}

export const runTestSuite = async (baseUrl?: string, cwd = process.cwd()): Promise<void> => {
  await loadGcpSecrets(undefined, cwd)
  const corgeRoot = getCorgeRootDir()
  const outDir = join(cwd, '.corge')
  mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, 'test.js')

  const localTest = join(cwd, 'tests/e2e.test.ts')
  const resolvedEntry = existsSync(localTest) ? localTest : join(corgeRoot, 'tests/e2e.test.ts')

  try {
    await build({
      absWorkingDir: cwd,
      entryPoints: [resolvedEntry],
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'esm',
      packages: 'external',
      plugins: [corgeAliasPlugin(cwd)],
      outfile: outFile,
      sourcemap: true
    })

    const res = spawnSync(process.execPath, ['--test', outFile], {
      cwd,
      env: { ...process.env, ...(baseUrl ? { BASE_URL: baseUrl } : {}) },
      stdio: 'inherit'
    })
    process.exitCode = res.status ?? 1
  } finally {
    rmSync(outFile, { force: true })
    rmSync(`${outFile}.map`, { force: true })
  }
}

export const linkCorge = (targetPath?: string, cwd = process.cwd()): void => {
  const resolvedTarget = targetPath ? resolve(cwd, targetPath) : getCorgeRootDir()
  const targetPkgPath = join(resolvedTarget, 'package.json')
  if (!existsSync(resolvedTarget) || !existsSync(targetPkgPath)) {
    throw new Error(`Invalid @corgelabs/corge link target (missing package.json): ${resolvedTarget}`)
  }
  const targetPkg = JSON.parse(readFileSync(targetPkgPath, 'utf8')) as { name?: string }
  if (targetPkg.name !== '@corgelabs/corge') {
    throw new Error(`Invalid @corgelabs/corge link target (expected package name "@corgelabs/corge", got "${targetPkg.name ?? ''}")`)
  }
  const realTarget = realpathSync(resolvedTarget)
  const realCwd = realpathSync(resolve(cwd))
  if (realTarget === realCwd) {
    throw new Error(`Refusing to symlink @corgelabs/corge onto itself (${realTarget})`)
  }
  const linkDest = join(realCwd, 'node_modules/@corgelabs/corge')
  if (realTarget === linkDest) {
    throw new Error(`Refusing to replace @corgelabs/corge with a self-symlink (${linkDest}); pass a local checkout path`)
  }
  mkdirSync(dirname(linkDest), { recursive: true })
  rmSync(linkDest, { recursive: true, force: true })
  symlinkSync(realTarget, linkDest, 'dir')
  console.log(`Linked ${linkDest} -> ${realTarget}`)
}

export const unlinkCorge = (cwd = process.cwd()): void => {
  const linkDest = join(cwd, 'node_modules/@corgelabs/corge')
  rmSync(linkDest, { recursive: true, force: true })
  const pkgPath = join(cwd, 'package.json')
  let hasPinned = false
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      hasPinned = Boolean(pkg.dependencies?.['@corgelabs/corge'] || pkg.devDependencies?.['@corgelabs/corge'])
    } catch {}
  }
  const args = hasPinned ? ['install'] : ['install', '@corgelabs/corge@latest']
  const res = spawnSync('npm', args, { cwd, stdio: 'inherit' })
  process.exitCode = res.status ?? 1
}

export const initConsumerProject = (cwd = process.cwd()): void => {
  mkdirSync(join(cwd, 'src/config'), { recursive: true })
  mkdirSync(join(cwd, 'src/routes'), { recursive: true })
  mkdirSync(join(cwd, 'src/services'), { recursive: true })
  mkdirSync(join(cwd, 'src/context'), { recursive: true })

  const writeIfMissing = (relPath: string, content: string) => {
    const full = join(cwd, relPath)
    if (!existsSync(full)) {
      writeFileSync(full, content, 'utf8')
      console.log(`Created ${relPath}`)
    }
  }

  writeIfMissing(
    'tsconfig.json',
    JSON.stringify(
      {
        extends: '@corgelabs/corge/tsconfig.base.json',
        compilerOptions: {
          paths: {
            '@routes/*': ['./src/routes/*'],
            '@services/*': ['./src/services/*'],
            '@utils/*': ['./src/utils/*'],
            '@config/*': ['./src/config/*']
          }
        },
        include: ['src/**/*.ts']
      },
      null,
      2
    ) + '\n'
  )

  writeIfMissing(
    'firebase.json',
    JSON.stringify(
      {
        functions: [{ source: '.', codebase: 'dev', runtime: 'nodejs24' }],
        firestore: [{ database: '(default)', rules: 'firestore.rules', indexes: 'firestore.indexes.json' }],
        storage: [{ bucket: 'default', rules: 'storage.rules' }]
      },
      null,
      2
    ) + '\n'
  )

  writeIfMissing(
    'src/index.ts',
    [
      "import { corge } from '@corgelabs/corge'",
      '',
      'export const { app, devApp, functions } = corge.createApp({})',
      ''
    ].join('\n')
  )

  writeIfMissing(
    '.gitignore',
    ['node_modules/', 'dist/', '.corge/', '.env', '*.local', 'firebase-debug.log', '.DS_Store', ''].join('\n')
  )

  const pkgPath = join(cwd, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
      if (!pkg.main) {
        pkg.main = 'dist/index.cjs'
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        console.log('Updated package.json with "main": "dist/index.cjs"')
      }
    } catch {}
  }
}
