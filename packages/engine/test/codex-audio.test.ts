import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EngineEvent, FileAttachment, ImageAttachment, SessionRecord } from '@pixelsky/protocol'
import { CodexAdapter, EngineHost } from '../src'
import type { CodexLaunchOptions } from '../src/codex/session'
import { catalogSourceKey, type CatalogModel } from '../src/codex/model-catalog'
import { makeTmp, removeTmp } from './helpers/tmp'

const astra = 'gpt-6.3-astra'
const fakePrompt = 'You are the fake Codex default prompt.'
const launcher = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url))],
}
const image: ImageAttachment = {
  id: 'image',
  name: 'cover.png',
  bytes: 8,
  mediaType: 'image/png',
  width: 1,
  height: 1,
  dataBase64: 'iVBORw0KGgo=',
}
const local = (file: FileAttachment) => ({ type: 'localAudio', path: file.path })
let root: string
let activeHost: EngineHost | undefined

beforeEach(() => {
  root = makeTmp('codex-audio')
  for (const variable of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(variable, root)
  const dir = join(root, 'pixelsky-codex-catalog')
  mkdirSync(dir)
  writeFileSync(join(dir, `instructions-${catalogSourceKey(launcher, null)}.txt`), fakePrompt)
})
afterEach(async () => {
  await activeHost?.shutdown()
  activeHost = undefined
  vi.unstubAllEnvs()
  removeTmp(root)
})

function clip(name = 'test.wav'): FileAttachment {
  return {
    id: name.replace('.', '-'),
    name,
    bytes: 1024,
    path: join(root, name),
    pathOnly: true,
    encoding: 'utf-8',
    text: '',
    lines: 0,
    audio: { durationMs: 500, peaks: [0.5, 1] },
  }
}

function lines<Value>(file: string): Value[] {
  const path = join(root, file)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Value)
}

const launches = () => lines<string[]>('argv.jsonl')
const calls = (method: string) =>
  lines<{ method: string; params: Record<string, unknown> }>('rpc.jsonl')
    .filter(call => call.method === method)
    .map(call => call.params)

function catalog(args: string[]): CatalogModel[] {
  const paths = args.filter(arg => arg.startsWith('model_catalog_json='))
  expect(paths).toHaveLength(1)
  const path = JSON.parse(paths[0].slice('model_catalog_json='.length)) as string
  return (JSON.parse(readFileSync(path, 'utf8')) as { models: CatalogModel[] }).models
}

function setup(
  source: Partial<Pick<SessionRecord, 'model' | 'platform' | 'provider'>> = {},
  options: Partial<CodexLaunchOptions> = {},
  env: NodeJS.ProcessEnv = {},
) {
  const events: EngineEvent[] = []
  const adapter = new CodexAdapter({
    launcher,
    env: {
      ...process.env,
      CODEX_HOME: root,
      FAKE_CODEX_PROVIDER: 'openai',
      FAKE_CODEX_LOG: join(root, 'rpc.jsonl'),
      FAKE_CODEX_ARGV: join(root, 'argv.jsonl'),
      FAKE_CODEX_STATE_DIR: root,
      ...env,
    },
    sessionEnv: () => ({ PIXELSKY_CODEX_BASE_URL: 'http://127.0.0.1:1/v1', PIXELSKY_CODEX_TOKEN: 'loopback-only' }),
    launchOptions: () => ({ askQuestions: false, steeringValidated: true, ...options }),
  })
  const host = new EngineHost({
    adapters: { codex: adapter },
    dataDir: join(root, 'engine'),
    idleMs: 60_000,
    emit: event => {
      if (event.kind === 'session') events.push(event.event)
    },
  })
  activeHost = host
  const record = host.createSession({
    engine: 'codex',
    projectId: host.addProject(root).id,
    model: astra,
    permissionMode: 'auto',
    ...source,
  })
  const done = async (count: number, outcome = 'completed') => {
    const turns = () => events.filter(event => event.type === 'turn_completed')
    await vi.waitFor(() => expect(turns()).toHaveLength(count), 4000)
    expect(turns().at(-1)).toMatchObject({ outcome })
  }
  return { adapter, host, record, id: record.id, events, done }
}

it.each([
  { name: '自有', source: {}, gateway: false },
  { name: '平台', source: { platform: { account: 'test', groupId: '7' } }, gateway: true },
  { name: '自定义', source: { provider: { id: 'custom' } }, gateway: true },
])('$name：关提问时也为未知 Astra 生成目录，纯音频原生发送，自动审核仍按来源', async ({ source, gateway }) => {
  const { host, id, done } = setup(source)
  const file = clip()
  await host.send(id, { text: '', files: [file], clientMessageId: 'only-audio' })
  await done(1)
  const args = launches().at(-1)!
  expect(args).not.toContain('features.default_mode_request_user_input=true')
  const models = catalog(args)
  const entry = models.find(candidate => candidate.slug === astra)!
  expect(entry).toMatchObject({
    input_modalities: ['text', 'image', 'audio'],
    base_instructions: fakePrompt,
  })
  expect(entry.auto_review_model_override).toBe(gateway ? astra : undefined)
  expect(models.find(candidate => candidate.slug === 'gpt-5')).not.toHaveProperty('input_modalities')
  expect(calls('turn/start')).toMatchObject([{ input: [local(file)], model: astra, approvalsReviewer: 'auto_review' }])
})

it('图文、普通路径和音频分开，流式回复中原生插入纯音频，不把附件送到 Agnes 评估器', async () => {
  const { host, adapter, id, events } = setup(
    { model: `vendor/${astra}` },
    { askQuestions: true, subagentAdvisor: { evaluator: 'fake-plain', models: [null, 'fake-plain', null] } },
  )
  const evaluator = vi.spyOn(adapter, 'oneShot').mockResolvedValue({ text: 'easy', model: 'fake-plain', usage: null })
  const file = clip()
  const note = { ...clip('note.bin'), audio: undefined }
  await host.send(id, { text: '慢一点听', files: [note, file], attachments: [image], clientMessageId: 'mixed' })
  await vi.waitFor(() => expect(events.some(event => event.type === 'item_delta')).toBe(true), 5000)
  const next = clip('next.mp3')
  const receipt = await host.send(id, { text: '', files: [next], clientMessageId: 'steer' })
  await host.steerQueued(id, receipt.queueId, host.open(id).turnId!)
  const input = calls('turn/start')[0].input as { text?: string }[]
  expect(input).toEqual([
    { type: 'text', text: expect.stringContaining('note.bin'), text_elements: [] },
    { type: 'image', url: `data:image/png;base64,${image.dataBase64}` },
    local(file),
  ])
  expect(input[0].text).not.toContain('test.wav')
  expect(calls('turn/steer')).toMatchObject([{ input: [local(next)], clientUserMessageId: receipt.queueId }])
  expect(evaluator).not.toHaveBeenCalled()
  await host.interrupt(id)
})

it('自有登录切入和切出均重启并接回同一线程；同一型号复用进程，非目标仍发路径', async () => {
  const { host, id, done } = setup({ model: 'fake-codex' })
  const file = clip()
  const send = async (count: number) => {
    await host.send(id, { text: '听', files: [file], clientMessageId: `switch-${count}` })
    await done(count)
  }
  await send(1)
  const before = launches().length
  const thread = host.open(id).record.engineSessionId
  await host.update(id, { model: astra })
  await send(2)
  await send(3)
  expect(launches()).toHaveLength(before + 1)
  expect(catalog(launches().at(-1)!).find(entry => entry.slug === astra)).not.toHaveProperty(
    'auto_review_model_override',
  )
  await host.update(id, { model: 'fake-codex' })
  await send(4)
  expect(launches()).toHaveLength(before + 2)
  expect(launches().at(-1)!.join(' ')).not.toContain('model_catalog_json')
  expect(launches().flat().join(' ')).not.toContain('auto_review_model_override')
  expect(calls('thread/resume').map(params => params.threadId)).toEqual([thread, thread])
  const path = [{ type: 'text', text: expect.stringContaining('test.wav'), text_elements: [] }]
  const native = [{ type: 'text', text: '听', text_elements: [] }, local(file)]
  expect(calls('turn/start').map(params => params.input)).toEqual([path, native, native, path])
  expect(calls('turn/start').every(params => params.approvalsReviewer === 'auto_review')).toBe(true)
})

it('纯文字加音频也跳过独立评估；原生改道后不能再向其他模型插入音频', async () => {
  const { host, id, adapter, events } = setup(
    {},
    {
      subagentAdvisor: { evaluator: 'fake-plain', models: [null, 'fake-plain', null] },
    },
  )
  const evaluator = vi.spyOn(adapter, 'oneShot').mockResolvedValue({ model: 'fake-plain', text: 'easy', usage: null })
  await host.send(id, { text: '慢，换模型', files: [clip()], clientMessageId: 'reroute' })
  await vi.waitFor(() => expect(events.some(event => event.type === 'request_retry')).toBe(true), 5000)
  expect(evaluator).not.toHaveBeenCalled()
  const receipt = await host.send(id, { text: '', files: [clip('new.mp3')], clientMessageId: 'after' })
  await expect(host.steerQueued(id, receipt.queueId, host.open(id).turnId!)).rejects.toThrow('audio was not sent')
  expect(calls('turn/steer')).toEqual([])
  await host.interrupt(id)
})

it('用户目录缺少目标时只追加该项；提问开关失败重启后仍然发原生音频', async () => {
  const path = join(root, 'user-catalog.json')
  const other = { slug: 'kept', input_modalities: ['text'] }
  const original = JSON.stringify({ models: [other] })
  writeFileSync(path, original)
  const { host, id, done } = setup(
    {},
    { askQuestions: true, args: ['--config', `model_catalog_json=${JSON.stringify(path)}`] },
    { FAKE_CODEX_REJECT_ASK: '1' },
  )
  await host.send(id, { text: '', files: [clip()], clientMessageId: 'retry-ask' })
  await done(1)
  const [first, retry] = launches().slice(-2)
  expect(first).toContain('features.default_mode_request_user_input=true')
  expect(retry).not.toContain('features.default_mode_request_user_input=true')
  expect(catalog(first)).toEqual(catalog(retry))
  expect(catalog(retry)).toEqual([
    other,
    expect.objectContaining({ slug: astra, input_modalities: ['text', 'image', 'audio'] }),
  ])
  expect(readFileSync(path, 'utf8')).toBe(original)
  expect(calls('turn/start')).toMatchObject([{ input: [local(clip())] }])
})

it('目录无法读取时明确失败，不提交空轮次或确认送达；修复后可重试', async () => {
  const path = join(root, 'missing.json')
  const { host, id, done, events } = setup({}, { args: ['-c', `model_catalog_json=${JSON.stringify(path)}`] })
  const receipt = await host.send(id, { text: '', files: [clip()], clientMessageId: 'failure' })
  await done(1, 'failed')
  expect(calls('turn/start')).toEqual([])
  expect(events.find(event => event.type === 'turn_completed')).toMatchObject({
    error: expect.stringContaining('audio'),
  })
  expect(events.some(event => event.type === 'input_ack')).toBe(false)
  writeFileSync(path, JSON.stringify({ models: [{ slug: astra, input_modalities: ['text'] }] }))
  await host.runQueuedNow(id, receipt.queueId)
  await done(2)
  expect(calls('turn/start')).toMatchObject([{ input: [local(clip())] }])
})

it('交接注入失败、turn/start 被拒后重发仍保留本轮音频，不把音频送入历史注入', async () => {
  const reject = join(root, 'reject-once')
  writeFileSync(reject, '')
  const { adapter, record, events, done } = setup(
    {},
    {},
    { FAKE_CODEX_INJECT_FAIL: '1', FAKE_CODEX_TURN_FAIL_FILE: reject },
  )
  await adapter.info()
  const session = adapter.createSession({
    record: () => record,
    emit: event => events.push(event),
    setEngineSessionId() {},
    setPermissionMode() {},
    setUltracode() {},
    setFast() {},
  })
  const seed = { overview: null, turns: [{ id: 'old', user: 'earlier', assistant: null }], fallback: 'handoff' }
  const files = [clip(), clip('second.mp3')]
  try {
    session.send('listen', 'first', 'initial', [], seed, [], files)
    await done(1, 'failed')
    expect(events.some(event => event.type === 'input_ack')).toBe(false)
    session.send('listen', 'retry', 'again', [], seed, [], files)
    await done(2)
    const input = [{ type: 'text', text: 'handoff\n\nlisten', text_elements: [] }, ...files.map(local)]
    expect(calls('turn/start').map(params => params.input)).toEqual([input, input])
    expect(JSON.stringify(calls('thread/inject_items'))).not.toContain('localAudio')
    expect(events.filter(event => event.type === 'input_ack')).toMatchObject([{ id: 'again', state: 'consumed' }])
  } finally {
    await session.close()
  }
})

it('目标模式刚接着开了一轮时用 turn/steer 接管并保留音频', async () => {
  const { host, id } = setup(
    {},
    {},
    { FAKE_CODEX_GOAL_TURNS: '100', FAKE_CODEX_GOAL_TURN_MS: '180', FAKE_CODEX_GOAL_GAP: '0' },
  )
  await host.send(id, '/goal 一直做')
  await vi.waitFor(() => expect(host.open(id).state).toBe('running'), 5000)
  await host.send(id, { text: '', clientMessageId: 'adopt', files: [clip()] })
  await vi.waitFor(() => expect(calls('turn/steer')).toHaveLength(1), 5000)
  expect(calls('turn/steer')[0]).toMatchObject({
    expectedTurnId: expect.stringMatching(/^goal-turn-/),
    input: [local(clip())],
  })
  await host.interrupt(id)
})
