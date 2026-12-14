import { createHash } from 'node:crypto'
import type { DbRole } from '../config'
import {
  entryId,
  type DbListOptions,
  type EntryId,
  type SelectModel
} from '../db'
import type { Corge } from '../index'
import { normalizeDate, resolveTargetRole } from '../utils'
import {
  fileBody,
  fileRef,
  signedUploadInput,
  type FileBody,
  type FileRef,
  type FileType,
  type SignedDownloadUrlResult,
  type SignedUploadInput,
  type SignedUploadUrlResult
} from './schema'
import { canAccessFile, clampSignedUrlTtlMs, isGcsNotFoundError } from './utils'

type StorageBucket = ReturnType<Corge['db']['bucket']>

interface UploadShareTracker {
  shared: boolean
}

const activeRestUploads = new Map<string, UploadShareTracker>()

export class FilesService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  bucket = (isDev: boolean = this.#corge.env.isDev): StorageBucket => this.#corge.db.bucket(isDev)

  canAccess = (
    ref: string,
    userId: EntryId = this.#corge.userId,
    role?: DbRole
  ): boolean => {
    const effectiveRole = resolveTargetRole(this.#corge.userId, this.#corge.role, userId, role, (uid) =>
      this.#corge.internals.auth.resolveUserRole(uid)
    )
    return canAccessFile(userId, ref, effectiveRole)
  }

  #assertAccess = (ref: FileRef): void => {
    if (!this.canAccess(ref)) this.#corge.errors.httpError(403, 'Forbidden: file access denied', 'FORBIDDEN')
  }

  #assertUploadOwner = (userId: EntryId): void => {
    if (
      !userId ||
      this.#corge.role === 'anon' ||
      (this.#corge.role !== 'admin' &&
        this.#corge.userId !== this.#corge.config.auth.adminUserId &&
        userId !== this.#corge.userId)
    ) {
      this.#corge.errors.httpError(403, 'Forbidden: cannot upload file for another user', 'FORBIDDEN')
    }
  }

  #isConflictErr = (err: unknown): boolean => {
    const e = err as { status?: unknown; code?: unknown; message?: unknown } | undefined
    return (
      e?.status === 409 ||
      e?.code === 'CONFLICT' ||
      e?.code === 6 ||
      e?.code === 'ALREADY_EXISTS' ||
      (typeof e?.message === 'string' && e.message.includes('ALREADY_EXISTS'))
    )
  }

  #saveFileMeta = async (
    file: FileBody,
    userId: EntryId,
    shaSum: string,
    ref: FileRef,
    storageState: { created: boolean; prevDeleted: boolean }
  ): Promise<{ metaCreated: boolean; restored: boolean }> => {
    const restorePatch = { deleted: false, fileName: file.name, contentType: file.type, size: file.bytes.byteLength }
    if (storageState.created) {
      const now = new Date()
      await this.#corge.internals.resilience.acquireLimit('firestore')
      try {
        await this.#corge.db.firestore().collection('file').doc(ref).create({
          id: ref, shaSum, fileName: file.name, contentType: file.type,
          size: file.bytes.byteLength, userId, scan: null, scanError: null, deleted: false,
          createdAt: now, updatedAt: now
        })
        return { metaCreated: true, restored: false }
      } catch (err) {
        if (!this.#isConflictErr(err)) throw err
        const existing = await this.#corge.db.read('file', ref, true, { bypassRbac: true })
        if (existing?.deleted) {
          await this.#corge.db.update('file', ref, restorePatch, { bypassRbac: true })
          return { metaCreated: false, restored: true }
        }
        return { metaCreated: false, restored: false }
      }
    }
    if (storageState.prevDeleted) {
      await this.#corge.db.update('file', ref, restorePatch, { bypassRbac: true })
      return { metaCreated: false, restored: true }
    }
    return { metaCreated: false, restored: false }
  }

  #runUpload = async (
    file: FileBody,
    userId: EntryId,
    shaSum: string,
    ref: FileRef,
    shareTracker?: UploadShareTracker,
    onRelease?: () => void
  ): Promise<{ ref: FileRef }> => {
    const step = this.#corge.step
    const isWorkflow = this.#corge.internals.workflows.getActiveWorkflowStore() !== undefined
    const storageState = await step(
      'upload-storage',
      async () => {
        const existing = await this.#corge.db.read('file', ref, true, { bypassRbac: true })
        if (existing && !existing.deleted) return { created: false, prevDeleted: false }
        await this.#corge.internals.resilience.acquireLimit('storage')
        await this.bucket().file(ref).save(Buffer.from(file.bytes), {
          resumable: false,
          contentType: file.type,
          metadata: { cacheControl: 'private, max-age=31536000, immutable', metadata: { fileName: file.name, userId, shaSum } }
        })
        return { created: !existing, prevDeleted: Boolean(existing?.deleted) }
      },
      {
        rollback: async (state) => {
          onRelease?.()
          if (!state?.created || shareTracker?.shared) return
          const stillExists = await this.#corge.db.read('file', ref, true, { bypassRbac: true }).catch(() => true)
          if (stillExists) return
          await this.#corge.internals.resilience.acquireLimit('storage')
          await this.bucket().file(ref).delete({ ignoreNotFound: true })
        }
      }
    )
    try {
      await step(
        'upload-meta',
        () => this.#saveFileMeta(file, userId, shaSum, ref, storageState),
        {
          rollback: async (meta) => {
            if (shareTracker?.shared) return
            if (meta?.metaCreated) await this.#corge.db.hardDelete('file', ref, { bypassRbac: true }).catch(() => {})
            else if (meta?.restored) await this.#corge.db.update('file', ref, { deleted: true }, { bypassRbac: true }).catch(() => {})
          }
        }
      )
    } catch (err) {
      if (!isWorkflow && storageState.created && !shareTracker?.shared) {
        const stillExists = await this.#corge.db.read('file', ref, true, { bypassRbac: true }).catch(() => true)
        if (!stillExists) {
          await this.#corge.internals.resilience.acquireLimit('storage').catch(() => {})
          await this.bucket().file(ref).delete({ ignoreNotFound: true }).catch(() => {})
        }
      }
      throw err
    }
    return { ref }
  }

  upload = async (
    file: FileBody,
    userId: EntryId = this.#corge.userId || this.#corge.config.auth.adminUserId
  ): Promise<{ ref: FileRef }> => {
    this.#assertUploadOwner(userId)
    entryId.parse(userId)
    fileBody.parse(file)
    const shaSum = createHash('sha256').update(file.bytes).digest('hex').slice(0, 24)
    const ref = fileRef.parse(`${userId}_${shaSum}`)
    const isWorkflow = this.#corge.internals.workflows.getActiveWorkflowStore() !== undefined
    if (isWorkflow) return this.#runUpload(file, userId, shaSum, ref)
    const trackKey = `${this.#corge.env.isDev ? 'dev' : 'prod'}:${ref}`
    const existingTracker = activeRestUploads.get(trackKey)
    if (existingTracker) existingTracker.shared = true
    const tracker = existingTracker ?? { shared: false }
    if (!existingTracker) activeRestUploads.set(trackKey, tracker)
    let guardTimer: ReturnType<typeof setTimeout> | undefined
    const releaseTracker = () => {
      if (guardTimer !== undefined) { clearTimeout(guardTimer); guardTimer = undefined }
      if (activeRestUploads.get(trackKey) === tracker) activeRestUploads.delete(trackKey)
    }
    const step = this.#corge.step
    const managedStep = Boolean(this.#corge.internals.context.getState()?.step && step.onCommit)
    if (!existingTracker && managedStep) {
      step.onCommit?.(async () => { releaseTracker() })
      guardTimer = setTimeout(releaseTracker, this.#corge.config.limits.maxWaitMs)
      guardTimer.unref?.()
    }
    try {
      return await this.#corge.internals.resilience.singleflight(
        `files:upload:${ref}`,
        () => this.#runUpload(file, userId, shaSum, ref, tracker, existingTracker ? undefined : releaseTracker),
        { scope: 'tenant' }
      )
    } catch (err) {
      if (!existingTracker) releaseTracker()
      throw err
    } finally {
      if (!existingTracker && !managedStep) releaseTracker()
    }
  }

  #signGcsUrl = async (
    ref: FileRef,
    action: 'read' | 'write',
    expiresMs: number,
    contentType?: FileType
  ): Promise<string> => {
    await this.#corge.internals.resilience.acquireLimit('storage')
    const bucket = this.bucket()
    try {
      const [signed] = await bucket.file(ref).getSignedUrl({
        version: 'v4',
        action,
        expires: expiresMs,
        ...(contentType ? { contentType } : {})
      })
      return signed
    } catch (err) {
      if (!this.#corge.env.isDev) {
        return this.#corge.errors.httpError(502, 'Failed to generate signed file URL', 'GCS_SIGN_FAILED')
      }
      const query = action === 'write' ? `uploadType=media&expires=${expiresMs}` : `alt=media&expires=${expiresMs}`
      return `https://storage.googleapis.com/${bucket.name}/${encodeURIComponent(ref)}?${query}`
    }
  }

  getSignedUploadUrl = async (
    rawInput: SignedUploadInput,
    userId: EntryId = this.#corge.userId || this.#corge.config.auth.adminUserId,
    expiresInMs = 15 * 60_000
  ): Promise<SignedUploadUrlResult> => {
    this.#assertUploadOwner(userId)
    entryId.parse(userId)
    const input = signedUploadInput.parse(rawInput)
    const shaSum = input.sha256.toLowerCase().slice(0, 24)
    const ref = fileRef.parse(`${userId}_${shaSum}`)
    const existing = await this.#corge.db.read('file', ref, true, { bypassRbac: true })
    const expiresMs = Date.now() + clampSignedUrlTtlMs(expiresInMs)
    const expiresAt = new Date(expiresMs).toISOString()

    if (existing && !existing.deleted) {
      return { ref, url: '', expiresAt, deduplicated: true }
    }

    const url = await this.#signGcsUrl(ref, 'write', expiresMs, input.type)
    return { ref, url, expiresAt, deduplicated: false }
  }

  getSignedDownloadUrl = async (ref: FileRef, expiresInMs = 15 * 60_000): Promise<SignedDownloadUrlResult> => {
    fileRef.parse(ref)
    this.#assertAccess(ref)
    const doc = await this.#corge.db.read('file', ref, false, { bypassRbac: true })
    if (!doc) this.#corge.errors.httpError(404, `File not found: ${ref}`, 'NOT_FOUND')

    const expiresMs = Date.now() + clampSignedUrlTtlMs(expiresInMs)
    const expiresAt = new Date(expiresMs).toISOString()
    const url = await this.#signGcsUrl(ref, 'read', expiresMs)
    return { ref, url, expiresAt }
  }

  #downloadBlob = async (ref: FileRef): Promise<Buffer> => {
    await this.#corge.internals.resilience.acquireLimit('storage')
    const maxBytes = this.#corge.config.limits.maxFileBytes
    const gcsFile = this.bucket().file(ref)
    try {
      if (typeof gcsFile.getMetadata === 'function') {
        const [meta] = await gcsFile.getMetadata()
        const size = Number((meta as { size?: string | number } | undefined)?.size ?? 0)
        if (Number.isFinite(size) && size > maxBytes) {
          return this.#corge.errors.httpError(413, `File exceeds maximum allowed size (${maxBytes} bytes)`, 'FILE_TOO_LARGE')
        }
      }
      const [buf] = await gcsFile.download()
      if (buf.byteLength > maxBytes) {
        return this.#corge.errors.httpError(413, `File exceeds maximum allowed size (${maxBytes} bytes)`, 'FILE_TOO_LARGE')
      }
      return buf
    } catch (err) {
      if (this.#corge.errors.isCorgeHttpException(err)) throw err
      if (isGcsNotFoundError(err)) {
        return this.#corge.errors.httpError(404, `File not found: ${ref}`, 'NOT_FOUND')
      }
      throw err
    }
  }

  download = async (ref: FileRef): Promise<Buffer> => {
    fileRef.parse(ref)
    this.#assertAccess(ref)
    const doc = await this.#corge.db.read('file', ref, false, { bypassRbac: true })
    if (!doc) return this.#corge.errors.httpError(404, `File not found: ${ref}`, 'NOT_FOUND')
    return this.#downloadBlob(ref)
  }

  get = async (ref: FileRef): Promise<FileBody> => {
    fileRef.parse(ref)
    this.#assertAccess(ref)
    const doc = await this.#corge.db.read('file', ref, false, { bypassRbac: true })
    if (!doc) return this.#corge.errors.httpError(404, `File not found: ${ref}`, 'NOT_FOUND')
    const bytes = await this.#downloadBlob(ref)
    return fileBody.parse({
      bytes,
      name: doc.fileName || ref,
      type: (doc.contentType as FileType) || 'application/pdf'
    })
  }

  list = async (options?: DbListOptions<SelectModel<'file'>>): Promise<SelectModel<'file'>[]> =>
    this.#corge.db.list('file', {
      ...(this.#corge.userId && this.#corge.role !== 'admin' ? { userId: this.#corge.userId } : {}),
      ...options
    })

  delete = async (ref: FileRef): Promise<{ ref: FileRef; deleted: true }> => {
    fileRef.parse(ref)
    this.#assertAccess(ref)
    await this.#corge.db.delete('file', ref, { bypassRbac: true })
    return { ref, deleted: true }
  }

  hardDelete = async (ref: FileRef): Promise<{ ref: FileRef }> => {
    fileRef.parse(ref)
    this.#assertAccess(ref)
    const step = this.#corge.step
    const hasManagedStep = step === this.#corge.step
    const cleanupBucket = this.bucket()
    const delState = await step(
      'hard-delete-file',
      async () => {
        const prev = await this.#corge.db.read('file', ref, true, { bypassRbac: true })
        const bucket = this.bucket()
        const srcFile = bucket.file(ref)
        let exists = false
        try {
          ;[exists] = await srcFile.exists()
        } catch (err) {
          if (!isGcsNotFoundError(err)) throw err
        }
        let trashPath: string | null = null
        if (exists) {
          trashPath = `_trash/${ref}_${Date.now()}`
          await this.#corge.internals.resilience.acquireLimit('storage')
          await srcFile.copy(bucket.file(trashPath))
          await srcFile.delete({ ignoreNotFound: true })
        }
        try {
          await this.#corge.db.hardDelete('file', ref, { bypassRbac: true })
        } catch (err) {
          if (trashPath) {
            await bucket.file(trashPath).copy(bucket.file(ref)).catch(() => {})
            await bucket.file(trashPath).delete({ ignoreNotFound: true }).catch(() => {})
          }
          throw err
        }
        return { prev: prev ?? null, trashPath, hadBlob: exists }
      },
      {
        rollback: async (state) => {
          let blobRestored = !state?.hadBlob
          if (state?.trashPath) {
            const bucket = this.bucket()
            await this.#corge.internals.resilience.acquireLimit('storage').catch(() => {})
            try {
              await bucket.file(state.trashPath).copy(bucket.file(ref))
              blobRestored = true
            } catch {}
            if (blobRestored) await bucket.file(state.trashPath).delete({ ignoreNotFound: true }).catch(() => {})
          }
          if (!state?.prev || !blobRestored) return
          await this.#corge.db.firestore().collection('file').doc(ref).set({
            ...state.prev,
            createdAt: normalizeDate(state.prev.createdAt),
            updatedAt: new Date()
          })
        }
      }
    )
    if (delState.trashPath) {
      const cleanupTrashPath = delState.trashPath
      if (hasManagedStep && step.onCommit) {
        step.onCommit(async () => {
          await cleanupBucket.file(cleanupTrashPath).delete({ ignoreNotFound: true }).catch(() => {})
        })
      } else {
        await cleanupBucket.file(cleanupTrashPath).delete({ ignoreNotFound: true }).catch(() => {})
      }
    }
    return { ref }
  }
}
