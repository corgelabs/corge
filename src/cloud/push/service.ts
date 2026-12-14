import { CORGE_CONFIG } from '../../config'
import type { Corge } from '../../index'
import { CircuitBreakerOpenError, resolveScopedEnvMap } from '../../utils'
import {
  sendPushInput,
  type CloudPushTestTransport,
  type FcmApiResponse,
  type SendBatchPushResult,
  type SendPushInput,
  type SendPushOptions,
  type SendPushResult
} from './schema'
import { buildFcmV1Payload, isPermanentFcmTokenError, isUsableDeviceToken, resolveFcmProjectId } from './utils'

let testTransport: CloudPushTestTransport | undefined

const extractFcmErrorCode = (data?: FcmApiResponse): string | undefined =>
  data?.error?.details?.find((d) => d.errorCode)?.errorCode ?? data?.error?.status

export class CloudPushService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  #fetchFcm = async (
    url: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<{ status: number; data: FcmApiResponse }> => {
    const token = await this.#corge.internals.registry.getGcpAccessToken()
    const timeoutSig = AbortSignal.timeout(timeoutMs)
    const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSig]) : timeoutSig
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(payload),
      signal
    })
    const data = (await res.json().catch(() => ({}))) as FcmApiResponse
    return { status: res.status, data }
  }

  #dispatchPush = async (
    url: string,
    projectId: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    isDev: boolean,
    signal?: AbortSignal
  ): Promise<SendPushResult> => {
    const dispatch = async (): Promise<{ status: number; data: FcmApiResponse }> => {
      const res = testTransport
        ? await testTransport({ url, projectId, payload })
        : await this.#fetchFcm(url, payload, timeoutMs, signal)
      if (res.status === 429 || res.status >= 500) {
        throw Object.assign(new Error(res.data.error?.message ?? `FCM HTTP ${res.status}`), {
          status: res.status,
          fcmData: res.data
        })
      }
      return res
    }

    try {
      const { status, data } = testTransport
        ? await dispatch()
        : await this.#corge.internals.resilience.circuitBreaker('cloud-push-fcm', dispatch, undefined, { isDev })

      if (status >= 200 && status < 300) {
        return {
          delivered: true,
          ...(data.name ? { messageId: data.name } : {}),
          permanentTokenError: false,
          status
        }
      }
      const detailCode = extractFcmErrorCode(data)
      return {
        delivered: false,
        permanentTokenError: isPermanentFcmTokenError(status, data),
        status,
        ...(detailCode ? { errorCode: detailCode } : {}),
        ...(data.error?.message ? { errorMessage: data.error.message } : {})
      }
    } catch (err) {
      if (
        err instanceof CircuitBreakerOpenError ||
        (err && typeof err === 'object' && (err as { isCircuitBreakerOpen?: unknown }).isCircuitBreakerOpen === true)
      ) {
        return {
          delivered: false,
          permanentTokenError: false,
          status: 503,
          errorCode: 'CIRCUIT_BREAKER_OPEN',
          errorMessage: err instanceof Error ? err.message : String(err)
        }
      }
      const statusErr = err as { status?: unknown; fcmData?: FcmApiResponse; message?: unknown }
      if (typeof statusErr?.status === 'number') {
        const errorMessage =
          statusErr.fcmData?.error?.message ?? (typeof statusErr.message === 'string' ? statusErr.message : String(err))
        return {
          delivered: false,
          permanentTokenError: false,
          status: statusErr.status,
          errorCode: extractFcmErrorCode(statusErr.fcmData) ?? `HTTP_${statusErr.status}`,
          errorMessage
        }
      }
      throw err
    }
  }

  send = async (rawInput: SendPushInput, opts?: SendPushOptions): Promise<SendPushResult> => {
    const cfg = CORGE_CONFIG.cloud.push
    if (!cfg.enabled) {
      return this.#corge.errors.httpError(503, 'Cloud Push is disabled', 'CLOUD_PUSH_DISABLED')
    }
    const input = sendPushInput.parse(rawInput)
    if (!isUsableDeviceToken(input.token, cfg.ignoredTokenSubstrings)) {
      return {
        delivered: false,
        permanentTokenError: false,
        skipped: true,
        reason: 'unusable_device_token',
        status: 0
      }
    }

    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const envMap = resolveScopedEnvMap(this.#corge.env)
    const projectId = resolveFcmProjectId(cfg, isDev, input.projectId, envMap)
    if (!projectId) {
      return this.#corge.errors.httpError(503, 'FCM projectId is not configured', 'CLOUD_PUSH_NOT_CONFIGURED')
    }
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`
    const payload = buildFcmV1Payload(input, cfg, isDev)
    return this.#dispatchPush(url, projectId, payload, cfg.timeoutMs, isDev, opts?.signal)
  }

  sendBatch = async (inputs: readonly SendPushInput[], opts?: SendPushOptions): Promise<SendBatchPushResult> => {
    if (!CORGE_CONFIG.cloud.push.enabled) {
      return this.#corge.errors.httpError(503, 'Cloud Push is disabled', 'CLOUD_PUSH_DISABLED')
    }
    const results: SendPushResult[] = []
    const concurrency = 20
    for (let i = 0; i < inputs.length; i += concurrency) {
      const slice = inputs.slice(i, i + concurrency)
      const settled = await Promise.allSettled(slice.map((item) => this.send(item, opts)))
      for (const s of settled) {
        if (s.status === 'fulfilled') results.push(s.value)
        else {
          results.push({
            delivered: false,
            permanentTokenError: false,
            status: 500,
            errorCode: 'BATCH_ITEM_ERROR',
            errorMessage: s.reason instanceof Error ? s.reason.message : String(s.reason)
          })
        }
      }
    }
    const delivered = results.filter((r) => r.delivered).length
    const permanentTokenErrors = results.filter((r) => r.permanentTokenError).length
    return {
      total: results.length,
      delivered,
      failed: results.length - delivered,
      permanentTokenErrors,
      results
    }
  }

  get internals() {
    return {
      setTestTransport: (transport: CloudPushTestTransport | undefined) => {
        testTransport = transport
      },
      clearTestTransport: () => {
        testTransport = undefined
      }
    }
  }
}
