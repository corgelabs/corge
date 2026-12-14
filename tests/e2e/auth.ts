import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { describe, test } from 'node:test'
import { corge } from '@corgelabs/corge'
import {
  adminHeaders, BASE_URL, CORGE_CONFIG, extractCookieHeader, postJson, postRaw, req, SPAWN_LOCAL, state,
  userHeaders, WEB_API_KEY
} from './helpers'

export const registerAuthSuite = (): void => {
  describe('1. Auth & RBAC (/api/auth/*, /api/routes)', () => {
    const testEmail = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.local`
    const testPassword = 'TestPassword123!'

    test('GET /api/health, GET /api/routes & GET /api/auth/session — health check (200) & reject unauthenticated (401)', async () => {
      const healthRes = await req('/api/health', {}, 'health')
      assert.equal(healthRes.status, 200)
      const healthData = (await healthRes.json()) as { ok: boolean; status: string; service: string }
      assert.equal(healthData.ok, true)
      assert.equal(healthData.status, 'healthy')
      assert.equal(healthData.service, CORGE_CONFIG.appName)

      assert.equal((await req('/api/routes', {}, 'unauth')).status, 401)
      assert.equal(
        (await req('/api/routes', { headers: { authorization: 'Bearer invalid-token' } }, 'invalid-bearer')).status,
        401
      )
      assert.equal((await req('/api/auth/session', {}, 'unauth')).status, 401)
    })

    test('GET /api/auth/session & GET /api/routes — Admin Bearer cold & warm cache', async () => {
      const adminSessionRes = await req('/api/auth/session', { headers: adminHeaders() }, 'admin-cold')
      assert.equal(adminSessionRes.status, 200)
      assert.notEqual(adminSessionRes.headers.get('x-auth-time-ms'), null)
      assert.ok((adminSessionRes.headers.get('server-timing') ?? '').includes('auth;dur='))
      assert.deepEqual(await adminSessionRes.json(), { userId: CORGE_CONFIG.auth.adminUserId })

      const adminWarmRes = await req('/api/routes', { headers: adminHeaders() }, 'admin-warm')
      assert.equal(adminWarmRes.status, 200)
      assert.ok(Number(adminWarmRes.headers.get('x-auth-time-ms')) < 5)
    })

    test('POST /api/auth/sign-up/email — create test user', async () => {
      const signUpRes = await postRaw(
        '/api/auth/sign-up/email',
        { email: testEmail, password: testPassword, name: 'E2E User' },
        { headers: { origin: BASE_URL } }
      )
      assert.equal(signUpRes.status, 200)
      const signedUpUser = (await signUpRes.json()) as { id: string; email: string; name: string }
      assert.equal(signedUpUser.email, testEmail)
      assert.equal(signedUpUser.name, 'E2E User')
      state.testAuthUserId = signedUpUser.id
    })

    test('POST /api/auth/sign-in/email — sign in with email & password', async () => {
      const signInRes = await postRaw(
        '/api/auth/sign-in/email',
        { email: testEmail, password: testPassword },
        { headers: { origin: BASE_URL } }
      )
      assert.equal(signInRes.status, 200)
      const signedInUser = (await signInRes.json()) as { id: string }
      assert.equal(signedInUser.id, state.testAuthUserId)
      state.initialEmailCookie = extractCookieHeader(signInRes)
      assert.ok(state.initialEmailCookie.includes(`${corge.internals.auth.sessionCookie}=`))
    })

    test('POST /api/auth/users/block — block user, verify 401 on session, then unblock', async () => {
      const blockRes = await postJson<{ userId: string; blocked: boolean }>(
        '/api/auth/users/block',
        { userId: state.testAuthUserId, blocked: true },
        { admin: true, label: 'block' }
      )
      assert.equal(blockRes.status, 200)
      assert.deepEqual(blockRes.data, { userId: state.testAuthUserId, blocked: true })

      const blockedSessionRes = await req(
        '/api/auth/session',
        { headers: { cookie: state.initialEmailCookie, origin: BASE_URL } },
        'blocked-cookie'
      )
      assert.equal(blockedSessionRes.status, 401)

      const unblockRes = await postJson<{ userId: string; blocked: boolean }>(
        '/api/auth/users/block',
        { userId: state.testAuthUserId, blocked: false },
        { admin: true, label: 'unblock' }
      )
      assert.equal(unblockRes.status, 200)
      assert.deepEqual(unblockRes.data, { userId: state.testAuthUserId, blocked: false })

      const reSignInRes = await postRaw(
        '/api/auth/sign-in/email',
        { email: testEmail, password: testPassword },
        { headers: { origin: BASE_URL }, label: 're-sign-in-after-unblock' }
      )
      assert.equal(reSignInRes.status, 200)
      state.initialEmailCookie = extractCookieHeader(reSignInRes)
    })

    test('POST /api/auth/custom-token, POST /api/auth/session & GET /api/auth/session — custom token RBAC, ID token & session cookie', async () => {
      assert.equal(
        (await postRaw('/api/auth/custom-token', { uid: state.testAuthUserId }, { label: 'unauth-custom-token' })).status,
        401
      )

      const nonAdminCustomTokenRes = await postRaw(
        '/api/auth/custom-token',
        { uid: state.testAuthUserId },
        { headers: { cookie: state.initialEmailCookie, origin: BASE_URL }, label: 'user-custom-token-403' }
      )
      assert.equal(nonAdminCustomTokenRes.status, 403)

      const customTokenRes = await postRaw(
        '/api/auth/custom-token',
        { uid: state.testAuthUserId },
        { headers: adminHeaders() }
      )
      assert.equal(customTokenRes.status, 200)
      const { uid, customToken } = (await customTokenRes.json()) as { uid: string; customToken: string }
      assert.equal(uid, state.testAuthUserId)
      assert.ok(customToken.length > 20)

      const exchangeRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${WEB_API_KEY}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: customToken, returnSecureToken: true })
        }
      )
      assert.equal(exchangeRes.status, 200)
      const { idToken } = (await exchangeRes.json()) as { idToken: string }
      assert.ok(idToken.length > 20)

      const idTokenColdRes = await req(
        '/api/auth/session',
        { headers: { authorization: `Bearer ${idToken}` } },
        'id-token-cold'
      )
      assert.equal(idTokenColdRes.status, 200)
      assert.deepEqual(await idTokenColdRes.json(), { userId: state.testAuthUserId })

      const idTokenWarmRes = await req(
        '/api/files',
        { headers: { authorization: `Bearer ${idToken}` } },
        'id-token-warm'
      )
      assert.equal(idTokenWarmRes.status, 200)
      assert.ok(Number(idTokenWarmRes.headers.get('x-auth-time-ms')) < 5)

      assert.equal(
        (await postRaw('/api/auth/session', { idToken: 'invalid-id-token' }, { label: 'invalid-id-token' })).status,
        401
      )

      const sessionRes = await postRaw(
        '/api/auth/session',
        { idToken },
        { headers: { origin: BASE_URL }, label: 'mint-cookie' }
      )
      assert.equal(sessionRes.status, 200)
      assert.equal(((await sessionRes.json()) as { id: string }).id, state.testAuthUserId)

      state.testAuthCookie = extractCookieHeader(sessionRes)
      assert.ok(state.testAuthCookie.includes(`${corge.internals.auth.sessionCookie}=`))

      const getSessionRes = await req('/api/auth/session', { headers: userHeaders() }, 'cookie-strict')
      assert.equal(getSessionRes.status, 200)
      assert.deepEqual(await getSessionRes.json(), { userId: state.testAuthUserId })
      assert.ok(Number(getSessionRes.headers.get('x-auth-time-ms')) < 5)

      const cookieWarmRes = await req('/api/files', { headers: userHeaders() }, 'cookie-warm')
      assert.equal(cookieWarmRes.status, 200)
      assert.ok(Number(cookieWarmRes.headers.get('x-auth-time-ms')) < 5)
    })

    test('GET /api/auth/users — enforce admin RBAC (403 for user, 200 for admin)', async () => {
      assert.equal((await req('/api/auth/users', { headers: userHeaders() }, 'user-rbac')).status, 403)

      const adminUsersRes = await req('/api/auth/users', { headers: adminHeaders() }, 'admin-rbac')
      assert.equal(adminUsersRes.status, 200)
      const usersList = (await adminUsersRes.json()) as { id: string }[]
      assert.ok(usersList.some((u) => u.id === state.testAuthUserId))
    })

    test(
      'Better-Auth Suite — Email Verification (SHA-256 OTP + 5-attempt limit), Social OAuth (Google/Apple), Recovery Email, Password Reset & Full Account Recovery',
      { skip: !SPAWN_LOCAL ? 'Requires local in-process dev email outbox & mock OIDC JWKS' : false },
      async () => {
        const sendVerifyRes = await postJson<{ sent: boolean; expiresInMinutes: number }>(
          '/api/auth/email/send-verification',
          {},
          { label: 'send-verify-1' }
        )
        assert.equal(sendVerifyRes.status, 200)
        assert.equal(sendVerifyRes.data.sent, true)

        const verifyPayload1 = corge.internals.emails.getLastDevEmail(testEmail, 'verify_email')
        assert.ok(verifyPayload1, 'Expected dev email outbox to capture verify_email payload')
        assert.match(verifyPayload1.code, /^\d{6}$/)

        const rawTokenSnap = await corge.db
          .firestore(true)
          .collection('auth_tokens')
          .doc(`${state.testAuthUserId}_verify_email`)
          .get()
        assert.equal(rawTokenSnap.exists, true)
        const rawTokenData = rawTokenSnap.data()!
        assert.equal(rawTokenData.tokenHash, corge.internals.auth.hashToken(verifyPayload1.code))
        assert.notEqual(rawTokenData.tokenHash, verifyPayload1.code)
        assert.equal('code' in rawTokenData, false)

        for (let attempt = 1; attempt <= 5; attempt++) {
          const badVerifyRes = await postJson<{ code?: string }>(
            '/api/auth/email/verify',
            { email: testEmail, codeOrToken: '000000' },
            { label: `bad-verify-${attempt}` }
          )
          assert.equal(badVerifyRes.status, 400)
          if (attempt === 5) assert.equal(badVerifyRes.data.code, 'INVALID_OR_EXPIRED_TOKEN')
        }

        const exhaustedRes = await postRaw(
          '/api/auth/email/verify',
          { email: testEmail, codeOrToken: verifyPayload1.code },
          { label: 'exhausted-verify' }
        )
        assert.equal(exhaustedRes.status, 400)

        const resendVerifyRes = await postJson<{ sent: boolean }>('/api/auth/email/send-verification', {}, { label: 'send-verify-2' })
        assert.equal(resendVerifyRes.status, 200)
        const verifyPayload2 = corge.internals.emails.getLastDevEmail(testEmail, 'verify_email')!

        const okVerifyRes = await postJson<{ verified: boolean; userId: string }>(
          '/api/auth/email/verify',
          { email: testEmail, codeOrToken: verifyPayload2.code },
          { label: 'ok-verify' }
        )
        assert.equal(okVerifyRes.status, 200)
        assert.equal(okVerifyRes.data.verified, true)
        assert.equal(okVerifyRes.data.userId, state.testAuthUserId)
        assert.equal((await corge.auth.getUser(state.testAuthUserId))?.emailVerified, true)

        const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
        corge.internals.auth.registerTestOidcPublicKey({
          ...(publicKey.export({ format: 'jwk' }) as JsonWebKey),
          kid: 'test-oidc-key'
        })

        const signTestJwt = (claims: Record<string, unknown>) => {
          const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-oidc-key' })).toString('base64url')
          const payload = Buffer.from(
            JSON.stringify({ iat: Math.floor(Date.now() / 1000) - 10, exp: Math.floor(Date.now() / 1000) + 3600, ...claims })
          ).toString('base64url')
          const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), privateKey).toString('base64url')
          return `${header}.${payload}.${sig}`
        }

        let appleCreatedUserId = ''
        const prevOauth = { ...corge.config.auth.oauth }
        corge.define.config({
          auth: {
            oauth: {
              googleClientIds: [...(prevOauth.googleClientIds ?? []), 'test-google-client'],
              appleClientIds: [...(prevOauth.appleClientIds ?? []), 'com.example.capacitor']
            }
          }
        })
        try {
          const googleSub = `google_sub_${Date.now()}`
          const googleIdToken = signTestJwt({
            iss: 'https://accounts.google.com', sub: googleSub, aud: 'test-google-client',
            email: testEmail, email_verified: true, name: 'E2E User', picture: 'https://example.com/avatar.png'
          })

          const googleSignInRes = await postRaw(
            '/api/auth/sign-in/social',
            { provider: 'google', idToken: googleIdToken },
            { headers: { origin: BASE_URL }, label: 'social-google-collision-409' }
          )
          assert.equal(googleSignInRes.status, 409)

          const googleLinkRes = await postRaw(
            '/api/auth/social/link',
            { provider: 'google', idToken: googleIdToken },
            { headers: userHeaders(), label: 'social-google-manual-link' }
          )
          assert.equal(googleLinkRes.status, 200)
          const googleSignInFresh = signTestJwt({
            iss: 'https://accounts.google.com', sub: googleSub, aud: 'test-google-client',
            email: testEmail, email_verified: true, name: 'E2E User', picture: 'https://example.com/avatar.png', jti: 'e2e_g_2'
          })
          const googleLinkedLogin = await postRaw(
            '/api/auth/sign-in/social',
            { provider: 'google', idToken: googleSignInFresh },
            { headers: { origin: BASE_URL }, label: 'social-google-linked-login' }
          )
          assert.equal(googleLinkedLogin.status, 200)
          const googleUser = (await googleLinkedLogin.json()) as {
            id: string; email: string; emailVerified: boolean
            linkedProviders?: { provider: string; providerUserId: string }[]
          }
          assert.equal(googleUser.id, state.testAuthUserId)
          assert.equal(googleUser.emailVerified, true)
          assert.ok(googleUser.linkedProviders?.some((p) => p.provider === 'google' && p.providerUserId === googleSub))

          const rawNonce = `nonce_${Date.now()}`
          const nonceSha256 = createHash('sha256').update(rawNonce).digest('hex')
          const appleSub = `apple_sub_${Date.now()}`
          const appleEmail = `apple-${Date.now()}@test.local`
          const appleIdToken = signTestJwt({
            iss: 'https://appleid.apple.com', sub: appleSub, aud: 'com.example.capacitor',
            email: appleEmail, email_verified: 'true', nonce: nonceSha256
          })

          const badNonceRes = await postRaw(
            '/api/auth/sign-in/social',
            { provider: 'apple', idToken: appleIdToken, nonce: 'wrong-nonce' },
            { headers: { origin: BASE_URL }, label: 'social-apple-bad-nonce' }
          )
          assert.equal(badNonceRes.status, 401)

          const appleSignInRes = await postRaw(
            '/api/auth/sign-in/social',
            { provider: 'apple', idToken: appleIdToken, nonce: rawNonce, profile: { name: 'Apple First-Auth Name' } },
            { headers: { origin: BASE_URL }, label: 'social-apple-first-auth' }
          )
          assert.equal(appleSignInRes.status, 200)
          const appleUser = (await appleSignInRes.json()) as { id: string; name: string; email: string }
          appleCreatedUserId = appleUser.id
          assert.equal(appleUser.name, 'Apple First-Auth Name')
          assert.equal(appleUser.email, appleEmail)

          const appleSubsequentToken = signTestJwt({ iss: 'https://appleid.apple.com', sub: appleSub, aud: 'com.example.capacitor' })
          const appleSubsequentRes = await postRaw(
            '/api/auth/sign-in/social',
            { provider: 'apple', idToken: appleSubsequentToken },
            { headers: { origin: BASE_URL }, label: 'social-apple-subsequent' }
          )
          assert.equal(appleSubsequentRes.status, 200)
          const appleUser2 = (await appleSubsequentRes.json()) as { id: string; name: string }
          assert.equal(appleUser2.id, appleCreatedUserId)
          assert.equal(appleUser2.name, 'Apple First-Auth Name')
        } finally {
          corge.config.auth.oauth = prevOauth
          corge.internals.auth.registerTestOidcPublicKey(null)
          if (appleCreatedUserId) {
            await postRaw(
              '/api/erase-user',
              { userId: appleCreatedUserId, backupBeforeErase: false },
              { headers: adminHeaders(), label: 'cleanup-apple-user' }
            ).catch(() => {})
          }
        }

        const recoveryEmail = `recovery-${Date.now()}@test.local`
        const sameEmailRes = await postRaw(
          '/api/auth/recovery-email/set',
          { recoveryEmail: testEmail },
          { headers: userHeaders(), label: 'recovery-same-as-primary' }
        )
        assert.equal(sameEmailRes.status, 400)

        const setRecoveryRes = await postJson<{ recoveryEmail: string; recoveryEmailVerified: boolean; sent: boolean }>(
          '/api/auth/recovery-email/set',
          { recoveryEmail },
          { label: 'set-recovery-email' }
        )
        assert.equal(setRecoveryRes.status, 200)
        assert.equal(setRecoveryRes.data.recoveryEmail, recoveryEmail)
        assert.equal(setRecoveryRes.data.recoveryEmailVerified, false)

        const recoveryVerifyPayload = corge.internals.emails.getLastDevEmail(recoveryEmail, 'verify_recovery_email')
        assert.ok(recoveryVerifyPayload)

        const verifyRecoveryRes = await postJson<{ recoveryEmail: string; recoveryEmailVerified: boolean; verified: boolean }>(
          '/api/auth/recovery-email/verify',
          { codeOrToken: recoveryVerifyPayload.code },
          { label: 'verify-recovery-email' }
        )
        assert.equal(verifyRecoveryRes.status, 200)
        assert.equal(verifyRecoveryRes.data.recoveryEmailVerified, true)

        const unknownForgotRes = await postJson<{ sent: boolean }>(
          '/api/auth/password/forgot', { email: 'nonexistent-user@test.local' }, { label: 'forgot-nonexistent' }
        )
        assert.equal(unknownForgotRes.status, 200)
        assert.equal(unknownForgotRes.data.sent, true)

        const forgotRes = await postJson<{ sent: boolean }>(
          '/api/auth/password/forgot', { email: testEmail }, { label: 'forgot-password' }
        )
        assert.equal(forgotRes.status, 200)
        const resetPayload = corge.internals.emails.getLastDevEmail(testEmail, 'reset_password')
        assert.ok(resetPayload)

        const resetRes = await postJson<{ reset: boolean }>(
          '/api/auth/password/reset',
          { email: testEmail, codeOrToken: resetPayload.token, newPassword: 'ResetPassword456!' },
          { label: 'reset-password' }
        )
        assert.equal(resetRes.status, 200)
        assert.equal(resetRes.data.reset, true)
        assert.equal((await req('/api/auth/session', { headers: userHeaders() }, 'session-revoked-after-reset')).status, 401)

        const initiateRecoveryRes = await postJson<{ initiated: boolean }>(
          '/api/auth/account-recovery/initiate',
          { primaryEmail: testEmail, recoveryEmail },
          { label: 'initiate-account-recovery' }
        )
        assert.equal(initiateRecoveryRes.status, 200)
        assert.equal(initiateRecoveryRes.data.initiated, true)

        const accountRecoveryPayload = corge.internals.emails.getLastDevEmail(recoveryEmail, 'account_recovery')
        assert.ok(accountRecoveryPayload)

        const recoveredPrimaryEmail = `recovered-${Date.now()}@test.local`
        const completeRecoveryRes = await postRaw(
          '/api/auth/account-recovery/complete',
          {
            primaryEmail: testEmail, recoveryEmail, codeOrToken: accountRecoveryPayload.code,
            newPrimaryEmail: recoveredPrimaryEmail, newPassword: testPassword
          },
          { headers: { origin: BASE_URL }, label: 'complete-account-recovery' }
        )
        assert.equal(completeRecoveryRes.status, 200)
        const recoveredUser = (await completeRecoveryRes.json()) as { id: string; email: string; emailVerified: boolean }
        assert.equal(recoveredUser.id, state.testAuthUserId)
        assert.equal(recoveredUser.email, recoveredPrimaryEmail)
        assert.equal(recoveredUser.emailVerified, false)
        assert.ok(
          corge.internals.emails.getLastDevEmail(recoveredPrimaryEmail, 'verify_email'),
          'Expected account recovery to dispatch verify_email OTP for newPrimaryEmail'
        )

        state.testAuthCookie = extractCookieHeader(completeRecoveryRes)
        assert.ok(state.testAuthCookie.includes(`${corge.internals.auth.sessionCookie}=`))
        assert.equal((await req('/api/auth/session', { headers: userHeaders() }, 'post-recovery-session')).status, 200)
      }
    )
  })
}
