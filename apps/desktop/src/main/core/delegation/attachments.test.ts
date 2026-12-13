import type { EngineHost } from '@pixelsky/engine'
import { cutItem, type FileAttachment, type ImageAttachment, type Item } from '@pixelsky/protocol'
import { describe, expect, it, vi } from 'vitest'
import { delegationMedia } from '../attachment-media'
import { listDelegationAttachments, resolveDelegationAttachments } from './attachments'

const image: ImageAttachment = {
  id: 'image',
  name: 'preview.png',
  mediaType: 'image/png',
  bytes: 8,
  width: 1,
  height: 1,
  dataBase64: 'iVBORw0KGgo=',
}
const text: FileAttachment = {
  id: 'notes',
  name: 'notes.txt',
  bytes: 42,
  lines: 5,
  encoding: 'utf-8',
  text: 'private head\n',
  tail: 'private tail',
  omitted: 3,
  path: '/private/notes.txt',
  staged: true,
}
const audio: FileAttachment = {
  id: 'audio',
  name: 'voice.wav',
  bytes: 120,
  lines: 0,
  encoding: 'utf-8',
  text: '',
  path: '/private/voice.wav',
  pathOnly: true,
  audio: { durationMs: 2, peaks: [0.5] },
}

function fixture() {
  const record = { id: 'parent', projectId: 'project', engine: 'claude', model: 'alpha' }
  const full: Extract<Item, { kind: 'user' }> = {
    kind: 'user',
    id: 'message',
    text: 'check',
    mode: 'normal',
    turnId: 'active',
    createdAt: 1,
    attachments: [{ ...image }],
    files: [{ ...text }, audio],
  }
  const user = cutItem(full)
  if (user.kind !== 'user') throw new Error('missing user')
  const running = { ...full, messageUuid: full.id, status: 'running' }
  const snapshot = { record, items: [user] as Item[], queue: [running], turnId: full.turnId }
  const body = vi.fn(() => full)
  const host = {
    record: () => record,
    loaded: () => snapshot,
    body,
  } as unknown as EngineHost
  const list = () => listDelegationAttachments(host, record.id)
  const resolve = (...ids: string[]) => resolveDelegationAttachments(host, record.id, ids)
  return { host, record, snapshot, user, full, running, body, list, resolve }
}

describe('本轮用户附件的受限引用', () => {
  it('不注册媒体也能恢复图片、内联截断文本，不泄露原路径或转发未授权音频', async () => {
    const { list, resolve, user, full } = fixture()
    expect(user.attachments?.[0].dataBase64).toBe('')
    const listed = await list()
    expect(listed).toEqual([
      { id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,128}$/), kind: 'image', name: image.name, bytes: image.bytes },
      { id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,128}$/), kind: 'text', name: text.name, bytes: text.bytes },
    ])
    expect(await list()).toEqual(listed)
    const [picture, notes] = listed
    const resolved = await resolve(notes.id, picture.id)
    expect(resolved).toEqual({
      kinds: ['text', 'image'],
      attachments: [image],
      files: [{ ...text, path: undefined, staged: undefined }],
    })
    expect(resolved.files![0]).not.toHaveProperty('path')
    expect(resolved.files![0]).not.toHaveProperty('staged')
    resolved.files![0].text = 'mutated'
    resolved.attachments![0].name = 'mutated'
    expect(await resolve(picture.id)).toEqual({ kinds: ['image'], attachments: [image] })
    expect(full.files![0]).toEqual(text)
  })

  it('引导、排队输入、工具图片和上轮用户输入都不扩大范围，新一轮无附件不回溯', async () => {
    const { list, resolve, full, snapshot, user, running } = fixture()
    const listed = await list()
    snapshot.items.unshift({ ...full, id: 'old', turnId: 'past' })
    snapshot.queue.unshift({ ...running, status: 'queued', id: 'later' })
    snapshot.items.push(
      { ...full, id: 'guidance', mode: 'guidance', files: [{ ...text, id: 'extra' }] },
      {
        kind: 'tool',
        id: 'tool',
        tool: 'read',
        name: 'Read',
        title: '',
        output: '',
        images: [image],
        status: 'completed',
      },
    )
    expect(await list()).toEqual(listed)
    snapshot.turnId = 'next'
    expect(await list()).toEqual([])
    const next = { ...user, id: 'new', turnId: 'next', cut: undefined, attachments: undefined, files: undefined }
    snapshot.items.push(next)
    snapshot.queue = [{ ...running, ...next, messageUuid: next.id }]
    expect(await list()).toEqual([])
    await expect(resolve(listed[0].id)).rejects.toThrow('附件不可用')
  })

  it('同名同 ID 同内容不能跨宿主、会话、轮次或消息复用，内容变更也撤销引用', async () => {
    const { list, resolve, record, snapshot, running, user, full } = fixture()
    const [, notes] = await list()
    await expect(fixture().resolve(notes.id)).rejects.toThrow()
    record.id = 'other'
    await expect(resolve(notes.id)).rejects.toThrow()
    record.id = 'parent'
    user.turnId = full.turnId = snapshot.turnId = 'next'
    await expect(resolve(notes.id)).rejects.toThrow()
    user.turnId = full.turnId = snapshot.turnId = 'active'
    user.id = full.id = running.messageUuid = 'replacement'
    await expect(resolve(notes.id)).rejects.toThrow()
    user.id = full.id = running.messageUuid = 'message'
    full.files![0].text = 'changed'
    await expect(resolve(notes.id)).rejects.toThrow()
    record.projectId = 'ssh-abcd~project'
    expect(await list()).toEqual([])
    record.projectId = 'project'
    record.id = 'ssh-abcd~parent'
    expect(await list()).toEqual([])
  })

  it('拒绝空、重复、超量、原始 ID、路径、URL 与混入的伪造 ID，错误中没有附件信息', async () => {
    const { list, resolve } = fixture()
    const [{ id }] = await list()
    for (const ids of [
      [],
      [id, id],
      Array.from({ length: 11 }, (_, index) => `ref-${index}`),
      [image.id],
      [id, 'forged'],
      [''],
      ['bad/path'],
      ['https://secret.invalid/voice.wav'],
      ['x'.repeat(129)],
      [123 as unknown as string],
    ])
      await expect(resolve(...ids)).rejects.toThrow(/^附件不可用，请重新列出本轮用户附件$/)
  })

  it('正好十份可以按指定顺序转发，十一份即使全都有效也拒绝', async () => {
    const { full, list, resolve } = fixture()
    full.files!.splice(0, 2, ...Array.from({ length: 10 }, (_, index) => ({ ...text, id: `text-${index}` })))
    const listed = await list()
    const ids = listed.map(entry => entry.id).reverse()
    expect(ids).toHaveLength(11)
    const selected = await resolve(...ids.slice(0, 10))
    expect(selected.files?.map(file => file.id)).toEqual(full.files!.map(file => file.id).reverse())
    expect(selected.attachments).toBeUndefined()
    await expect(resolve(...ids)).rejects.toThrow()
  })

  it('只核验被选音频，版本变化不允许暂存，暂存期间轮次结束也不返回附件', async () => {
    const { host, snapshot, list, resolve } = fixture()
    let version = 'first'
    const stage = vi.fn(async () => {
      snapshot.turnId = undefined
      return audio
    })
    const inspect = vi.fn(async () => ({ version, stage }))
    delegationMedia.set(host, inspect)
    const [picture, notes, voice] = await list()
    expect(inspect).toHaveBeenCalledTimes(1)
    await resolve(notes.id, picture.id)
    await expect(resolve('unknown')).rejects.toThrow()
    expect(inspect).toHaveBeenCalledTimes(1)
    version = 'changed'
    await expect(resolve(voice.id)).rejects.toThrow()
    expect(stage).not.toHaveBeenCalled()
    version = 'first'
    await expect(resolve(voice.id)).rejects.toThrow()
    expect(stage).toHaveBeenCalledTimes(1)
  })

  it('拒绝被伪造的用户条目、无法还原的图片和损坏的正文，结束后不开放历史', async () => {
    const { list, snapshot, user, full, body, running } = fixture()
    snapshot.items.push({ ...full, id: 'engine-output' })
    expect(await list()).toEqual([])
    snapshot.items.pop()
    user.files = [{ ...text, path: '/private/other.txt' }]
    expect(await list()).toEqual([])
    user.files = running.files
    body.mockImplementationOnce(() => {
      throw new Error('failed to read /private/history')
    })
    expect(await list()).toEqual([])
    full.attachments![0].dataBase64 = 'AAAAAAAAAAA='
    expect(await list()).toEqual([])
    full.attachments![0].dataBase64 = image.dataBase64
    full.files![0].encoding = 'corrupt' as FileAttachment['encoding']
    expect(await list()).toEqual([])
    full.files![0].encoding = text.encoding
    expect(await list()).toHaveLength(2)
    snapshot.turnId = undefined
    expect(await list()).toEqual([])
  })

  it('不把路径引用、文档、可泄露路径的文件名或自动继续消息当作纯文本', async () => {
    const { list, user, full } = fixture()
    full.files!.push(
      { ...text, name: 'secret.pdf', id: 'pdf', source: 'pdf' },
      { ...text, name: 'C:\\secret.txt', id: 'path' },
      { ...text, name: '/private/secret', id: 'abs' },
      { ...audio, name: 'path.txt', id: 'only', audio: undefined },
    )
    expect((await list()).map(entry => entry.name)).toEqual([image.name, text.name])
    user.reconnect = 1
    expect(await list()).toEqual([])
    delete user.reconnect
    user.dismissed = true
    expect(await list()).toEqual([])
  })
})
