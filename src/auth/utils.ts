import { createHash } from 'node:crypto'
import type { DecodedIdToken, UserRecord } from 'firebase-admin/auth'
import type { Context } from 'hono'
import { CORGE_CONFIG, type AppEnv, type DbRole } from '../config'
import type { EntryId } from '../db'
import { normalizeDate } from '../utils'
import type { AuthUser, LinkedProvider, OAuthProvider, UserAuthMetaRecord } from './schema'

export const sessionCookieAttrs = (isDev: boolean, c: Context<AppEnv>) => ({
  httpOnly: true,
  secure: !isDev || c.req.header('x-forwarded-proto') === 'https' || c.req.url.startsWith('https://'),
  path: '/',
  sameSite: 'Lax' as const
})

export const refreshCookieAttrs = (isDev: boolean, c: Context<AppEnv>) => ({
  httpOnly: true,
  secure: !isDev || c.req.header('x-forwarded-proto') === 'https' || c.req.url.startsWith('https://'),
  path: '/api/auth/refresh',
  sameSite: 'Lax' as const
})

export const hashTokenBase64Url = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('base64url')

export type ParsedAuthHeader =
  | { scheme: 'bearer' | 'dpop'; token: string }
  | { malformed: true }
  | null

export const parseAuthorizationHeader = (raw?: string): ParsedAuthHeader => {
  if (!raw || !raw.trim()) return null
  const trimmed = raw.trim()
  if (trimmed.includes(',')) return { malformed: true }
  const match = /^(Bearer|DPoP)\s+(\S+)$/i.exec(trimmed)
  if (!match?.[1] || !match[2]) return { malformed: true }
  return { scheme: match[1].toLowerCase() === 'dpop' ? 'dpop' : 'bearer', token: match[2] }
}

export const parseJwtParts = (
  jwt: string
): {
  headerB64: string
  payloadB64: string
  sigB64: string
  header: Record<string, unknown>
  payload: Record<string, unknown>
} | null => {
  const parts = jwt.split('.')
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as unknown
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown
    if (!header || typeof header !== 'object' || Array.isArray(header)) return null
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
    return {
      headerB64: parts[0],
      payloadB64: parts[1],
      sigB64: parts[2],
      header: header as Record<string, unknown>,
      payload: payload as Record<string, unknown>
    }
  } catch {
    return null
  }
}

export const resolveUserRole = (userId?: EntryId, explicitRole?: DbRole): DbRole => {
  if (explicitRole === 'admin' || explicitRole === 'user' || explicitRole === 'anon') return explicitRole
  if (userId === CORGE_CONFIG.auth.adminUserId) return 'admin'
  return userId ? 'user' : 'anon'
}

export const resolveTokenRole = (decoded: DecodedIdToken | { role?: unknown }, uid: EntryId): DbRole =>
  uid === CORGE_CONFIG.auth.adminUserId || decoded.role === 'admin' ? 'admin' : 'user'

export const hashToken = (raw: string): string => createHash('sha256').update(raw.trim()).digest('hex')

export const parseLinkedProviders = (rawProviders: unknown, fallbackDate = new Date()): LinkedProvider[] => {
  if (!Array.isArray(rawProviders)) return []
  return rawProviders
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    .map((p) => ({
      provider: (p.provider === 'apple' ? 'apple' : 'google') as OAuthProvider,
      providerUserId: String(p.providerUserId ?? ''),
      ...(p.email !== undefined ? { email: (p.email as string | null) ?? null } : {}),
      linkedAt: normalizeDate(p.linkedAt, fallbackDate)
    }))
    .filter((p) => Boolean(p.providerUserId))
}

export const resolveFirebaseAcr = (decoded: Record<string, unknown>, explicit?: string): string | undefined => {
  if (explicit) return explicit
  if (typeof decoded.acr === 'string' && decoded.acr) return decoded.acr
  const fb = decoded.firebase as { sign_in_second_factor?: string; sign_in_provider?: string } | undefined
  if (fb?.sign_in_second_factor) return 'mfa'
  if (fb?.sign_in_provider === 'google.com') return 'oidc:google'
  if (fb?.sign_in_provider === 'apple.com') return 'oidc:apple'
  return undefined
}

export const buildSessionAuthUser = (
  decoded: { uid: EntryId; email?: string; name?: unknown; picture?: unknown; role?: unknown },
  role: DbRole,
  emailVerified: boolean,
  now: Date,
  profile?: { email?: string; name?: string; avatarUrl?: string },
  meta?: UserAuthMetaRecord
): AuthUser => {
  const avatarUrl = profile?.avatarUrl ?? (decoded.picture as string | undefined) ?? meta?.avatarUrl
  return {
    id: decoded.uid,
    email: decoded.email ?? profile?.email ?? meta?.email ?? null,
    emailVerified,
    name: profile?.name ?? (decoded.name as string | undefined) ?? meta?.name ?? null,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(meta?.recoveryEmail !== undefined ? { recoveryEmail: meta.recoveryEmail } : {}),
    ...(meta?.recoveryEmailVerified !== undefined ? { recoveryEmailVerified: meta.recoveryEmailVerified } : {}),
    ...(meta?.linkedProviders?.length ? { linkedProviders: meta.linkedProviders } : {}),
    ...(decoded.role ? { customClaims: { role } } : {}),
    deleted: false,
    createdAt: meta?.createdAt ?? now,
    updatedAt: now
  }
}

export const mapUserRecord = (u: UserRecord, meta?: UserAuthMetaRecord): AuthUser => {
  const createdAt = new Date(u.metadata.creationTime || Date.now())
  const updatedAt = new Date(u.metadata.lastRefreshTime || u.metadata.creationTime || Date.now())
  const linkedProviders = meta?.linkedProviders ?? []
  const avatarUrl = u.photoURL ?? meta?.avatarUrl ?? undefined

  return {
    id: u.uid,
    email: u.email ?? meta?.email ?? null,
    emailVerified: Boolean(u.emailVerified),
    name: u.displayName ?? meta?.name ?? null,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(meta?.recoveryEmail !== undefined ? { recoveryEmail: meta.recoveryEmail } : {}),
    ...(meta?.recoveryEmailVerified !== undefined ? { recoveryEmailVerified: meta.recoveryEmailVerified } : {}),
    ...(linkedProviders.length > 0 ? { linkedProviders } : {}),
    ...(u.customClaims ? { customClaims: u.customClaims } : {}),
    deleted: u.disabled,
    createdAt,
    updatedAt
  }
}

export const fetchIdentityToolkit = async <T = Record<string, unknown>>(
  endpoint: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs = 10_000
): Promise<{ ok: boolean; status: number; data: T }> => {
  const trimmedKey = apiKey?.trim()
  if (!trimmedKey) throw new Error('WEB_API_KEY is required for IdentityToolkit requests')
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/${endpoint}?key=${encodeURIComponent(trimmedKey)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    }
  )
  const data = (await res.json().catch(() => ({}))) as T
  return { ok: res.ok, status: res.status, data }
}
