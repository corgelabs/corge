import { createHash } from 'node:crypto'
import type { DbRole } from '../config'
import {
  entryId,
  type DbListOptions,
  type EntryId,
  type SelectModel
} from '../db'
import type { Corge } from '../index'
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
import { canAccessFile } from './utils'

type StorageBucket = ReturnType<Corge['db']['bucket']>

export class FilesService {
  readonly #corge: Corge

  constructor(corgeClient: Corge) {
    this.#corge = corgeClient
  }

  bucket = (isDev: boolean = this.#corge.env.isDev): StorageBucket => this.#corge.db.bucket(isDev)

  canAccess = (
    ref: string,
    userId: EntryId = this.#corge.userId,
    role: DbRole = this.#corge.role
  ): boolean => canAccessFile(userId, ref, role)

  #assertAccess = (ref: FileRef): void => {
    if (!this.canAccess(ref)) this.#corge.errors.httpError(403, 'Forbidden: file access denied', 'FORBIDDEN')
  }

  #assertUploadOwner = (userId: EntryId): void => {
    if (
      !userId ||
      (this.#corge.role !== 'admin' &&
        this.#corge.userId !== this.#corge.config.auth.adminUserId &&
        userId !== this.#corge.userId)
    ) {
      this.#corge.errors.httpError(403, 'Forbidden: cannot upload file for another user', 'FORBIDDEN')
    }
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
    const existing = await this.#corge.db.read('file', ref, true, { bypassRbac: true })
    const step = this.#corge.step

    if (!existing) {
      await step(
        'upload-storage',
        async () => {
          await this.#corge.internals.resilience.acquireLimit('storage')
          await this.bucket().file(ref).save(Buffer.from(file.bytes), {
            resumable: false,
            contentType: file.type,
            metadata: {
              cacheControl: 'private, max-age=31536000, immutable',
              metadata: { fileName: file.name, userId, shaSum }
            }
          })
        },
        {
          rollback: async () => {
            await this.#corge.internals.resilience.acquireLimit('storage')
            await this.bucket().file(ref).delete({ ignoreNotFound: true })
          }
        }
      )
    }

    await step(
      'upload-meta',
      async () => {
        if (!existing) {
          await this.#corge.db.create(
            'file',
            {
              id: ref,
              shaSum,
              fileName: file.name,
              contentType: file.type,
              size: file.bytes.byteLength,
              userId,
              scan: null,
              scanError: null,
              deleted: false
            },
            { bypassRbac: true }
          )
        } else if (existing.deleted) {
          await this.#corge.db.update('file', ref, { deleted: false, fileName: file.name }, { bypassRbac: true })
        }
      },
      {
        rollback: async () => {
          if (!existing) await this.#corge.db.hardDelete('file', ref, { bypassRbac: true }).catch(() => {})
          else if (existing.deleted) {
            await this.#corge.db.update('file', ref, { deleted: true }, { bypassRbac: true }).catch(() => {})
          }
        }
      }
    )

    return { ref }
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
      if (!this.#corge.env.isDev && Boolean(process.env.K_SERVICE)) {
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
    const expiresMs = Date.now() + Math.max(60_000, expiresInMs)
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

    const expiresMs = Date.now() + Math.max(60_000, expiresInMs)
    const expiresAt = new Date(expiresMs).toISOString()
    const url = await this.#signGcsUrl(ref, 'read', expiresMs)
    return { ref, url, expiresAt }
  }

  download = async (ref: FileRef): Promise<Buffer> => {
    fileRef.parse(ref)
    this.#assertAccess(ref)
    await this.#corge.internals.resilience.acquireLimit('storage')
    try {
      return (await this.bucket().file(ref).download())[0]
    } catch {
      throw new Error(`File not found: ${ref}`)
    }
  }

  get = async (ref: FileRef): Promise<FileBody> => {
    fileRef.parse(ref)
    this.#assertAccess(ref)
    const [bytes, doc] = await Promise.all([
      this.download(ref),
      this.#corge.db.read('file', ref, false, { bypassRbac: true })
    ])
    if (!doc) throw new Error(`File not found: ${ref}`)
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
    await step(
      'hard-delete-file',
      async () => {
        const prev = await this.#corge.db.read('file', ref, true, { bypassRbac: true })
        const bucket = this.bucket()
        const srcFile = bucket.file(ref)
        const [exists] = await srcFile.exists().catch(() => [false] as [boolean])
        let trashPath: string | null = null
        if (exists) {
          trashPath = `_trash/${ref}_${Date.now()}`
          await this.#corge.internals.resilience.acquireLimit('storage')
          await srcFile.copy(bucket.file(trashPath))
        }
        await this.#corge.db.hardDelete('file', ref, { bypassRbac: true })
        return { prev: prev ?? null, trashPath }
      },
      {
        rollback: async (state) => {
          if (state?.trashPath) {
            const bucket = this.bucket()
            await this.#corge.internals.resilience.acquireLimit('storage').catch(() => {})
            await bucket.file(state.trashPath).copy(bucket.file(ref)).catch(() => {})
            await bucket.file(state.trashPath).delete({ ignoreNotFound: true }).catch(() => {})
          }
          if (!state?.prev) return
          await this.#corge.db
            .firestore()
            .collection('file')
            .doc(ref)
            .set({
              ...state.prev,
              createdAt: state.prev.createdAt ? new Date(state.prev.createdAt) : new Date(),
              updatedAt: new Date()
            })
            .catch(() => {})
        }
      }
    )
    return { ref }
  }
}
