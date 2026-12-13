import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { EngineHost } from '@pixelsky/engine'
import {
  MAX_STAGED_FILE_BYTES,
  MEDIA_CHUNK_BYTES,
  STAGED_FILE_TTL_MS,
  audioFiles,
  mediaMime,
  validateFiles,
  type FileAttachment,
  type MediaPreview,
} from '@pixelsky/protocol'
import { mediaInfo, mediaVersion, readMediaChunk } from './media-file'
import { workspacePath, type WorkspaceFiles } from './workspace-files'

const MAX_GRANTS = 1024
const HASH = /^[a-f0-9]{64}$/
const digest = (...parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const denied = (): Error => new Error('媒体附件未授权或已失效')

interface DelegationAudio {
  version: string
  stage(id: string): Promise<FileAttachment>
}

export const delegationMedia = new WeakMap<
  EngineHost,
  (sessionId: string, itemId: string, file: FileAttachment, queuedAt: number) => Promise<DelegationAudio>
>()

interface Grant {
  path: string
  version: string
  owner?: string
}

export interface MediaTarget {
  sessionId: string
  itemId: string
  retryOf?: string
  delegationParentId?: string
  file: FileAttachment
  roots(): string[]
}

function loadGrants(path: string): Map<string, Grant> {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.size > MAX_GRANTS * 320) return new Map()
    const rows = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(rows) || rows.length > MAX_GRANTS) return new Map()
    const grants = new Map<string, Grant>()
    for (const [key, grant] of rows) {
      if (!HASH.test(key) || !HASH.test(grant.path) || !HASH.test(grant.version)) return new Map()
      if (grant.owner !== undefined && !HASH.test(grant.owner)) return new Map()
      grants.set(key, grant)
    }
    return grants
  } catch {
    return new Map()
  }
}

function checkPath(path: string, bytes: number): void {
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    path.length > 4096 ||
    /\p{Cc}/u.test(path) ||
    path !== resolve(path) ||
    (process.platform === 'win32' && (path.startsWith('\\\\') || path.slice(2).includes(':'))) ||
    !mediaMime(path) ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes > MAX_STAGED_FILE_BYTES
  )
    throw denied()
}

async function confinedPath(root: string, path: string): Promise<string> {
  const rel = relative(root, path)
  const actual = await workspacePath(root, rel, 'file')
  if (actual !== join(await realpath(root), rel)) throw denied()
  return actual
}

export class AttachmentMedia {
  private grants: Map<string, Grant>
  private copies = new Map<string, Promise<FileAttachment>>()

  constructor(
    private readonly store: string,
    private readonly stageRoot: string,
  ) {
    this.grants = loadGrants(store)
  }

  private save(next: Map<string, Grant>): void {
    while (next.size > MAX_GRANTS) next.delete(next.keys().next().value!)
    const temp = `${this.store}.${randomUUID()}`
    try {
      writeFileSync(temp, JSON.stringify([...next]), { mode: 0o600, flag: 'wx' })
      renameSync(temp, this.store)
      this.grants = next
    } catch {
      try {
        unlinkSync(temp)
      } catch {}
      throw new Error('无法保存媒体附件授权')
    }
  }

  async remember(fileId: string, path: string, bytes: number, modified: number): Promise<void> {
    if (typeof fileId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(fileId) || !Number.isSafeInteger(modified))
      throw denied()
    checkPath(path, bytes)
    const info = await lstat(path)
    if (!info.isFile() || info.size !== bytes || Math.abs(info.mtimeMs - modified) >= 1) throw denied()
    const actual = await realpath(path)
    const media = await mediaInfo(actual, info, true)
    if (!media || media.mime !== mediaMime(path)) throw denied()
    const key = digest(fileId)
    const grant = { path: digest(path, bytes), version: digest(actual, media.version) }
    const previous = this.grants.get(key)
    if (previous) {
      if (previous.path !== grant.path || previous.version !== grant.version) throw denied()
      return
    }
    this.save(new Map(this.grants).set(key, grant))
  }

  bind(sessionId: string, itemId: string, files: FileAttachment[] | undefined): void {
    const owner = digest(sessionId, itemId)
    let next: Map<string, Grant> | undefined
    for (const file of validateFiles(files)) {
      if (!file.pathOnly || file.staged || !file.path || file.name !== basename(file.path)) continue
      const key = digest(file.id)
      const grant = this.grants.get(key)
      if (!grant || grant.owner || grant.path !== digest(file.path, file.bytes)) continue
      next ??= new Map(this.grants)
      next.set(key, { ...grant, owner })
    }
    if (next) this.save(next)
  }

  private async resolve({ sessionId, itemId, retryOf, delegationParentId, file, roots }: MediaTarget) {
    const path = file.path
    if (!file.pathOnly || !path || mediaMime(file.name) !== mediaMime(path)) throw denied()
    checkPath(path, file.bytes)
    const copyKey = digest('delegation-copy', path)
    const key = file.staged && this.grants.has(copyKey) ? copyKey : digest(file.id)
    const grant = this.grants.get(key)
    let actual: string
    if (file.staged) {
      const parts = relative(this.stageRoot, path).split(sep)
      const name = file.name.replace(/[<>:"|?*\p{Cc}]/gu, '_').slice(0, 240)
      if (parts.length !== 2 || !/^[a-f0-9-]{36}$/i.test(parts[0]) || parts[1] !== `file-${name}`) throw denied()
      if (grant || /^delegated-[a-f0-9]{64}$/.test(file.id)) {
        if (
          !delegationParentId ||
          grant?.owner !== digest('delegation', delegationParentId) ||
          grant.path !== digest(path, file.bytes, file.id)
        )
          throw denied()
      }
      if (!(await lstat(this.stageRoot)).isDirectory()) throw denied()
      const folder = await lstat(dirname(path))
      if (!folder.isDirectory() || Date.now() - folder.mtimeMs > STAGED_FILE_TTL_MS) throw denied()
      actual = await confinedPath(this.stageRoot, path)
    } else {
      if (basename(path) !== file.name) throw denied()
      if (grant && grant.path !== digest(path, file.bytes)) throw denied()
      if (
        grant?.owner &&
        (grant.owner === digest(sessionId, itemId) || (retryOf && grant.owner === digest(sessionId, retryOf)))
      ) {
        actual = await realpath(path)
      } else {
        const root = roots().find(folder => {
          const rel = relative(folder, path)
          return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
        })
        if (!root) throw denied()
        actual = await confinedPath(root, path)
      }
    }
    const info = await lstat(actual)
    if (
      !info.isFile() ||
      info.size !== file.bytes ||
      (file.staged && info.nlink !== 1) ||
      (await realpath(path)) !== actual
    )
      throw denied()
    if (grant && (grant !== this.grants.get(key) || grant.version !== digest(actual, mediaVersion(info))))
      throw new Error('文件已更改，请重新添加')
    return { actual, info }
  }

  async delegation(target: MediaTarget, stages: WorkspaceFiles, queuedAt: number): Promise<DelegationAudio> {
    const [file] = audioFiles(validateFiles([target.file]))
    if (!file || file.name.length > 240 || /[/\\:\p{Cc}]/u.test(file.name) || !Number.isSafeInteger(queuedAt))
      throw denied()
    const source = { ...target, file, roots: () => [] }
    const { version } = await this.preview(source, queuedAt)
    return {
      version,
      stage: async id => {
        const key = digest(id, target.sessionId, target.itemId, file, version)
        let pending = this.copies.get(key)
        if (!pending) {
          pending = this.stageAudio(source, stages, version, key)
          this.copies.set(key, pending)
          if (this.copies.size > MAX_GRANTS) this.copies.delete(this.copies.keys().next().value!)
          pending.catch(() => this.copies.delete(key))
        }
        const copy = await pending
        await this.info({ ...source, file: copy, delegationParentId: target.sessionId })
        if ((await this.info(source)).version !== version) throw denied()
        return validateFiles([copy])[0]
      },
    }
  }

  private async stageAudio(source: MediaTarget, stages: WorkspaceFiles, version: string, key: string) {
    const { sessionId, file } = source
    const ref = { sessionId }
    const id = randomUUID()
    let path = file.path
    const original = createHash('sha256')
    if (!file.staged) {
      await mkdir(this.stageRoot, { recursive: true, mode: 0o700 })
      if (!(await lstat(this.stageRoot)).isDirectory()) throw denied()
      await stages.stage(ref, { action: 'begin', id, name: file.name, bytes: file.bytes })
      try {
        for (let offset = 0; offset < file.bytes; offset += MEDIA_CHUNK_BYTES) {
          const dataBase64 = await this.chunk(source, version, offset)
          original.update(dataBase64)
          await stages.stage(ref, { action: 'chunk', id, offset, dataBase64 })
        }
        path = (await stages.stage(ref, { action: 'finish', id })).path
      } catch {
        await stages.stage(ref, { action: 'cancel', id }).catch(() => {})
        throw denied()
      }
    }
    const staged: FileAttachment = { ...file, id, path, staged: true }
    const { actual, info } = await this.resolve({ ...source, file: staged })
    const copyVersion = mediaVersion(info)
    if (file.staged) {
      if (copyVersion !== version) throw denied()
    } else {
      const copied = createHash('sha256')
      for (let offset = 0; offset < file.bytes; offset += MEDIA_CHUNK_BYTES)
        copied.update(await readMediaChunk(actual, copyVersion, offset))
      if (original.digest('hex') !== copied.digest('hex')) throw denied()
    }
    staged.id = `delegated-${key}`
    const grant = {
      path: digest(path, file.bytes, staged.id),
      version: digest(actual, copyVersion),
      owner: digest('delegation', sessionId),
    }
    const grantKey = file.staged ? digest(staged.id) : digest('delegation-copy', path)
    this.save(new Map(this.grants).set(grantKey, grant))
    return staged
  }

  private async preview(target: MediaTarget, queuedAt?: number): Promise<MediaPreview> {
    const { actual, info } = await this.resolve(target)
    if (target.file.staged && queuedAt !== undefined && Math.floor(info.ctimeMs) > queuedAt) throw denied()
    const media = await mediaInfo(actual, info, true)
    if (!media || media.mime !== mediaMime(target.file.name)) throw denied()
    return media
  }

  async info(target: MediaTarget): Promise<MediaPreview> {
    return this.preview(target)
  }

  async chunk(target: MediaTarget, version: string, offset: number): Promise<string> {
    const { actual } = await this.resolve(target)
    return readMediaChunk(actual, version, offset)
  }
}
