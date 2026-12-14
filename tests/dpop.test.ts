import assert from 'node:assert/strict'
import { createHash, createHmac, generateKeyPairSync, sign as cryptoSign, type JsonWebKey } from 'node:crypto'
import { afterEach, beforeEach, describe, test } from 'node:test'
import type { Firestore } from 'firebase-admin/firestore'
import { AuthOidcEngine } from '../src/auth/oidc'
import { AuthSessionEngine, tokenCache } from '../src/auth/session'
import { AuthTokenEngine } from '../src/auth/tokens'
import { hashToken } from '../src/auth/utils'
import {
  computeJwkThumbprint as clientThumbprint,
  computeOidcBoundNonce,
  createDpopFetch,
  createDpopProof as clientCreateDpopProof,
  generateDpopKeyPair,
  parseWwwAuthenticateChallenge
} from '../src/dpop'
import { Corge, corge } from '../src/index'

const cloneDoc = <T>(val: T): T => {
  if (val === null || val === undefined || typeof val !== 'object') return val
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T
  if ('toDate' in val && typeof (val as { toDate?: unknown }).toDate === 'function') return val
  if (Array.isArray(val)) return val.map((item) => cloneDoc(item)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = cloneDoc(v)
  return out as T
}

interface MockSnap {
  exists: boolean
  id: string
  ref: MockDocRef
  data: () => Record<string, unknown> | undefined
}

interface MockDocRef {
  id: string
  path: string
  get: () => Promise<MockSnap>
  set: (data: Record<string, unknown>, opts?: { merge?: boolean }) => Promise<void>
  create: (data: Record<string, unknown>) => Promise<void>
  update: (patch: Record<string, unknown>) => Promise<void>
  delete: () => Promise<void>
}

interface MockQuery {
  doc: (id?: string) => MockDocRef
  where: (field: string, op: string, value: unknown) => MockQuery
  limit: (n: number) => MockQuery
  get: () => Promise<{ empty: boolean; size: number; docs: MockSnap[] }>
}

const createMockFirestore = () => {
  const store = new Map<string, Record<string, unknown>>()
  let seq = 0
  let failCollectionPrefix: string | null = null

  const makeSnap = (ref: MockDocRef): MockSnap => ({
    exists: store.has(ref.path),
    id: ref.id,
    ref,
    data: () => (store.has(ref.path) ? cloneDoc(store.get(ref.path)!) : undefined)
  })

  const makeDoc = (path: string): MockDocRef => {
    const id = path.split('/').pop() ?? ''
    const ref: MockDocRef = {
      id,
      path,
      get: async () => {
        if (failCollectionPrefix && path.startsWith(failCollectionPrefix)) throw new Error('simulated_store_outage')
        return makeSnap(ref)
      },
      set: async (data, opts) => {
        if (failCollectionPrefix && path.startsWith(failCollectionPrefix)) throw new Error('simulated_store_outage')
        const prev = opts?.merge && store.has(path) ? cloneDoc(store.get(path)!) : {}
        store.set(path, { ...prev, ...cloneDoc(data) })
      },
      create: async (data) => {
        if (failCollectionPrefix && path.startsWith(failCollectionPrefix)) throw new Error('simulated_store_outage')
        if (store.has(path)) throw Object.assign(new Error(`6 ALREADY_EXISTS: ${path}`), { code: 6 })
        store.set(path, cloneDoc(data))
      },
      update: async (patch) => {
        if (!store.has(path)) throw new Error(`NOT_FOUND: ${path}`)
        store.set(path, { ...cloneDoc(store.get(path)!), ...cloneDoc(patch) })
      },
      delete: async () => { store.delete(path) }
    }
    return ref
  }

  const makeQuery = (colPath: string, filters: Array<{ field: string; op: string; value: unknown }> = [], lim?: number): MockQuery => ({
    doc: (id?: string) => makeDoc(`${colPath}/${id ?? `auto_${++seq}`}`),
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], lim),
    limit: (n) => makeQuery(colPath, filters, n),
    get: async () => {
      const prefix = `${colPath}/`
      const docs: MockSnap[] = []
      for (const [p, data] of store.entries()) {
        if (!p.startsWith(prefix) || p.slice(prefix.length).includes('/')) continue
        const ok = filters.every((f) => {
          const v = data[f.field]
          if (f.op === '==') return v === f.value
          if (f.op === 'array-contains') return Array.isArray(v) && v.includes(f.value)
          return true
        })
        if (ok) docs.push(makeSnap(makeDoc(p)))
      }
      const sliced = lim !== undefined ? docs.slice(0, lim) : docs
      return { empty: sliced.length === 0, size: sliced.length, docs: sliced }
    }
  })

  const db = {
    store,
    setFailPrefix: (prefix: string | null) => { failCollectionPrefix = prefix },
    doc: (path: string) => makeDoc(path),
    collection: (colPath: string) => makeQuery(colPath),
    batch: () => {
      const ops: Array<() => Promise<void>> = []
      return {
        set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => { ops.push(() => ref.set(data, opts)) },
        delete: (ref: MockDocRef) => { ops.push(() => ref.delete()) },
        commit: async () => { for (const op of ops) await op() }
      }
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (r: MockDocRef) => Promise<MockSnap>
        set: (r: MockDocRef, d: Record<string, unknown>, o?: { merge?: boolean }) => void
        update: (r: MockDocRef, p: Record<string, unknown>) => void
        delete: (r: MockDocRef) => void
      }) => Promise<T>
    ): Promise<T> => {
      const writes: Array<() => Promise<void>> = []
      const res = await fn({
        get: (r) => r.get(),
        set: (r, d, o) => { writes.push(() => r.set(d, o)) },
        update: (r, p) => { writes.push(() => r.update(p)) },
        delete: (r) => { writes.push(() => r.delete()) }
      })
      for (const w of writes) await w()
      return res
    }
  }
  return db
}

const makeTestClient = (db: ReturnType<typeof createMockFirestore>, envOverrides: Record<string, unknown> = {}) => {
  const attach = (inst: Corge): Corge => {
    ;(inst.db as unknown as { firestore: () => Firestore }).firestore = () => db as unknown as Firestore
    const origWithState = inst.withState.bind(inst)
    Object.defineProperty(inst, 'withState', {
      value: (next: corge.types.CorgeRuntimeState) => attach(origWithState(next)),
      configurable: true,
      writable: true
    })
    return inst
  }
  return attach(
    new Corge({
      env: { ...corge.env, SDK_API_KEY: 'sdk_test_master_key_32bytes_long!', WEB_API_KEY: 'web_test_key', isDev: true, ...envOverrides },
      userId: '',
      role: 'anon'
    })
  )
}

const signJwtRs256 = (privateKey: import('node:crypto').KeyObject, kid: string, claims: Record<string, unknown>, extraHeader: Record<string, unknown> = {}) => {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid, ...extraHeader })).toString('base64url')
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const s = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf8'), privateKey).toString('base64url')
  return `${h}.${p}.${s}`
}

const snapshotAuthConfig = () => ({
  oauth: { ...corge.config.auth.oauth, providers: { ...(corge.config.auth.oauth?.providers ?? {}) } },
  dpop: { ...corge.config.auth.dpop, allowedAlgs: [...corge.config.auth.dpop.allowedAlgs] },
  csrf: { ...corge.config.auth.csrf },
  stepUp: { ...corge.config.auth.stepUp, allowedAcrValues: [...corge.config.auth.stepUp.allowedAcrValues] },
  allowedOrigins: [...corge.config.auth.allowedOrigins],
  refreshGracePeriodMs: corge.config.auth.refreshGracePeriodMs,
  accessTokenTtlMs: corge.config.auth.accessTokenTtlMs
})

describe('RFC 9449 DPoP, Rotating Refresh Families, RFC 9470 Step-Up & OIDC Hardening', () => {
  let savedAuthCfg: ReturnType<typeof snapshotAuthConfig>

  beforeEach(() => {
    savedAuthCfg = snapshotAuthConfig()
    corge.internals.auth.clearAuthCaches()
    corge.internals.auth.registerTestOidcPublicKey(null)
  })

  afterEach(() => {
    corge.config.auth.oauth = savedAuthCfg.oauth
    corge.config.auth.dpop = savedAuthCfg.dpop
    corge.config.auth.csrf = savedAuthCfg.csrf
    corge.config.auth.stepUp = savedAuthCfg.stepUp
    corge.config.auth.allowedOrigins = savedAuthCfg.allowedOrigins
    corge.config.auth.refreshGracePeriodMs = savedAuthCfg.refreshGracePeriodMs
    corge.config.auth.accessTokenTtlMs = savedAuthCfg.accessTokenTtlMs
    corge.internals.auth.clearAuthCaches()
    corge.internals.auth.registerTestOidcPublicKey(null)
  })

  test('1. RFC 9449 algorithms (ES256, ES384, ES512, EdDSA, PS256, RS256) & hostile JWK/header rejection', async () => {
    const db = createMockFirestore()
    const client = makeTestClient(db)
    corge.define.config({ auth: { dpop: { allowedAlgs: ['ES256', 'ES384', 'ES512', 'EdDSA', 'PS256', 'RS256'] } } })
    const url = 'https://api.example.com/api/chats?foo=bar#frag'
    const nonce = client.auth.issueDpopNonce('https://api.example.com', true).nonce

    const cases: Array<{ alg: 'ES256' | 'ES384' | 'ES512' | 'EdDSA' | 'PS256' | 'RS256'; pair: { publicKey: import('node:crypto').KeyObject; privateKey: import('node:crypto').KeyObject } }> = [
      { alg: 'ES256', pair: generateKeyPairSync('ec', { namedCurve: 'P-256' }) },
      { alg: 'ES384', pair: generateKeyPairSync('ec', { namedCurve: 'P-384' }) },
      { alg: 'ES512', pair: generateKeyPairSync('ec', { namedCurve: 'P-521' }) },
      { alg: 'EdDSA', pair: generateKeyPairSync('ed25519') },
      { alg: 'PS256', pair: generateKeyPairSync('rsa', { modulusLength: 2048 }) },
      { alg: 'RS256', pair: generateKeyPairSync('rsa', { modulusLength: 2048 }) }
    ]

    for (const { alg, pair } of cases) {
      const pubJwk = pair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>
      const proof = client.auth.createDpopProof({ privateKey: pair.privateKey, publicJwk: pubJwk, alg, method: 'GET', url, nonce, accessToken: 'at_123' })
      const verified = await client.auth.verifyDpopProof({ proof, method: 'GET', url, accessToken: 'at_123', requireNonce: true, isDev: true })
      assert.equal(verified.alg, alg)
      assert.equal(verified.jkt, client.auth.computeJwkThumbprint(pubJwk))
      assert.equal(verified.htu, 'https://api.example.com/api/chats')
    }

    // Reject alg: none, HS256, private key param 'd', wrong typ, oversized header, weak RSA (<2048)
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const ecPrivJwk = ec.privateKey.export({ format: 'jwk' }) as Record<string, unknown>
    const makeRaw = (h: Record<string, unknown>, p: Record<string, unknown>, sig = 'AAAA') =>
      `${Buffer.from(JSON.stringify(h)).toString('base64url')}.${Buffer.from(JSON.stringify(p)).toString('base64url')}.${sig}`
    const basePayload = { jti: 'j1', htm: 'GET', htu: 'https://api.example.com/api/chats', iat: Math.floor(Date.now() / 1000), nonce }

    for (const badProof of [
      makeRaw({ typ: 'dpop+jwt', alg: 'none', jwk: ec.publicKey.export({ format: 'jwk' }) }, basePayload),
      makeRaw({ typ: 'dpop+jwt', alg: 'HS256', jwk: { kty: 'oct', k: 'secret' } }, basePayload),
      makeRaw({ typ: 'dpop+jwt', alg: 'ES256', jwk: ecPrivJwk }, basePayload),
      makeRaw({ typ: 'JWT', alg: 'ES256', jwk: ec.publicKey.export({ format: 'jwk' }) }, basePayload),
      'x'.repeat(9_000)
    ]) {
      await assert.rejects(
        () => client.auth.verifyDpopProof({ proof: badProof, method: 'GET', url, requireNonce: true, isDev: true }),
        (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401 && err.code === 'INVALID_DPOP_PROOF'
      )
    }

    const weakRsa = generateKeyPairSync('rsa', { modulusLength: 1024 })
    const weakJwk = weakRsa.publicKey.export({ format: 'jwk' }) as Record<string, unknown>
    const weakProof = makeRaw({ typ: 'dpop+jwt', alg: 'RS256', jwk: weakJwk }, basePayload)
    await assert.rejects(
      () => client.auth.verifyDpopProof({ proof: weakProof, method: 'GET', url, requireNonce: true, isDev: true }),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401
    )
  })

  test('2. htm/htu/iat/ath, trusted vs spoofed X-Forwarded-Host, CORS exposeHeaders on 401, hybrid jti replay & prod fail-closed nonce secret', async () => {
    const db = createMockFirestore()
    const client = makeTestClient(db)
    corge.define.config({ auth: { allowedOrigins: ['https://app.example.com'] } })
    const { devApp } = client.createApp({
      routes: {
        ping: corge.define.route({ method: 'GET', path: '/ping', auth: 'user', handler: ({ callerAuth }) => ({ ok: true, jkt: callerAuth.dpopJkt }) }),
        strictPing: corge.define.route({ method: 'POST', path: '/strict-ping', auth: 'strict', handler: ({ callerAuth }) => ({ ok: true, jkt: callerAuth.dpopJkt }) })
      }
    })

    const kp = await generateDpopKeyPair('ES256')
    const pair = await client.internals.auth.issueTokenPair({
      uid: 'u_dpop_1', role: 'user', emailVerified: true, dpopJkt: kp.jkt, transport: 'dpop',
      authTime: Math.floor(Date.now() / 1000), acr: 'pwd', isDev: true
    })

    // Missing DPoP-Nonce returns 401 + WWW-Authenticate + DPoP-Nonce + CORS Access-Control-Expose-Headers
    const proofNoNonce = await clientCreateDpopProof({ keyPair: kp, method: 'GET', url: 'https://app.example.com/api/ping', accessToken: pair.accessToken })
    const challengeRes = await devApp.request('https://app.example.com/api/ping', {
      headers: { origin: 'https://app.example.com', authorization: `DPoP ${pair.accessToken}`, dpop: proofNoNonce }
    })
    assert.equal(challengeRes.status, 401)
    assert.equal(challengeRes.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.ok((challengeRes.headers.get('access-control-expose-headers') ?? '').includes('DPoP-Nonce'))
    assert.ok((challengeRes.headers.get('access-control-expose-headers') ?? '').includes('WWW-Authenticate'))
    const parsedChallenge = parseWwwAuthenticateChallenge(challengeRes.headers.get('www-authenticate'))
    assert.equal(parsedChallenge?.error, 'use_dpop_nonce')
    const freshNonce = challengeRes.headers.get('dpop-nonce')!
    assert.ok(freshNonce.startsWith('v1.'))

    // Proof whose htu includes ?query or #fragment must be rejected per RFC 9449 §4.2
    const rawQueryHeader = Buffer.from(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: kp.publicJwk })).toString('base64url')
    const rawQueryPayload = Buffer.from(JSON.stringify({
      jti: 'jti-query-in-htu', htm: 'GET', htu: 'https://app.example.com/api/ping?foo=bar',
      iat: Math.floor(Date.now() / 1000), ath: createHash('sha256').update(pair.accessToken, 'utf8').digest('base64url'), nonce: freshNonce
    })).toString('base64url')
    const rawQuerySig = Buffer.from(await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(`${rawQueryHeader}.${rawQueryPayload}`)
    )).toString('base64url')
    const queryInHtuRes = await devApp.request('https://app.example.com/api/ping?foo=bar', {
      headers: { authorization: `DPoP ${pair.accessToken}`, dpop: `${rawQueryHeader}.${rawQueryPayload}.${rawQuerySig}` }
    })
    assert.equal(queryInHtuRes.status, 401, 'DPoP proof with ?query in htu must be rejected')

    // Spoofed untrusted X-Forwarded-Host must be ignored (htu signed for evil.com fails!)
    const spoofedProof = await clientCreateDpopProof({ keyPair: kp, method: 'GET', url: 'https://evil.com/api/ping', accessToken: pair.accessToken, nonce: freshNonce })
    const spoofedRes = await devApp.request('https://app.example.com/api/ping', {
      headers: { 'x-forwarded-host': 'evil.com', 'x-forwarded-proto': 'https', authorization: `DPoP ${pair.accessToken}`, dpop: spoofedProof }
    })
    assert.equal(spoofedRes.status, 401)

    // Trusted X-Forwarded-Host succeeds & refreshes DPoP-Nonce
    const validProof = await clientCreateDpopProof({ keyPair: kp, method: 'GET', url: 'https://app.example.com/api/ping', accessToken: pair.accessToken, nonce: freshNonce })
    const okRes = await devApp.request('http://internal.run.app/api/ping', {
      headers: { 'x-forwarded-host': 'app.example.com', 'x-forwarded-proto': 'https', authorization: `DPoP ${pair.accessToken}`, dpop: validProof }
    })
    assert.equal(okRes.status, 200)
    assert.deepEqual(await okRes.json(), { ok: true, jkt: kp.jkt })

    // Cloud Run TLS termination: X-Forwarded-Proto: https without X-Forwarded-Host upgrades same host http -> https
    const crMetaRes = await devApp.request('http://svc-xyz.a.run.app/api/.well-known/oauth-protected-resource', {
      headers: { 'x-forwarded-proto': 'https' }
    })
    assert.equal(crMetaRes.status, 200)
    const crMeta = (await crMetaRes.json()) as { resource: string; dpop_nonce_endpoint: string }
    assert.equal(crMeta.resource, 'https://svc-xyz.a.run.app/api')
    assert.equal(crMeta.dpop_nonce_endpoint, 'https://svc-xyz.a.run.app/api/auth/dpop/nonce')
    const crNonceRes = await devApp.request('http://svc-xyz.a.run.app/api/auth/dpop/nonce', {
      headers: { 'x-forwarded-proto': 'https' }
    })
    const crNonce = crNonceRes.headers.get('DPoP-Nonce')!
    const crProof = await clientCreateDpopProof({ keyPair: kp, method: 'GET', url: 'https://svc-xyz.a.run.app/api/ping', accessToken: pair.accessToken, nonce: crNonce })
    const crOkRes = await devApp.request('http://svc-xyz.a.run.app/api/ping', {
      headers: { 'x-forwarded-proto': 'https', authorization: `DPoP ${pair.accessToken}`, dpop: crProof }
    })
    assert.equal(crOkRes.status, 200, 'Cloud Run X-Forwarded-Proto: https without X-Forwarded-Host must accept https:// htu proof')

    // Replaying exact same proof (same jti) fails via memory LRU
    const replayRes = await devApp.request('https://app.example.com/api/ping', {
      headers: { authorization: `DPoP ${pair.accessToken}`, dpop: validProof }
    })
    assert.equal(replayRes.status, 401)

    // Cross-instance replay on auth: 'strict' route fails via Firestore _dpop_jti even after memory cache clear!
    const strictNonce = (await devApp.request('https://app.example.com/api/auth/dpop/nonce')).headers.get('dpop-nonce')!
    const strictProof = await clientCreateDpopProof({ keyPair: kp, method: 'POST', url: 'https://app.example.com/api/strict-ping', accessToken: pair.accessToken, nonce: strictNonce })
    const strictOk = await devApp.request('https://app.example.com/api/strict-ping', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `DPoP ${pair.accessToken}`, dpop: strictProof }, body: '{}'
    })
    assert.equal(strictOk.status, 200)
    client.internals.auth.clearAuthCaches()
    const crossInstanceReplay = await devApp.request('https://app.example.com/api/strict-ping', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `DPoP ${pair.accessToken}`, dpop: strictProof }, body: '{}'
    })
    assert.equal(crossInstanceReplay.status, 401)

    // Anti-downgrade: presenting DPoP-bound token over Authorization: Bearer fails even in mode: 'optional'
    corge.define.config({ auth: { dpop: { mode: 'optional' } } })
    const downgradeRes = await devApp.request('https://app.example.com/api/ping', {
      headers: { authorization: `Bearer ${pair.accessToken}` }
    })
    assert.equal(downgradeRes.status, 401)

    // Transport isolation: header-only ('dpop') token stuffed into Cookie is rejected
    const cookieProof = await clientCreateDpopProof({ keyPair: kp, method: 'GET', url: 'https://app.example.com/api/ping', nonce: strictNonce })
    const cookieMisuse = await devApp.request('https://app.example.com/api/ping', {
      headers: { cookie: `session=${pair.accessToken}`, dpop: cookieProof }
    })
    assert.equal(cookieMisuse.status, 401)

    // Prod fail-closed even when SDK_API_KEY IS set — zero HKDF fallback from shared S2S key!
    const prodNoSecret = makeTestClient(db, {
      isDev: false,
      SDK_API_KEY: 'sdk_shared_caller_key',
      DPOP_NONCE_SECRET: '',
      AUTH_SIGNING_KEY: ''
    })
    assert.throws(
      () => prodNoSecret.auth.issueDpopNonce('https://app.example.com', false),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'DPOP_CONFIG_ERROR'
    )
    assert.throws(
      () => prodNoSecret.auth.getPublicJwks(false),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 503 && err.code === 'AUTH_CONFIG_ERROR'
    )
  })

  test('3. Short-lived Ed25519 at+jwt, JWKS, hashed tokenCache/refresh storage, 10s AES-GCM grace retry & reuse family revocation', async () => {
    const db = createMockFirestore()
    const client = makeTestClient(db)
    const tokenEngine = new AuthTokenEngine(client)
    const session = new AuthSessionEngine(client, tokenEngine)
    session.getAuth = () => ({
      getUser: async (uid: string) => ({ uid, disabled: false, emailVerified: true, customClaims: {} }),
      revokeRefreshTokens: async () => {}
    }) as unknown as ReturnType<AuthSessionEngine['getAuth']>

    const kp = await generateDpopKeyPair('Ed25519')
    const initialAuthTime = Math.floor(Date.now() / 1000) - 420 // 7 min ago
    const issued = await tokenEngine.issueTokenPair({
      uid: 'u_rot_1', role: 'user', emailVerified: true, dpopJkt: kp.jkt, transport: 'dpop',
      authTime: initialAuthTime, acr: 'mfa', isDev: true
    })

    // JWKS exposes public Ed25519 key; tokenCache & Firestore never contain raw tokens!
    const jwks = tokenEngine.getPublicJwks(true)
    assert.equal(jwks.keys.length, 1)
    assert.equal(jwks.keys[0]?.kty, 'OKP')
    assert.equal(jwks.keys[0]?.crv, 'Ed25519')
    assert.equal(db.store.has(`_refresh_tokens/${issued.refreshToken}`), false)
    assert.equal(db.store.has(`_refresh_tokens/${hashToken(issued.refreshToken)}`), true)
    assert.equal(JSON.stringify([...db.store.entries()]).includes(issued.refreshToken), false)

    // Null-safe lookup for unknown refresh token returns 401 (no TypeError)
    await assert.rejects(
      () => session.refreshSession('rt_nonexistent_token_value', kp.jkt, true),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401 && err.code === 'INVALID_REFRESH_TOKEN'
    )

    // Wrong DPoP key cannot rotate refresh token
    const attackerKp = await generateDpopKeyPair('ES256')
    await assert.rejects(
      () => session.refreshSession(issued.refreshToken, attackerKp.jkt, true),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401 && err.code === 'DPOP_KEY_MISMATCH'
    )

    // First rotation produces RT2 + AT2 while preserving original raw auth_time & acr!
    const rot1 = await session.refreshSession(issued.refreshToken, kp.jkt, true)
    assert.notEqual(rot1.refreshToken, issued.refreshToken)
    assert.equal(rot1.familyId, issued.familyId)
    assert.equal(rot1.authTime, initialAuthTime, 'Refresh must preserve original raw auth_time')
    assert.equal(rot1.acr, 'mfa')

    // Firestore grace payload MUST NOT store plaintext RT2 (AES-256-GCM encrypted with key derived from RT1)
    const rt1Doc = db.store.get(`_refresh_tokens/${hashToken(issued.refreshToken)}`)!
    assert.equal(rt1Doc.used, true)
    assert.equal(JSON.stringify(rt1Doc).includes(rot1.refreshToken), false)
    assert.equal(JSON.stringify(rt1Doc).includes(rot1.accessToken), false)

    // Concurrent tab retry of RT1 within 10s grace window returns the EXACT same RT2 + AT2 idempotently!
    const graceRetry = await session.refreshSession(issued.refreshToken, kp.jkt, true)
    assert.equal(graceRetry.refreshToken, rot1.refreshToken)
    assert.equal(graceRetry.accessToken, rot1.accessToken)

    // Verify AT2 works and tokenCache stores SHA-256 hash key (NOT plaintext token!)
    const verifiedAt2 = await session.verifyToken(rot1.accessToken, false, false, true)
    assert.equal(verifiedAt2.uid, 'u_rot_1')
    assert.equal(verifiedAt2.authTime, initialAuthTime)
    assert.equal(tokenCache.has(rot1.accessToken), false)
    assert.equal(tokenCache.has(hashToken(rot1.accessToken)), true)

    // Expire RT1's grace period, then replay RT1 -> revokes ENTIRE family & invalidates both RT2 and AT2!
    rt1Doc.graceExpiresAtMs = Date.now() - 1_000
    await assert.rejects(
      () => session.refreshSession(issued.refreshToken, kp.jkt, true),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401 && err.code === 'REFRESH_TOKEN_REUSE_DETECTED'
    )
    assert.equal(db.store.get(`_refresh_families/${issued.familyId}`)?.revoked, true)
    await assert.rejects(
      () => session.refreshSession(rot1.refreshToken, kp.jkt, true),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401 && err.code === 'REFRESH_TOKEN_REVOKED'
    )
    await assert.rejects(
      () => session.verifyToken(rot1.accessToken, false, true, true),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 401 && err.code === 'SESSION_REVOKED'
    )
  })

  test('4. OIDC hardening: atomic (iss,sub) anchoring, autoLinkVerifiedEmail=false (409), manual link, nbf/azp, replay, nonce<->jkt & Back-Channel Logout', async () => {
    const db = createMockFirestore()
    const client = makeTestClient(db)
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pubJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'dpop-oidc-kid' }
    corge.define.config({ auth: { oauth: { googleClientIds: ['g-client-1'], autoLinkVerifiedEmail: false } } })
    corge.internals.auth.registerTestOidcPublicKey(pubJwk)

    const session = new AuthSessionEngine(client)
    const mockUsers = new Map<string, { uid: string; email: string; emailVerified: boolean; disabled: boolean; displayName?: string }>()
    mockUsers.set('uid_existing', { uid: 'uid_existing', email: 'alice@example.com', emailVerified: true, disabled: false, displayName: 'Alice' })
    session.getAuth = () => ({
      getUser: async (uid: string) => {
        const u = mockUsers.get(uid)
        if (!u) throw Object.assign(new Error('not found'), { code: 'auth/user-not-found' })
        return u
      },
      getUserByEmail: async (email: string) => {
        const u = [...mockUsers.values()].find((x) => x.email === email)
        if (!u) throw Object.assign(new Error('not found'), { code: 'auth/user-not-found' })
        return u
      },
      createUser: async (props: { email?: string; emailVerified?: boolean; displayName?: string }) => {
        const uid = `uid_new_${mockUsers.size + 1}`
        const rec = { uid, email: props.email ?? '', emailVerified: Boolean(props.emailVerified), disabled: false, displayName: props.displayName }
        mockUsers.set(uid, rec)
        return rec
      },
      updateUser: async (uid: string, patch: Record<string, unknown>) => ({ ...mockUsers.get(uid)!, ...patch }),
      deleteUser: async (uid: string) => { mockUsers.delete(uid) },
      revokeRefreshTokens: async () => {}
    }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    session.mintSessionForUid = async (uid) => ({
      user: { id: uid, email: mockUsers.get(uid)?.email ?? null, emailVerified: true, name: null, deleted: false, createdAt: new Date(), updatedAt: new Date() },
      sessionCookie: `sc_${uid}`
    })

    const oidc = new AuthOidcEngine(client, session)
    const nowSec = Math.floor(Date.now() / 1000)

    // Future nbf rejected
    const futureNbfTok = signJwtRs256(privateKey, 'dpop-oidc-kid', { iss: 'https://accounts.google.com', sub: 's1', aud: 'g-client-1', nbf: nowSec + 600, exp: nowSec + 3600 })
    await assert.rejects(() => oidc.verifyOidcIdToken('google', futureNbfTok, undefined, true), (e: unknown) => corge.errors.isCorgeHttpException(e) && e.status === 401)

    // Multi-aud without valid azp rejected
    const multiAudBadAzp = signJwtRs256(privateKey, 'dpop-oidc-kid', { iss: 'https://accounts.google.com', sub: 's1', aud: ['g-client-1', 'other-app'], azp: 'other-app', exp: nowSec + 3600 })
    await assert.rejects(() => oidc.verifyOidcIdToken('google', multiAudBadAzp, undefined, true), (e: unknown) => corge.errors.isCorgeHttpException(e) && e.code === 'INVALID_AUDIENCE')

    // Verified email collision fails safely with 409 ACCOUNT_LINK_REQUIRED when autoLinkVerifiedEmail is false!
    const kp = await generateDpopKeyPair('ES256')
    const boundNonce = await computeOidcBoundNonce(kp.jkt, 'raw_nonce_1')
    const collisionTok = signJwtRs256(privateKey, 'dpop-oidc-kid', {
      iss: 'https://accounts.google.com', sub: 'google_sub_alice', aud: 'g-client-1',
      email: 'alice@example.com', email_verified: true, nonce: boundNonce, exp: nowSec + 3600
    })
    await assert.rejects(
      () => oidc.signInSocial({ provider: 'google', idToken: collisionTok, nonce: 'raw_nonce_1' }, { dpopJkt: kp.jkt }),
      (e: unknown) => corge.errors.isCorgeHttpException(e) && e.status === 409 && e.code === 'ACCOUNT_LINK_REQUIRED'
    )

    // Explicit authenticated manual linking binds atomic _oidc_identities & succeeds; replaying same idToken fails!
    const linked = await oidc.linkSocialProvider('uid_existing', { provider: 'google', idToken: collisionTok, nonce: 'raw_nonce_1' }, kp.jkt)
    assert.equal(linked.linked, true)
    await assert.rejects(
      () => oidc.linkSocialProvider('uid_existing', { provider: 'google', idToken: collisionTok, nonce: 'raw_nonce_1' }, kp.jkt),
      (e: unknown) => corge.errors.isCorgeHttpException(e) && e.status === 401 && e.code === 'OIDC_TOKEN_REPLAYED'
    )

    // Subsequent signInSocial with fresh idToken resolves uid_existing via atomic _oidc_identities!
    const freshAliceTok = signJwtRs256(privateKey, 'dpop-oidc-kid', {
      iss: 'https://accounts.google.com', sub: 'google_sub_alice', aud: 'g-client-1', exp: nowSec + 3600, jti: 'fresh_2'
    })
    const signedIn = await oidc.signInSocial({ provider: 'google', idToken: freshAliceTok }, { dpopJkt: kp.jkt })
    assert.equal(signedIn.user.id, 'uid_existing')

    // Back-Channel Logout: rejects logout_token containing nonce; accepts valid events claim & revokes user!
    const { devApp } = client.createApp()
    const badLogoutWithNonce = signJwtRs256(privateKey, 'dpop-oidc-kid', {
      iss: 'https://accounts.google.com', aud: 'g-client-1', sub: 'google_sub_alice', iat: nowSec, jti: 'bcl_bad',
      nonce: 'forbidden_nonce', events: { 'http://schemas.openid.net/event/backchannel-logout': {} }
    })
    const badBclRes = await devApp.request('http://localhost/api/auth/backchannel-logout', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `logout_token=${encodeURIComponent(badLogoutWithNonce)}`
    })
    assert.equal(badBclRes.status, 400)

    const validLogoutTok = signJwtRs256(privateKey, 'dpop-oidc-kid', {
      iss: 'https://accounts.google.com', aud: 'g-client-1', sub: 'google_sub_alice', sid: 'sid_bcl_1', iat: nowSec, jti: 'bcl_ok_1',
      events: { 'http://schemas.openid.net/event/backchannel-logout': {} }
    })
    const okBclRes = await devApp.request('http://localhost/api/auth/backchannel-logout', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `logout_token=${encodeURIComponent(validLogoutTok)}`
    })
    assert.equal(okBclRes.status, 200)
    const bclData = (await okBclRes.json()) as { ok: boolean; uid?: string; sid?: string }
    assert.equal(bclData.ok, true)
    assert.equal(bclData.uid, 'uid_existing')
    assert.equal(bclData.sid, 'sid_bcl_1')
    const revDoc = db.store.get('_system/auth_revocations') as { revokedUsers?: Record<string, number>; revokedSessions?: Record<string, number> } | undefined
    assert.equal(typeof revDoc?.revokedUsers?.uid_existing, 'number')
    assert.equal(typeof revDoc?.revokedSessions?.sid_bcl_1, 'number')
    // Replay of same logout_token fails
    const replayBclRes = await devApp.request('http://localhost/api/auth/backchannel-logout', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `logout_token=${encodeURIComponent(validLogoutTok)}`
    })
    assert.equal(replayBclRes.status, 400)
  })

  test('5. Cookie CSRF defenses, RFC 9470 Step-Up (raw auth_time != iat, acr, RAR, single-use tickets) & external verifyDpopJwt', async () => {
    const db = createMockFirestore()
    const client = makeTestClient(db)
    corge.define.config({ auth: { allowedOrigins: ['https://app.example.com'] } })
    const { devApp } = client.createApp({
      routes: {
        dangerAction: corge.define.route({
          method: 'POST', path: '/danger', auth: 'user',
          stepUp: { maxAgeSeconds: 120, acrValues: ['mfa'], singleUseAction: 'wire_transfer', authorizationDetail: { type: 'payment_initiation', action: 'transfer' } },
          handler: () => ({ transferred: true })
        }),
        cookieMut: corge.define.route({
          method: 'POST', path: '/cookie-mut', auth: 'user', dpop: 'optional',
          handler: () => ({ ok: true })
        })
      }
    })

    // Cookie CSRF blocks cross-origin & text/plain mutations even in dpop: 'optional'
    const cookieToken = client.internals.auth.signAccessToken({
      uid: 'u_csrf', role: 'user', emailVerified: true, dpopJkt: null, transport: 'cookie',
      authTime: Math.floor(Date.now() / 1000), acr: 'pwd', sid: 'sid_c', familyId: 'fam_c', isDev: true
    }).accessToken
    const badOriginRes = await devApp.request('https://app.example.com/api/cookie-mut', {
      method: 'POST', headers: { origin: 'https://evil.com', 'content-type': 'application/json', cookie: `session=${cookieToken}` }, body: '{}'
    })
    assert.equal(badOriginRes.status, 403)
    const textPlainRes = await devApp.request('https://app.example.com/api/cookie-mut', {
      method: 'POST', headers: { origin: 'https://app.example.com', 'content-type': 'text/plain', cookie: `session=${cookieToken}` }, body: '{}'
    })
    assert.equal(textPlainRes.status, 415)

    // RFC 9470 Step-Up: stale auth_time fails with WWW-Authenticate insufficient_user_authentication + max_age + acr_values
    const kp = await generateDpopKeyPair('ES256')
    const staleAt = client.internals.auth.signAccessToken({
      uid: 'u_step', role: 'user', emailVerified: true, dpopJkt: kp.jkt, transport: 'dpop',
      authTime: Math.floor(Date.now() / 1000) - 600, acr: 'mfa', sid: 'sid_s1', familyId: 'fam_s1',
      authorizationDetails: [{ type: 'payment_initiation', actions: ['transfer'] }], isDev: true
    }).accessToken
    const nonce = client.auth.issueDpopNonce('https://app.example.com', true).nonce
    const staleProof = await clientCreateDpopProof({ keyPair: kp, method: 'POST', url: 'https://app.example.com/api/danger', accessToken: staleAt, nonce })
    const staleRes = await devApp.request('https://app.example.com/api/danger', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `DPoP ${staleAt}`, dpop: staleProof }, body: '{}'
    })
    assert.equal(staleRes.status, 401)
    const ch = parseWwwAuthenticateChallenge(staleRes.headers.get('www-authenticate'))
    assert.equal(ch?.error, 'insufficient_user_authentication')
    assert.equal(ch?.maxAge, 120)
    assert.deepEqual(ch?.acrValues, ['mfa'])

    // Fresh token WITHOUT auth_time (only fresh iat) MUST FAIL step-up (never conflate iat with auth_time!)
    const noAuthTimeAt = client.internals.auth.signAccessToken({
      uid: 'u_step', role: 'user', emailVerified: true, dpopJkt: kp.jkt, transport: 'dpop',
      acr: 'mfa', sid: 'sid_s2', familyId: 'fam_s2',
      authorizationDetails: [{ type: 'payment_initiation', actions: ['transfer'] }], isDev: true
    }).accessToken
    const noAuthTimeProof = await clientCreateDpopProof({ keyPair: kp, method: 'POST', url: 'https://app.example.com/api/danger', accessToken: noAuthTimeAt, nonce })
    const noAuthTimeRes = await devApp.request('https://app.example.com/api/danger', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `DPoP ${noAuthTimeAt}`, dpop: noAuthTimeProof }, body: '{}'
    })
    assert.equal(noAuthTimeRes.status, 401)

    // Fresh MFA + RAR + atomic single-use step-up ticket succeeds ONCE, second use fails!
    const freshAt = client.internals.auth.signAccessToken({
      uid: 'u_step', role: 'user', emailVerified: true, dpopJkt: kp.jkt, transport: 'dpop',
      authTime: Math.floor(Date.now() / 1000), acr: 'mfa', sid: 'sid_s3', familyId: 'fam_s3',
      authorizationDetails: [{ type: 'payment_initiation', actions: ['transfer'] }], isDev: true
    }).accessToken
    const { ticket } = await client.auth.issueStepUpTicket({ userId: 'u_step', action: 'wire_transfer', dpopJkt: kp.jkt, isDev: true })
    const p1 = await clientCreateDpopProof({ keyPair: kp, method: 'POST', url: 'https://app.example.com/api/danger', accessToken: freshAt, nonce })
    const okDanger = await devApp.request('https://app.example.com/api/danger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `DPoP ${freshAt}`, dpop: p1, 'x-step-up-ticket': ticket },
      body: '{}'
    })
    assert.equal(okDanger.status, 200)
    const p2 = await clientCreateDpopProof({ keyPair: kp, method: 'POST', url: 'https://app.example.com/api/danger', accessToken: freshAt, nonce })
    const replayTicket = await devApp.request('https://app.example.com/api/danger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `DPoP ${freshAt}`, dpop: p2, 'x-step-up-ticket': ticket },
      body: '{}'
    })
    assert.equal(replayTicket.status, 401)

    // External verifyDpopJwt (RFC 9449 RS helper) verifies cnf.jkt + mandatory audience
    const idpRsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const idpJwk = { ...(idpRsa.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'ext-1' }
    const extJwt = signJwtRs256(idpRsa.privateKey, 'ext-1', {
      iss: 'https://idp.partner.example', aud: 'corge-partner-api', sub: 'partner_u1',
      exp: Math.floor(Date.now() / 1000) + 300, cnf: { jkt: kp.jkt }, acr: 'mfa'
    })
    const extProof = await clientCreateDpopProof({ keyPair: kp, method: 'GET', url: 'https://app.example.com/api/partner', accessToken: extJwt })
    const extVerified = await client.auth.verifyDpopJwt({
      authorizationHeader: `DPoP ${extJwt}`, dpopHeader: extProof, method: 'GET', url: 'https://app.example.com/api/partner',
      issuer: 'https://idp.partner.example', audience: 'corge-partner-api', publicKeys: [idpJwk], isDev: true
    })
    assert.equal(extVerified.sub, 'partner_u1')
    assert.equal(extVerified.jkt, kp.jkt)
  })

  test('6. Zero-dependency @corgelabs/corge/dpop client createDpopFetch auto-retries DPoP-Nonce, refreshes expired at+jwt & verifies RFC 9728 metadata', async () => {
    const db = createMockFirestore()
    const client = makeTestClient(db)
    const { devApp } = client.createApp({
      routes: {
        whoami: corge.define.route({ method: 'GET', path: '/whoami', auth: 'user', handler: ({ userId, callerAuth }) => ({ userId, jkt: callerAuth.dpopJkt }) })
      }
    })

    // RFC 9728 metadata + JWKS endpoints
    const metaRes = await devApp.request('http://localhost:8791/api/.well-known/oauth-protected-resource')
    assert.equal(metaRes.status, 200)
    const meta = (await metaRes.json()) as { dpop_bound_access_tokens_required: boolean; dpop_signing_alg_values_supported: string[]; mcp_endpoint: string }
    assert.equal(meta.dpop_bound_access_tokens_required, true)
    assert.ok(meta.dpop_signing_alg_values_supported.includes('ES256'))
    assert.equal(meta.mcp_endpoint, 'http://localhost:8791/api/mcp')

    const jwksRes = await devApp.request('http://localhost:8791/api/.well-known/jwks.json')
    assert.equal(jwksRes.status, 200)
    assert.equal(((await jwksRes.json()) as { keys: unknown[] }).keys.length, 1)

    // Client createDpopFetch end-to-end with automatic 1st-request use_dpop_nonce retry!
    const kp = await generateDpopKeyPair('ES256')
    assert.equal(kp.jkt, await clientThumbprint(kp.publicJwk as JsonWebKey))
    const issued = await client.internals.auth.issueTokenPair({
      uid: 'u_client_1', role: 'user', emailVerified: true, dpopJkt: kp.jkt, transport: 'dpop',
      authTime: Math.floor(Date.now() / 1000), acr: 'pwd', isDev: true
    })

    let currentAt = issued.accessToken
    let currentRt = issued.refreshToken
    let httpCalls = 0
    const dpopFetch = createDpopFetch({
      keyPair: kp,
      getAccessToken: () => currentAt,
      getRefreshToken: () => currentRt,
      refreshUrl: 'http://localhost:8791/api/auth/refresh',
      onTokensRefreshed: (t) => {
        if (t.accessToken) currentAt = t.accessToken
        if (t.refreshToken) currentRt = t.refreshToken
      },
      fetch: async (input, init) => {
        httpCalls += 1
        return devApp.request(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, init)
      }
    })

    // First call triggers 401 use_dpop_nonce -> automatically retries with cached nonce -> 200!
    const res1 = await dpopFetch('http://localhost:8791/api/whoami')
    assert.equal(res1.status, 200)
    assert.deepEqual(await res1.json(), { userId: 'u_client_1', jkt: kp.jkt })
    assert.equal(httpCalls, 2)

    // Second call uses proactively refreshed DPoP-Nonce -> 1 RTT!
    const res2 = await dpopFetch('http://localhost:8791/api/whoami')
    assert.equal(res2.status, 200)
    assert.equal(httpCalls, 3)

    // Simulate TOKEN_EXPIRED on /api/whoami -> createDpopFetch automatically calls POST /api/auth/refresh & retries once!
    let simulatedExpiredOnce = true
    const refreshTestFetch = createDpopFetch({
      keyPair: kp,
      getAccessToken: () => currentAt,
      getRefreshToken: () => currentRt,
      refreshUrl: 'http://localhost:8791/api/auth/refresh',
      onTokensRefreshed: (t) => {
        if (t.accessToken) currentAt = t.accessToken
        if (t.refreshToken) currentRt = t.refreshToken
      },
      fetch: async (input, init) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (u.endsWith('/api/whoami') && simulatedExpiredOnce) {
          simulatedExpiredOnce = false
          return new Response(JSON.stringify({ error: 'Access token expired', code: 'TOKEN_EXPIRED' }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          })
        }
        if (u.endsWith('/api/auth/refresh')) {
          const freshPair = await client.internals.auth.issueTokenPair({
            uid: 'u_client_1', role: 'user', emailVerified: true, dpopJkt: kp.jkt, transport: 'dpop',
            authTime: Math.floor(Date.now() / 1000), acr: 'pwd', isDev: true
          })
          return new Response(JSON.stringify({
            accessToken: freshPair.accessToken, refreshToken: freshPair.refreshToken, tokenType: 'DPoP', expiresIn: freshPair.expiresIn
          }), { status: 200, headers: { 'content-type': 'application/json', 'dpop-nonce': client.auth.issueDpopNonce('http://localhost:8791', true).nonce } })
        }
        return devApp.request(u, init)
      }
    })
    const prevAt = currentAt
    // Even if caller passes a stale Authorization header (like AI SDK DefaultChatTransport), post-refresh retry must overwrite it!
    const refreshedRes = await refreshTestFetch('http://localhost:8791/api/whoami', {
      headers: { Authorization: `DPoP ${prevAt}` }
    })
    assert.equal(refreshedRes.status, 200)
    assert.notEqual(currentAt, prevAt, 'createDpopFetch must rotate and persist refreshed accessToken on TOKEN_EXPIRED')

    // FormData uploads must also auto-retry on 401 use_dpop_nonce (e.g., POST /api/files)
    let uploadAttempts = 0
    const uploadFetch = createDpopFetch({
      keyPair: kp,
      getAccessToken: () => currentAt,
      fetch: async (input, init) => {
        uploadAttempts += 1
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (uploadAttempts === 1) {
          return new Response(JSON.stringify({ error: 'Fresh DPoP-Nonce required', code: 'USE_DPOP_NONCE' }), {
            status: 401,
            headers: {
              'content-type': 'application/json',
              'www-authenticate': 'DPoP error="use_dpop_nonce"',
              'dpop-nonce': client.auth.issueDpopNonce('http://localhost:8791', true).nonce
            }
          })
        }
        assert.ok(init?.body instanceof FormData, 'Retried upload must preserve FormData body')
        assert.ok(new Headers(init?.headers).get('dpop'), 'Retried upload must carry fresh DPoP proof')
        assert.ok(u.endsWith('/api/files'))
        return new Response(JSON.stringify({ ref: 'u_client_1_0123456789abcdef01234567' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
    })
    const form = new FormData()
    form.append('file', new Blob(['%PDF-1.7 test'], { type: 'application/pdf' }), 'doc.pdf')
    const uploadRes = await uploadFetch('http://localhost:8791/api/files', { method: 'POST', body: form })
    assert.equal(uploadRes.status, 200)
    assert.equal(uploadAttempts, 2)

    // mintCustomToken returns RFC 6749 expiresIn alongside expiresInSeconds
    const origFetch = globalThis.fetch
    const mintSession = new AuthSessionEngine(client)
    mintSession.getAuth = () => ({
      createCustomToken: async () => 'fb_custom_tok',
      createSessionCookie: async () => 'fb_sess_cookie'
    }) as unknown as ReturnType<AuthSessionEngine['getAuth']>
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ idToken: 'fb_id_tok' }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof globalThis.fetch
    try {
      const minted = await mintSession.mintCustomToken('cp_test_user', {
        role: 'user', exchangeToken: true, dpopJkt: kp.jkt, tokenMode: 'dpop'
      })
      assert.equal(minted.tokenType, 'DPoP')
      assert.ok(minted.accessToken && minted.refreshToken)
      assert.equal(minted.expiresIn, minted.expiresInSeconds)
      assert.ok(typeof minted.expiresIn === 'number' && minted.expiresIn > 0)
      // Both sessionToken and idToken must be DPoP-bound in _dpop_bindings (no unbound Bearer downgrade!)
      const sessHash = createHash('sha256').update('fb_sess_cookie').digest('hex')
      const idHash = createHash('sha256').update('fb_id_tok').digest('hex')
      assert.equal(db.store.get(`_dpop_bindings/${sessHash}`)?.jkt, kp.jkt, 'sessionToken must be bound in _dpop_bindings')
      assert.equal(db.store.get(`_dpop_bindings/${idHash}`)?.jkt, kp.jkt, 'idToken must also be bound in _dpop_bindings')
    } finally {
      globalThis.fetch = origFetch
    }

    assert.ok(createHmac('sha256', 'k').update('v').digest('base64url').length > 10)
    assert.ok(createHash('sha256').update('v').digest('hex').length === 64)
  })
})
