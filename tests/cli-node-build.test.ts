import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { buildStandaloneServer, collectWorkspaceTsPackages } from '../src/cli/builder'

const pickFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number }
      srv.close(() => resolve(addr.port))
    })
  })

describe('CLI standalone node build and workspace TS bundling', () => {
  test('collectWorkspaceTsPackages detects workspace:* TypeScript packages and bundles them into dist/server.mjs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'corge-node-build-'))
    const pkgDir = join(root, 'packages', 'shared')
    const appDir = join(root, 'apps', 'api')
    mkdirSync(join(pkgDir, 'src'), { recursive: true })
    mkdirSync(join(appDir, 'src'), { recursive: true })
    mkdirSync(join(appDir, 'node_modules', '@demo'), { recursive: true })

    try {
      writeFileSync(
        join(pkgDir, 'package.json'),
        JSON.stringify({
          name: '@demo/shared',
          type: 'module',
          exports: { '.': './src/index.ts' }
        })
      )
      writeFileSync(
        join(pkgDir, 'src', 'index.ts'),
        'export const GREETING: string = "hello-from-workspace-ts"\n'
      )

      const linkPath = join(appDir, 'node_modules', '@demo', 'shared')
      symlinkSync(pkgDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

      writeFileSync(
        join(appDir, 'package.json'),
        JSON.stringify({
          name: '@demo/api',
          type: 'module',
          dependencies: {
            '@demo/shared': 'workspace:*'
          }
        })
      )
      writeFileSync(
        join(appDir, 'src', 'index.ts'),
        [
          "import { GREETING } from '@demo/shared'",
          'const handler = (req: Request) => {',
          '  if (new URL(req.url).pathname === "/hello") {',
          '    return new Response(JSON.stringify({ msg: GREETING }), { status: 200, headers: { "content-type": "application/json" } })',
          '  }',
          '  return new Response("not found", { status: 404 })',
          '}',
          'export const app = { fetch: handler }',
          'export const devApp = { fetch: handler }'
        ].join('\n')
      )

      const wsPkgs = collectWorkspaceTsPackages(appDir)
      assert.deepEqual(wsPkgs, ['@demo/shared'])

      await buildStandaloneServer(appDir)
      const outPath = join(appDir, 'dist', 'server.mjs')
      assert.ok(existsSync(outPath), 'Expected dist/server.mjs to be generated')
      const bundled = readFileSync(outPath, 'utf8')
      assert.ok(bundled.includes('hello-from-workspace-ts'), 'Expected workspace TS package code to be bundled')
      assert.ok(!bundled.includes('from "@demo/shared"'), 'Expected @demo/shared import to be inlined')

      const port = await pickFreePort()
      const child = spawn(process.execPath, [outPath], {
        cwd: appDir,
        env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CORGE_USE_DEV_APP: 'true' },
        stdio: ['ignore', 'pipe', 'pipe']
      })

      try {
        let ready = false
        for (let i = 0; i < 40; i++) {
          try {
            const health = await fetch(`http://127.0.0.1:${port}/healthz`)
            if (health.status === 200) {
              assert.deepEqual(await health.json(), { ok: true })
              ready = true
              break
            }
          } catch {
            await new Promise((r) => setTimeout(r, 100))
          }
        }
        assert.ok(ready, 'Expected standalone server /healthz to respond 200')

        const hello = await fetch(`http://127.0.0.1:${port}/hello`)
        assert.equal(hello.status, 200)
        assert.deepEqual(await hello.json(), { msg: 'hello-from-workspace-ts' })
      } finally {
        child.kill('SIGTERM')
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve())
          setTimeout(() => {
            child.kill('SIGKILL')
            resolve()
          }, 2000).unref()
        })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
