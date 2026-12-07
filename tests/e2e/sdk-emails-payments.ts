import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { z } from 'zod'
import { corge, useCorge } from '@corgelabs/corge'
import {
  adminHeaders, apiJson, CORGE_CONFIG, ENV, postJson, postRaw, req, sleep, SPAWN_LOCAL, state, TARGET_IS_DEV,
  userHeaders
} from './helpers'

const defineCollection = corge.define.collection

export const registerSdkEmailsPaymentsSuite = (): void => {
  describe('9. Corge SDK Primitives, Sign-Out, GDPR Erase & Zero-Leftover Verification', () => {
    test('Step runner durable replay checkpointing & per-step rollback', async () => {
      const steps: Record<string, unknown> = {}
      let ocrRuns = 0
      let classifyRuns = 0
      let extractRuns = 0
      let rolledBackStep = ''
      const runPipeline = async (failExtract: boolean) => {
        const step = corge.internals.workflows.createStepRunner('rest', undefined, steps)
        try {
          const ocr = await step('ocr', async () => (++ocrRuns, 'OCR_TEXT'))
          const classify = await step('classify', async () => (++classifyRuns, { type: 'passport', ocr }))
          await step('temp-write', { fn: async () => 'temp-val', rollback: async (v) => { rolledBackStep = v } })
          return await step('extract', async () => {
            ++extractRuns
            if (failExtract) throw new Error('Transient extract failure')
            return { passportNumber: 'P123', classifyType: classify.type }
          })
        } catch (e) {
          await step.compensate()
          throw e
        }
      }
      await assert.rejects(() => runPipeline(true), /Transient extract failure/)
      assert.equal(ocrRuns, 1)
      assert.equal(classifyRuns, 1)
      assert.equal(extractRuns, 1)
      assert.equal(rolledBackStep, 'temp-val')
      assert.equal('temp-write' in steps, false)

      const replayOut = await runPipeline(false)
      assert.deepEqual(replayOut, { passportNumber: 'P123', classifyType: 'passport' })
      assert.equal(ocrRuns, 1)
      assert.equal(classifyRuns, 1)
      assert.equal(extractRuns, 2)
    })

    test('allWithRollback parallel sibling compensation', async () => {
      let rolledBackLegA = ''
      let rolledBackLegB = ''
      await assert.rejects(
        () =>
          corge.internals.workflows.allWithRollback([
            { fn: async () => 'legA-committed', rollback: async (val) => { rolledBackLegA = val } },
            { fn: async () => 'legB-committed', rollback: async (val) => { rolledBackLegB = val } },
            { fn: async () => { throw new Error('legC-failed') } }
          ]),
        /legC-failed/
      )
      assert.equal(rolledBackLegA, 'legA-committed')
      assert.equal(rolledBackLegB, 'legB-committed')
    })

    test('Universal Auth-User Collection Connector (1:1 & M:N), updateEntry validation, cursor pagination & cascadeEraseUserCollections', async () => {
      corge.internals.registry.registerCollections({
        test_profile: defineCollection({
          name: 'test_profile', schema: z.object({ bio: z.string(), age: z.number().optional() }), userRelation: { type: '1:1' }
        }),
        test_shared_org: defineCollection({
          name: 'test_shared_org', schema: z.object({ name: z.string(), userIds: z.array(z.string()) }),
          userRelation: { type: 'M:N', userIdsField: 'userIds', deleteWhenEmpty: true }
        })
      })
      const connectorUid = `conn_${Date.now().toString(36).padEnd(15, 'x').slice(0, 15)}`
      try {
        const profileDoc = await corge.db.create('test_profile', { id: connectorUid, bio: 'E2E Profile', age: 30 })
        await assert.rejects(
          () => corge.db.update('test_profile', connectorUid, { age: 'not-a-number' as unknown as number }),
          /ZodError|expected number/i
        )
        const originalCreatedAt = profileDoc.createdAt
        await corge.db.update('test_profile', connectorUid, {
          id: 'hacked_id', createdAt: new Date(0), bio: 'Updated Bio'
        } as Record<string, unknown>)
        const updatedProfile = await corge.db.read('test_profile', connectorUid)
        assert.equal(updatedProfile?.id, connectorUid)
        assert.equal(updatedProfile?.bio, 'Updated Bio')
        assert.equal(updatedProfile?.age, 30)
        assert.equal(updatedProfile?.createdAt.getTime(), originalCreatedAt.getTime())

        const sharedOrg = await corge.db.create('test_shared_org', { name: 'Shared Org 1', userIds: [connectorUid] })
        const sharedOrg2 = await corge.db.create('test_shared_org', { name: 'Shared Org 2', userIds: [connectorUid] })
        const deletedOrg = await corge.db.create('test_shared_org', { name: 'Deleted Org', userIds: [connectorUid] })
        await corge.db.delete('test_shared_org', deletedOrg.id)

        assert.equal(await corge.db.canAccess('test_profile', profileDoc, connectorUid), true)
        assert.equal(await corge.db.canAccess('test_shared_org', sharedOrg, connectorUid), true)

        const page1 = await corge.db.listPage('test_shared_org', { userId: connectorUid, limit: 1 })
        assert.equal(page1.items.length, 1)
        assert.ok(page1.nextCursor)
        const page2 = await corge.db.list('test_shared_org', { userId: connectorUid, limit: 1, cursor: page1.nextCursor })
        assert.equal(page2.length, 1)
        assert.notEqual(page1.items[0]?.id, page2[0]?.id)
        assert.equal((await corge.db.list('test_shared_org', { userId: connectorUid })).length, 2)

        const cascadeRes = await corge.internals.registry.cascadeEraseUserCollections(
          connectorUid, corge.internals.workflows.createStepRunner('rest')
        )
        assert.equal(cascadeRes.erasedCollections.test_profile, 1)
        assert.equal(cascadeRes.erasedCollections.test_shared_org, 3)
        assert.equal(await corge.db.read('test_profile', connectorUid, true), undefined)
        for (const id of [sharedOrg.id, sharedOrg2.id, deletedOrg.id]) {
          assert.equal(await corge.db.read('test_shared_org', id, true), undefined)
        }
      } finally {
        await corge.internals.registry
          .cascadeEraseUserCollections(connectorUid, corge.internals.workflows.createStepRunner('rest'))
          .catch(() => {})
        corge.internals.registry.unregisterCollections(['test_profile', 'test_shared_org'])
      }
    })

    test('Workflow NOT_FOUND error propagation & child workflow context inheritance', async () => {
      const prevRuntime = corge.internals.workflows.getRuntime()
      const tempRegistry = {
        ...prevRuntime.registry,
        'child-echo-context': {
          mode: 'workflow' as const, deadlineSeconds: 60,
          runTask: async (_input: unknown) => {
            const active = useCorge()
            return { userId: active.userId, userRole: active.role, isDev: active.env.isDev }
          }
        },
        'fail-not-found-doc': {
          mode: 'workflow' as const, deadlineSeconds: 60,
          runTask: async () => {
            throw new Error('5 NOT_FOUND: Document projects/test/databases/default/documents/missing/123 does not exist')
          }
        }
      }
      corge.internals.workflows.registerRuntime(tempRegistry)

      try {
        const parentStep = corge.internals.workflows.createStepRunner('rest')
        const childResult = await corge.internals.context.run(
          { env: ENV, userId: state.testAuthUserId, role: 'user', step: parentStep },
          () => parentStep.invoke<{ ping: string }, { userId: string; userRole: string; isDev: boolean }>('call-child', 'child-echo-context', { ping: 'ok' })
        )
        assert.equal(childResult.userId, state.testAuthUserId)
        assert.equal(childResult.userRole, 'user')
        assert.equal(childResult.isDev, true)

        const nfDocRef = corge.db.firestore(true).collection('_tasks').doc()
        const nowIso = new Date().toISOString()
        await nfDocRef.set({
          taskId: nfDocRef.id, workflowName: 'fail-not-found-doc', status: 'running', params: {}, steps: {},
          userId: state.testAuthUserId, userRole: 'user', keepAlive: true, createdAt: nowIso, updatedAt: nowIso
        })
        await corge.internals.workflows.execute(
          { taskId: nfDocRef.id, workflowName: 'fail-not-found-doc', params: {}, isDev: true }, tempRegistry
        )
        const nfTaskDoc = await nfDocRef.get()
        assert.equal(nfTaskDoc.data()?.status, 'errored')
        assert.ok(String(nfTaskDoc.data()?.error ?? '').includes('NOT_FOUND'))
        await nfDocRef.delete()
      } finally {
        corge.internals.workflows.registerRuntime(prevRuntime.registry)
      }
    })

    test('singleflight tenant-scoped isolation, global coalescing & acquireHttpLimit (429 Retry-After)', async () => {
      let sfRuns = 0
      const sfResults = await Promise.all(
        Array.from({ length: 5 }, () =>
          corge.internals.resilience.singleflight('test-sf-key', async () => (++sfRuns, await sleep(20), 'coalesced-value'))
        )
      )
      assert.equal(sfRuns, 1)
      assert.deepEqual(sfResults, Array(5).fill('coalesced-value'))

      let tenantRuns = 0
      const runScopedSf = (userId: string, key: string, opts?: { scope: 'global' }, inc?: () => void) =>
        corge.internals.context.run({ env: ENV, userId, role: 'user' }, () =>
          useCorge().internals.resilience.singleflight(key, async () => (inc?.(), await sleep(20), useCorge().userId), opts)
        )
      const [tenantA, tenantB] = await Promise.all([
        runScopedSf('tenant_user_a', 'shared-op', undefined, () => { ++tenantRuns }),
        runScopedSf('tenant_user_b', 'shared-op', undefined, () => { ++tenantRuns })
      ])
      assert.equal(tenantRuns, 2)
      assert.equal(tenantA, 'tenant_user_a')
      assert.equal(tenantB, 'tenant_user_b')

      let globalRuns = 0
      const [globalA, globalB] = await Promise.all([
        runScopedSf('tenant_user_a', 'global-op', { scope: 'global' }, () => { ++globalRuns }),
        runScopedSf('tenant_user_b', 'global-op', { scope: 'global' }, () => { ++globalRuns })
      ])
      assert.equal(globalRuns, 1)
      assert.equal(globalA, CORGE_CONFIG.auth.adminUserId)
      assert.equal(globalB, CORGE_CONFIG.auth.adminUserId)

      const rateKey = `test-limit-${Date.now()}`
      corge.internals.resilience.acquireHttpLimit(rateKey, 2, 60_000)
      corge.internals.resilience.acquireHttpLimit(rateKey, 2, 60_000)
      try {
        corge.internals.resilience.acquireHttpLimit(rateKey, 2, 60_000)
        assert.fail('Should have thrown 429')
      } catch (err: unknown) {
        const res = (err as { getResponse: () => Response }).getResponse()
        assert.equal(res.status, 429)
        assert.ok(Number(res.headers.get('retry-after')) > 0)
        const body = (await res.json()) as { code: string; retryAfterMs: number }
        assert.equal(body.code, 'RATE_LIMITED')
        assert.ok(body.retryAfterMs > 0)
      }

      const corgeBarrel = (await import('@corgelabs/corge')) as Record<string, unknown>
      const forbiddenExports = [
        'decideService', 'visionService', 'processAttachments', 'createEntry', 'readEntry', 'listEntries',
        'withCircuitBreaker', 'getDb', 'getBucket', 'runWithCorge', 'CORGE_CONFIG', 'getSecrets', 'loadGcpSecrets'
      ]
      for (const sym of forbiddenExports) {
        assert.equal(sym in corgeBarrel, false, `@corgelabs/corge must not leak internal symbol ${sym}`)
      }
      assert.equal(Object.keys(corge).includes('internals'), false, 'corge.internals must be non-enumerable')
      assert.deepEqual(Object.keys(corge.internals).sort(), [
        'auth', 'cloud', 'code', 'context', 'emails', 'payments', 'registry', 'resilience', 'webhooks', 'workflows'
      ])
    })

    test('POST /api/emails/send, POST /api/emails/batch, GET /api/emails/logs & POST /api/emails/webhooks/:provider — E2E email routes, templates, attachments & suppression', async () => {
      let expectedLogId = ''
      if (SPAWN_LOCAL) {
        corge.internals.registry.registerEmailTemplates(
          corge.define.emailTemplates({
            e2e_summary: {
              description: 'E2E summary notification',
              variables: z.object({ title: z.string(), count: z.number() }),
              subject: '[E2E] {{title}}',
              html: '<p>{{title}}: <strong>{{count}}</strong> items processed.</p>'
            }
          })
        )

        const firstRef = state.uploadedRefs.get(state.fixtures[0]!.type)!
        const baseEmail = {
          to: 'e2e-recipient@test.local', template: 'e2e_summary',
          variables: { title: 'Batch Scan', count: state.fixtures.length }, idempotencyKey: `e2e_email_${Date.now()}`
        }
        const sendRes1 = await postJson<{ emailId: string; status: string; provider: string; deduplicated?: boolean }>(
          '/api/emails/send',
          { ...baseEmail, attachments: [{ filename: 'fixture.pdf', fileRef: firstRef }] },
          { admin: true, label: 'emails-send-1' }
        )
        assert.equal(sendRes1.status, 200)
        assert.equal(sendRes1.data.status, 'sent')
        assert.equal(sendRes1.data.deduplicated, undefined)

        const directDedup = await corge.emails.send(baseEmail, { userId: state.testAuthUserId })
        assert.equal(directDedup.emailId, sendRes1.data.emailId)
        assert.equal(directDedup.deduplicated, true)

        await corge.db.hardDelete('email_log', sendRes1.data.emailId, { bypassRbac: true })

        expectedLogId = (
          await corge.emails.send(
            { to: 'user-scoped@test.local', template: 'e2e_summary', variables: { title: 'User Scoped', count: 1 } },
            { userId: state.testAuthUserId }
          )
        ).emailId

        const batchRes = await postJson<{ total: number; sent: number; failed: number; results: { emailId: string; status: string }[] }>(
          '/api/emails/batch',
          {
            emails: [
              { to: 'batch-a@test.local', subject: 'Batch A', text: 'Hello A' },
              { to: 'batch-b@test.local', subject: 'Batch B', text: 'Hello B' }
            ]
          },
          { admin: true, label: 'emails-batch' }
        )
        assert.equal(batchRes.status, 200)
        assert.equal(batchRes.data.total, 2)
        assert.equal(batchRes.data.sent, 2)
        await Promise.all(
          batchRes.data.results.map((r) => corge.db.hardDelete('email_log', r.emailId, { bypassRbac: true }))
        )
      }

      const logsRes = await apiJson<{ id: string; to: string; userId: string }[]>(
        `/api/emails/logs?userId=${state.testAuthUserId}&limit=20`, {}, true, 'emails-logs'
      )
      assert.equal(logsRes.status, 200)
      if (expectedLogId) assert.ok(logsRes.data.some((l) => l.id === expectedLogId))
      else assert.ok(Array.isArray(logsRes.data))

      const nowSec = String(Math.floor(Date.now() / 1000))
      const [badResendWh, badPostmarkWh, badMailtrapWh] = await Promise.all([
        postRaw('/api/emails/webhooks/resend', { type: 'email.delivered', data: { email_id: 'dev_123' } }, {
          headers: { 'svix-id': 'msg_bad', 'svix-timestamp': nowSec, 'svix-signature': 'v1,bad_sig' },
          label: 'emails-webhook-resend-invalid'
        }),
        postRaw('/api/emails/webhooks/postmark', { RecordType: 'Delivery', MessageID: 'pm_123' }, {
          headers: { 'x-postmark-webhook-secret': 'invalid_secret' },
          label: 'emails-webhook-postmark-invalid'
        }),
        postRaw('/api/emails/webhooks/mailtrap', { events: [{ event: 'delivery', message_id: 'mt_123' }] }, {
          headers: { 'mailtrap-signature': '0'.repeat(64) },
          label: 'emails-webhook-mailtrap-invalid'
        })
      ])
      assert.equal(badResendWh.status, 401)
      assert.equal(badPostmarkWh.status, 401)
      assert.equal(badMailtrapWh.status, 401)
    })

    test('GET /api/payments/status, POST /api/payments/subscribe, POST /api/payments/checkout, POST /api/payments/charge & POST /api/payments/webhooks/:provider — E2E payment routes & usage metering', async () => {
      if (SPAWN_LOCAL) {
        corge.internals.registry.registerPlans(
          corge.define.plans({
            free: { name: 'Free Plan', interval: 'free', amount: 0, quota: { aiTokens: 100_000 } },
            pro: {
              name: 'Pro Plan', interval: 'month', amount: 2_900, currency: 'usd',
              quota: { aiTokens: 1_000_000, overage: { enabled: true } }
            }
          })
        )
        corge.internals.registry.registerProducts(
          corge.define.products({
            e2e_token_pack: { name: 'E2E 5,000 Token Pack', amount: 500, currency: 'usd', grants: { aiTokens: 5_000, credits: 5 } }
          })
        )

        const subRes = await postJson<{ subscriptionId: string; planId: string; status: string }>(
          '/api/payments/subscribe', { plan: 'free' }, { label: 'payments-subscribe' }
        )
        assert.equal(subRes.status, 200)
        assert.equal(subRes.data.planId, 'free')
        assert.equal(subRes.data.status, 'active')

        const forbiddenCustomRes = await postJson<{ code?: string }>(
          '/api/payments/checkout',
          { custom: { name: 'E2E Custom Add-on', amount: 1_500, currency: 'usd' } },
          { label: 'payments-checkout-custom-403' }
        )
        assert.equal(forbiddenCustomRes.status, 403)
        assert.equal(forbiddenCustomRes.data.code, 'FORBIDDEN')

        const chkRes = await postJson<{ checkoutId: string; url: string; provider: string }>(
          '/api/payments/checkout', { product: 'e2e_token_pack' }, { label: 'payments-checkout' }
        )
        assert.equal(chkRes.status, 200)
        assert.ok(chkRes.data.checkoutId)
        assert.ok(chkRes.data.url.startsWith('http'))

        const chargeBody = { product: 'e2e_token_pack', idempotencyKey: 'e2e-charge-idem-1' }
        const chargeRes = await postJson<{ chargeId: string; status: string; amount: number }>(
          '/api/payments/charge', chargeBody, { label: 'payments-charge' }
        )
        assert.equal(chargeRes.status, 200)
        assert.equal(chargeRes.data.amount, 500)

        const retryChargeRes = await postJson<{ chargeId: string; status: string; amount: number }>(
          '/api/payments/charge', chargeBody, { label: 'payments-charge-retry' }
        )
        assert.equal(retryChargeRes.status, 200)
        assert.equal(retryChargeRes.data.chargeId, chargeRes.data.chargeId)

        await corge.payments.recordUsage(
          { metric: 'ai_tokens', amount: 250, model: 'e2e-test-model' }, { userId: state.testAuthUserId }
        )
      }

      const statusRes = await apiJson<{
        subscription: { userId: string; planId: string; status: string; bonusAiTokens?: number; credits?: number }
        usage: { userId: string; aiTokensUsed: number; aiTokensLimit?: number | null }
      }>('/api/payments/status', {}, false, 'payments-status')
      assert.equal(statusRes.status, 200)
      assert.equal(statusRes.data.subscription.userId, state.testAuthUserId)
      if (SPAWN_LOCAL) {
        assert.equal(statusRes.data.subscription.planId, 'free')
        assert.equal(statusRes.data.subscription.credits, 5, 'Expected idempotent charge retry to grant credits only once')
        assert.ok(statusRes.data.usage.aiTokensUsed >= 0)
      }

      const nowSec = Math.floor(Date.now() / 1000)
      const [badStripeWhRes, badPaddleWhRes] = await Promise.all([
        postRaw('/api/payments/webhooks/stripe', { id: 'evt_bad_e2e', type: 'checkout.session.completed' }, {
          headers: { 'stripe-signature': `t=${nowSec},v1=invalid` },
          label: 'payments-webhook-stripe-invalid'
        }),
        postRaw('/api/payments/webhooks/paddle', { event_id: 'evt_bad_pdl', event_type: 'transaction.completed' }, {
          headers: { 'paddle-signature': `ts=${nowSec};h1=invalid` },
          label: 'payments-webhook-paddle-invalid'
        })
      ])
      assert.equal(badStripeWhRes.status, 401)
      assert.equal(badPaddleWhRes.status, 401)
    })

    test('DELETE /api/files/:ref & POST /api/auth/sign-out — soft-delete all files & revoke session', async () => {
      await Promise.all(
        [...state.uploadedRefs.values()].map(async (ref) => {
          assert.equal((await req(`/api/files/${ref}`, { method: 'DELETE', headers: userHeaders() }, 'soft-del')).status, 200)
        })
      )
      const firstRef = state.uploadedRefs.get(state.fixtures[0]!.type)!
      assert.equal((await req(`/api/files/${firstRef}`, { headers: adminHeaders() }, 'verify-404')).status, 404)
      assert.equal((await postRaw('/api/auth/sign-out', {}, { headers: userHeaders() })).status, 200)
      assert.equal((await req('/api/auth/session', { headers: userHeaders() }, 'revoked-cookie')).status, 401)
    })

    test('POST /api/erase-user & Final Zero-Leftover Verification (Auth, Firestore file/chat/_tasks & Cloud Storage)', async () => {
      const eraseRes = await postJson<{
        userId: string; erasedFiles: number; erasedChats: number; erasedUser: boolean
      }>('/api/erase-user', { userId: state.testAuthUserId, backupBeforeErase: false }, { admin: true })
      assert.equal(eraseRes.status, 200)
      assert.equal(eraseRes.data.userId, state.testAuthUserId)
      assert.ok(eraseRes.data.erasedFiles >= state.fixtures.length)
      assert.ok(eraseRes.data.erasedChats >= 2)
      assert.equal(eraseRes.data.erasedUser, true)
      state.userErased = true

      const db = corge.db.firestore(TARGET_IS_DEV)
      const uid = state.testAuthUserId
      const docCollections = ['user_auth_meta', 'payment_customer'] as const
      const queryCollections = [
        'auth_tokens', 'file', 'chat', '_tasks', 'email_log', 'payment_usage', 'payment_transaction'
      ] as const
      const [authUser, docSnaps, querySnaps, chatMsgs, [storageBlobs]] = await Promise.all([
        corge.auth.getUser(uid),
        Promise.all(docCollections.map((col) => db.collection(col).doc(uid).get())),
        Promise.all(queryCollections.map((col) => db.collection(col).where('userId', '==', uid).get())),
        db.collectionGroup('messages').where('userId', '==', uid).get(),
        corge.files.bucket(TARGET_IS_DEV).getFiles({ prefix: `${uid}_` })
      ])
      assert.equal(authUser, undefined, 'Expected user to be completely deleted from Firebase Auth')
      docCollections.forEach((col, i) => assert.equal(docSnaps[i]!.exists, false, `Expected 0 leftover ${col} doc in Firestore`))
      queryCollections.forEach((col, i) => assert.equal(querySnaps[i]!.size, 0, `Expected 0 leftover ${col} docs in Firestore`))
      assert.equal(chatMsgs.size, 0, 'Expected 0 leftover chat message subcollection docs in Firestore')
      assert.equal(storageBlobs.length, 0, 'Expected 0 leftover blobs in Cloud Storage')
    })
  })
}
