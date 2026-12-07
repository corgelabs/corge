import { CORGE_CONFIG } from '../../config'
import type { Corge } from '../../index'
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

export class CloudPushService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  send = async (rawInput: SendPushInput, opts?: SendPushOptions): Promise<SendPushResult> => {
    const cfg = CORGE_CONFIG.cloud.push
    const input = sendPushInput.parse(rawInput)
    if (!isUsableDeviceToken(input.token)) {
      return {
        delivered: false,
        permanentTokenError: false,
        skipped: true,
        reason: 'unusable_device_token',
        status: 0
      }
    }

    const isDev = opts?.isDev ?? Boolean(this.#corge.env.isDev)
    const projectId = resolveFcmProjectId(cfg, isDev, input.projectId, process.env)
    if (!projectId) {
      return this.#corge.errors.httpError(503, 'FCM projectId is not configured', 'CLOUD_PUSH_NOT_CONFIGURED')
    }
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`
    const payload = buildFcmV1Payload(input, cfg, isDev)

    const dispatch = async (): Promise<{ status: number; data: FcmApiResponse }> => {
      if (testTransport) {
        return testTransport({ url, projectId, payload })
      }
      const token = await this.#corge.internals.registry.getGcpAccessToken()
      const timeoutSig = AbortSignal.timeout(cfg.timeoutMs)
      const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig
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

    const { status, data } = testTransport
      ? await dispatch()
      : await this.#corge.internals.resilience.circuitBreaker('cloud-push-fcm', dispatch)

    if (status >= 200 && status < 300) {
      return {
        delivered: true,
        ...(data.name ? { messageId: data.name } : {}),
        permanentTokenError: false,
        status
      }
    }

    const permanent = isPermanentFcmTokenError(status, data)
    const detailCode = data.error?.details?.find((d) => d.errorCode)?.errorCode ?? data.error?.status
    return {
      delivered: false,
      permanentTokenError: permanent,
      status,
      ...(detailCode ? { errorCode: detailCode } : {}),
      ...(data.error?.message ? { errorMessage: data.error.message } : {})
    }
  }

  sendBatch = async (inputs: readonly SendPushInput[], opts?: SendPushOptions): Promise<SendBatchPushResult> => {
    const results: SendPushResult[] = []
    const concurrency = 20
    for (let i = 0; i < inputs.length; i += concurrency) {
      const slice = inputs.slice(i, i + concurrency)
      const chunkRes = await Promise.all(slice.map((item) => this.send(item, opts)))
      results.push(...chunkRes)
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
