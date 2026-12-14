import { CORGE_CONFIG } from '../../config'
import { readEnvValue, resolveEnvScopedKey } from '../../utils'
import type { CloudPushConfig, FcmApiResponse, SendPushInput } from './schema'

export const isUsableDeviceToken = (
  token: string | null | undefined,
  ignoredSubstrings?: readonly string[]
): token is string => {
  if (!token) return false
  const trimmed = token.trim()
  if (!trimmed) return false
  if (ignoredSubstrings?.some((sub) => sub && trimmed.includes(sub))) return false
  return true
}

export const resolveFcmProjectId = (
  cfg: CloudPushConfig,
  isDev: boolean,
  explicitProjectId?: string,
  envMap: Record<string, string | undefined> = process.env
): string => {
  if (explicitProjectId?.trim()) return explicitProjectId.trim()
  const fromEnv = readEnvValue(envMap, cfg.projectIdEnv, isDev)
  if (fromEnv) return fromEnv
  const fromStatic = resolveEnvScopedKey(cfg.projectId, isDev)
  if (fromStatic) return fromStatic
  return CORGE_CONFIG.gcpProject
}

export const collectCloudPushSecrets = (cfg: CloudPushConfig, isDev: boolean): string[] => {
  if (!cfg.enabled) return []
  const key = resolveEnvScopedKey(cfg.projectIdEnv, isDev)
  return key ? [key] : []
}

const resolveWebUrl = (
  link: string | undefined,
  webLink: string | undefined,
  cfg: CloudPushConfig,
  isDev: boolean
): URL | undefined => {
  const raw = webLink?.trim() || link?.trim()
  if (!raw || raw.startsWith('//')) return undefined
  if (/^https:\/\//i.test(raw)) {
    try {
      return new URL(raw)
    } catch {
      return undefined
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return undefined
  const base = resolveEnvScopedKey(cfg.webBaseUrl, isDev)
  if (!base) return undefined
  try {
    const baseUrl = new URL(base)
    const resolved = new URL(raw.startsWith('/') ? raw : `/${raw}`, baseUrl)
    return resolved.origin === baseUrl.origin ? resolved : undefined
  } catch {
    return undefined
  }
}

export const buildFcmV1Payload = (
  input: SendPushInput,
  cfg: CloudPushConfig,
  isDev: boolean
): Record<string, unknown> => {
  const silent = Boolean(input.silent)
  const title = input.title ?? cfg.defaultTitle ?? CORGE_CONFIG.appName
  const body = input.body ?? ''
  const webUrl = silent ? undefined : resolveWebUrl(input.link, input.webLink, cfg, isDev)
  const apsBadge = input.badge === undefined ? undefined : input.badge > 0 ? input.badge : 0

  return {
    message: {
      token: input.token.trim(),
      ...(!silent ? { notification: { title, body } } : {}),
      ...(input.data && Object.keys(input.data).length > 0 ? { data: input.data } : {}),
      apns: {
        headers: {
          'apns-priority': silent ? '5' : '10',
          'apns-push-type': silent ? 'background' : 'alert'
        },
        payload: {
          aps: {
            ...(!silent ? { alert: { title, body }, sound: 'default' } : { 'content-available': 1 }),
            ...(apsBadge !== undefined ? { badge: apsBadge } : {}),
            ...(!silent && input.link ? { click_action: input.link } : {})
          }
        }
      },
      android: {
        priority: 'high',
        ...(input.ttlSeconds ? { ttl: `${input.ttlSeconds}s` } : {}),
        ...(!silent
          ? {
              notification: {
                title,
                body,
                sound: 'default',
                ...(input.link ? { click_action: input.link } : {})
              }
            }
          : {})
      },
      ...(webUrl
        ? {
            webpush: {
              headers: { Urgency: 'high' },
              notification: {
                title,
                body,
                click_action: webUrl.href,
                ...(cfg.defaultIconUrl ? { icon: cfg.defaultIconUrl } : {}),
                ...(cfg.defaultBadgeUrl ? { badge: cfg.defaultBadgeUrl } : {})
              },
              fcm_options: { link: webUrl.href },
              data: { ...(input.data ?? {}), intent_link: `${webUrl.pathname}${webUrl.search}${webUrl.hash}` }
            }
          }
        : {})
    }
  }
}

export const isPermanentFcmTokenError = (status: number, response: FcmApiResponse): boolean => {
  if (status === 404) return true
  const err = response.error
  if (!err) return false
  if (err.status === 'NOT_FOUND') return true
  const detailCodes = err.details?.map((d) => d.errorCode) ?? []
  if (detailCodes.includes('UNREGISTERED') || detailCodes.includes('SENDER_ID_MISMATCH')) return true
  if (status === 400 && err.status === 'INVALID_ARGUMENT') {
    const msg = (err.message ?? '').toLowerCase()
    if (msg.includes('token') || msg.includes('registration')) return true
  }
  return false
}
