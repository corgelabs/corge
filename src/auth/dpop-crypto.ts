import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type JsonWebKey,
  type KeyObject
} from 'node:crypto'
import type { Context } from 'hono'
import { CORGE_CONFIG, type AppEnv, type DpopSigningAlg } from '../config'
import { readRequestHeader } from '../utils'
import type { CreateDpopProofOptions, OidcTestJwk } from './schema'
import { hashTokenBase64Url } from './utils'

const PRIVATE_JWK_FIELDS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'] as const
const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export const ALG_SPECS: Record<
  DpopSigningAlg,
  { kty: 'EC' | 'OKP' | 'RSA'; crv?: string; hash: string | null; sigBytes?: number; rsaPss?: boolean }
> = {
  ES256: { kty: 'EC', crv: 'P-256', hash: 'sha256', sigBytes: 64 },
  ES384: { kty: 'EC', crv: 'P-384', hash: 'sha384', sigBytes: 96 },
  ES512: { kty: 'EC', crv: 'P-521', hash: 'sha512', sigBytes: 132 },
  EdDSA: { kty: 'OKP', crv: 'Ed25519', hash: null, sigBytes: 64 },
  PS256: { kty: 'RSA', hash: 'sha256', rsaPss: true },
  RS256: { kty: 'RSA', hash: 'sha256' }
}

export interface SigningKeyBundle {
  privateKey: KeyObject
  publicKey: KeyObject
  publicJwk: OidcTestJwk
  kid: string
}

export interface GracePayload {
  accessToken: string
  refreshToken: string
  expiresIn: number
  sid: string
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const sanitizeHeaderParam = (value: string): string => value.replace(/["\\\r\n]/g, ' ').trim()

export const buildWwwAuthenticateDpop = (params: {
  error?: string
  errorDescription?: string
  algs?: readonly string[]
  maxAge?: number
  acrValues?: readonly string[]
  resourceMetadata?: string
}): string => {
  const parts: string[] = []
  if (params.error) parts.push(`error="${sanitizeHeaderParam(params.error)}"`)
  if (params.errorDescription) parts.push(`error_description="${sanitizeHeaderParam(params.errorDescription)}"`)
  if (params.algs?.length) parts.push(`algs="${sanitizeHeaderParam(params.algs.join(' '))}"`)
  if (params.maxAge !== undefined) parts.push(`max_age="${Math.max(0, Math.floor(params.maxAge))}"`)
  if (params.acrValues?.length) parts.push(`acr_values="${sanitizeHeaderParam(params.acrValues.join(' '))}"`)
  if (params.resourceMetadata) parts.push(`resource_metadata="${sanitizeHeaderParam(params.resourceMetadata)}"`)
  return parts.length ? `DPoP ${parts.join(', ')}` : 'DPoP'
}

export const computeJwkThumbprint = (jwk: OidcTestJwk): string => {
  if (jwk.kty === 'EC') {
    if (!isNonEmptyStr(jwk.crv) || !isNonEmptyStr(jwk.x) || !isNonEmptyStr(jwk.y)) {
      throw new Error('Invalid EC JWK for RFC 7638 thumbprint')
    }
    return createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y }), 'utf8').digest('base64url')
  }
  if (jwk.kty === 'OKP') {
    if (!isNonEmptyStr(jwk.crv) || !isNonEmptyStr(jwk.x)) throw new Error('Invalid OKP JWK for RFC 7638 thumbprint')
    return createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: 'OKP', x: jwk.x }), 'utf8').digest('base64url')
  }
  if (jwk.kty === 'RSA') {
    if (!isNonEmptyStr(jwk.e) || !isNonEmptyStr(jwk.n)) throw new Error('Invalid RSA JWK for RFC 7638 thumbprint')
    return createHash('sha256').update(JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n }), 'utf8').digest('base64url')
  }
  throw new Error(`Unsupported JWK kty for DPoP thumbprint: ${String(jwk.kty ?? '')}`)
}

export const validatePublicDpopJwk = (jwk: unknown, alg: DpopSigningAlg): OidcTestJwk => {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) throw new Error('Missing DPoP JWK')
  const rec = jwk as OidcTestJwk
  for (const field of PRIVATE_JWK_FIELDS) {
    if (field in rec && rec[field] !== undefined) throw new Error(`Private JWK parameter "${field}" is forbidden`)
  }
  const spec = ALG_SPECS[alg]
  if (!spec || rec.kty !== spec.kty) throw new Error(`DPoP JWK kty does not match alg ${alg}`)
  if (spec.crv && rec.crv !== spec.crv) throw new Error(`DPoP JWK crv does not match alg ${alg}`)
  if (rec.kty === 'RSA') {
    if (!isNonEmptyStr(rec.n) || !isNonEmptyStr(rec.e)) throw new Error('Malformed RSA JWK')
    if (Buffer.from(rec.n, 'base64url').byteLength < 256) throw new Error('RSA key modulus must be at least 2048 bits')
  }
  return rec
}

export const verifyAsymmetricJwsSignature = (
  alg: DpopSigningAlg,
  signingInput: Buffer,
  sigB64: string,
  jwk: OidcTestJwk
): boolean => {
  const spec = ALG_SPECS[alg]
  const sig = Buffer.from(sigB64, 'base64url')
  if (spec.sigBytes !== undefined && sig.byteLength !== spec.sigBytes) return false
  const pubKey = createPublicKey({ key: jwk as unknown as JsonWebKey, format: 'jwk' })
  if (alg === 'EdDSA') return cryptoVerify(null, signingInput, pubKey, sig)
  if (spec.kty === 'EC') return cryptoVerify(spec.hash!, signingInput, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sig)
  const padding = spec.rsaPss ? constants.RSA_PKCS1_PSS_PADDING : constants.RSA_PKCS1_PADDING
  const opts = spec.rsaPss
    ? { key: pubKey, padding, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
    : { key: pubKey, padding }
  return cryptoVerify(spec.hash!, signingInput, opts, sig)
}

export const normalizeHtu = (rawUrl: string, pathPrefix?: string): string => {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Unsupported htu scheme')
  const scheme = parsed.protocol.toLowerCase()
  const host = parsed.hostname.toLowerCase()
  const port =
    parsed.port && !((scheme === 'https:' && parsed.port === '443') || (scheme === 'http:' && parsed.port === '80'))
      ? `:${parsed.port}`
      : ''
  const rawPath = parsed.pathname || '/'
  const prefix = pathPrefix ? `/${pathPrefix.replace(/^\/+|\/+$/g, '')}` : ''
  const fullPath =
    prefix && !rawPath.startsWith(prefix) ? `${prefix}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}` : rawPath
  return `${scheme}//${host}${port}${fullPath}`
}

export const isOriginTrustedForHtu = (origin: string, rawReqOrigin: string, isDev: boolean): boolean => {
  if (origin === rawReqOrigin) return true
  if (isDev && LOCALHOST_ORIGIN_RE.test(origin)) return true
  const allowlist = CORGE_CONFIG.auth.dpop.publicOrigins ?? CORGE_CONFIG.auth.allowedOrigins
  return allowlist.some((entry) => {
    if (typeof entry === 'string') return entry === origin
    entry.lastIndex = 0
    return entry.test(origin)
  })
}

export const resolveTrustedRequestHtu = (c: Context<AppEnv>): { htu: string; origin: string } => {
  const rawUrl = new URL(c.req.url)
  const rawOrigin = rawUrl.origin
  const isDev = Boolean(c.env?.isDev)
  const fwdProto = readRequestHeader(c, 'x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  const fwdHost = readRequestHeader(c, 'x-forwarded-host')?.split(',')[0]?.trim().toLowerCase()
  const sameHostHttps =
    fwdProto === 'https' && rawUrl.protocol === 'http:' && !LOCALHOST_ORIGIN_RE.test(rawOrigin)
      ? new URL(`https://${rawUrl.host}`).origin
      : undefined
  let effectiveOrigin = sameHostHttps ?? rawOrigin
  if (fwdHost && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(fwdHost)) {
    const scheme = fwdProto === 'http' || fwdProto === 'https' ? `${fwdProto}:` : rawUrl.protocol
    try {
      const candidate = new URL(`${scheme}//${fwdHost}`).origin
      if (isOriginTrustedForHtu(candidate, rawOrigin, isDev) || candidate === sameHostHttps) effectiveOrigin = candidate
    } catch {}
  }
  const htu = normalizeHtu(`${effectiveOrigin}${rawUrl.pathname}`, CORGE_CONFIG.auth.dpop.htuPathPrefix)
  return { htu, origin: new URL(htu).origin }
}

export const createDpopProof = (opts: CreateDpopProofOptions): string => {
  const spec = ALG_SPECS[opts.alg]
  if (!spec) throw new Error(`Unsupported DPoP signing algorithm: ${opts.alg}`)
  const headerB64 = Buffer.from(
    JSON.stringify({ typ: 'dpop+jwt', alg: opts.alg, jwk: validatePublicDpopJwk(opts.publicJwk, opts.alg) }),
    'utf8'
  ).toString('base64url')
  const payload: Record<string, unknown> = {
    jti: opts.jti ?? randomUUID(),
    htm: opts.method.toUpperCase(),
    htu: normalizeHtu(opts.url),
    iat: opts.iat ?? Math.floor(Date.now() / 1000),
    ...(opts.accessToken ? { ath: hashTokenBase64Url(opts.accessToken) } : {}),
    ...(opts.nonce ? { nonce: opts.nonce } : {})
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8')
  let sigBuf: Buffer
  if (opts.alg === 'EdDSA') {
    sigBuf = cryptoSign(null, signingInput, opts.privateKey)
  } else if (spec.kty === 'EC') {
    sigBuf = cryptoSign(spec.hash!, signingInput, { key: opts.privateKey, dsaEncoding: 'ieee-p1363' })
  } else {
    const padding = spec.rsaPss ? constants.RSA_PKCS1_PSS_PADDING : constants.RSA_PKCS1_PADDING
    const signOpts = spec.rsaPss
      ? { key: opts.privateKey, padding, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
      : { key: opts.privateKey, padding }
    sigBuf = cryptoSign(spec.hash!, signingInput, signOpts)
  }
  return `${headerB64}.${payloadB64}.${sigBuf.toString('base64url')}`
}

export const buildEd25519Bundle = (privateKey: KeyObject, explicitKid?: string): SigningKeyBundle => {
  const publicKey = createPublicKey(privateKey)
  const rawJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>
  if (rawJwk.kty !== 'OKP' || rawJwk.crv !== 'Ed25519') throw new Error('Signing key must be an Ed25519 key')
  const kid = explicitKid ?? createHash('sha256').update(String(rawJwk.x ?? ''), 'utf8').digest('base64url').slice(0, 16)
  return {
    privateKey,
    publicKey,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: String(rawJwk.x ?? ''), kid, use: 'sig', alg: 'EdDSA' },
    kid
  }
}

export const keyBundleFromEd25519Seed = (seed: Buffer): SigningKeyBundle => {
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed])
  return buildEd25519Bundle(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }))
}

export const parseExplicitEd25519Key = (raw: string, isDev: boolean): SigningKeyBundle => {
  const trimmed = raw.trim()
  if (trimmed.startsWith('-----BEGIN')) return buildEd25519Bundle(createPrivateKey(trimmed))
  if (trimmed.startsWith('{')) {
    const jwk = JSON.parse(trimmed) as JsonWebKey & { kid?: string }
    return buildEd25519Bundle(createPrivateKey({ key: jwk, format: 'jwk' }), jwk.kid)
  }
  const seed = Buffer.from(
    hkdfSync('sha256', trimmed, 'corge:at-jwt:explicit:v1', `${CORGE_CONFIG.gcpProject}:${isDev ? 'dev' : 'prod'}`, 32)
  )
  return keyBundleFromEd25519Seed(seed)
}

const deriveGraceAesKey = (rawRefreshToken: string, familyId: string): Buffer =>
  Buffer.from(hkdfSync('sha256', rawRefreshToken, familyId, 'corge:rt-grace:v1', 32))

export const encryptGracePayload = (
  rawRefreshToken: string,
  familyId: string,
  tokenHash: string,
  payload: GracePayload
): string => {
  const key = deriveGraceAesKey(rawRefreshToken, familyId)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(`${tokenHash}:${familyId}`, 'utf8'))
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`
}

export const decryptGracePayload = (
  rawRefreshToken: string,
  familyId: string,
  tokenHash: string,
  encoded: string
): GracePayload | null => {
  const parts = encoded.split('.')
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null
  try {
    const key = deriveGraceAesKey(rawRefreshToken, familyId)
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'base64url'))
    decipher.setAAD(Buffer.from(`${tokenHash}:${familyId}`, 'utf8'))
    decipher.setAuthTag(Buffer.from(parts[1], 'base64url'))
    const plain = Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64url')), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(plain) as Partial<GracePayload>
    if (typeof parsed.accessToken !== 'string' || typeof parsed.refreshToken !== 'string' || typeof parsed.expiresIn !== 'number') {
      return null
    }
    return {
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken,
      expiresIn: parsed.expiresIn,
      sid: typeof parsed.sid === 'string' ? parsed.sid : ''
    }
  } catch {
    return null
  }
}
