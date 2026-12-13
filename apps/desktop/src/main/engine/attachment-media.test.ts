import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { EngineHost, ENGINES, type EngineAdapter, type SessionContext } from '@pixelsky/engine'
import { MEDIA_CHUNK_BYTES, type FileAttachment } from '@pixelsky/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttachmentMediaBridge } from '../../shared/types/attachment-media'
import { ENGINE_OPS, type EngineOpContext } from '../core/engine/ops'

type Handler = (event: unknown, ...args: unknown[]) => unknown
let root: string
let host: EngineHost
let sessionId: string
let context: SessionContext
let beforeBind: (() => Promise<void>) | undefined
let bridge: { engine: Pick<EngineHost, 'send'>; attachmentMedia: AttachmentMediaBridge }
const paths = new WeakMap<File, string>()
const handlers = new Map<string, Handler>()
const frame = { url: 'file:///app/index.html' }
const sender = { id: 1, mainFrame: frame }
const event = { sender, senderFrame: frame }
const bytes = Buffer.alloc(MEDIA_CHUNK_BYTES + 19, 45)
bytes.writeUInt32BE(20)
bytes.write('ftypisom', 4)

vi.mock('../app/data-dir', () => ({ dataRoot: () => root }))
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => root },
  BrowserWindow: { fromWebContents: () => ({ webContents: sender }) },
  ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
  ipcRenderer: {
    sendSync: () => ({ demo: false }),
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === 'engine:send') return ENGINE_OPS[channel]({ host } as EngineOpContext, args[0], args[1])
      if (channel === 'attachmentMedia:bind') await beforeBind?.()
      return handlers.get(channel)!(event, ...args)
    },
  },
  contextBridge: { exposeInMainWorld: (_name: string, api: typeof bridge) => (bridge = api) },
  webUtils: { getPathForFile: (file: File) => paths.get(file) ?? '' },
}))

const adapter: EngineAdapter = {
  async info() {
    return { ...ENGINES.claude, status: 'ready', version: 'test', path: 'test', message: null }
  },
  createSession(current) {
    context = current
    return {
      send() {},
      async steer(_text, id) {
        current.emit({ type: 'input_ack', id, state: 'consumed' })
      },
      async interrupt() {},
      answer() {},
      async update() {},
      async close() {},
    }
  },
}

async function boot(): Promise<void> {
  vi.resetModules()
  handlers.clear()
  host = new EngineHost({ dataDir: join(root, 'engine'), adapters: { claude: adapter }, emit() {} })
  const { initArtifacts } = await import('../artifacts/ipc')
  initArtifacts(host)
  await import('../../preload/index')
}

function createSession(): string {
  const projectId = host.projects()[0].id
  return host.createSession({ projectId, model: 'alpha', effort: 'low' }).id
}

beforeEach(async () => {
  beforeBind = undefined
  const scratch = resolve('../../scratch')
  await mkdir(scratch, { recursive: true })
  root = await realpath(await mkdtemp(join(scratch, 'history-media-')))
  for (const name of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) vi.stubEnv(name, root)
  await mkdir(join(root, 'project'))
  await boot()
  host.addProject(join(root, 'project'))
  sessionId = createSession()
})

afterEach(async () => {
  await host?.shutdown()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function select(id: string, directory = root, extension = 'mp4') {
  const path = join(directory, `${id}.${extension}`)
  const content = Buffer.from(bytes)
  if (extension === 'wav') {
    content.write('RIFF')
    content.writeUInt32LE(content.length - 8, 4)
    content.write('WAVE', 8)
  }
  await writeFile(path, content)
  const name = basename(path)
  const file = new File([content], name, { lastModified: Math.floor((await stat(path)).mtimeMs) })
  paths.set(file, path)
  const attachment: FileAttachment = {
    id,
    name,
    path,
    bytes: bytes.length,
    encoding: 'utf-8',
    text: '',
    lines: 0,
    pathOnly: true,
  }
  return { attachment, content, remembering: bridge.attachmentMedia.remember(file, id) }
}

const send = (clientMessageId: string, file: FileAttachment, id = sessionId) =>
  bridge.engine.send(id, { clientMessageId, text: 'preview', files: [file] })

async function waitForItem(id: string, itemId: string): Promise<void> {
  await vi.waitFor(() => expect(host.loaded(id)?.items.some(item => item.id === itemId)).toBe(true))
}

function finish(outcome: 'completed' | 'failed' = 'completed'): void {
  const turnId = host.loaded(sessionId)!.turnId!
  context.emit({ type: 'turn_completed', turnId, outcome, error: outcome === 'failed' ? 'failed' : null })
}

describe('真实宿主的历史媒体 IPC', () => {
  it('委派恢复本轮原图，已绑定音频只暂存一次，子会话重启后仍可预览并检查副本版本', async () => {
    const { listDelegationAttachments, resolveDelegationAttachments } = await import('../core/delegation/attachments')
    const { attachment, content, remembering } = await select('voice', root, 'wav')
    await remembering
    attachment.audio = { durationMs: 100, peaks: [0, 1] }
    const image = {
      id: 'picture',
      name: 'picture.png',
      mediaType: 'image/png' as const,
      bytes: 8,
      width: 1,
      height: 1,
      dataBase64: 'iVBORw0KGgo=',
    }
    await bridge.engine.send(sessionId, {
      text: 'original',
      clientMessageId: 'parent',
      attachments: [image],
      files: [attachment],
    })
    await waitForItem(sessionId, 'parent')
    const listed = await listDelegationAttachments(host, sessionId)
    expect(listed.map(entry => entry.kind)).toEqual(['image', 'audio'])
    const [picture, voice] = listed
    expect(voice).toEqual({
      id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,128}$/),
      kind: 'audio',
      name: attachment.name,
      bytes: content.length,
    })
    const stages = join(root, 'attachments')
    const resolve = () => resolveDelegationAttachments(host, sessionId, [voice.id, picture.id])
    await expect(resolveDelegationAttachments(host, sessionId, [voice.id, 'unknown'])).rejects.toThrow('附件不可用')
    await expect(stat(stages)).rejects.toMatchObject({ code: 'ENOENT' })
    const [first, second] = await Promise.all([resolve(), resolve()])
    expect(second).toEqual(first)
    expect(first.attachments).toEqual([image])
    expect(first.kinds).toEqual(['audio', 'image'])
    const copy = first.files![0]
    expect(copy).toMatchObject({ name: attachment.name, staged: true, audio: attachment.audio, pathOnly: true })
    expect(copy.id).not.toBe(attachment.id)
    expect(copy.path).not.toBe(attachment.path)
    expect((await readFile(copy.path!)).equals(content)).toBe(true)
    expect(await resolve()).toEqual(first)
    expect(await readdir(stages)).toHaveLength(1)
    const grants = await readFile(join(root, 'attachment-media.json'), 'utf8')
    for (const value of [root, attachment.name, voice.id, copy.id]) expect(grants).not.toContain(value)
    const child = host.createSession({
      projectId: host.record(sessionId)!.projectId,
      engine: 'claude',
      model: 'alpha',
      delegationParentId: sessionId,
    }).id
    await send('child', copy, child)
    await waitForItem(child, 'child')
    const ids = [child, 'child', copy.id] as const
    const preview = await bridge.attachmentMedia.info(...ids)
    expect(preview.mime).toBe('audio/wav')
    const other = createSession()
    await send('replay', copy, other)
    await waitForItem(other, 'replay')
    await expect(bridge.attachmentMedia.info(other, 'replay', copy.id)).rejects.toThrow()
    const forged = createSession()
    await send('forged', { ...copy, id: 'fake' }, forged)
    await waitForItem(forged, 'forged')
    await expect(bridge.attachmentMedia.info(forged, 'forged', 'fake')).rejects.toThrow()
    await rename(attachment.path!, join(root, 'original.wav'))
    await writeFile(attachment.path!, content)
    await expect(resolve()).rejects.toThrow(/^附件不可用，请重新列出本轮用户附件$/)
    expect((await listDelegationAttachments(host, sessionId)).map(entry => entry.kind)).toEqual(['image'])
    await host.shutdown()
    await boot()
    expect(await bridge.attachmentMedia.info(...ids)).toEqual(preview)
    const tail = await bridge.attachmentMedia.chunk(...ids, preview.version, MEDIA_CHUNK_BYTES)
    expect(tail).toBe(content.subarray(MEDIA_CHUNK_BYTES).toString('base64'))
    await rename(copy.path!, join(root, 'original-copy.wav'))
    await writeFile(copy.path!, content)
    await expect(bridge.attachmentMedia.chunk(...ids, preview.version, 0)).rejects.toThrow()
    await expect(bridge.attachmentMedia.info(...ids)).rejects.toThrow()
  })

  it('未绑定的路径和非原生音频不列出，本轮结束或新一轮开始都不能重用旧引用', async () => {
    const { listDelegationAttachments, resolveDelegationAttachments } = await import('../core/delegation/attachments')
    const { attachment, remembering } = await select('sound', root, 'wav')
    await remembering
    attachment.audio = { durationMs: 1, peaks: [] }
    await send('first', attachment)
    await waitForItem(sessionId, 'first')
    const [voice] = await listDelegationAttachments(host, sessionId)
    expect(voice.kind).toBe('audio')
    finish()
    await expect(resolveDelegationAttachments(host, sessionId, [voice.id])).rejects.toThrow()
    const video = await select('video')
    await video.remembering
    await bridge.engine.send(sessionId, {
      text: 'second',
      clientMessageId: 'second',
      files: [attachment, { ...attachment, id: 'unbound' }, video.attachment],
    })
    await waitForItem(sessionId, 'second')
    expect(await listDelegationAttachments(host, sessionId)).toEqual([])
    await expect(resolveDelegationAttachments(host, sessionId, [voice.id])).rejects.toThrow()
  })

  it('登记未结束即发送，切换会话和重启后仍可读；分块不反复加载历史，冷历史撤销立即生效', async () => {
    const { attachment, remembering } = await select('clip')
    const receipt = await send('message', attachment)
    await remembering
    expect(receipt.queueId).toBe('message')
    await waitForItem(sessionId, receipt.queueId)
    finish()
    host.open(createSession())
    const ids = [sessionId, receipt.queueId, attachment.id] as const
    const preview = await bridge.attachmentMedia.info(...ids)
    expect(preview).toMatchObject({ kind: 'media', mime: 'video/mp4', bytes: bytes.length })
    await host.shutdown()
    await boot()
    expect(host.loaded(sessionId)).toBeNull()
    const history = vi.spyOn(host, 'historyItems')
    const media = bridge.attachmentMedia
    await expect(media.chunk(...ids, preview.version, 0)).rejects.toThrow()
    expect(await media.info(...ids)).toEqual(preview)
    const chunks = await Promise.all([0, MEDIA_CHUNK_BYTES].map(offset => media.chunk(...ids, preview.version, offset)))
    expect(Buffer.concat(chunks.map(data => Buffer.from(data, 'base64'))).equals(bytes)).toBe(true)
    expect(history).toHaveBeenCalledTimes(1)
    expect(host.loaded(sessionId)).toBeNull()
    await writeFile(join(root, 'engine', 'sessions', sessionId, 'items.jsonl'), '')
    await expect(media.chunk(...ids, preview.version, 0)).rejects.toThrow()
    await expect(media.info(...ids)).rejects.toThrow()
  })

  it('快速完成的 WAV 消息在绑定前已出队，从热历史定位后重启验证', async () => {
    const { attachment, content, remembering } = await select('voice', root, 'wav')
    await remembering
    let dequeued = false
    beforeBind = async () => {
      await waitForItem(sessionId, 'quick')
      finish()
      dequeued = host.loaded(sessionId)?.queue.length === 0
    }
    await send('quick', attachment)
    expect(dequeued).toBe(true)
    await host.shutdown()
    await boot()
    const ids = [sessionId, 'quick', 'voice'] as const
    const media = bridge.attachmentMedia
    const preview = await media.info(...ids)
    expect(preview.mime).toBe('audio/wav')
    const head = await media.chunk(...ids, preview.version, 0)
    const tail = await media.chunk(...ids, preview.version, MEDIA_CHUNK_BYTES)
    expect(Buffer.concat([Buffer.from(head, 'base64'), Buffer.from(tail, 'base64')]).equals(content)).toBe(true)
  })

  it('失败重试产生独立历史条目；引导只在实际交付后可读', async () => {
    const first = await select('first')
    await first.remembering
    await send('normal', first.attachment)
    await waitForItem(sessionId, 'normal')
    finish('failed')
    await host.runQueuedNow(sessionId, 'normal')
    const retry = host.loaded(sessionId)!.items.findLast(item => item.kind === 'user')!
    expect(retry.id).toMatch(/^normal-retry-/)
    const media = bridge.attachmentMedia
    const original = await media.info(sessionId, 'normal', 'first')
    expect(await media.info(sessionId, retry.id, 'first')).toEqual(original)
    const guide = await select('guide')
    await guide.remembering
    const receipt = await send('steer', guide.attachment)
    await expect(media.info(sessionId, receipt.queueId, 'guide')).rejects.toThrow()
    const snapshot = host.loaded(sessionId)!
    context.emit({ type: 'flags', flags: { ...snapshot.flags, steerAvailable: true } })
    await host.steerQueued(sessionId, receipt.queueId, snapshot.turnId!)
    expect(host.loaded(sessionId)!.items.find(item => item.id === receipt.queueId)).toMatchObject({ mode: 'guidance' })
    expect((await media.info(sessionId, receipt.queueId, 'guide')).mime).toBe('video/mp4')
    finish()
    await host.shutdown()
    await boot()
    const restarted = bridge.attachmentMedia
    expect(await restarted.info(sessionId, retry.id, 'first')).toEqual(original)
    expect((await restarted.info(sessionId, receipt.queueId, 'guide')).mime).toBe('video/mp4')
    const loaded = host.open(sessionId)
    loaded.items = loaded.items.filter(item => item.id !== 'normal')
    await expect(restarted.chunk(sessionId, retry.id, 'first', original.version, 0)).rejects.toThrow()
    await expect(restarted.info(sessionId, retry.id, 'first')).rejects.toThrow()
  })

  it('拒绝跨会话重放、伪造元数据、非本机窗口、越界和已撤销的热历史', async () => {
    const { attachment, remembering } = await select('private')
    await remembering
    await send('message', attachment)
    await waitForItem(sessionId, 'message')
    finish()
    const other = createSession()
    await send('message', attachment, other)
    await waitForItem(other, 'message')
    const media = bridge.attachmentMedia
    const ids = [sessionId, 'message', 'private'] as const
    await expect(media.info(other, 'message', 'private')).rejects.toThrow()
    await expect(media.info(`ssh-abcd~${sessionId}`, 'message', 'private')).rejects.toThrow()
    await expect(media.info(sessionId, 'other', 'private')).rejects.toThrow()
    await expect(media.info(sessionId, 'message', 'other')).rejects.toThrow()
    const { version } = await media.info(...ids)
    for (const offset of [-1, 0.5, NaN, Infinity, bytes.length, Number.MAX_SAFE_INTEGER])
      await expect(media.chunk(...ids, version, offset)).rejects.toThrow()
    await expect(media.chunk(...ids, 'wrong', 0)).rejects.toThrow()
    await expect(media.chunk(other, 'message', 'private', version, 0)).rejects.toThrow()
    for (const action of ['remember', 'bind', 'info', 'chunk']) {
      const handler = handlers.get(`attachmentMedia:${action}`)!
      expect(() => handler({ sender, senderFrame: { ...frame } })).toThrow('不受信任')
      expect(() => handler({ sender: { ...sender }, senderFrame: frame })).toThrow('不受信任')
    }
    const history = vi.spyOn(host, 'historyItems')
    const snapshot = host.loaded(sessionId)!
    const item = snapshot.items.find(entry => entry.kind === 'user')!
    if (item.kind !== 'user') throw new Error('missing user item')
    const saved = item.files![0]
    item.files = [{ ...saved, path: join(root, 'project', 'private.mp4') }]
    await expect(media.chunk(...ids, version, 0)).rejects.toThrow()
    item.files = [saved]
    expect(await media.chunk(...ids, version, bytes.length - 1)).toBe(bytes.subarray(-1).toString('base64'))
    snapshot.items = []
    await expect(media.chunk(...ids, version, 0)).rejects.toThrow()
    expect(history).not.toHaveBeenCalled()
  })

  it('工作区里的文件使用同一附件 ID 再发给另一条消息，仍按当前工作区独立核验', async () => {
    const { attachment, remembering } = await select('local', join(root, 'project'))
    await remembering
    await send('first', attachment)
    await waitForItem(sessionId, 'first')
    finish()
    await send('second', attachment)
    await waitForItem(sessionId, 'second')
    finish()
    expect(await bridge.attachmentMedia.info(sessionId, 'second', attachment.id)).toEqual(
      await bridge.attachmentMedia.info(sessionId, 'first', attachment.id),
    )
  })
})
