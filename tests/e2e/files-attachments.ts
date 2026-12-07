import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Corge, corge } from '@corgelabs/corge'
import {
  ACTIVE_ATTACHMENT_TYPES,
  adminHeaders,
  apiJson,
  buildSimpleJpeg,
  CORGE_CONFIG,
  CUSTOM_ROUTES,
  ENV,
  postJson,
  req,
  sleep,
  SPAWN_LOCAL,
  state,
  userHeaders,
  type DiscoveredRouteItem,
  type RoutesIntrospectionResponse
} from './helpers'

export const registerFilesAttachmentsSuite = (): void => {
  describe('2. Files CRUD (/api/files, /api/files/:ref)', () => {
    test('POST /api/files & GET /api/files/:ref — validation (400), missing (404) & cross-tenant guard (403)', async () => {
      const badForm = new FormData()
      badForm.append('other', 'not-a-file')
      assert.equal(
        (await req('/api/files', { method: 'POST', headers: userHeaders(), body: badForm }, 'missing-file')).status,
        400
      )

      const badMimeForm = new FormData()
      badMimeForm.append('file', new File([new TextEncoder().encode('hello')], 'note.txt', { type: 'text/plain' }))
      assert.equal(
        (await req('/api/files', { method: 'POST', headers: userHeaders(), body: badMimeForm }, 'bad-mime')).status,
        400
      )

      assert.equal(
        (await req(`/api/files/${state.testAuthUserId}_000000000000000000000000`, { headers: userHeaders() }, 'missing-ref'))
          .status,
        404
      )
      assert.equal(
        (await req('/api/files/otheruser_000000000000000000000000', { headers: userHeaders() }, 'cross-tenant')).status,
        403
      )
    })

    test('POST /api/files, GET /api/files/:ref & GET /api/files/:ref?meta=true — upload, download & metadata across all fixtures', async () => {
      await Promise.all(
        state.fixtures.map(async (fixture) => {
          const form = new FormData()
          form.append('file', new File([Buffer.from(fixture.bytes)], fixture.filename, { type: fixture.mime }))
          const res = await req('/api/files', { method: 'POST', headers: userHeaders(), body: form }, fixture.filename)
          assert.equal(res.status, 200)
          const { ref } = (await res.json()) as { ref: string }
          assert.match(ref, new RegExp(`^${state.testAuthUserId}_[a-f0-9]{24}$`))
          state.uploadedRefs.set(fixture.type, ref)

          const getRes = await req(`/api/files/${ref}`, { headers: userHeaders() }, fixture.type)
          assert.equal(getRes.status, 200)
          assert.equal(getRes.headers.get('content-type'), fixture.mime)
          assert.ok((getRes.headers.get('cache-control') ?? '').includes('immutable'))
          assert.equal(new Uint8Array(await getRes.arrayBuffer()).byteLength, fixture.bytes.byteLength)

          const metaRes = await req(`/api/files/${ref}?meta=true`, { headers: userHeaders() }, `${fixture.type}:meta`)
          assert.equal(metaRes.status, 200)
          const meta = (await metaRes.json()) as { id: string; fileName: string; deleted: boolean; userId: string }
          assert.equal(meta.id, ref)
          assert.equal(meta.userId, state.testAuthUserId)
          assert.equal(meta.deleted, false)
        })
      )

      const sampleRef = state.uploadedRefs.get(state.fixtures[0]!.type)!
      const signedRes = await req(`/api/files/${sampleRef}?signed=true`, { headers: userHeaders() }, 'signed-download')
      assert.equal(signedRes.status, 200)
      const signedData = (await signedRes.json()) as { ref: string; url: string; expiresAt: string }
      assert.equal(signedData.ref, sampleRef)
      assert.ok(signedData.url.startsWith('https://storage.googleapis.com/'))
      assert.ok(Date.parse(signedData.expiresAt) > Date.now())

      const userCore = new Corge({ env: ENV, userId: state.testAuthUserId, role: 'user' })
      const signedUp = await userCore.files.getSignedUploadUrl({
        name: 'direct-upload.pdf',
        type: 'application/pdf',
        sha256: 'a'.repeat(64)
      })
      assert.equal(signedUp.ref, `${state.testAuthUserId}_${'a'.repeat(24)}`)
      assert.equal(signedUp.deduplicated, false)
      assert.ok(signedUp.url.startsWith('https://storage.googleapis.com/'))
      assert.ok(Date.parse(signedUp.expiresAt) > Date.now())
    })

    test('GET /api/files & POST /api/files — list files & verify SHA-256 deduplication', async () => {
      const listFilesRes = await req('/api/files', { headers: userHeaders() })
      assert.equal(listFilesRes.status, 200)
      const listedFiles = (await listFilesRes.json()) as { id: string }[]
      assert.ok(listedFiles.length >= state.fixtures.length)

      const firstFixture = state.fixtures[0]!
      const dupForm = new FormData()
      dupForm.append('file', new File([Buffer.from(firstFixture.bytes)], firstFixture.filename, { type: firstFixture.mime }))
      const dupRes = await req('/api/files', { method: 'POST', headers: userHeaders(), body: dupForm }, 'dedupe')
      assert.equal(dupRes.status, 200)
      const { ref: dupRef } = (await dupRes.json()) as { ref: string }
      assert.equal(dupRef, state.uploadedRefs.get(firstFixture.type)!)
    })

    test('DELETE /api/files/:ref & POST /api/files — soft-delete file, verify 404 & restore on re-upload', async () => {
      const tempBytes = buildSimpleJpeg(24)
      const tempForm = new FormData()
      tempForm.append('file', new File([Buffer.from(tempBytes)], 'disposable.jpeg', { type: 'image/jpeg' }))
      const tempUp = await req('/api/files', { method: 'POST', headers: userHeaders(), body: tempForm }, 'disposable')
      assert.equal(tempUp.status, 200)
      const { ref: disposableRef } = (await tempUp.json()) as { ref: string }

      const delRes = await req(`/api/files/${disposableRef}`, { method: 'DELETE', headers: userHeaders() }, 'soft-del')
      assert.equal(delRes.status, 200)
      assert.deepEqual(await delRes.json(), { ref: disposableRef, deleted: true })

      assert.equal((await req(`/api/files/${disposableRef}`, { headers: userHeaders() }, 'after-del')).status, 404)

      const restoreForm = new FormData()
      restoreForm.append('file', new File([Buffer.from(tempBytes)], 'disposable.jpeg', { type: 'image/jpeg' }))
      assert.equal(
        (await req('/api/files', { method: 'POST', headers: userHeaders(), body: restoreForm }, 'restore')).status,
        200
      )
      assert.equal((await req(`/api/files/${disposableRef}`, { headers: userHeaders() }, 'after-restore')).status, 200)
      await req(`/api/files/${disposableRef}`, { method: 'DELETE', headers: userHeaders() }, 'cleanup-disposable')
    })
  })

  describe('3. Route Catalog & Attachment Scanning (/api/routes, /api/scan-attachment)', () => {
    test('GET /api/routes & GET /api/routes?format=md — verify all corge/domain routes & deterministic API_CONTRACT.md introspection', async () => {
      const catalogRes = await apiJson<RoutesIntrospectionResponse>('/api/routes', {}, true)
      assert.equal(catalogRes.status, 200)

      const routeList = catalogRes.data.routes as DiscoveredRouteItem[]
      assert.equal(catalogRes.data.appName, CORGE_CONFIG.appName)
      assert.ok(catalogRes.data.collections && 'chat' in catalogRes.data.collections)
      assert.ok('user_auth_meta' in catalogRes.data.collections!)
      assert.ok('auth_tokens' in catalogRes.data.collections!)
      assert.ok('email_log' in catalogRes.data.collections!)
      assert.ok('email_suppression' in catalogRes.data.collections!)

      const registeredIds = new Set(routeList.map((r) => r.id))
      for (const coreId of Object.keys(corge.internals.context.routeDefaults)) {
        assert.ok(registeredIds.has(coreId), `Expected corge route ${coreId} in GET /api/routes`)
      }

      state.discoveredDomainRoutes = routeList.filter((r) => !(r.id in corge.internals.context.routeDefaults))
      assert.equal(state.discoveredDomainRoutes.length, Object.keys(CUSTOM_ROUTES).length)

      const mdRes = await req('/api/routes?format=md', { headers: adminHeaders() }, 'routes-md')
      assert.equal(mdRes.status, 200)
      assert.ok((mdRes.headers.get('content-type') ?? '').includes('text/markdown'))
      const mdText = await mdRes.text()
      assert.ok(mdText.includes(`# API Contract & Schema Reference — ${CORGE_CONFIG.appName}`))
      for (const expectedRoute of [
        'POST /api/auth/sign-in/social',
        'POST /api/auth/email/send-verification',
        'POST /api/auth/email/verify',
        'POST /api/auth/password/forgot',
        'POST /api/auth/password/reset',
        'POST /api/auth/recovery-email/set',
        'POST /api/auth/recovery-email/verify',
        'POST /api/auth/account-recovery/initiate',
        'POST /api/auth/account-recovery/complete',
        'POST /api/emails/send',
        'POST /api/emails/batch',
        'GET /api/emails/logs',
        'POST /api/emails/webhooks/:provider'
      ]) {
        assert.ok(mdText.includes(expectedRoute))
      }
    })

    test('POST /api/scan-attachment — OCR, classify & extract structured fields for 1 single attachment', async () => {
      const singleFixture = state.fixtures[0]!
      const ref = state.uploadedRefs.get(singleFixture.type)!
      const { status, data: scan } = await postJson<{
        type: string
        confidence: number
        fields: Record<string, unknown>
        markdown: string
      }>('/api/scan-attachment', { ref }, { label: singleFixture.type })
      assert.equal(status, 200)
      assert.equal(scan.type, singleFixture.type)
      assert.ok(scan.confidence > 0)
      assert.ok(scan.markdown.length > 0)
      assert.deepEqual(Object.keys(scan.fields).sort(), singleFixture.expectedKeys)
      if (singleFixture.schema) assert.equal(singleFixture.schema.safeParse(scan.fields).success, true)
    })

    test('POST /api/scan-attachment — verify Firestore scan cache short-circuit & negative caching (scanError)', async () => {
      const sampleFixture = state.fixtures[0]!
      const sampleRef = state.uploadedRefs.get(sampleFixture.type)!
      const cachedRes = await postJson<{ type: string; fields: Record<string, unknown>; markdown: string }>(
        '/api/scan-attachment',
        { ref: sampleRef },
        { label: 'cached' }
      )
      assert.equal(cachedRes.status, 200)
      assert.equal(cachedRes.data.type, sampleFixture.type)
      assert.deepEqual(Object.keys(cachedRes.data.fields).sort(), sampleFixture.expectedKeys)

      const corruptedBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\n%%EOF-CORRUPTED')
      const badForm = new FormData()
      badForm.append('file', new File([Buffer.from(corruptedBytes)], 'corrupted.pdf', { type: 'application/pdf' }))
      const upBadRes = await req('/api/files', { method: 'POST', headers: userHeaders(), body: badForm }, 'corrupted-pdf')
      assert.equal(upBadRes.status, 200)
      const { ref: corruptedRef } = (await upBadRes.json()) as { ref: string }

      const scanBadRes = await postJson<{ error: string; code: string }>(
        '/api/scan-attachment',
        { ref: corruptedRef },
        { label: 'scan-corrupted' }
      )
      assert.equal(scanBadRes.status, 400)
      assert.ok(scanBadRes.data.error.length > 10)

      const badMetaRes = await apiJson<{
        id: string
        scanError?: { status: string; reason: string; agentHint: string }
      }>(`/api/files/${corruptedRef}?meta=true`, {}, false, 'corrupted-meta')
      assert.equal(badMetaRes.status, 200)
      assert.equal(badMetaRes.data.scanError?.status, 'unparseable')
      assert.ok((badMetaRes.data.scanError?.agentHint ?? '').length > 10)

      const t0 = performance.now()
      const shortCircuitBatch = await postJson<{
        attachments: { ref: string; scan?: { type: string }; error?: string }[]
      }>(
        '/api/process-attachments',
        { refs: [sampleRef, corruptedRef] },
        { label: 'negative-cache-short-circuit' }
      )
      const elapsedMs = performance.now() - t0
      assert.equal(shortCircuitBatch.status, 200)
      assert.equal(shortCircuitBatch.data.attachments[0]?.scan?.type, sampleFixture.type)
      assert.equal(shortCircuitBatch.data.attachments[1]?.error, badMetaRes.data.scanError?.agentHint)
      assert.ok(elapsedMs < 1500)

      await req(`/api/files/${corruptedRef}`, { method: 'DELETE', headers: userHeaders() }, 'cleanup-corrupted')
    })
  })

  describe('4. Batch Attachment Processing & Async Task Lifecycle (/api/process-attachments, /api/tasks/:taskId)', () => {
    test('POST /api/process-attachments — 20-shard parallel fan-out across all attachment types + other.jpeg', async () => {
      const allRefs = state.fixtures.map((f) => state.uploadedRefs.get(f.type)!)
      assert.equal(allRefs.length, Object.keys(ACTIVE_ATTACHMENT_TYPES).length + 1)

      const t0 = performance.now()
      const procRes = await postJson<{
        attachments: {
          ref: string
          scan?: { type: string; confidence: number; fields: Record<string, unknown>; markdown: string }
          error?: string
        }[]
      }>('/api/process-attachments', { refs: allRefs }, { label: `all-${allRefs.length}-attachments` })
      const elapsedMs = performance.now() - t0
      assert.equal(procRes.status, 200)
      assert.ok(elapsedMs < 20_000, `Expected parallel fan-out < 20s, took ${Math.round(elapsedMs)}ms`)
      assert.equal(procRes.data.attachments.length, allRefs.length)
      procRes.data.attachments.forEach((item, idx) => {
        const fixture = state.fixtures[idx]!
        assert.equal(item.ref, allRefs[idx]!)
        assert.equal(item.error, undefined)
        assert.ok(item.scan)
        assert.equal(item.scan.type, fixture.type)
        assert.ok(item.scan.confidence > 0)
        assert.ok(item.scan.markdown.length > 0)
        assert.deepEqual(Object.keys(item.scan.fields).sort(), fixture.expectedKeys)
        if (fixture.schema) assert.equal(fixture.schema.safeParse(item.scan.fields).success, true)
      })
    })

    test('POST /api/process-attachments — partial error isolation with missing ref', async () => {
      const firstRef = state.uploadedRefs.get(state.fixtures[0]!.type)!
      const missingRef = `${state.testAuthUserId}_000000000000000000000000`
      const partialErrRes = await postJson<{
        attachments: { ref: string; scan?: { type: string }; error?: string }[]
      }>('/api/process-attachments', { refs: [firstRef, missingRef] }, { label: 'partial-error' })
      assert.equal(partialErrRes.status, 200)
      assert.equal(partialErrRes.data.attachments[0]?.scan?.type, state.fixtures[0]!.type)
      assert.equal(typeof partialErrRes.data.attachments[1]?.error, 'string')
    })

    test('POST /api/process-attachments?wait=false — async dispatch (202 Accepted)', async () => {
      const allRefs = state.fixtures.map((f) => state.uploadedRefs.get(f.type)!)
      const asyncRes = await postJson<{ taskId: string; status: string; pollUrl: string }>(
        '/api/process-attachments?wait=false',
        { refs: allRefs.slice(0, 2) },
        { headers: { prefer: 'respond-async' }, label: 'respond-async' }
      )
      assert.equal(asyncRes.status, 202)
      assert.equal(asyncRes.headers.get('preference-applied'), 'respond-async')
      assert.ok(asyncRes.data.taskId.length > 5)
      assert.equal(asyncRes.data.pollUrl, `/api/tasks/${asyncRes.data.taskId}`)
      state.asyncTaskId = asyncRes.data.taskId
    })

    test('POST /api/tasks/:taskId/signal — send signal to task', async () => {
      const sigRes = await postJson<{ taskId: string; signaled: boolean }>(
        `/api/tasks/${state.asyncTaskId}/signal`,
        { signal: 'ping', payload: { ok: true } },
        { label: 'signal' }
      )
      assert.equal(sigRes.status, 200)
      assert.deepEqual(sigRes.data, { taskId: state.asyncTaskId, signaled: true })
    })

    test('GET /api/tasks/:taskId?envelope=true — poll task status until completed', async () => {
      let taskCompleted = false
      const maxPolls = SPAWN_LOCAL ? 60 : 120
      const pollDelayMs = SPAWN_LOCAL ? 100 : 250
      for (let i = 0; i < maxPolls; i++) {
        const pollRes = await apiJson<{ status?: string; response?: { attachments: unknown[] } }>(
          `/api/tasks/${state.asyncTaskId}?envelope=true`,
          {},
          false,
          `poll-${i + 1}`
        )
        if (pollRes.status === 200 && pollRes.data.status === 'completed') {
          assert.equal(pollRes.data.response?.attachments.length, 2)
          taskCompleted = true
          break
        }
        await sleep(pollDelayMs)
      }
      assert.equal(taskCompleted, true)
    })

    test('DELETE /api/tasks/:taskId — cancel task endpoint', async () => {
      const cancelRes = await apiJson<{ taskId: string; status: string }>(
        `/api/tasks/${state.asyncTaskId}`,
        { method: 'DELETE' },
        false,
        'cancel'
      )
      assert.equal(cancelRes.status, 200)
      assert.deepEqual(cancelRes.data, { taskId: state.asyncTaskId, status: 'cancelled' })
    })
  })
}
