import { execSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CorgeConfig } from '../config'
import { buildConsumerApp, getCorgeRootDir, probeConsumerConfig } from './builder'
import { provisionCorgeGcpInfra } from './gcp-provision'

const FIREBASE_TOOLS_VERSION = 'firebase-tools@14'
const BASE_RULES_MARKER = '// @corge:base-rules'

interface FirestoreIndexesFile {
  indexes?: unknown[]
  fieldOverrides?: unknown[]
}

const mergeFirestoreIndexes = (base: FirestoreIndexesFile, custom: FirestoreIndexesFile): FirestoreIndexesFile => {
  const dedupe = (items: unknown[]): unknown[] => {
    const seen = new Set<string>()
    const out: unknown[] = []
    for (const item of items) {
      const key = JSON.stringify(item)
      if (!seen.has(key)) {
        seen.add(key)
        out.push(item)
      }
    }
    return out
  }
  return {
    indexes: dedupe([...(base.indexes ?? []), ...(custom.indexes ?? [])]),
    fieldOverrides: dedupe([...(base.fieldOverrides ?? []), ...(custom.fieldOverrides ?? [])])
  }
}

const extractBalancedBlocks = (
  src: string,
  headerPattern: RegExp,
  descendIntoHeaders?: ReadonlySet<string>
): Array<{ header: string; block: string }> => {
  const results: Array<{ header: string; block: string }> = []
  const flags = headerPattern.flags.includes('g') ? headerPattern.flags : `${headerPattern.flags}g`
  const re = new RegExp(headerPattern.source, flags)
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    const start = m.index
    const header = m[1]!.trim()
    const braceStart = m.index + m[0].length - 1
    if (src[braceStart] !== '{') continue
    if (descendIntoHeaders?.has(header)) {
      re.lastIndex = braceStart + 1
      continue
    }
    let depth = 0
    let end = braceStart
    for (let i = braceStart; i < src.length; i++) {
      if (src[i] === '{') depth += 1
      else if (src[i] === '}') {
        depth -= 1
        if (depth === 0) {
          end = i + 1
          break
        }
      }
    }
    results.push({ header, block: src.slice(start, end).trim() })
    re.lastIndex = end
  }
  return results
}

export const mergeFirestoreRules = (baseRules: string, customRules: string): string => {
  const helpers = extractBalancedBlocks(baseRules, /^[ \t]*function\s+(_corge[A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/gm)
  const matches = extractBalancedBlocks(
    baseRules,
    /^[ \t]*match\s+(\/\S+)\s*\{/gm,
    new Set(['/databases/{database}/documents'])
  ).filter((b) => b.header !== '/{document=**}')

  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const missingHelpers = helpers.filter((h) => !new RegExp(`\\bfunction\\s+${h.header}\\b`).test(customRules))
  const missingMatches = matches.filter((m) => !new RegExp(`match\\s+${escapeRegex(m.header)}\\s*\\{`).test(customRules))
  if (missingHelpers.length === 0 && missingMatches.length === 0) return customRules

  const snippet = [
    '    // --- @corgelabs/corge base rules (auto-merged) ---',
    ...missingHelpers.map((h) => h.block.split('\n').map((l) => `    ${l.trimStart()}`).join('\n')),
    ...missingMatches.map((m) => m.block.split('\n').map((l) => `    ${l.trimStart()}`).join('\n')),
    '    // --- end @corgelabs/corge base rules ---'
  ].join('\n\n')

  if (customRules.includes(BASE_RULES_MARKER)) {
    return customRules.replace(BASE_RULES_MARKER, snippet)
  }
  const anchor = /match\s+\/databases\/\{database\}\/documents\s*\{/
  if (anchor.test(customRules)) {
    return customRules.replace(anchor, (matched) => `${matched}\n\n${snippet}\n`)
  }
  return customRules
}

export const mergeStorageRules = (baseRules: string, customRules: string): string => {
  if (!customRules.includes(BASE_RULES_MARKER)) return customRules
  const matches = extractBalancedBlocks(
    baseRules,
    /^[ \t]*match\s+(\/\S+)\s*\{/gm,
    new Set(['/b/{bucket}/o'])
  )
  const snippet = matches.map((m) => m.block.split('\n').map((l) => `    ${l.trimStart()}`).join('\n')).join('\n\n')
  return customRules.replace(BASE_RULES_MARKER, snippet)
}

export const expandRuntimeDependencies = (
  corgeDeps: Record<string, string>,
  consumerDeps: Record<string, string>,
  resolvedConfig?: CorgeConfig
): Record<string, string> => {
  const expanded: Record<string, string> = { ...corgeDeps, ...consumerDeps }
  delete expanded['@corgelabs/corge']
  delete expanded.esbuild

  if (resolvedConfig) {
    const dbAliases = Object.values(resolvedConfig.cloud?.db ?? {})
    const usesCloudDb = dbAliases.some((c) => c && c.enabled !== false)
    if (!usesCloudDb && !consumerDeps.pg && !consumerDeps['drizzle-orm']) {
      delete expanded.pg
      delete expanded['drizzle-orm']
    }
    if (resolvedConfig.codeMode?.enabled === false && !consumerDeps['quickjs-emscripten-core']) {
      delete expanded['quickjs-emscripten-core']
      delete expanded['@jitl/quickjs-wasmfile-release-asyncify']
    }
  }
  return expanded
}

const createFileRestorer = (paths: string[]): (() => void) => {
  const snapshots = paths.map((path) => ({
    path,
    existed: existsSync(path),
    content: existsSync(path) ? readFileSync(path, 'utf8') : null
  }))
  return () => {
    for (const snap of snapshots) {
      try {
        if (snap.existed && snap.content !== null) writeFileSync(snap.path, snap.content, 'utf8')
        else if (!snap.existed && existsSync(snap.path)) unlinkSync(snap.path)
      } catch {}
    }
  }
}

const prepareFirebaseWorkspace = (
  cwd: string,
  corgeRoot: string,
  project: string,
  target: 'prod' | 'dev',
  resolvedConfig?: CorgeConfig
): void => {
  const firebaseJsonPath = join(cwd, 'firebase.json')
  const pkgJsonPath = join(cwd, 'package.json')
  const firestoreRulesPath = join(cwd, 'firestore.rules')
  const firestoreIndexesPath = join(cwd, 'firestore.indexes.json')
  const storageRulesPath = join(cwd, 'storage.rules')

  const baseFirestoreRules = readFileSync(join(corgeRoot, 'infra/firestore.base.rules'), 'utf8')
  const baseStorageRules = readFileSync(join(corgeRoot, 'infra/storage.base.rules'), 'utf8')
  const baseIndexes = JSON.parse(readFileSync(join(corgeRoot, 'infra/firestore.base.indexes.json'), 'utf8')) as FirestoreIndexesFile

  writeFileSync(
    firestoreRulesPath,
    existsSync(firestoreRulesPath) ? mergeFirestoreRules(baseFirestoreRules, readFileSync(firestoreRulesPath, 'utf8')) : baseFirestoreRules,
    'utf8'
  )
  writeFileSync(
    storageRulesPath,
    existsSync(storageRulesPath) ? mergeStorageRules(baseStorageRules, readFileSync(storageRulesPath, 'utf8')) : baseStorageRules,
    'utf8'
  )

  const customIndexes = existsSync(firestoreIndexesPath)
    ? (JSON.parse(readFileSync(firestoreIndexesPath, 'utf8')) as FirestoreIndexesFile)
    : {}
  writeFileSync(firestoreIndexesPath, JSON.stringify(mergeFirestoreIndexes(baseIndexes, customIndexes), null, 2) + '\n', 'utf8')

  const cfg = JSON.parse(readFileSync(firebaseJsonPath, 'utf8')) as Record<string, unknown>
  const prodDb = { database: project, rules: 'firestore.rules', indexes: 'firestore.indexes.json' }
  const devDb = { database: `${project}-dev`, rules: 'firestore.rules', indexes: 'firestore.indexes.json' }
  const prodBucket = { bucket: `${project}.firebasestorage.app`, rules: 'storage.rules' }
  const devBucket = { bucket: `${project}-dev`, rules: 'storage.rules' }

  if (Array.isArray(cfg.functions) && cfg.functions.length > 0 && typeof cfg.functions[0] === 'object' && cfg.functions[0] !== null) {
    ;(cfg.functions[0] as Record<string, unknown>).codebase = target
  } else if (cfg.functions && typeof cfg.functions === 'object' && !Array.isArray(cfg.functions)) {
    ;(cfg.functions as Record<string, unknown>).codebase = target
  } else {
    cfg.functions = [{ source: '.', configDir: 'dist', codebase: target, runtime: 'nodejs24' }]
  }
  cfg.firestore = target === 'prod' ? [prodDb] : [devDb]
  cfg.storage = target === 'prod' ? [prodBucket] : [devBucket]
  writeFileSync(firebaseJsonPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8')

  const corgePkg = JSON.parse(readFileSync(join(corgeRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  const consumerPkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { dependencies?: Record<string, string>; [k: string]: unknown }
  consumerPkg.dependencies = expandRuntimeDependencies(corgePkg.dependencies ?? {}, consumerPkg.dependencies ?? {}, resolvedConfig)
  writeFileSync(pkgJsonPath, JSON.stringify(consumerPkg, null, 2) + '\n', 'utf8')
}

export const deployConsumerApp = async (target: 'prod' | 'dev' | undefined, cwd = process.cwd()): Promise<void> => {
  try {
    process.loadEnvFile(join(cwd, '.env'))
  } catch {}

  if (target !== 'prod' && target !== 'dev') {
    console.error('Usage: corge deploy <prod|dev>')
    process.exit(1)
  }

  const requiredBranch = target === 'prod' ? 'main' : 'dev'
  const currentBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd, encoding: 'utf8' }).trim()
  if (currentBranch !== requiredBranch) {
    console.error(`Deploy blocked: "deploy ${target}" can only run on branch "${requiredBranch}" (current branch: "${currentBranch}").`)
    process.exit(1)
  }

  const project = process.env.GCP_PROJECT
  if (!project) {
    console.error('Missing GCP_PROJECT in .env')
    process.exit(1)
  }

  await buildConsumerApp(cwd, target)
  const resolvedConfig = await probeConsumerConfig(cwd, target)
  await provisionCorgeGcpInfra(project, target, resolvedConfig)

  const restoreFiles = createFileRestorer([
    join(cwd, 'firebase.json'),
    join(cwd, 'package.json'),
    join(cwd, 'firestore.rules'),
    join(cwd, 'firestore.indexes.json'),
    join(cwd, 'storage.rules')
  ])
  const onSignal = (code: number) => () => {
    restoreFiles()
    process.exit(code)
  }
  const onSigInt = onSignal(130)
  const onSigTerm = onSignal(143)
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  try {
    prepareFirebaseWorkspace(cwd, getCorgeRootDir(), project, target, resolvedConfig)
    const onlyTargets =
      target === 'prod' ? `functions:prod,firestore:${project},storage` : `functions:dev,firestore:${project}-dev,storage`
    const deployRes = spawnSync(
      'npx',
      ['-y', FIREBASE_TOOLS_VERSION, 'deploy', '-P', project, '--only', onlyTargets],
      { cwd, stdio: 'inherit' }
    )
    process.exitCode = deployRes.status ?? 1
  } finally {
    process.off('SIGINT', onSigInt)
    process.off('SIGTERM', onSigTerm)
    restoreFiles()
  }
}
