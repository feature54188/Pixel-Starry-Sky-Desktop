import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ENGINES,
  MAX_AUDIO_BYTES,
  messageWithFiles,
  type EngineId,
  type FileAttachment,
  type ImageAttachment,
  type SessionRecord,
} from '@pixelsky/protocol'
import type { EngineAdapter, EngineSession, SessionContext } from '../src/adapter'
import { EngineHost } from '../src/host'
import { queueSettings } from '../src/queue'
import { makeTmp, removeTmp } from './helpers/tmp'

const astra = 'gpt-6.3-astra'
const other = 'gpt-6.3-astra-mini'
const platform = { groupId: '7', account: 'test@example.com' }
const provider = { id: 'custom' }
const wav: FileAttachment = {
  id: 'voice',
  name: 'voice.wav',
  bytes: 4096,
  encoding: 'utf-8',
  lines: 0,
  text: '',
  pathOnly: true,
  path: '/data/file-voice.wav',
  staged: true,
  audio: { durationMs: 500, peaks: [0, 0.3, 1] },
}
const mp3: FileAttachment = { ...wav, id: 'song', name: 'song.mp3', path: '/data/file-song.mp3' }
const note: FileAttachment = { id: 'note', name: 'note.txt', bytes: 4, encoding: 'utf-8', lines: 1, text: 'note' }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg=='
const image: ImageAttachment = {
  id: 'picture',
  name: 'cover.png',
  mediaType: 'image/png',
  bytes: Buffer.from(png, 'base64').length,
  width: 1,
  height: 1,
  dataBase64: png,
}

let root: string
let host: EngineHost
beforeEach(() => {
  root = makeTmp('host-audio')
})
afterEach(async () => {
  await host.shutdown()
  removeTmp(root)
})

function openHost(currentModel: string | null = null, seedsHistory = true) {
  const turns: { context: SessionContext; record: SessionRecord; args: Parameters<EngineSession['send']> }[] = []
  const guidance: Parameters<NonNullable<EngineSession['steer']>>[] = []
  const adapter = (engine: EngineId): EngineAdapter => ({
    info: async () => ({ ...ENGINES[engine], status: 'ready', version: 'test', path: 'test', message: null }),
    catalog: async () => ({ currentModel, currentOutputStyle: null, outputStyles: [] }),
    seedsHistory,
    createSession: context => ({
      send(...args) {
        turns.push({ context, record: context.record(), args })
        context.emit({ type: 'flags', flags: { ...host.open(context.record().id).flags, steerAvailable: true } })
      },
      async steer(...args) {
        guidance.push(args)
        context.emit({ type: 'input_ack', id: args[1], state: 'consumed' })
      },
      interrupt: async () => {},
      close: async () => {},
      answer: () => {},
      update: async () => {},
    }),
  })
  host = new EngineHost({
    dataDir: join(root, 'data'),
    adapters: { codex: adapter('codex'), claude: adapter('claude'), dot: adapter('dot') },
    reconnectDelays: [0],
    emit: () => {},
  })
  const projectId = host.addProject(root).id
  const turn = async (index = 0) => {
    await vi.waitFor(() => expect(turns[index]).toBeDefined(), { interval: 5 })
    return turns[index]
  }
  const finish = (outcome: 'completed' | 'failed' = 'completed') => {
    const { context, args } = turns.at(-1)!
    context.emit({ type: 'turn_completed', turnId: args[1], outcome, error: outcome === 'failed' ? 'invalid' : null })
  }
  return { projectId, turns, turn, finish, guidance }
}

describe('宿主音频附件', () => {
  it.each([
    { label: '自有', model: astra },
    { label: '自定义', model: `vendor/${astra}`, provider },
    { label: '平台', model: astra, platform },
  ])('$label：纯音频和图文混发的跟进都按原生附件发送', async ({ label, ...settings }) => {
    const { projectId, turn, finish } = openHost(other)
    const { id } = host.createSession({ projectId, engine: 'codex', ...settings })
    await host.send(id, { clientMessageId: 'first', text: '', files: [wav] })
    const first = await turn()
    expect(first.record, label).toMatchObject(settings)
    expect(first.args).toEqual(['', expect.any(String), 'first', undefined, undefined, undefined, [wav]])
    expect(host.open(id).record.title).toBe(wav.name)
    expect(host.open(id).queue[0]).toMatchObject({ files: [wav], text: '' })
    expect(host.item(id, 'first')).toMatchObject({ text: '', files: [wav] })
    finish()
    const large = { ...wav, id: 'large', bytes: MAX_AUDIO_BYTES + 1, path: '/data/big.wav' }
    const legacy = { ...mp3, id: 'legacy', path: '/data/old.mp3' }
    delete legacy.audio
    const files = [mp3, note, large, wav, legacy]
    await host.send(id, { clientMessageId: 'second', text: '分析', attachments: [image], files })
    const second = await turn(1)
    expect(second.args[0]).toBe(messageWithFiles('分析', [note, large, legacy]))
    expect(second.args[3]).toEqual([image])
    expect(second.args[6]).toEqual([mp3, wav])
    expect(host.item(id, 'second')).toMatchObject({ text: '分析', files })
  })

  it.each([
    { engine: 'codex', model: other, currentModel: astra },
    { engine: 'codex', model: null, currentModel: null },
    { engine: 'codex', model: null, currentModel: `vendor//${astra}` },
    { engine: 'claude', model: astra, currentModel: astra },
  ] as const)('$engine / $model：非目标或未知模型的发送与引导都保留路径', async ({ engine, model, currentModel }) => {
    const { projectId, turn, guidance } = openHost(currentModel)
    const { id } = host.createSession({ projectId, engine, model })
    await host.send(id, { clientMessageId: 'start', text: '', files: [wav] })
    const { args } = await turn()
    expect(args[0]).toBe(messageWithFiles('', [wav]))
    expect(args).toHaveLength(6)
    await host.send(id, { clientMessageId: 'guide', text: '再看', files: [mp3] })
    await host.steerQueued(id, 'guide', args[1])
    expect(guidance).toEqual([[messageWithFiles('再看', [mp3]), 'guide', undefined]])
  })

  it.each([astra, `vendor/api/${astra}`])('跟随引擎默认时以目录的 %s 为准，不改写会话设置', async currentModel => {
    const { projectId, turn, guidance } = openHost(currentModel)
    const { id } = host.createSession({ projectId, engine: 'codex', model: null })
    await host.send(id, { clientMessageId: 'start', text: '', files: [wav] })
    const { args, record } = await turn()
    expect(record.model).toBeNull()
    expect(args[0]).toBe('')
    expect(args[6]).toEqual([wav])
    await host.send(id, { clientMessageId: 'guide', text: '', files: [mp3] })
    await host.steerQueued(id, 'guide', args[1])
    expect(guidance).toEqual([['', 'guide', undefined, [mp3]]])
  })

  it('引导只认正在执行的设置，不跟随下一轮选中的模型和额度来源', async () => {
    const { projectId, turn, guidance } = openHost()
    const { id } = host.createSession({ projectId, engine: 'codex', model: astra, platform })
    await host.send(id, '开始')
    const { args } = await turn()
    await host.send(id, { clientMessageId: 'guide', text: '补充', files: [wav, note], attachments: [image] })
    await host.update(id, { model: other, provider })
    await host.send(id, { clientMessageId: 'later', text: '', files: [wav] })
    await expect(host.steerQueued(id, 'later', args[1])).rejects.toThrow('设置与当前任务不同')
    await host.steerQueued(id, 'guide', args[1])
    expect(guidance).toEqual([[messageWithFiles('补充', [note]), 'guide', [image], [wav]]])
    expect(host.item(id, 'guide')).toMatchObject({ mode: 'guidance', text: '补充', files: [wav, note] })
  })

  it('排队消息各用自己的模型，同一会话切入和切出 Astra 时分别判断', async () => {
    const { projectId, turn, finish } = openHost()
    const record = host.createSession({ projectId, engine: 'codex', model: other })
    await host.send(record.id, '开始')
    await turn()
    const settings = { ...queueSettings(record), model: astra }
    const m4a = { ...wav, name: 'voice.M4A', path: '/data/file-voice.m4a' }
    await host.send(record.id, { clientMessageId: 'native', settings, text: '', files: [m4a] })
    await host.send(record.id, { clientMessageId: 'path', text: '', files: [m4a] })
    finish()
    const native = await turn(1)
    expect(native.record.model).toBe(astra)
    expect(native.args[0]).toBe('')
    expect(native.args[6]).toEqual([m4a])
    finish()
    const path = await turn(2)
    expect(path.record.model).toBe(other)
    expect(path.args[0]).toBe(messageWithFiles('', [m4a]))
    expect(path.args[6]).toBeUndefined()
  })

  it.each([true, false])('交接到 Codex 只分离本条音频，保留历史（注入：%s）', async seedsHistory => {
    const { projectId, turn, finish } = openHost(null, seedsHistory)
    const { id } = host.createSession({ projectId, engine: 'claude', model: other })
    await host.send(id, '前一轮的任务')
    await turn()
    await host.update(id, { engine: 'codex', model: astra, provider })
    await host.send(id, { clientMessageId: 'switch', text: '继续', files: [wav] })
    finish()
    const { args, record } = await turn(1)
    expect(record).toMatchObject({ engine: 'codex', model: astra, provider })
    expect(seedsHistory ? args[4]?.fallback : args[0]).toContain('前一轮的任务')
    expect(args[0]).not.toContain(wav.name)
    expect(args[0]).toMatch(/继续$/)
    expect(args[6]).toEqual([wav])
  })

  it('Dot 仍然把全部文件原样交给 send 和 steer', async () => {
    const { projectId, turn, guidance } = openHost()
    const { id } = host.createSession({ projectId, engine: 'dot', model: astra })
    const files = [wav, note]
    await host.send(id, { clientMessageId: 'start', text: '原文', files })
    const { args } = await turn()
    expect(args[0]).toBe('原文')
    expect(args[6]).toEqual(files)
    await host.send(id, { clientMessageId: 'guide', text: '补充', files })
    await host.steerQueued(id, 'guide', args[1])
    expect(guidance).toEqual([['补充', 'guide', undefined, files]])
  })

  it('重启后恢复失败队列和原始音频，换模型重试按新模型保留路径', async () => {
    const { projectId, turn, finish } = openHost()
    const { id } = host.createSession({ projectId, engine: 'codex', model: astra })
    await host.send(id, { clientMessageId: 'retry', text: '', files: [wav] })
    await turn()
    finish('failed')
    await host.shutdown()
    const resumed = openHost()
    expect(host.open(id).queue[0]).toMatchObject({ status: 'failed', text: '', files: [wav] })
    expect(host.item(id, 'retry')).toMatchObject({ text: '', files: [wav] })
    await host.update(id, { model: other })
    await host.runQueuedNow(id, 'retry')
    const { args } = await resumed.turn()
    expect(args[0]).toBe(messageWithFiles('', [wav]))
    expect(args[6]).toBeUndefined()
  })

  it.each([true, false])('断线重连只在未送达时重发音频（已送达：%s）', async delivered => {
    const { projectId, turn } = openHost()
    const { id } = host.createSession({ projectId, engine: 'codex', model: astra })
    await host.send(id, { clientMessageId: 'voice', text: '', files: [wav] })
    const { args, context } = await turn()
    if (delivered) context.emit({ type: 'input_ack', id: 'voice', state: 'consumed', mode: 'normal' })
    context.emit({ type: 'turn_completed', turnId: args[1], outcome: 'failed', error: 'fetch failed' })
    const retry = await turn(1)
    expect(retry.args[0]).toBe(delivered ? '继续' : '')
    expect(retry.args[6]).toEqual(delivered ? undefined : [wav])
    expect(host.open(id).items.filter(item => item.kind === 'user' && item.files?.length)).toHaveLength(1)
  })

  it('坏数据在入队前拒绝，不会发送或写入记录', async () => {
    const { projectId, turns } = openHost()
    const { id } = host.createSession({ projectId, engine: 'codex', model: astra })
    for (const file of [
      { ...wav, path: '/data/private.txt' },
      { ...wav, audio: { durationMs: 200, peaks: [2] } },
    ])
      await expect(host.send(id, { clientMessageId: 'bad', text: '', files: [file] })).rejects.toThrow('文件附件格式')
    expect(host.open(id)).toMatchObject({ queue: [], items: [] })
    expect(turns).toEqual([])
  })
})
