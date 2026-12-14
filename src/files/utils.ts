import { CORGE_CONFIG } from '../config'
import { fileRef } from '../db'

export const canAccessFile = (userId: string, ref: string, role?: string): boolean => {
  if (role === 'anon') return false
  return (
    role === 'admin' ||
    userId === CORGE_CONFIG.auth.adminUserId ||
    (Boolean(userId) && fileRef.safeParse(ref).success && ref.slice(0, -25) === userId)
  )
}

export const clampSignedUrlTtlMs = (expiresInMs: number): number => {
  const safe = typeof expiresInMs === 'number' && Number.isFinite(expiresInMs) ? expiresInMs : 15 * 60_000
  return Math.min(7 * 86_400_000, Math.max(60_000, safe))
}

export const formatContentDisposition = (disposition: 'inline' | 'attachment', rawName: string): string => {
  const cleaned = (rawName || 'file').replace(/[\x00-\x1f\x7f/\\]/g, '_').trim() || 'file'
  const ascii = cleaned.replace(/[^\x20-\x7e]|["\\;]/g, '_') || 'file'
  const encoded = encodeURIComponent(cleaned).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export const isGcsNotFoundError = (err: unknown): boolean => {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  const msg = err instanceof Error ? err.message : String(err)
  return code === 404 || code === '404' || /not\s*found|no such object/i.test(msg)
}

export const hasValidMagicBytes = (type: string, bytes: Uint8Array): boolean => {
  switch (type) {
    case 'application/pdf':
      return (
        bytes.byteLength >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d
      )
    case 'image/png':
      return (
        bytes.byteLength >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      )
    case 'image/jpeg':
      return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case 'image/webp':
      return (
        bytes.byteLength >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      )
    case 'image/gif':
      return (
        bytes.byteLength >= 6 &&
        bytes[0] === 0x47 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x38 &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
      )
    case 'image/bmp':
      return bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d
    case 'image/tiff':
      return (
        bytes.byteLength >= 4 &&
        ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
          (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
      )
    case 'image/avif':
      return (
        bytes.byteLength >= 12 &&
        bytes[4] === 0x66 &&
        bytes[5] === 0x74 &&
        bytes[6] === 0x79 &&
        bytes[7] === 0x70 &&
        ((bytes[8] === 0x61 && bytes[9] === 0x76 && bytes[10] === 0x69 && (bytes[11] === 0x66 || bytes[11] === 0x73)) ||
          (bytes[8] === 0x6d && bytes[9] === 0x69 && bytes[10] === 0x66 && bytes[11] === 0x31))
      )
    default:
      return false
  }
}
