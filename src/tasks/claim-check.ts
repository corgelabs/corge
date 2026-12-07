import type { DocumentReference } from 'firebase-admin/firestore'
import { CORGE_CONFIG } from '../config'
import type { Corge } from '../index'
import type { ClaimCheckPointer } from './schema'

const CUMULATIVE_STEPS_THRESHOLD_BYTES = 150 * 1024
const CUMULATIVE_STRING_OFFLOAD_BYTES = 4096

export const isClaimCheckPointer = (val: unknown): val is ClaimCheckPointer =>
  Boolean(val && typeof val === 'object' && typeof (val as Record<string, unknown>).__claimCheck === 'string')

export const maybeOffloadStepValue = async (
  corge: Corge,
  docRef: DocumentReference | undefined,
  stepId: string,
  val: unknown,
  isDev = false,
  forceOffload = false
): Promise<unknown> => {
  if (!docRef || val === undefined || val === null || isClaimCheckPointer(val)) return val
  try {
    const json = JSON.stringify(val)
    if (!json) return val
    if (!forceOffload && Buffer.byteLength(json, 'utf8') <= CORGE_CONFIG.tasks.claimCheckThresholdBytes) {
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

export const maybeHydrateStepValue = async <T>(corge: Corge, raw: unknown, isDev = false): Promise<T> => {
  if (!isClaimCheckPointer(raw)) return raw as T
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
      const shouldOffload =
        typeof v === 'object' ||
        (typeof v === 'string' && Buffer.byteLength(v, 'utf8') > CUMULATIVE_STRING_OFFLOAD_BYTES)
      if (shouldOffload) {
        steps[k] = await maybeOffloadStepValue(corge, docRef, k, v, isDev, true)
      }
    }
  } catch {}
}
