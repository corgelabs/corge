import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CorgeConfig } from '../config'
import { buildConsumerApp, getCorgeRootDir, probeConsumerConfig } from './builder'
import { provisionCorgeGcpInfra, type FirestoreDatabaseEdition } from './gcp-provision'

const FIREBASE_TOOLS_VERSION = 'firebase-tools@14'
const BASE_RULES_MARKER = '// @corge:base-rules'

interface FirestoreFieldOverride {
  collectionGroup?: string
  fieldPath?: string
  ttl?: boolean
  indexes?: unknown[]
  [k: string]: unknown
}

interface FirestoreIndexesFile {
  indexes?: unknown[]
  fieldOverrides?: FirestoreFieldOverride[]
}

const canonicalJson = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`).join(',')}}`
}

const dedupeCanonical = (items: unknown[]): unknown[] => {
  const seen = new Set<string>()
  const out: unknown[] = []
  for (const item of items) {
    const key = canonicalJson(item)
    if (!seen.has(key)) { seen.add(key); out.push(item) }
  }
  return out
}

export const mergeFirestoreIndexes = (
  base: FirestoreIndexesFile,
  custom: FirestoreIndexesFile,
  edition?: FirestoreDatabaseEdition
): FirestoreIndexesFile => {
  const mergedOverrides = new Map<string, FirestoreFieldOverride>()
  for (const item of [...(base.fieldOverrides ?? []), ...(custom.fieldOverrides ?? [])]) {
    if (!item || typeof item !== 'object') continue
    const key = `${String(item.collectionGroup ?? '')}::${String(item.fieldPath ?? '')}`
    const prev = mergedOverrides.get(key)
    mergedOverrides.set(
      key,
      prev
        ? { ...prev, ...item, indexes: dedupeCanonical([...(prev.indexes ?? []), ...(item.indexes ?? [])]) }
        : { ...item, ...(Array.isArray(item.indexes) ? { indexes: dedupeCanonical(item.indexes) } : {}) }
    )
  }
  const overrides = [...mergedOverrides.values()]
  const fieldOverrides =
    edition === 'ENTERPRISE' ? overrides.filter((item) => item.ttl === true).map((item) => ({ ...item, indexes: [] })) : overrides
  return { indexes: dedupeCanonical([...(base.indexes ?? []), ...(custom.indexes ?? [])]), fieldOverrides }
}

const maskCommentsAndStrings = (src: string): string => {
  const out = [...src]
  for (let i = 0; i < src.length; ) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '/' && n === '/') {
      out[i++] = ' '; out[i++] = ' '
      while (i < src.length && src[i] !== '\n') out[i++] = ' '
    } else if (c === '/' && n === '*') {
      out[i++] = ' '; out[i++] = ' '
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] !== '\n') out[i] = ' '; i++ }
      if (i < src.length) { out[i++] = ' '; out[i++] = ' ' }
    } else if (c === '"' || c === "'") {
      out[i++] = ' '
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') { out[i++] = ' '; if (i < src.length && src[i] !== '\n') out[i] = ' '; i++; continue }
        if (src[i] !== '\n') out[i] = ' '
        i++
      }
      if (i < src.length) out[i++] = ' '
    } else i++
  }
  return out.join('')
}

const normalizeMatchPath = (p: string): string =>
  p.replace(/\{([^}]+)\}/g, (_, inner: string) => (/=\s*\*\*$/.test(inner.trim()) ? '{**}' : '{*}')).replace(/\/+/g, '/').replace(/\/$/, '')

const findMatchingBrace = (masked: string, braceStart: number, limit: number): number => {
  let depth = 0
  for (let i = braceStart; i < limit; i++) {
    if (masked[i] === '{') depth += 1
    else if (masked[i] === '}' && --depth === 0) return i + 1
  }
  return braceStart
}

const extractBalancedBlocks = (
  src: string,
  headerPattern: RegExp,
  descendRe?: RegExp
): Array<{ header: string; block: string }> => {
  const masked = maskCommentsAndStrings(src)
  const results: Array<{ header: string; block: string }> = []
  const re = new RegExp(headerPattern.source, headerPattern.flags.includes('g') ? headerPattern.flags : `${headerPattern.flags}g`)
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) {
    const start = m.index
    const header = m[1]!.trim()
    const braceStart = m.index + m[0].length - 1
    if (masked[braceStart] !== '{') continue
    if (descendRe?.test(header)) { re.lastIndex = braceStart + 1; continue }
    const end = findMatchingBrace(masked, braceStart, masked.length)
    results.push({ header, block: src.slice(start, end).trim() })
    re.lastIndex = end
  }
  return results
}

const findAllRootBodyBounds = (
  masked: string,
  rootRe: RegExp
): Array<{ bodyStart: number; bodyEnd: number; varName?: string }> => {
  const re = new RegExp(rootRe.source, rootRe.flags.includes('g') ? rootRe.flags : `${rootRe.flags}g`)
  const out: Array<{ bodyStart: number; bodyEnd: number; varName?: string }> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) {
    const braceStart = m.index + m[0].length - 1
    const end = findMatchingBrace(masked, braceStart, masked.length)
    if (end > braceStart) out.push({ bodyStart: braceStart + 1, bodyEnd: end - 1, ...(m[1] ? { varName: m[1] } : {}) })
    re.lastIndex = Math.max(end, braceStart + 1)
  }
  return out
}

const isMatchCovered = (normPath: string, existing: ReadonlySet<string>): boolean => {
  if (existing.has(normPath)) return true
  for (const ex of existing) {
    if (!ex.endsWith('/{**}') || ex === '/{**}') continue
    const prefix = ex.slice(0, -5)
    if (normPath === prefix || normPath.startsWith(`${prefix}/`)) return true
  }
  return false
}

const collectNormalizedMatchPaths = (masked: string, start: number, end: number, prefix: string, out: Set<string>): void => {
  const re = /\bmatch\s+(\/(?:[^{}\s]+|\{[^}]+\})+)\s*\{/g
  re.lastIndex = start
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null && m.index < end) {
    const braceStart = m.index + m[0].length - 1
    const blockEnd = findMatchingBrace(masked, braceStart, end)
    const full = `${prefix}${m[1]!.trim()}`
    out.add(normalizeMatchPath(full))
    collectNormalizedMatchPaths(masked, braceStart + 1, blockEnd - 1, full, out)
    re.lastIndex = blockEnd
  }
}

const injectRulesSnippet = (
  customRules: string,
  bounds: ReadonlyArray<{ bodyStart: number; bodyEnd: number }>,
  snippet: string
): string => {
  if (customRules.includes(BASE_RULES_MARKER)) return customRules.replace(BASE_RULES_MARKER, () => snippet)
  const first = bounds[0]
  return first ? `${customRules.slice(0, first.bodyStart)}\n\n${snippet}\n${customRules.slice(first.bodyStart)}` : customRules
}

export const mergeFirestoreRules = (baseRules: string, customRules: string): string => {
  const docRootRe = /match\s+\/databases\/\{([A-Za-z0-9_]+)\}\/documents\s*\{/
  const helpers = extractBalancedBlocks(baseRules, /^[ \t]*function\s+(_corge[A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/gm)
  const matches = extractBalancedBlocks(baseRules, /^[ \t]*match\s+(\/\S+)\s*\{/gm, /^\/databases\/\{[^}]+\}\/documents$/).filter(
    (b) => normalizeMatchPath(b.header) !== '/{**}'
  )
  const maskedCustom = maskCommentsAndStrings(customRules)
  const allBounds = findAllRootBodyBounds(maskedCustom, docRootRe)
  const existing = new Set<string>()
  for (const b of allBounds) collectNormalizedMatchPaths(maskedCustom, b.bodyStart, b.bodyEnd, '', existing)
  const missingHelpers = helpers.filter((h) => !new RegExp(`\\bfunction\\s+${h.header}\\b`).test(maskedCustom))
  const missingMatches = matches.filter((m) => !isMatchCovered(normalizeMatchPath(m.header), existing))
  const referencesCorgeHelper = missingHelpers.some((h) => new RegExp(`\\b${h.header}\\s*\\(`).test(maskedCustom))
  if (missingMatches.length === 0 && !referencesCorgeHelper) return customRules
  const markerIdx = customRules.indexOf(BASE_RULES_MARKER)
  const targetBound = (markerIdx >= 0 ? allBounds.find((b) => markerIdx >= b.bodyStart && markerIdx <= b.bodyEnd) : undefined) ?? allBounds[0]
  const dbVar = targetBound?.varName
  let snippet = [
    '    // --- @corgelabs/corge base rules (auto-merged) ---',
    ...missingHelpers.map((h) => h.block.split('\n').map((l) => `    ${l.trimStart()}`).join('\n')),
    ...missingMatches.map((m) => m.block.split('\n').map((l) => `    ${l.trimStart()}`).join('\n')),
    '    // --- end @corgelabs/corge base rules ---'
  ].join('\n\n')
  if (dbVar && dbVar !== 'database') snippet = snippet.replace(/\$\(database\)/g, `$(${dbVar})`)
  return injectRulesSnippet(customRules, allBounds, snippet)
}

export const mergeStorageRules = (baseRules: string, customRules: string): string => {
  const bucketRootRe = /match\s+\/b\/\{([A-Za-z0-9_]+)\}\/o\s*\{/
  const matches = extractBalancedBlocks(baseRules, /^[ \t]*match\s+(\/\S+)\s*\{/gm, /^\/b\/\{[^}]+\}\/o$/)
  const maskedCustom = maskCommentsAndStrings(customRules)
  const allBounds = findAllRootBodyBounds(maskedCustom, bucketRootRe)
  const existing = new Set<string>()
  for (const b of allBounds) collectNormalizedMatchPaths(maskedCustom, b.bodyStart, b.bodyEnd, '', existing)
  const missingMatches = matches.filter((m) => !isMatchCovered(normalizeMatchPath(m.header), existing))
  if (missingMatches.length === 0) return customRules
  const snippet = [
    '    // --- @corgelabs/corge base storage rules (auto-merged) ---',
    ...missingMatches.map((m) => m.block.split('\n').map((l) => `    ${l.trimStart()}`).join('\n')),
    '    // --- end @corgelabs/corge base storage rules ---'
  ].join('\n\n')
  return injectRulesSnippet(customRules, allBounds, snippet)
}

export const expandRuntimeDependencies = (
  corgeDeps: Record<string, string>,
  consumerDeps: Record<string, string>,
  resolvedConfig?: CorgeConfig,
  bundleUsesSql = false
): Record<string, string> => {
  const expanded: Record<string, string> = { ...corgeDeps, ...consumerDeps }
  delete expanded['@corgelabs/corge']
  delete expanded['@types/pg']
  delete expanded.esbuild

  if (resolvedConfig) {
    const dbAliases = Object.values(resolvedConfig.cloud?.db ?? {})
    const usesCloudDb = dbAliases.some((c) => c && c.enabled !== false)
    if (!usesCloudDb && !bundleUsesSql && !consumerDeps.pg && !consumerDeps['drizzle-orm']) {
      delete expanded.pg
      delete expanded['drizzle-orm']
    }
    if (resolvedConfig.codeMode?.enabled === false && !consumerDeps.run) {
      delete expanded.run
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
  let restored = false
  return () => {
    if (restored) return
    restored = true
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
  resolvedConfig?: CorgeConfig,
  firestoreEdition?: FirestoreDatabaseEdition
): void => {
  const firebaseJsonPath = join(cwd, 'firebase.json')
  const pkgJsonPath = join(cwd, 'package.json')
  const firestoreRulesPath = join(cwd, 'firestore.rules')
  const firestoreIndexesPath = join(cwd, 'firestore.indexes.json')
  const storageRulesPath = join(cwd, 'storage.rules')

  const baseFsRules = readFileSync(join(corgeRoot, 'infra/firestore.base.rules'), 'utf8')
  const baseStRules = readFileSync(join(corgeRoot, 'infra/storage.base.rules'), 'utf8')
  const baseIndexes = JSON.parse(readFileSync(join(corgeRoot, 'infra/firestore.base.indexes.json'), 'utf8')) as FirestoreIndexesFile

  writeFileSync(firestoreRulesPath, existsSync(firestoreRulesPath) ? mergeFirestoreRules(baseFsRules, readFileSync(firestoreRulesPath, 'utf8')) : baseFsRules, 'utf8')
  writeFileSync(storageRulesPath, existsSync(storageRulesPath) ? mergeStorageRules(baseStRules, readFileSync(storageRulesPath, 'utf8')) : baseStRules, 'utf8')

  const customIndexes = existsSync(firestoreIndexesPath) ? (JSON.parse(readFileSync(firestoreIndexesPath, 'utf8')) as FirestoreIndexesFile) : {}
  if (firestoreEdition === 'ENTERPRISE') {
    console.log('i  firestore: Enterprise Edition detected — preserving TTL fieldOverrides and skipping single-field indexConfig overrides')
  }
  writeFileSync(firestoreIndexesPath, JSON.stringify(mergeFirestoreIndexes(baseIndexes, customIndexes, firestoreEdition), null, 2) + '\n', 'utf8')

  const cfg = existsSync(firebaseJsonPath) ? (JSON.parse(readFileSync(firebaseJsonPath, 'utf8')) as Record<string, unknown>) : {}
  const activeDbId = target === 'prod' ? resolvedConfig?.firestoreDbs?.prod || project : resolvedConfig?.firestoreDbs?.dev || `${project}-dev`
  const activeBucket = target === 'prod' ? resolvedConfig?.storageBuckets?.prod || `${project}.firebasestorage.app` : resolvedConfig?.storageBuckets?.dev || `${project}-dev`

  if (Array.isArray(cfg.functions) && cfg.functions.length > 0 && typeof cfg.functions[0] === 'object' && cfg.functions[0] !== null) {
    ;(cfg.functions[0] as Record<string, unknown>).codebase = target
  } else if (cfg.functions && typeof cfg.functions === 'object' && !Array.isArray(cfg.functions)) {
    ;(cfg.functions as Record<string, unknown>).codebase = target
  } else {
    cfg.functions = [{ source: '.', codebase: target, runtime: 'nodejs24' }]
  }
  cfg.firestore = [{ database: activeDbId, rules: 'firestore.rules', indexes: 'firestore.indexes.json' }]
  cfg.storage = [{ bucket: activeBucket, rules: 'storage.rules' }]
  writeFileSync(firebaseJsonPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8')

  const builtBundlePath = join(cwd, 'dist/index.cjs')
  const bundleUsesSql = existsSync(builtBundlePath) && /require\(["']drizzle-orm(?:\/[^"']*)?["']\)/.test(readFileSync(builtBundlePath, 'utf8'))
  const corgePkg = JSON.parse(readFileSync(join(corgeRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    overrides?: Record<string, unknown>
  }
  const consumerPkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    dependencies?: Record<string, string>
    overrides?: Record<string, unknown>
    [k: string]: unknown
  }
  consumerPkg.main = 'dist/index.cjs'
  consumerPkg.dependencies = expandRuntimeDependencies(corgePkg.dependencies ?? {}, consumerPkg.dependencies ?? {}, resolvedConfig, bundleUsesSql)
  if (corgePkg.overrides) consumerPkg.overrides = { ...corgePkg.overrides, ...(consumerPkg.overrides ?? {}) }
  writeFileSync(pkgJsonPath, JSON.stringify(consumerPkg, null, 2) + '\n', 'utf8')
  const lockPath = join(cwd, 'package-lock.json')
  if (existsSync(lockPath)) unlinkSync(lockPath)
}

const DEPLOY_SIGNALS: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129]
]
const signalExitCode = (sig: NodeJS.Signals): number => DEPLOY_SIGNALS.find(([s]) => s === sig)?.[1] ?? 143

const runDeployProcess = (cmd: string, args: string[], cwd: string, onForceExit: () => void): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' })
    let receivedSignal: NodeJS.Signals | null = null
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      for (const [sig] of DEPLOY_SIGNALS) process.off(sig, forward)
      if (killTimer) clearTimeout(killTimer)
    }
    const forward = (sig: NodeJS.Signals) => {
      if (receivedSignal) {
        try { child.kill('SIGKILL') } catch {}
        cleanup()
        onForceExit()
        process.exit(signalExitCode(sig))
      }
      receivedSignal = sig
      try { child.kill(sig) } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 5_000)
        killTimer.unref?.()
      }
    }
    for (const [sig] of DEPLOY_SIGNALS) process.on(sig, forward)
    child.on('error', (err) => { cleanup(); reject(err) })
    child.on('close', (code) => { cleanup(); resolve(receivedSignal ? signalExitCode(receivedSignal) : (code ?? 1)) })
  })

export const deployConsumerApp = async (target: 'prod' | 'dev' | undefined, cwd = process.cwd()): Promise<void> => {
  try {
    process.loadEnvFile(join(cwd, '.env'))
  } catch {}

  if (target !== 'prod' && target !== 'dev') {
    console.error('Usage: corge deploy <prod|dev>')
    process.exit(1)
  }

  const requiredBranch = target === 'prod' ? 'main' : 'dev'
  let currentBranch = ''
  try {
    currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
  } catch {
    console.error(`Deploy blocked: unable to determine current git branch in "${cwd}" (not a git repository?).`)
    process.exit(1)
  }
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
  const resolvedConfig = await probeConsumerConfig(cwd, target, { strict: true })
  const activeDb =
    target === 'prod'
      ? resolvedConfig?.firestoreDbs?.prod || project
      : resolvedConfig?.firestoreDbs?.dev || `${project}-dev`
  const { firestoreEdition } = await provisionCorgeGcpInfra(project, target, resolvedConfig, activeDb)

  const restoreFiles = createFileRestorer([
    join(cwd, 'firebase.json'),
    join(cwd, 'package.json'),
    join(cwd, 'package-lock.json'),
    join(cwd, 'firestore.rules'),
    join(cwd, 'firestore.indexes.json'),
    join(cwd, 'storage.rules')
  ])
  const signalHandlers = DEPLOY_SIGNALS.map(([sig, code]) => {
    const fn = () => { restoreFiles(); process.exit(code) }
    process.once(sig, fn)
    return [sig, fn] as const
  })
  const detachSignals = () => { for (const [sig, fn] of signalHandlers) process.off(sig, fn) }

  try {
    prepareFirebaseWorkspace(cwd, getCorgeRootDir(), project, target, resolvedConfig, firestoreEdition)
    const onlyTargets = `functions:${target},firestore:${activeDb},storage`
    detachSignals()
    const status = await runDeployProcess(
      'npx',
      ['-y', FIREBASE_TOOLS_VERSION, 'deploy', '-P', project, '--only', onlyTargets],
      cwd,
      restoreFiles
    )
    process.exitCode = status
  } finally {
    detachSignals()
    restoreFiles()
  }
}
