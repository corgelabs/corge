export type DpopClientAlg = 'ES256' | 'ES384' | 'Ed25519'
export type DpopJwsAlg = 'ES256' | 'ES384' | 'EdDSA'

export interface DpopKeyPair {
  privateKey: CryptoKey
  publicKey: CryptoKey
  publicJwk: JsonWebKey
  jkt: string
  alg: DpopJwsAlg
}

export interface ClientDpopProofOptions {
  keyPair: Pick<DpopKeyPair, 'privateKey' | 'publicJwk' | 'alg'>
  method: string
  url: string
  accessToken?: string
  nonce?: string
  jti?: string
  iat?: number
}

export interface ParsedWwwAuthenticate {
  scheme: string
  error?: string
  errorDescription?: string
  algs?: string[]
  maxAge?: number
  acrValues?: string[]
  resourceMetadata?: string
  params: Record<string, string>
}

export interface DpopNonceCache {
  get: (origin: string) => string | undefined | Promise<string | undefined>
  set: (origin: string, nonce: string) => void | Promise<void>
}

export interface DpopRefreshedTokens {
  accessToken?: string
  refreshToken?: string
  expiresIn?: number
}

export interface DpopFetchOptions {
  keyPair: DpopKeyPair | (() => Promise<DpopKeyPair>)
  getAccessToken?: () => string | null | undefined | Promise<string | null | undefined>
  getRefreshToken?: () => string | null | undefined | Promise<string | null | undefined>
  refreshUrl?: string
  onTokensRefreshed?: (tokens: DpopRefreshedTokens) => void | Promise<void>
  fetch?: typeof globalThis.fetch
  nonceCache?: DpopNonceCache
  maxNonceRetries?: number
  credentials?: RequestCredentials
}

const textEncoder = new TextEncoder()

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64')
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const strToBase64Url = (str: string): string => bytesToBase64Url(textEncoder.encode(str))

const sha256Base64Url = async (input: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(input))
  return bytesToBase64Url(new Uint8Array(digest))
}

const normalizeClientHtu = (rawUrl: string): { htu: string; origin: string } => {
  const parsed = new URL(rawUrl, typeof globalThis.location !== 'undefined' ? globalThis.location.href : undefined)
  const scheme = parsed.protocol.toLowerCase()
  const host = parsed.hostname.toLowerCase()
  const port =
    parsed.port && !((scheme === 'https:' && parsed.port === '443') || (scheme === 'http:' && parsed.port === '80'))
      ? `:${parsed.port}`
      : ''
  const origin = `${scheme}//${host}${port}`
  return { htu: `${origin}${parsed.pathname || '/'}`, origin }
}

const randomJti = (): string => {
  if (typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

const toMinimalPublicJwk = (jwk: JsonWebKey): JsonWebKey => {
  if (jwk.kty === 'EC') return { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y }
  if (jwk.kty === 'OKP') return { kty: 'OKP', crv: jwk.crv, x: jwk.x }
  if (jwk.kty === 'RSA') return { kty: 'RSA', e: jwk.e, n: jwk.n }
  throw new Error(`Unsupported JWK kty: ${String(jwk.kty ?? '')}`)
}

export const computeJwkThumbprint = async (jwk: JsonWebKey): Promise<string> => {
  if (jwk.kty === 'EC' && jwk.crv && jwk.x && jwk.y) {
    return sha256Base64Url(JSON.stringify({ crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y }))
  }
  if (jwk.kty === 'OKP' && jwk.crv && jwk.x) {
    return sha256Base64Url(JSON.stringify({ crv: jwk.crv, kty: 'OKP', x: jwk.x }))
  }
  if (jwk.kty === 'RSA' && jwk.e && jwk.n) {
    return sha256Base64Url(JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n }))
  }
  throw new Error(`Invalid JWK for RFC 7638 thumbprint: ${String(jwk.kty ?? '')}`)
}

export const computeOidcBoundNonce = async (jkt: string, rawNonce?: string): Promise<string> =>
  sha256Base64Url(rawNonce ? `${jkt}:${rawNonce}` : jkt)

export const generateDpopKeyPair = async (
  alg: DpopClientAlg = 'ES256',
  opts?: { extractable?: boolean }
): Promise<DpopKeyPair> => {
  const extractable = opts?.extractable === true
  const subtle = globalThis.crypto.subtle
  let generated: CryptoKeyPair
  let jwsAlg: DpopJwsAlg
  if (alg === 'Ed25519') {
    generated = (await subtle.generateKey('Ed25519', extractable, ['sign', 'verify'])) as CryptoKeyPair
    jwsAlg = 'EdDSA'
  } else {
    const namedCurve = alg === 'ES384' ? 'P-384' : 'P-256'
    generated = await subtle.generateKey({ name: 'ECDSA', namedCurve }, extractable, ['sign', 'verify'])
    jwsAlg = alg
  }
  const exported = await subtle.exportKey('jwk', generated.publicKey)
  const publicJwk = toMinimalPublicJwk(exported)
  const jkt = await computeJwkThumbprint(publicJwk)
  return { privateKey: generated.privateKey, publicKey: generated.publicKey, publicJwk, jkt, alg: jwsAlg }
}

export const createDpopProof = async (opts: ClientDpopProofOptions): Promise<string> => {
  const { htu } = normalizeClientHtu(opts.url)
  const headerB64 = strToBase64Url(JSON.stringify({ typ: 'dpop+jwt', alg: opts.keyPair.alg, jwk: toMinimalPublicJwk(opts.keyPair.publicJwk) }))
  const ath = opts.accessToken ? await sha256Base64Url(opts.accessToken) : undefined
  const payload: Record<string, unknown> = {
    jti: opts.jti ?? randomJti(),
    htm: opts.method.toUpperCase(),
    htu,
    iat: opts.iat ?? Math.floor(Date.now() / 1000),
    ...(ath ? { ath } : {}),
    ...(opts.nonce ? { nonce: opts.nonce } : {})
  }
  const payloadB64 = strToBase64Url(JSON.stringify(payload))
  const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`)
  const signAlg =
    opts.keyPair.alg === 'EdDSA'
      ? 'Ed25519'
      : { name: 'ECDSA', hash: opts.keyPair.alg === 'ES384' ? 'SHA-384' : 'SHA-256' }
  const sigBuf = await globalThis.crypto.subtle.sign(signAlg, opts.keyPair.privateKey, signingInput)
  return `${headerB64}.${payloadB64}.${bytesToBase64Url(new Uint8Array(sigBuf))}`
}

export const parseWwwAuthenticateChallenge = (header: string | null | undefined): ParsedWwwAuthenticate | null => {
  if (!header?.trim()) return null
  const trimmed = header.trim()
  const spaceIdx = trimmed.indexOf(' ')
  const scheme = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).trim()
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1)
  const params: Record<string, string> = {}
  for (const match of rest.matchAll(/([A-Za-z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/g)) {
    const k = match[1]?.toLowerCase()
    const v = match[2] ?? match[3] ?? ''
    if (k) params[k] = v
  }
  const maxAgeRaw = params.max_age !== undefined ? Number(params.max_age) : undefined
  return {
    scheme,
    ...(params.error ? { error: params.error } : {}),
    ...(params.error_description ? { errorDescription: params.error_description } : {}),
    ...(params.algs ? { algs: params.algs.split(/\s+/).filter(Boolean) } : {}),
    ...(maxAgeRaw !== undefined && Number.isFinite(maxAgeRaw) ? { maxAge: maxAgeRaw } : {}),
    ...(params.acr_values ? { acrValues: params.acr_values.split(/\s+/).filter(Boolean) } : {}),
    ...(params.resource_metadata ? { resourceMetadata: params.resource_metadata } : {}),
    params
  }
}

const isUseDpopNonceResponse = async (res: Response): Promise<boolean> => {
  if (res.status !== 400 && res.status !== 401) return false
  const www = parseWwwAuthenticateChallenge(res.headers.get('www-authenticate'))
  if (www?.error === 'use_dpop_nonce') return true
  if (!res.headers.get('dpop-nonce')) return false
  try {
    const cloned = res.clone()
    const data = (await cloned.json()) as { oauthError?: unknown; code?: unknown; error?: unknown } | null
    return data?.oauthError === 'use_dpop_nonce' || data?.code === 'USE_DPOP_NONCE' || data?.error === 'use_dpop_nonce'
  } catch {
    return false
  }
}

const isTokenExpiredResponse = async (res: Response): Promise<boolean> => {
  if (res.status !== 401) return false
  try {
    const data = (await res.clone().json()) as { code?: unknown } | null
    return data?.code === 'TOKEN_EXPIRED'
  } catch {
    return false
  }
}

const canRetryBody = (body: BodyInit | null | undefined): boolean =>
  body === undefined ||
  body === null ||
  typeof body === 'string' ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body) ||
  (typeof Blob !== 'undefined' && body instanceof Blob) ||
  (typeof FormData !== 'undefined' && body instanceof FormData) ||
  (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams)

export const createDpopFetch = (opts: DpopFetchOptions): typeof globalThis.fetch => {
  const baseFetch = opts.fetch ?? globalThis.fetch
  const memNonces = new Map<string, string>()
  const nonceCache: DpopNonceCache = opts.nonceCache ?? {
    get: (o) => memNonces.get(o),
    set: (o, n) => { memNonces.set(o, n) }
  }
  const maxNonceRetries = Math.max(0, Math.min(2, opts.maxNonceRetries ?? 1))
  let inFlightRefresh: Promise<DpopRefreshedTokens | null> | null = null

  const resolveKp = async (): Promise<DpopKeyPair> =>
    typeof opts.keyPair === 'function' ? opts.keyPair() : opts.keyPair

  const executeOnce = async (
    url: string,
    method: string,
    baseInit: RequestInit,
    kp: DpopKeyPair,
    accessToken: string | undefined,
    origin: string,
    forceAuthHeader = false
  ): Promise<Response> => {
    const headers = new Headers(baseInit.headers)
    if (accessToken && (forceAuthHeader || !headers.has('authorization'))) {
      headers.set('authorization', `DPoP ${accessToken}`)
    }
    const nonce = await nonceCache.get(origin)
    const proof = await createDpopProof({ keyPair: kp, method, url, accessToken, nonce })
    headers.set('DPoP', proof)
    const res = await baseFetch(url, {
      ...baseInit,
      method,
      headers,
      ...(opts.credentials !== undefined && baseInit.credentials === undefined ? { credentials: opts.credentials } : {})
    })
    const freshNonce = res.headers.get('dpop-nonce')?.trim()
    if (freshNonce) await nonceCache.set(origin, freshNonce)
    return res
  }

  const runSingleflightRefresh = async (kp: DpopKeyPair): Promise<DpopRefreshedTokens | null> => {
    if (!opts.refreshUrl) return null
    if (inFlightRefresh) return inFlightRefresh
    inFlightRefresh = (async () => {
      try {
        const refreshToken = (await opts.getRefreshToken?.()) ?? undefined
        const body = refreshToken ? JSON.stringify({ refreshToken }) : '{}'
        const refreshInit: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' }, body }
        const { origin } = normalizeClientHtu(opts.refreshUrl!)
        let res = await executeOnce(opts.refreshUrl!, 'POST', refreshInit, kp, undefined, origin)
        if (maxNonceRetries > 0 && (await isUseDpopNonceResponse(res)) && res.headers.get('dpop-nonce')) {
          res = await executeOnce(opts.refreshUrl!, 'POST', refreshInit, kp, undefined, origin)
        }
        if (!res.ok) return null
        const data = (await res.json().catch(() => ({}))) as DpopRefreshedTokens
        await opts.onTokensRefreshed?.(data)
        return data
      } finally {
        inFlightRefresh = null
      }
    })()
    return inFlightRefresh
  }

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const baseInit: RequestInit = input instanceof Request ? { headers: input.headers, ...init } : { ...init }
    const { origin } = normalizeClientHtu(url)
    const kp = await resolveKp()
    let accessToken = (await opts.getAccessToken?.()) ?? undefined

    let res = await executeOnce(url, method, baseInit, kp, accessToken, origin)
    for (let attempt = 0; attempt < maxNonceRetries; attempt += 1) {
      if (!canRetryBody(baseInit.body)) break
      if (!(await isUseDpopNonceResponse(res)) || !res.headers.get('dpop-nonce')) break
      res = await executeOnce(url, method, baseInit, kp, accessToken, origin)
    }

    if (opts.refreshUrl && url !== opts.refreshUrl && canRetryBody(baseInit.body) && (await isTokenExpiredResponse(res))) {
      const refreshed = await runSingleflightRefresh(kp)
      if (refreshed) {
        accessToken = refreshed.accessToken ?? (await opts.getAccessToken?.()) ?? undefined
        res = await executeOnce(url, method, baseInit, kp, accessToken, origin, true)
        if (maxNonceRetries > 0 && (await isUseDpopNonceResponse(res)) && res.headers.get('dpop-nonce')) {
          res = await executeOnce(url, method, baseInit, kp, accessToken, origin, true)
        }
      }
    }
    return res
  }
}

export interface IndexedDbDpopKeyStore {
  get: (keyId?: string) => Promise<DpopKeyPair | null>
  getOrCreate: (keyId?: string, alg?: DpopClientAlg) => Promise<DpopKeyPair>
  delete: (keyId?: string) => Promise<void>
}

export const createIndexedDbDpopKeyStore = (opts?: { dbName?: string; storeName?: string }): IndexedDbDpopKeyStore => {
  const dbName = opts?.dbName ?? 'corge-dpop-keys'
  const storeName = opts?.storeName ?? 'keypairs'
  const openDb = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      if (typeof globalThis.indexedDB === 'undefined') {
        reject(new Error('IndexedDB is not available in this runtime'))
        return
      }
      const req = globalThis.indexedDB.open(dbName, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) req.result.createObjectStore(storeName)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'))
    })

  const get = async (keyId = 'default'): Promise<DpopKeyPair | null> => {
    const db = await openDb()
    try {
      return await new Promise<DpopKeyPair | null>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly')
        const req = tx.objectStore(storeName).get(keyId)
        req.onsuccess = () => resolve((req.result as DpopKeyPair | undefined) ?? null)
        req.onerror = () => reject(req.error ?? new Error('Failed to read DPoP keypair'))
      })
    } finally {
      db.close()
    }
  }

  const getOrCreate = async (keyId = 'default', alg: DpopClientAlg = 'ES256'): Promise<DpopKeyPair> => {
    const existing = await get(keyId)
    if (existing) return existing
    const fresh = await generateDpopKeyPair(alg, { extractable: false })
    const db = await openDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite')
        const req = tx.objectStore(storeName).put(fresh, keyId)
        req.onsuccess = () => resolve()
        req.onerror = () => reject(req.error ?? new Error('Failed to persist DPoP keypair'))
      })
    } finally {
      db.close()
    }
    return fresh
  }

  const del = async (keyId = 'default'): Promise<void> => {
    const db = await openDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite')
        const req = tx.objectStore(storeName).delete(keyId)
        req.onsuccess = () => resolve()
        req.onerror = () => reject(req.error ?? new Error('Failed to delete DPoP keypair'))
      })
    } finally {
      db.close()
    }
  }

  return { get, getOrCreate, delete: del }
}
