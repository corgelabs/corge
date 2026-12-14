import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const args = new Set(process.argv.slice(2))
const runVerify = args.has('--verify')
const showDiff = args.has('--diff')

const run = (cmd) => {
  try {
    return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (err) {
    return (err.stdout?.toString() ?? '').trim()
  }
}

const walk = (dir, pred) => {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.corge') continue
      out.push(...walk(full, pred))
    } else if (!pred || pred(full)) {
      out.push(relative(ROOT, full))
    }
  }
  return out.sort()
}

const walkDirs = (dir, depth = 0) => {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const full = join(dir, entry.name)
    const nextDepth = depth + 1
    out.push({ path: relative(ROOT, full), depth: nextDepth })
    out.push(...walkDirs(full, nextDepth))
  }
  return out
}

const maskCode = (src) => {
  const masked = new Array(src.length).fill(' ')
  let i = 0
  let inSingle = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false
  const tplStack = []
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (inLineComment) {
      if (c === '\n') {
        inLineComment = false
        masked[i] = '\n'
      }
      i++
      continue
    }
    if (inBlockComment) {
      if (c === '*' && n === '/') {
        inBlockComment = false
        i += 2
        continue
      }
      if (c === '\n') masked[i] = '\n'
      i++
      continue
    }
    if (inSingle) {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === "'") inSingle = false
      if (c === '\n') masked[i] = '\n'
      else masked[i] = '_'
      i++
      continue
    }
    if (inDouble) {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '"') inDouble = false
      if (c === '\n') masked[i] = '\n'
      else masked[i] = '_'
      i++
      continue
    }
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] === -1) {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '`') {
        tplStack.pop()
        masked[i] = '_'
        i++
        continue
      }
      if (c === '$' && n === '{') {
        tplStack[tplStack.length - 1] = 0
        i += 2
        continue
      }
      if (c === '\n') masked[i] = '\n'
      else masked[i] = '_'
      i++
      continue
    }
    if (c === '/' && n === '/') {
      inLineComment = true
      i += 2
      continue
    }
    if (c === '/' && n === '*') {
      inBlockComment = true
      i += 2
      continue
    }
    if (c === "'") {
      inSingle = true
      i++
      continue
    }
    if (c === '"') {
      inDouble = true
      i++
      continue
    }
    if (c === '`') {
      tplStack.push(-1)
      i++
      continue
    }
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] >= 0) {
      if (c === '{') tplStack[tplStack.length - 1]++
      else if (c === '}') {
        if (tplStack[tplStack.length - 1] === 0) {
          tplStack[tplStack.length - 1] = -1
          i++
          continue
        }
        tplStack[tplStack.length - 1]--
      }
    }
    masked[i] = c
    i++
  }
  return masked.join('')
}

const scanBlockMethods = (file) => {
  const src = readFileSync(join(ROOT, file), 'utf8')
  const lines = src.split('\n')
  const cleanLines = maskCode(src).split('\n')
  const fnStartRe =
    /^(?:export\s+)?(?:const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s+)?(?:<|\()|(?:async\s+)?function\s+([A-Za-z0-9_$]+)|(?:readonly\s+)?(#?[A-Za-z0-9_$]+)\s*=\s*(?:async\s+)?(?:<|\()|(?:private\s+|public\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?(#?[A-Za-z0-9_$]+)\s*(?:<[^>]*>)?\s*\()/
  const results = []
  for (let ln = 0; ln < lines.length; ln++) {
    const trimmed = lines[ln].trim()
    const indent = lines[ln].search(/\S/)
    if (indent !== 0 && indent !== 2) continue
    if (
      /^(if|for|while|switch|catch|return|throw|new|await|typeof|else|case|import|export\s+type|export\s+interface|interface|type)\b/.test(
        trimmed
      )
    ) {
      continue
    }
    const m = trimmed.match(fnStartRe)
    if (!m) continue
    const name = m[1] || m[2] || m[3] || m[4]
    let bodyLine = -1
    let bodyCol = -1
    for (let j = ln; j < Math.min(cleanLines.length, ln + 12); j++) {
      const cl = cleanLines[j]
      if (j > ln && /^(?:export\s+)?(?:const|function|class)\b/.test(cl.trim())) break
      const arrowIdx = cl.indexOf('=>')
      if (arrowIdx !== -1) {
        const after = cl.slice(arrowIdx + 2).trim()
        if (after.startsWith('{')) {
          bodyLine = j
          bodyCol = cl.indexOf('{', arrowIdx + 2)
          break
        }
        if (after.length > 0) break
        const nextLine = cleanLines[j + 1]?.trim() ?? ''
        if (nextLine.startsWith('{')) {
          bodyLine = j + 1
          bodyCol = cleanLines[j + 1].indexOf('{')
        }
        break
      } else if (
        /^\s*(?:(?:export\s+)?(?:async\s+)?function|(?:private|public|protected|static|async|get|set)\s|#?[A-Za-z0-9_$]+\s*(?:<[^>]*>)?\s*\()/.test(
          lines[ln]
        )
      ) {
        if (cl.trimEnd().endsWith('{')) {
          bodyLine = j
          bodyCol = cl.lastIndexOf('{')
          break
        }
      }
    }
    if (bodyLine === -1) continue
    let depth = 0
    let endLn = bodyLine
    for (let j = bodyLine; j < cleanLines.length; j++) {
      const cl = cleanLines[j]
      const startCol = j === bodyLine ? bodyCol : 0
      for (let k = startCol; k < cl.length; k++) {
        if (cl[k] === '{') depth++
        else if (cl[k] === '}') {
          depth--
          if (depth === 0) {
            endLn = j
            break
          }
        }
      }
      if (depth === 0) break
    }
    if (depth === 0) {
      results.push({ file, name, start: ln + 1, end: endLn + 1, loc: endLn - ln + 1 })
    }
  }
  return results
}

let hasFailure = false
const fail = (msg) => {
  hasFailure = true
  console.error(`FAIL: ${msg}`)
}

// 1. Baseline
const sha = run('git rev-parse HEAD')
const branch = run('git branch --show-current')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const porcelain = run('git status --porcelain')
const statusLines = porcelain ? porcelain.split('\n') : []
const modifiedCount = statusLines.filter((l) => !l.startsWith('??')).length
const untrackedCount = statusLines.filter((l) => l.startsWith('??')).length

console.log('=== BASELINE ===')
console.log(`commit=${sha} branch=${branch} version=${pkg.version} modified=${modifiedCount} untracked=${untrackedCount}`)
if (showDiff) {
  console.log('\n=== GIT DIFF STAT ===')
  console.log(run('git diff --stat') || '(clean working tree)')
}

// 2. Topology & Boundary Checks
const srcDirs = walkDirs(join(ROOT, 'src'))
const depth2 = srcDirs.filter((d) => d.depth === 2).map((d) => d.path).sort()
const depth3 = srcDirs.filter((d) => d.depth >= 3).map((d) => d.path).sort()
const badDepth2 = depth2.filter((d) => !d.startsWith('src/cloud/'))

console.log('\n=== TOPOLOGY & ENCAPSULATION ===')
console.log('src mindepth=2:', depth2.join(', ') || '(none)')
console.log('src mindepth>=3:', depth3.join(', ') || '(empty)')
if (badDepth2.length > 0) fail(`Unexpected nested dirs outside src/cloud/*: ${badDepth2.join(', ')}`)
if (depth3.length > 0) fail(`Directories at mindepth >= 3: ${depth3.join(', ')}`)

const prodFiles = [...walk(join(ROOT, 'src'), (f) => f.endsWith('.ts')), ...walk(join(ROOT, 'bin'), (f) => f.endsWith('.ts'))]
const infraFiles = walk(join(ROOT, 'infra'))
const deepImports = []
const consumerAliases = []
const portabilityLeaks = []
const runtimeRootImports = []
const cliLeaks = []

for (const file of prodFiles) {
  const lines = readFileSync(join(ROOT, file), 'utf8').split('\n')
  lines.forEach((line, idx) => {
    const loc = `${file}:${idx + 1}`
    if (/from ['"](\.\.\/[a-z-]+\/|@corge\/|@corgelabs\/corge\/)/.test(line) && !file.startsWith('bin/')) {
      deepImports.push(`${loc}: ${line.trim()}`)
    }
    if (/from ['"]@(config|routes|services|utils|app-entry)/.test(line)) {
      consumerAliases.push(`${loc}: ${line.trim()}`)
    }
    if (/\/Users\/|\/home\/[a-z]+\/|[0-9]{10,}-compute@|@[a-z0-9-]+\.iam\.gserviceaccount\.com|projects\/[a-z][a-z0-9-]{4,}\//.test(line)) {
      portabilityLeaks.push(`${loc}: ${line.trim()}`)
    }
    if (file.startsWith('src/') && /^import \{[^}]*\} from ['"]\.\.\/(\.\.\/)?index['"]/.test(line) && !line.includes('import type')) {
      runtimeRootImports.push(`${loc}: ${line.trim()}`)
    }
    if (file === 'src/index.ts' && /from ['"]\.\/cli/.test(line)) {
      cliLeaks.push(`${loc}: ${line.trim()}`)
    }
  })
}
for (const file of infraFiles) {
  const lines = readFileSync(join(ROOT, file), 'utf8').split('\n')
  lines.forEach((line, idx) => {
    if (/\/Users\/|\/home\/[a-z]+\/|[0-9]{10,}-compute@|@[a-z0-9-]+\.iam\.gserviceaccount\.com|projects\/[a-z][a-z0-9-]{4,}\//.test(line)) {
      portabilityLeaks.push(`${file}:${idx + 1}: ${line.trim()}`)
    }
  })
}

console.log(`deepCrossDomainImports=${deepImports.length} consumerAliases=${consumerAliases.length} portabilityLeaks=${portabilityLeaks.length} runtimeRootImports=${runtimeRootImports.length} cliLeaks=${cliLeaks.length}`)
for (const [label, arr] of [
  ['deepCrossDomainImports', deepImports],
  ['consumerAliases', consumerAliases],
  ['portabilityLeaks', portabilityLeaks],
  ['runtimeRootImports', runtimeRootImports],
  ['cliLeaks', cliLeaks]
]) {
  if (arr.length > 0) {
    fail(`${label}: ${arr.length}`)
    arr.forEach((x) => console.log(`  ${x}`))
  }
}

// 3. LOC, Module Health & Caps
console.log('\n=== LOC & MODULE HEALTH ===')
const tokeiRaw = run('tokei -o json -t "TypeScript,JavaScript" -e node_modules -e dist -e .corge src bin tests')
if (tokeiRaw) {
  const reports = JSON.parse(tokeiRaw).TypeScript?.reports ?? []
  const groups = new Map()
  let prodCode = 0
  let prodLines = 0
  let prodFilesCount = 0
  let testCode = 0
  let testLines = 0
  let testFilesCount = 0

  for (const r of reports) {
    const rel = r.name.replace(/^\.\//, '')
    const lines = r.stats.code + r.stats.comments + r.stats.blanks
    const isTest = rel.startsWith('tests/')
    if (isTest) {
      testFilesCount++
      testCode += r.stats.code
      testLines += lines
    } else {
      prodFilesCount++
      prodCode += r.stats.code
      prodLines += lines
    }
    let grp = rel
    if (isTest) grp = 'tests'
    else if (rel.startsWith('bin/') || rel.startsWith('src/cli/')) grp = 'src/cli + bin'
    else if (rel.startsWith('src/cloud/')) {
      const parts = rel.split('/')
      grp = parts.length === 3 ? 'src/cloud (umbrella)' : `src/cloud/${parts[2]}`
    } else if (rel.startsWith('src/')) {
      const parts = rel.split('/')
      grp = parts.length === 2 ? 'src/ (root)' : `src/${parts[1]}`
    }
    const g = groups.get(grp) ?? { files: 0, code: 0, lines: 0, maxFile: '', maxLines: 0 }
    g.files++
    g.code += r.stats.code
    g.lines += lines
    if (lines > g.maxLines) {
      g.maxLines = lines
      g.maxFile = rel
    }
    groups.set(grp, g)
  }

  console.log(`Prod: ${prodFilesCount} files, ${prodLines} lines, ${prodCode} code | Tests: ${testFilesCount} files, ${testLines} lines, ${testCode} code | Ratio: ${((testCode / Math.max(1, prodCode)) * 100).toFixed(2)}%`)
  for (const k of [...groups.keys()].sort()) {
    const g = groups.get(k)
    const headroom = k === 'tests' ? 'n/a' : String(500 - g.maxLines)
    console.log(`  ${k.padEnd(21)} | files=${String(g.files).padStart(3)} | code=${String(g.code).padStart(5)} | lines=${String(g.lines).padStart(5)} | max=${g.maxFile} (${g.maxLines}) | headroom=${headroom}`)
    if (k !== 'tests' && g.maxLines > 500) fail(`500 LOC cap exceeded: ${g.maxFile} (${g.maxLines})`)
  }
} else {
  console.log('(tokei not installed; using physical line counts)')
}

const countLines = (text) => {
  if (!text) return 0
  const n = text.split('\n').length
  return text.endsWith('\n') ? n - 1 : n
}

const prodLineCounts = prodFiles
  .map((f) => ({ file: f, lines: countLines(readFileSync(join(ROOT, f), 'utf8')) }))
  .sort((a, b) => b.lines - a.lines)
const over500 = prodLineCounts.filter((x) => x.lines > 500)
const watchlist = prodLineCounts.filter((x) => x.lines > 450 && x.lines <= 500)
console.log(`prod > 500 LOC: ${over500.length} | prod 451-500 watchlist: ${watchlist.length} | max prod file: ${prodLineCounts[0]?.file} (${prodLineCounts[0]?.lines})`)
if (over500.length > 0) over500.forEach((x) => fail(`File > 500 LOC: ${x.file} (${x.lines})`))

// 4. Method LOC Cap (<= 75 LOC)
const methods = prodFiles.flatMap(scanBlockMethods).sort((a, b) => b.loc - a.loc)
const over75 = methods.filter((m) => m.loc > 75)
console.log(`\n=== METHOD CAP (<= 75 LOC) ===`)
console.log(`methods > 75 LOC: ${over75.length} | longest: ${methods[0]?.file}:${methods[0]?.start}-${methods[0]?.end} ${methods[0]?.name} (${methods[0]?.loc} LOC)`)
for (const m of methods.slice(0, 10)) {
  console.log(`  ${String(m.loc).padStart(3)} LOC | ${m.file}:${m.start}-${m.end} | ${m.name}`)
}
if (over75.length > 0) over75.forEach((m) => fail(`Method > 75 LOC: ${m.file}:${m.start}-${m.end} ${m.name} (${m.loc})`))

// 5. Type Escapes
const asAny = []
const asNever = []
const asUnknownAs = []
const tsIgnore = []
let anyAnnotCount = 0
for (const f of prodFiles) {
  readFileSync(join(ROOT, f), 'utf8')
    .split('\n')
    .forEach((line, idx) => {
      const loc = `${f}:${idx + 1}`
      if (/\bas\s+any\b/.test(line)) asAny.push(loc)
      if (/\bas\s+never\b/.test(line)) asNever.push(loc)
      if (/\bas\s+unknown\s+as\b/.test(line)) asUnknownAs.push(loc)
      if (/@ts-(ignore|expect-error|nocheck)/.test(line)) tsIgnore.push(loc)
      if (/(:\s*any\b|<\s*any\b|,\s*any\s*[>,]|\bany\[\])/.test(line)) anyAnnotCount++
    })
}
console.log(`\n=== TYPE ESCAPES ===`)
console.log(`as_any=${asAny.length} as_never=${asNever.length} ts_ignore=${tsIgnore.length} as_unknown_as=${asUnknownAs.length} any_annotations=${anyAnnotCount}`)
if (asAny.length > 0) fail(`as any found: ${asAny.join(', ')}`)
if (asNever.length > 0) fail(`as never found: ${asNever.join(', ')}`)
if (tsIgnore.length > 0) fail(`@ts-ignore/expect-error found: ${tsIgnore.join(', ')}`)

// 6. Optional full verification (check + build + pack + test:offline)
if (runVerify) {
  console.log('\n=== CHECK + BUILD + PACK + TEST:OFFLINE ===')
  for (const cmdArgs of [
    ['run', 'check'],
    ['run', 'build'],
    ['pack', '--dry-run'],
    ['run', 'test:offline']
  ]) {
    execFileSync('npm', cmdArgs, { cwd: ROOT, stdio: 'inherit' })
  }
}

// 7. dist/ Hygiene (if built)
if (existsSync(join(ROOT, 'dist/index.js'))) {
  console.log('\n=== DIST HYGIENE ===')
  const deps = new Set(Object.keys(pkg.dependencies ?? {}))
  const dtsFiles = walk(join(ROOT, 'dist'), (f) => f.endsWith('.d.ts'))
  const undeclared = new Map()
  for (const f of dtsFiles) {
    const s = readFileSync(join(ROOT, f), 'utf8')
    for (const m of s.matchAll(/(?:from\s+|import\()["']([^."'][^"']*)["']/g)) {
      const spec = m[1]
      const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      if (!spec.startsWith('node:') && !deps.has(pkgName)) {
        undeclared.set(spec, [...(undeclared.get(spec) ?? []), f])
      }
    }
  }
  const jsFiles = walk(join(ROOT, 'dist'), (f) => f.endsWith('.js') || f.endsWith('.js.map'))
  const allowedJs = new Set(['dist/bin/corge.js', 'dist/index.js', 'dist/index.js.map', 'dist/sql.js', 'dist/sql.js.map', 'dist/dpop.js', 'dist/dpop.js.map'])
  const strayJs = jsFiles.filter((f) => !allowedJs.has(f))
  console.log(`dist/*.d.ts undeclaredExternals=${undeclared.size} strayJsFiles=${strayJs.length}`)
  if (undeclared.size > 0) fail(`Undeclared external types in dist/*.d.ts: ${[...undeclared.keys()].join(', ')}`)
  if (strayJs.length > 0) fail(`Unexpected JS files in dist/: ${strayJs.join(', ')}`)

  const { corge } = await import(join(ROOT, 'dist/index.js'))
  const groups = Object.keys(corge.internals)
  let leaves = 0
  for (const g of groups) {
    const val = corge.internals[g]
    if (g === 'cloud') {
      for (const k of Object.keys(val)) leaves += k === 'tasks' || k === 'push' ? Object.keys(val[k]).length : 1
    } else {
      leaves += Object.keys(val).length
    }
  }
  console.log(`live corge.internals: groups=${groups.length} leaves=${leaves}`)
}

if (hasFailure) process.exit(1)
