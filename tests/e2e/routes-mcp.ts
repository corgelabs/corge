import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { apiJson, CORGE_CONFIG, CUSTOM_ROUTES, mcpCall, req, state, synthesizeDomainInput } from './helpers'

export const registerRoutesMcpSuite = (): void => {
  describe('5. Dynamic Custom Domain Endpoints (/api/*)', () => {
    test('Verify & execute all dynamically discovered custom domain routes (401 auth, 403 guard & 200 schema-validated execution)', async () => {
      assert.ok(state.discoveredDomainRoutes.length > 0, 'Expected at least 1 custom domain route from GET /api/routes')

      for (const route of state.discoveredDomainRoutes) {
        const localCfg = CUSTOM_ROUTES[route.id]
        assert.ok(localCfg, `Discovered route ${route.id} should exist in registered custom routes`)
        assert.ok(route.path.startsWith('/api/'))

        if (localCfg.auth !== 'public' && localCfg.auth !== 'none' && localCfg.auth !== false) {
          assert.equal((await req(route.path, { method: route.method }, `${route.id}:unauth`)).status, 401)
        }

        const props = route.inputSchema?.properties ?? {}
        if ('refs' in props || 'ref' in props) {
          const badPayload =
            'refs' in props
              ? { refs: ['otheruser_000000000000000000000000'] }
              : { ref: 'otheruser_000000000000000000000000' }
          const guardRes = await apiJson<{ error: string; code: string; status: number }>(
            route.path,
            {
              method: route.method,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(badPayload)
            },
            false,
            `${route.id}:guard`
          )
          assert.equal(guardRes.status, 403)
          assert.equal(guardRes.data.code, 'FORBIDDEN')
        }

        const validPayload = synthesizeDomainInput(route)
        const execRes = await apiJson<unknown>(
          route.path,
          {
            method: route.method,
            headers: { 'content-type': 'application/json' },
            ...(route.method !== 'GET' ? { body: JSON.stringify(validPayload) } : {})
          },
          false,
          `${route.id}:exec`
        )
        assert.equal(execRes.status, 200, `Custom domain route ${route.method} ${route.path} failed`)
        if (localCfg.output) {
          assert.equal(localCfg.output.safeParse(execRes.data).success, true, `Output validation failed for ${route.id}`)
        }
      }
    })
  })

  describe('6. MCP Server (/api/mcp Streamable HTTP JSON-RPC)', () => {
    let toolNames = new Set<string>()

    test('POST /api/mcp (initialize & tools/list) — handshake & tool discovery', async () => {
      const initResult = await mcpCall<{
        serverInfo: { name: string; version: string }
        capabilities: { tools?: Record<string, unknown> }
      }>('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'ai-sdk-e2e', version: '1.0.0' }
      })
      assert.equal(initResult.serverInfo.name, CORGE_CONFIG.appName)
      assert.notEqual(initResult.capabilities.tools, undefined)

      const toolsList = await mcpCall<{ tools: { name: string; description: string; inputSchema: unknown }[] }>(
        'tools/list'
      )
      toolNames = new Set(toolsList.tools.map((t) => t.name))
      assert.ok(toolNames.has('scan-attachment'))
      assert.ok(toolNames.has('process-attachments'))
    })

    test('POST /api/mcp (tools/call) — execute scan-attachment & process-attachments', async () => {
      const targetFixture = state.fixtures[0]!
      const targetRef = state.uploadedRefs.get(targetFixture.type)!
      const mcpScan = await mcpCall<{ content: { type: string; text: string }[]; isError?: boolean }>('tools/call', {
        name: 'scan-attachment',
        arguments: { ref: targetRef }
      })
      assert.equal(mcpScan.isError, undefined)
      const mcpScanOut = JSON.parse(mcpScan.content[0]!.text) as { type: string }
      assert.equal(mcpScanOut.type, targetFixture.type)

      const mcpProc = await mcpCall<{ content: { type: string; text: string }[]; isError?: boolean }>('tools/call', {
        name: 'process-attachments',
        arguments: { refs: [targetRef, state.uploadedRefs.get('other')!] }
      })
      assert.equal(mcpProc.isError, undefined)
      const mcpProcOut = JSON.parse(mcpProc.content[0]!.text) as { attachments: { ref: string }[] }
      assert.equal(mcpProcOut.attachments.length, 2)
    })

    test('POST /api/mcp (tools/call) — dynamically execute all custom domain MCP tools', async () => {
      for (const route of state.discoveredDomainRoutes) {
        const localCfg = CUSTOM_ROUTES[route.id]
        if (!localCfg?.mcp) continue
        const toolName = route.workflowName ?? route.id
        assert.ok(toolNames.has(toolName), `Expected custom domain MCP tool ${toolName} in tools/list`)

        const mcpDomainRes = await mcpCall<{ content: { type: string; text: string }[]; isError?: boolean }>(
          'tools/call',
          { name: toolName, arguments: synthesizeDomainInput(route) }
        )
        assert.equal(mcpDomainRes.isError, undefined)
        const parsedOut = JSON.parse(mcpDomainRes.content[0]!.text)
        if (localCfg.output) assert.equal(localCfg.output.safeParse(parsedOut).success, true)
      }
    })
  })
}
