import { CORGE_CONFIG } from '../../config'
import { resolveEnvScopedKey } from '../../utils'
import {
  CLOUD_TASK_EXECUTE_WORKFLOW,
  HOP_GRACE_SECONDS,
  MAX_CLOUD_TASK_DELAY_SECONDS,
  type CloudTaskExecutionJob,
  type CloudTaskTestDispatcher
} from './schema'

const CLOUD_TASKS_HTTP_TIMEOUT_MS = 15_000

export const parseExecuteAtMs = (value: string | number | undefined): number | null => {
  if (value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

export const sanitizeCloudTaskId = (raw: string): string =>
  raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .slice(0, 120)

export interface HopScheduleComputation {
  targetMs: number
  batchDelaySeconds: number
  executeAtIso: string
  scheduledForIso: string
  hopsRemaining: number
}

export const computeHopSchedule = (opts: {
  executeAt?: string | number
  delaySeconds?: number
  defaultDelaySeconds: number
  maxHorizonDays: number
  nowMs?: number
}): HopScheduleComputation => {
  const nowMs = opts.nowMs ?? Date.now()
  if (opts.executeAt !== undefined && opts.delaySeconds !== undefined) {
    throw new Error('Provide either "executeAt" or "delaySeconds", not both')
  }

  let targetMs: number
  if (opts.executeAt !== undefined) {
    const parsed = parseExecuteAtMs(opts.executeAt)
    if (parsed === null) throw new Error('Invalid "executeAt" timestamp')
    targetMs = parsed
  } else {
    const delay = opts.delaySeconds ?? opts.defaultDelaySeconds
    targetMs = nowMs + Math.max(0, Math.floor(delay)) * 1000
  }

  const maxHorizonMs = opts.maxHorizonDays * 24 * 60 * 60 * 1000
  if (targetMs - nowMs > maxHorizonMs) {
    throw new Error(`Scheduled execution time cannot exceed ${opts.maxHorizonDays} days in the future`)
  }

  const remainingSeconds = Math.max(0, Math.ceil((targetMs - nowMs) / 1000))
  const batchDelaySeconds = Math.min(remainingSeconds, MAX_CLOUD_TASK_DELAY_SECONDS)
  const hopsRemaining =
    remainingSeconds > MAX_CLOUD_TASK_DELAY_SECONDS
      ? Math.ceil(remainingSeconds / MAX_CLOUD_TASK_DELAY_SECONDS) - 1
      : 0

  return {
    targetMs,
    batchDelaySeconds,
    executeAtIso: new Date(targetMs).toISOString(),
    scheduledForIso: new Date(nowMs + batchDelaySeconds * 1000).toISOString(),
    hopsRemaining
  }
}

export const isTaskDue = (executeAtIso: string, nowMs = Date.now()): boolean => {
  const targetMs = Date.parse(executeAtIso)
  if (!Number.isFinite(targetMs)) return true
  return targetMs - nowMs <= HOP_GRACE_SECONDS * 1000
}

export const getScheduledQueueName = (isDev: boolean): string => {
  const configured = resolveEnvScopedKey(CORGE_CONFIG.cloud.tasks.queue, isDev)
  if (configured) return configured
  const base = CORGE_CONFIG.gcpProject || 'corge'
  return isDev ? `${base}-scheduled-dev` : `${base}-scheduled`
}

export const getScheduledQueueLoc = (): string =>
  `projects/${CORGE_CONFIG.gcpProject}/locations/${CORGE_CONFIG.region}`

export const getScheduledQueueParent = (isDev: boolean): string =>
  `${getScheduledQueueLoc()}/queues/${getScheduledQueueName(isDev)}`

export const createScheduledCloudTaskHttp = async (opts: {
  queueParent: string
  workerUri: string
  accessToken: string
  scheduleTimeIso: string
  workflowPayload: Record<string, unknown>
  dedupeTaskName?: string
}): Promise<{ cloudTaskName: string; deduplicated: boolean }> => {
  const headers = {
    authorization: `Bearer ${opts.accessToken}`,
    'content-type': 'application/json',
    'x-goog-user-project': CORGE_CONFIG.gcpProject
  }
  const taskBody: Record<string, unknown> = {
    ...(opts.dedupeTaskName ? { name: `${opts.queueParent}/tasks/${sanitizeCloudTaskId(opts.dedupeTaskName)}` } : {}),
    scheduleTime: opts.scheduleTimeIso,
    dispatchDeadline: `${CORGE_CONFIG.tasks.defaultDeadlineSeconds}s`,
    httpRequest: {
      url: opts.workerUri,
      httpMethod: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ data: opts.workflowPayload })).toString('base64'),
      oidcToken: {
        serviceAccountEmail: CORGE_CONFIG.serviceAccount,
        audience: opts.workerUri
      }
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`https://cloudtasks.googleapis.com/v2/${opts.queueParent}/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ task: taskBody }),
      signal: AbortSignal.timeout(CLOUD_TASKS_HTTP_TIMEOUT_MS)
    })
    if (res.status === 409) {
      return {
        cloudTaskName: String(taskBody.name ?? `${opts.queueParent}/tasks/${opts.dedupeTaskName ?? ''}`),
        deduplicated: true
      }
    }
    if (res.status === 404 && attempt === 0) {
      await fetch(`https://cloudtasks.googleapis.com/v2/${getScheduledQueueLoc()}/queues`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: opts.queueParent,
          rateLimits: {
            maxDispatchesPerSecond: CORGE_CONFIG.cloud.tasks.maxDispatchesPerSecond,
            maxConcurrentDispatches: CORGE_CONFIG.cloud.tasks.maxConcurrentDispatches
          },
          retryConfig: {
            maxAttempts: CORGE_CONFIG.cloud.tasks.maxAttempts,
            minBackoff: '5s',
            maxBackoff: '60s'
          }
        }),
        signal: AbortSignal.timeout(CLOUD_TASKS_HTTP_TIMEOUT_MS)
      }).catch(() => {})
      continue
    }
    if (!res.ok) {
      throw new Error(`Cloud Tasks createTask (${res.status}): ${await res.text()}`)
    }
    const created = (await res.json().catch(() => ({}))) as { name?: string }
    return {
      cloudTaskName: created.name ?? `${opts.queueParent}/tasks/${Date.now()}`,
      deduplicated: false
    }
  }
  throw new Error(`Cloud Tasks createTask failed for queue ${opts.queueParent}`)
}

export const deleteScheduledCloudTaskHttp = async (cloudTaskName: string, accessToken: string): Promise<void> => {
  await fetch(`https://cloudtasks.googleapis.com/v2/${cloudTaskName}`, {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'x-goog-user-project': CORGE_CONFIG.gcpProject
    },
    signal: AbortSignal.timeout(CLOUD_TASKS_HTTP_TIMEOUT_MS)
  }).catch(() => {})
}

export const enqueueScheduledCloudTask = async (opts: {
  taskId: string
  isDev: boolean
  scheduleTimeIso: string
  dedupeName?: string
  dispatcher?: CloudTaskTestDispatcher
  getAccessToken: () => Promise<string>
}): Promise<{ cloudTaskName?: string; deduplicated: boolean }> => {
  const queueParent = getScheduledQueueParent(opts.isDev)
  const jobPayload: CloudTaskExecutionJob = { taskId: opts.taskId, isDev: opts.isDev }
  if (opts.dispatcher) {
    const out = await opts.dispatcher({
      taskId: opts.taskId,
      queue: getScheduledQueueName(opts.isDev),
      scheduleTimeIso: opts.scheduleTimeIso,
      payload: jobPayload,
      dedupeName: opts.dedupeName
    })
    return {
      cloudTaskName: out?.cloudTaskName ?? `${queueParent}/tasks/${opts.dedupeName ?? opts.taskId}`,
      deduplicated: Boolean(out?.deduplicated)
    }
  }
  const accessToken = await opts.getAccessToken()
  const workerUri = opts.isDev ? CORGE_CONFIG.workerUris.dev : CORGE_CONFIG.workerUris.prod
  return createScheduledCloudTaskHttp({
    queueParent,
    workerUri,
    accessToken,
    scheduleTimeIso: opts.scheduleTimeIso,
    workflowPayload: {
      taskId: `ct_${opts.taskId}_${Date.now()}`,
      workflowName: CLOUD_TASK_EXECUTE_WORKFLOW,
      params: jobPayload,
      isDev: opts.isDev
    },
    dedupeTaskName: opts.dedupeName
  })
}
