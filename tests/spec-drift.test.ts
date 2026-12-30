import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { corgeCollections } from '../src/db'
import { corge } from '../src/index'
import { CORGE_ROUTE_DEFAULTS } from '../src/router'

const ROOT_DIR = process.cwd()
const specMd = readFileSync(resolve(ROOT_DIR, 'docs/SPEC.md'), 'utf8')
const readmeMd = readFileSync(resolve(ROOT_DIR, 'README.md'), 'utf8')

const githubSlug = (heading: string): string =>
  heading
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .replace(/ /g, '-')

const extractHeadingSlugs = (markdown: string): Set<string> => {
  const slugs = new Set<string>()
  const counts = new Map<string, number>()
  let inFence = false

  for (const line of markdown.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^#{1,6}\s+(.+)$/.exec(line)
    if (!match?.[1]) continue
    const raw = match[1].replace(/\s+#*$/, '')
    const base = githubSlug(raw)
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    slugs.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return slugs
}

const findBrokenAnchors = (markdown: string): Array<{ line: number; link: string; anchor: string }> => {
  const slugs = extractHeadingSlugs(markdown)
  const broken: Array<{ line: number; link: string; anchor: string }> = []
  const lines = markdown.split(/\r?\n/)
  let inFence = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    for (const m of line.matchAll(/\[[^\]]+\]\(#([^)]+)\)/g)) {
      const anchor = m[1]
      if (anchor && !slugs.has(anchor)) {
        broken.push({ line: i + 1, link: m[0], anchor })
      }
    }
  }
  return broken
}

const LEAF_OBJECT_PATHS = new Set(['context.routeDefaults'])

const collectInternalLeafPaths = (internals: Record<string, unknown>): { groups: string[]; leaves: string[] } => {
  const groups = Object.keys(internals)
  const leaves: string[] = []

  const walk = (value: unknown, path: string): void => {
    if (!value || typeof value !== 'object') {
      leaves.push(path)
      return
    }
    if (LEAF_OBJECT_PATHS.has(path) || Array.isArray(value) || value instanceof Map || value instanceof Set) {
      leaves.push(path)
      return
    }
    const proto = Object.getPrototypeOf(value) as object | null
    const ownKeys = Object.keys(value)
    const protoKeys =
      proto && proto !== Object.prototype
        ? Object.getOwnPropertyNames(proto).filter((k) => k !== 'constructor')
        : []
    const keys = [...new Set([...ownKeys, ...protoKeys])]
    if (keys.length === 0) {
      leaves.push(path)
      return
    }
    for (const key of keys) {
      const nextPath = `${path}.${key}`
      const child = (value as Record<string, unknown>)[key]
      if (
        child &&
        typeof child === 'object' &&
        !Array.isArray(child) &&
        !(child instanceof Map) &&
        !(child instanceof Set) &&
        Object.getPrototypeOf(child) === Object.prototype &&
        !LEAF_OBJECT_PATHS.has(nextPath)
      ) {
        walk(child, nextPath)
      } else {
        leaves.push(nextPath)
      }
    }
  }

  for (const group of groups) {
    walk(internals[group], group)
  }
  return { groups, leaves }
}

describe('Corge v5.0.0 — Offline SPEC & README Drift CI Gate', () => {
  test('docs/SPEC.md has zero broken internal markdown anchors', () => {
    const broken = findBrokenAnchors(specMd)
    assert.deepEqual(broken, [], `Broken internal anchors in docs/SPEC.md: ${JSON.stringify(broken)}`)
  })

  test('README.md has zero broken internal markdown anchors', () => {
    const broken = findBrokenAnchors(readmeMd)
    assert.deepEqual(broken, [], `Broken internal anchors in README.md: ${JSON.stringify(broken)}`)
  })

  test('findBrokenAnchors handles CRLF line endings', () => {
    const crlfMd = '# Overview\r\n\r\nSee [Overview](#overview)\r\n'
    assert.deepEqual(findBrokenAnchors(crlfMd), [])
  })

  test('live CORGE_ROUTE_DEFAULTS count, route IDs, and tool exposure match docs/SPEC.md', () => {
    const routeIds = Object.keys(CORGE_ROUTE_DEFAULTS)
    assert.equal(routeIds.length, 66, 'Expected 66 built-in routes in CORGE_ROUTE_DEFAULTS')
    assert.match(specMd, new RegExp(`CORGE_ROUTE_DEFAULTS\` — ${routeIds.length} Endpoints`))

    const toolTrue = Object.entries(CORGE_ROUTE_DEFAULTS)
      .filter(([, cfg]) => cfg.tool === true)
      .map(([id]) => id)
    const toolFalse = Object.entries(CORGE_ROUTE_DEFAULTS)
      .filter(([, cfg]) => cfg.tool === false)
      .map(([id]) => id)
    assert.equal(toolTrue.length, 6)
    assert.equal(toolFalse.length, 60)

    const missingRoutes = routeIds.filter((id) => !specMd.includes(`'${id}'`))
    assert.deepEqual(missingRoutes, [], `Built-in routes missing from docs/SPEC.md: ${missingRoutes.join(', ')}`)
  })

  test('live corgeCollections count and names match docs/SPEC.md', () => {
    const collectionNames = Object.keys(corgeCollections)
    assert.equal(collectionNames.length, 11, 'Expected 11 built-in collections in corgeCollections')
    assert.match(specMd, new RegExp(`\\*\\*${collectionNames.length}\\*\\* built-in collections`))

    const missingCollections = collectionNames.filter((name) => !specMd.includes(`\`${name}\``))
    assert.deepEqual(
      missingCollections,
      [],
      `Built-in collections missing from docs/SPEC.md: ${missingCollections.join(', ')}`
    )
  })

  test('live corge.schemas count and keys match docs/SPEC.md', () => {
    const schemaNames = Object.keys(corge.schemas)
    assert.equal(schemaNames.length, 52, 'Expected 52 Zod schemas in corge.schemas')
    assert.ok(
      specMd.includes(`${schemaNames.length} Zod Schemas`),
      `docs/SPEC.md must report "${schemaNames.length} Zod Schemas"`
    )

    const missingSchemas = schemaNames.filter((name) => !specMd.includes(name))
    assert.deepEqual(missingSchemas, [], `Schemas missing from docs/SPEC.md: ${missingSchemas.join(', ')}`)
  })

  test('every group and leaf key in corge.internals is documented in docs/SPEC.md', () => {
    const { groups, leaves } = collectInternalLeafPaths(corge.internals as unknown as Record<string, unknown>)
    assert.equal(groups.length, 10, `Expected 10 corge.internals groups, found ${groups.length}`)

    const missingGroups = groups.filter((group) => !specMd.includes(`**\`${group}\`**`))
    assert.deepEqual(missingGroups, [], `corge.internals groups missing from docs/SPEC.md: ${missingGroups.join(', ')}`)

    const missingLeaves = leaves.filter((leaf) => !specMd.includes(`corge.internals.${leaf}`))
    assert.deepEqual(
      missingLeaves,
      [],
      `corge.internals leaf hooks missing from docs/SPEC.md: ${missingLeaves.join(', ')}`
    )
  })

  test('docs/SPEC.md contains zero forbidden legacy strings', () => {
    const forbidden = [
      'CoreClient',
      'CoreAppReturn',
      'createCoreApp',
      'SendGrid',
      'fts.*',
      'router/app.ts',
      'auth/users.ts',
      'db/access.ts',
      'BreakerName',
      'allowUserDb',
      'CODE_DRY_RUN_BLOCKED',
      'this.#corge.resilience.',
      'deleteChatMessagesSubcollection',
      'stateSnapshot',
      '#findCrossUserByShaSum'
    ]
    const found = forbidden.filter((token) => specMd.includes(token))
    assert.deepEqual(found, [], `Forbidden legacy strings found in docs/SPEC.md: ${found.join(', ')}`)
    assert.equal(readmeMd.includes('CODE_DRY_RUN_BLOCKED'), false)
    assert.equal(readmeMd.includes('strict `dryRun'), false)
  })

  test('dist/**/*.d.ts contains zero undeclared @ai-sdk/provider-utils or unprefixed import("crypto") leaks', () => {
    const distDir = resolve(ROOT_DIR, 'dist')
    if (!existsSync(distDir)) {
      if (process.env.CI) assert.fail('dist/ directory is missing in CI — run npm run build before test:spec-drift')
      return
    }
    const leakedProviderUtils: string[] = []
    const leakedUnprefixedCrypto: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name.endsWith('.d.ts')) {
          const content = readFileSync(full, 'utf8')
          if (content.includes('@ai-sdk/provider-utils')) leakedProviderUtils.push(full)
          if (content.includes('import("crypto")')) leakedUnprefixedCrypto.push(full)
        }
      }
    }
    walk(distDir)
    assert.deepEqual(
      leakedProviderUtils,
      [],
      `Undeclared transitive @ai-sdk/provider-utils leak in .d.ts: ${leakedProviderUtils.join(', ')}`
    )
    assert.deepEqual(
      leakedUnprefixedCrypto,
      [],
      `Unprefixed import("crypto") leak in .d.ts: ${leakedUnprefixedCrypto.join(', ')}`
    )
  })

  test('README.md Quickstart and v5.0.0 feature coverage are in sync', () => {
    assert.ok(
      readmeMd.includes("direct dependency in your app's `package.json`"),
      'README.md must clarify 1 direct dependency in the consumer app package.json'
    )
    assert.ok(readmeMd.includes('attachmentTypes'), 'README.md Quickstart must register attachmentTypes')
    assert.ok(readmeMd.includes('checkFileRef'), 'README.md Quickstart must include checkFileRef guard')
    assert.match(
      readmeMd,
      /own:\s*\[\s*'create'\s*,\s*'read'\s*,\s*'delete'\s*\]/,
      'README.md Quickstart invoice RBAC must grant own delete for Saga rollback'
    )
    for (const required of ['corge.cloud', 'corge.code', 'corge.webhooks', '@corgelabs/corge/sql']) {
      assert.ok(readmeMd.includes(required), `README.md must document ${required}`)
    }
  })

  test('structural invariants: <= 450 LOC per prod file, <= 75 LOC per prod method, zero as-any/as-never, CORS after env middleware & checkRevoked=true', () => {
    const maskCode = (src: string): string => {
      const out = [...src]
      let i = 0
      while (i < src.length) {
        const c = src[i]
        const n = src[i + 1]
        if (c === '/' && n === '/') {
          out[i++] = ' '
          out[i++] = ' '
          while (i < src.length && src[i] !== '\n') out[i++] = ' '
        } else if (c === '/' && n === '*') {
          out[i++] = ' '
          out[i++] = ' '
          while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
            if (src[i] !== '\n') out[i] = ' '
            i++
          }
          if (i < src.length) {
            out[i++] = ' '
            out[i++] = ' '
          }
        } else if (c === '"' || c === "'" || c === '`') {
          const q = c
          out[i++] = ' '
          while (i < src.length && src[i] !== q) {
            if (src[i] === '\\') {
              out[i++] = ' '
              if (i < src.length && src[i] !== '\n') out[i] = ' '
              i++
              continue
            }
            if (src[i] !== '\n') out[i] = ' '
            i++
          }
          if (i < src.length) out[i++] = ' '
        } else {
          i++
        }
      }
      return out.join('')
    }

    const findOversizedMethods = (relPath: string, src: string, maxLoc = 75): string[] => {
      const lines = maskCode(src).split(/\r?\n/)
      const hits: string[] = []
      let depth = 0
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        const trimmed = line.trim()
        const mTopArrow = depth === 0 && trimmed.match(/^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s+)?(?:<|\()/)
        const mTopFn = depth === 0 && trimmed.match(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<|\()/)
        const mMemArrow = depth === 1 && trimmed.match(/^(?:readonly\s+|private\s+|public\s+)?(#?[A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:<|\()/)
        const mMemMethod =
          depth === 1 &&
          !/^(?:if|for|while|switch|catch|return|const|let|var|else|case|default)\b/.test(trimmed) &&
          trimmed.match(/^(?:private\s+|public\s+|async\s+|static\s+|get\s+|set\s+)*(#?[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/)
        const match = mTopArrow || mTopFn || mMemArrow || mMemMethod
        if (match) {
          const name = match[1]!
          const isArrow = Boolean(mTopArrow || mMemArrow)
          let pDepth = 0
          let seenParen = false
          let seenArrow = !isArrow
          let bDepth = 0
          let started = false
          let aborted = false
          for (let j = i; j < lines.length && !aborted; j++) {
            const l = lines[j]!
            for (let k = j === i ? line.indexOf(name) + name.length : 0; k < l.length; k++) {
              const ch = l[k]
              if (!started) {
                if (!seenParen) {
                  if (ch === '(') {
                    pDepth++
                    seenParen = true
                  }
                } else if (pDepth > 0) {
                  if (ch === '(') pDepth++
                  else if (ch === ')') pDepth--
                } else if (!seenArrow) {
                  if (ch === '=' && l[k + 1] === '>') {
                    seenArrow = true
                    k++
                  }
                } else {
                  if (ch === '{') {
                    started = true
                    bDepth = 1
                  } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
                    aborted = true
                    break
                  }
                }
              } else {
                if (ch === '{') bDepth++
                else if (ch === '}') {
                  bDepth--
                  if (bDepth === 0) break
                }
              }
            }
            if (started && bDepth === 0) {
              const len = j - i + 1
              if (len > maxLoc) hits.push(`${relPath}:${i + 1}-${j + 1} ${name} (${len} lines)`)
              break
            }
          }
        }
        for (const ch of line) {
          if (ch === '{') depth++
          else if (ch === '}') depth--
        }
      }
      return hits
    }

    const prodFiles: string[] = []
    const walkTs = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walkTs(full)
        else if (entry.name.endsWith('.ts')) prodFiles.push(full)
      }
    }
    walkTs(resolve(ROOT_DIR, 'src'))
    walkTs(resolve(ROOT_DIR, 'bin'))

    const oversized: string[] = []
    const oversizedMethods: string[] = []
    const unsafeCasts: string[] = []
    for (const file of prodFiles) {
      const rel = file.slice(ROOT_DIR.length + 1)
      const content = readFileSync(file, 'utf8')
      const lineCount = content.split(/\r?\n/).length
      if (lineCount > 450) oversized.push(`${rel} (${lineCount} lines)`)
      oversizedMethods.push(...findOversizedMethods(rel, content, 75))
      if (/\bas\s+(?:any|never)\b|@ts-ignore|@ts-expect-error/.test(content)) {
        unsafeCasts.push(rel)
      }
    }
    assert.deepEqual(oversized, [], `Prod files exceeding 450 LOC ceiling: ${oversized.join(', ')}`)
    assert.deepEqual(oversizedMethods, [], `Prod methods exceeding 75 LOC ceiling: ${oversizedMethods.join(', ')}`)
    assert.deepEqual(unsafeCasts, [], `Prod files with forbidden as any / as never / @ts-ignore: ${unsafeCasts.join(', ')}`)

    const routerSvc = readFileSync(resolve(ROOT_DIR, 'src/router/service.ts'), 'utf8')
    const envIdx = routerSvc.indexOf('c.env = env')
    const corsIdx = routerSvc.indexOf('cors({')
    assert.ok(envIdx > 0 && corsIdx > envIdx, 'cors() must be registered AFTER c.env binding middleware in src/router/service.ts')

    const authSess = readFileSync(resolve(ROOT_DIR, 'src/auth/session.ts'), 'utf8')
    assert.ok(authSess.includes('verifySessionCookie(token, true)'), 'verifyToken must pass checkRevoked=true to verifySessionCookie')
    assert.ok(authSess.includes('verifyIdToken(token, true)'), 'verifyToken must pass checkRevoked=true to verifyIdToken')
  })
})
