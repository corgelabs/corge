import type { DocumentReference } from 'firebase-admin/firestore'
import { CORGE_CONFIG } from '../config'
import type { Corge } from '../index'
import type { ClaimCheckPointer } from './schema'

const CUMULATIVE_STEPS_THRESHOLD_BYTES = 150 * 1024
const CUMULATIVE_STRING_OFFLOAD_BYTES = 4096

const isValidTaskClaimPath = (taskId: string, gcsPath: string): boolean => {
  const prefix = `_tasks/${taskId}/steps/`
  if (!gcsPath.startsWith(prefix)) return false
  const rest = gcsPath.slice(prefix.length)
  return rest.length > 0 && !rest.includes('/') && !rest.includes('..')
}

export const isClaimCheckPointer = (val: unknown): val is ClaimCheckPointer =>
  Boolean(
    val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      Object.keys(val as Record<string, unknown>).length === 1 &&
      typeof (val as Record<string, unknown>).__claimCheck === 'string'
  )

export const containsClaimCheckKey = (val: unknown, depth = 0): boolean => {
  if (depth > 12) return true
  if (!val || typeof val !== 'object') return false
  if (Array.isArray(val)) return val.some((item) => containsClaimCheckKey(item, depth + 1))
  const rec = val as Record<string, unknown>
  if ('__claimCheck' in rec) return true
  return Object.values(rec).some((v) => containsClaimCheckKey(v, depth + 1))
}

export const maybeOffloadStepValue = async (
  corge: Corge,
  docRef: DocumentReference | undefined,
  stepId: string,
  val: unknown,
  isDev = false,
  forceOffload = false
): Promise<unknown> => {
  if (!docRef || val === undefined || val === null) return val
  if (isClaimCheckPointer(val) && isValidTaskClaimPath(docRef.id, val.__claimCheck)) return val
  try {
    const json = JSON.stringify(val)
    if (!json) return val
    if (
      !forceOffload &&
      !isClaimCheckPointer(val) &&
      Buffer.byteLength(json, 'utf8') <= CORGE_CONFIG.tasks.claimCheckThresholdBytes
    ) {
      return val
    }
    const gcsPath = `_tasks/${docRef.id}/steps/${encodeURIComponent(stepId)}.json`
    await corge.db
      .bucket(isDev)
      .file(gcsPath)
      .save(Buffer.from(json, 'utf8'), {
        resumable: false,
        validation: false,
        contentType: 'application/json'
      })
    return { __claimCheck: gcsPath } satisfies ClaimCheckPointer
  } catch {
    return val
  }
}

export const maybeHydrateStepValue = async <T>(
  corge: Corge,
  raw: unknown,
  taskId?: string,
  isDev = false
): Promise<T> => {
  if (!isClaimCheckPointer(raw)) return raw as T
  if (!taskId || !isValidTaskClaimPath(taskId, raw.__claimCheck)) {
    throw new Error(`Invalid claim-check pointer outside task scope: ${taskId ?? 'unknown'}`)
  }
  const [buf] = await corge.db.bucket(isDev).file(raw.__claimCheck).download()
  return JSON.parse(buf.toString('utf8')) as T
}

export const offloadCumulativeSteps = async (
  corge: Corge,
  docRef: DocumentReference,
  steps: Record<string, unknown>,
  isDev: boolean
): Promise<void> => {
  try {
    if (Buffer.byteLength(JSON.stringify(steps), 'utf8') <= CUMULATIVE_STEPS_THRESHOLD_BYTES) return
    for (const [k, v] of Object.entries(steps)) {
      if (v === undefined || v === null || isClaimCheckPointer(v)) continue
      if (k.startsWith('__map_sc:') || k.startsWith('__signal_deadline:')) continue
      const shouldOffload =
        typeof v === 'object' ||
        (typeof v === 'string' && Buffer.byteLength(v, 'utf8') > CUMULATIVE_STRING_OFFLOAD_BYTES)
      if (shouldOffload) {
        steps[k] = await maybeOffloadStepValue(corge, docRef, k, v, isDev, true)
      }
    }
  } catch {}
}
