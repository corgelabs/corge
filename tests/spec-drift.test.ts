import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

  for (const line of markdown.split('\n')) {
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
  const lines = markdown.split('\n')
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

  test('live CORGE_ROUTE_DEFAULTS count, route IDs, and tool exposure match docs/SPEC.md', () => {
    const routeIds = Object.keys(CORGE_ROUTE_DEFAULTS)
    assert.equal(routeIds.length, 58, 'Expected 58 built-in routes in CORGE_ROUTE_DEFAULTS')
    assert.match(specMd, new RegExp(`CORGE_ROUTE_DEFAULTS\` — ${routeIds.length} Endpoints`))

    const toolTrue = Object.entries(CORGE_ROUTE_DEFAULTS)
      .filter(([, cfg]) => cfg.tool === true)
      .map(([id]) => id)
    const toolFalse = Object.entries(CORGE_ROUTE_DEFAULTS)
      .filter(([, cfg]) => cfg.tool === false)
      .map(([id]) => id)
    assert.equal(toolTrue.length, 6)
    assert.equal(toolFalse.length, 52)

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
    assert.equal(schemaNames.length, 50, 'Expected 50 Zod schemas in corge.schemas')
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
      'allowUserDb'
    ]
    const found = forbidden.filter((token) => specMd.includes(token))
    assert.deepEqual(found, [], `Forbidden legacy strings found in docs/SPEC.md: ${found.join(', ')}`)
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
})
