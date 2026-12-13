import { createHmac, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { EngineHost } from '@pixelsky/engine'
import {
  audioFiles,
  validateFiles,
  validateImages,
  type FileAttachment,
  type ImageAttachment,
} from '@pixelsky/protocol'
import { delegationMedia } from '../attachment-media'
import { parentRecord } from './session'

type Attachment =
  | { kind: 'image'; image: ImageAttachment }
  | { kind: 'text'; file: FileAttachment }
  | { kind: 'audio'; file: FileAttachment; stage: () => Promise<FileAttachment> }
type Kind = Attachment['kind']

const secrets = new WeakMap<EngineHost, Buffer>()
const denied = (): Error => new Error('附件不可用，请重新列出本轮用户附件')
const validId = (value: string): boolean => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const safeName = (name: string): boolean => !/[/\\:\p{Cc}]/u.test(name) && name !== '.' && name !== '..'

function current(host: EngineHost, parentId: string) {
  if (!validId(parentId)) throw denied()
  parentRecord(host, parentId)
  const snapshot = host.loaded(parentId)
  if (!snapshot?.turnId || snapshot.record.id !== parentId) throw denied()
  const input = snapshot.queue.find(entry => entry.status === 'running' && entry.mode === 'normal')
  const user = snapshot.items.findLast(entry => entry.kind === 'user' && entry.mode !== 'guidance')
  if (
    !input ||
    user?.kind !== 'user' ||
    user.id !== input.messageUuid ||
    user.turnId !== snapshot.turnId ||
    user.mode !== 'normal' ||
    user.reconnect !== undefined ||
    user.limit ||
    user.source ||
    user.dismissed ||
    user.text !== input.text ||
    !isDeepStrictEqual(user.files, input.files)
  )
    throw denied()
  const expected = user.cut ? input.attachments?.map(image => ({ ...image, dataBase64: '' })) : input.attachments
  if (!isDeepStrictEqual(user.attachments, expected)) throw denied()
  return { user, input }
}

async function available(host: EngineHost, parentId: string, requested?: readonly string[]) {
  const { user, input } = current(host, parentId)
  const full = user.cut ? host.body(parentId, user) : user
  if (full?.kind !== 'user' || full.id !== user.id || full.turnId !== user.turnId || full.cut) throw denied()
  if (!isDeepStrictEqual(full.attachments, input.attachments)) throw denied()
  const images = validateImages(full.attachments)
  const files = validateFiles(user.files)
  const secret = secrets.get(host) ?? randomBytes(32)
  secrets.set(host, secret)
  const token = (kind: Kind, value: unknown, data = ''): string =>
    createHmac('sha256', secret)
      .update(JSON.stringify([parentId, user.turnId, user.id, user.createdAt, kind, value]))
      .update(data)
      .digest('base64url')
  const entries = new Map<string, Attachment>()
  for (const image of images) {
    if (!safeName(image.name)) continue
    const { dataBase64, ...metadata } = image
    entries.set(token('image', metadata, dataBase64), { kind: 'image', image })
  }
  const inspect = delegationMedia.get(host)
  for (const file of files) {
    if (!safeName(file.name)) continue
    if (!file.pathOnly) {
      if (file.source) continue
      const id = token('text', file)
      delete file.path
      delete file.staged
      entries.set(id, { kind: 'text', file })
    } else if (inspect && audioFiles([file]).length) {
      const prefix = token('audio', file)
      if (requested && !requested.some(id => id.startsWith(prefix))) continue
      const audio = await inspect(parentId, user.id, file, input.createdAt).catch(() => null)
      if (!audio) continue
      const id = prefix + token('audio', prefix, audio.version)
      entries.set(id, { kind: 'audio', file, stage: () => audio.stage(id) })
    }
  }
  if (current(host, parentId).user !== user) throw denied()
  return { entries, user }
}

export async function listDelegationAttachments(
  host: EngineHost,
  parentId: string,
): Promise<Array<{ id: string; kind: Kind; name: string; bytes: number }>> {
  try {
    const { entries } = await available(host, parentId)
    return Array.from(entries, ([id, entry]) => {
      const { name, bytes } = entry.kind === 'image' ? entry.image : entry.file
      return { id, kind: entry.kind, name, bytes }
    })
  } catch {
    return []
  }
}

export async function resolveDelegationAttachments(
  host: EngineHost,
  parentId: string,
  ids: readonly string[],
): Promise<{ attachments?: ImageAttachment[]; files?: FileAttachment[]; kinds: Kind[] }> {
  try {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 10) throw denied()
    const requested = [...ids]
    if (!requested.every(validId) || new Set(requested).size !== requested.length) throw denied()
    const { entries, user } = await available(host, parentId, requested)
    const selected = requested.map(id => {
      const entry = entries.get(id)
      if (!entry) throw denied()
      return entry
    })
    const attachments: ImageAttachment[] = []
    const files: FileAttachment[] = []
    for (const entry of selected) {
      if (entry.kind === 'image') attachments.push(entry.image)
      else files.push(entry.kind === 'audio' ? await entry.stage() : entry.file)
    }
    if (current(host, parentId).user !== user) throw denied()
    return {
      ...(attachments.length ? { attachments } : {}),
      ...(files.length ? { files } : {}),
      kinds: selected.map(entry => entry.kind),
    }
  } catch {
    throw denied()
  }
}
