import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { EngineHost } from '@pixelsky/engine'
import { validateFiles, type FileAttachment } from '@pixelsky/protocol'
import { AttachmentMedia, delegationMedia, type MediaTarget } from '../core/attachment-media'
import { mediaVersion } from '../core/media-file'
import { resolveLocalWorkspace } from '../core/workspace/resolve'
import { WorkspaceFiles } from '../core/workspace-files'
import * as ipc from '../ipc/guard'
import { machineOf } from '../machines/identity'

interface HistoryEntry {
  index: number
  retry?: { id: string; index: number }
  stamp?: string
  file: FileAttachment
}

const unavailable = (): Error => new Error('媒体附件不可用，请确认文件和消息仍然存在')
const validId = (value: string): boolean => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const RETRY_ITEM = /^([a-zA-Z0-9_-]{1,128})-retry-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

function sameFile(file: FileAttachment, other: FileAttachment | undefined): boolean {
  return (
    !!other?.pathOnly &&
    file.id === other.id &&
    file.path === other.path &&
    file.name === other.name &&
    file.bytes === other.bytes &&
    file.staged === other.staged
  )
}

function checkSession(host: EngineHost, sessionId: string, itemId: string): void {
  if (
    !validId(sessionId) ||
    machineOf(sessionId) !== 'local' ||
    typeof itemId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,256}$/.test(itemId) ||
    !host.record(sessionId)
  )
    throw unavailable()
}

async function protect<Result>(run: () => Promise<Result>): Promise<Result> {
  try {
    return await run()
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code) throw unavailable()
    throw error
  }
}

export function initAttachmentMedia(host: EngineHost, userData: string, dataRoot: string): void {
  const attachmentDir = join(dataRoot, 'attachments')
  const media = new AttachmentMedia(join(userData, 'attachment-media.json'), attachmentDir)
  const stages = new WorkspaceFiles(ref => resolveLocalWorkspace(host, ref), { attachmentDir })
  const pending = new Map<string, Promise<void>>()
  const previews = new Map<string, HistoryEntry & { version: string }>()

  async function history(
    sessionId: string,
    itemId: string,
    fileId: string,
    previous?: HistoryEntry,
  ): Promise<HistoryEntry> {
    checkSession(host, sessionId, itemId)
    if (!validId(fileId)) throw unavailable()
    const live = host.loaded(sessionId)
    let stamp: string | undefined
    if (!live) {
      const log = await lstat(join(dataRoot, 'engine', 'sessions', sessionId, 'items.jsonl'))
      if (!log.isFile()) throw unavailable()
      stamp = mediaVersion(log)
      if (previous?.stamp === stamp) return previous
    }
    const items = previous && live ? live.items : await host.historyItems(sessionId)
    const index =
      previous && items[previous.index]?.id === itemId
        ? previous.index
        : items.findLastIndex(item => item.id === itemId)
    const item = items[index]
    if (item?.kind !== 'user') throw unavailable()
    const file = validateFiles(item.files).find(entry => entry.id === fileId)
    if (!file || !file.pathOnly || !file.path) throw unavailable()
    if (previous && !sameFile(file, previous.file)) throw unavailable()
    const retryId = previous ? previous.retry?.id : RETRY_ITEM.exec(itemId)?.[1]
    if (retryId) {
      const originalIndex = previous?.retry?.index ?? items.findLastIndex(entry => entry.id === retryId)
      const original = items[originalIndex]
      if (
        originalIndex < index &&
        original?.kind === 'user' &&
        original.id === retryId &&
        validateFiles(original.files).some(source => sameFile(file, source))
      )
        return { index, stamp, file, retry: { id: retryId, index: originalIndex } }
      if (previous?.retry) throw unavailable()
    }
    return { index, stamp, file }
  }

  function target(sessionId: string, itemId: string, entry: HistoryEntry): MediaTarget {
    return {
      sessionId,
      itemId,
      file: entry.file,
      retryOf: entry.retry?.id,
      delegationParentId: host.record(sessionId)?.delegationParentId,
      roots() {
        const workspace = resolveLocalWorkspace(host, { sessionId })
        return [workspace.path, ...(workspace.folders ?? []).map(folder => folder.path)]
      },
    }
  }

  delegationMedia.set(host, async (sessionId, itemId, file, queuedAt) => {
    const entry = await history(sessionId, itemId, file.id)
    if (!sameFile(file, entry.file)) throw unavailable()
    return media.delegation(target(sessionId, itemId, entry), stages, queuedAt)
  })

  ipc.handle(
    'attachmentMedia:remember',
    async (_event, fileId: string, path: string, bytes: number, modified: number) => {
      if (!validId(fileId) || pending.has(fileId) || pending.size >= 32) throw unavailable()
      const task = protect(() => media.remember(fileId, path, bytes, modified))
      pending.set(fileId, task)
      try {
        await task
      } finally {
        pending.delete(fileId)
      }
    },
  )
  ipc.handle('attachmentMedia:bind', async (_event, sessionId: string, itemId: string) => {
    checkSession(host, sessionId, itemId)
    const snapshot = host.loaded(sessionId)
    const message =
      snapshot?.queue.find(entry => entry.id === itemId) ??
      snapshot?.items.findLast(item => item.kind === 'user' && item.id === itemId)
    if (!message || !('files' in message) || !message.files) return
    await Promise.allSettled(message.files.map(file => pending.get(file.id)))
    media.bind(sessionId, itemId, message.files)
  })
  ipc.handle('attachmentMedia:info', (event, sessionId: string, itemId: string, fileId: string) =>
    protect(async () => {
      const entry = await history(sessionId, itemId, fileId)
      const preview = await media.info(target(sessionId, itemId, entry))
      const current = await history(sessionId, itemId, fileId, entry)
      const key = JSON.stringify([event.sender.id, sessionId, itemId, fileId])
      previews.delete(key)
      previews.set(key, { ...current, version: preview.version })
      if (previews.size > 64) previews.delete(previews.keys().next().value!)
      return preview
    }),
  )
  ipc.handle(
    'attachmentMedia:chunk',
    (event, sessionId: string, itemId: string, fileId: string, version: string, offset: number) =>
      protect(async () => {
        if (!validId(sessionId) || !validId(fileId) || typeof itemId !== 'string' || itemId.length > 256)
          throw unavailable()
        const key = JSON.stringify([event.sender.id, sessionId, itemId, fileId])
        const previous = previews.get(key)
        if (
          !previous ||
          previous.version !== version ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset >= previous.file.bytes
        )
          throw unavailable()
        const entry = await history(sessionId, itemId, fileId, previous)
        const data = await media.chunk(target(sessionId, itemId, entry), version, offset)
        const current = await history(sessionId, itemId, fileId, entry)
        if (previews.get(key)?.version !== version) throw unavailable()
        Object.assign(previous, current)
        return data
      }),
  )
}
