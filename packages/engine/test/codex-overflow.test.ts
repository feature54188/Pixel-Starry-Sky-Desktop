import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EngineEvent, FileAttachment, PermissionMode } from '@pixelsky/protocol'
import { CodexAdapter, EngineHost } from '../src'
import { overflowNotice, overflowTimeout } from '../src/codex/overflow-recovery'
import { catalogSourceKey } from '../src/codex/model-catalog'
import type { CodexLaunchOptions } from '../src/codex/session'
import { makeTmp, removeTmp } from './helpers/tmp'

const launcher = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url))],
}
const astra = 'gpt-6.3-astra'
let root: string
let host: EngineHost
const timeouts = { ...overflowTimeout }
beforeEach(() => {
  root = makeTmp('codex-overflow')
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, root)
})
afterEach(async () => {
  await host?.shutdown()
  Object.assign(overflowTimeout, timeouts)
  vi.unstubAllEnvs()
  removeTmp(root)
})

function setup(
  scenario: string,
  opts: {
    audio?: boolean
    permission?: PermissionMode
    delay?: number
    text?: string
    meter?: string
    reviewPlan?: CodexLaunchOptions['reviewPlan']
  } = {},
) {
  const events: EngineEvent[] = []
  const log = join(root, 'rpc.jsonl')
  if (opts.audio) {
    const dir = join(root, 'pixelsky-codex-catalog')
    mkdirSync(dir)
    writeFileSync(join(dir, `instructions-${catalogSourceKey(launcher, null)}.txt`), 'Fake instructions')
  }
  const adapter = new CodexAdapter({
    launcher,
    env: {
      ...process.env,
      CODEX_HOME: root,
      FAKE_CODEX_STATE_DIR: root,
      FAKE_CODEX_LOG: log,
      FAKE_CODEX_OVERFLOW: scenario,
      FAKE_CODEX_METER: opts.meter,
      FAKE_CODEX_COMPACT_DELAY: String(opts.delay ?? 0),
    },
    sessionEnv: () => ({ PIXELSKY_CODEX_BASE_URL: 'http://127.0.0.1:1/v1', PIXELSKY_CODEX_TOKEN: 'fake-only' }),
    launchOptions: () => ({ askQuestions: scenario !== 'batch', steeringValidated: true, reviewPlan: opts.reviewPlan }),
  })
  host = new EngineHost({
    adapters: { codex: adapter },
    dataDir: join(root, 'engine'),
    idleMs: 60_000,
    continueText: opts.text === undefined ? undefined : () => opts.text!,
    emit: e => {
      if (e.kind === 'session') events.push(e.event)
    },
  })
  const { id } = host.createSession({
    projectId: host.addProject(root).id,
    engine: 'codex',
    model: opts.audio ? astra : 'fake-codex',
    ...(opts.audio ? { platform: { account: 'test', groupId: '7' } } : { effort: 'high' }),
    permissionMode: opts.permission ?? 'ask',
  })
  const rpc = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line))
      : []
  const calls = (method: string) =>
    rpc()
      .filter(m => m.method === method)
      .map(m => m.params)
  const snap = () => host.open(id)
  const done = async (outcome = 'completed', count = 1) => {
    const ends = () => events.filter(e => e.type === 'turn_completed')
    await vi.waitFor(() => expect(ends()).toHaveLength(count), { timeout: 4000, interval: 10 })
    expect(ends().at(-1)).toMatchObject({ outcome })
    expect(snap().context?.compacting).not.toBe(true)
  }
  return { id, calls, snap, events, done, rpc }
}

it.each(['/tmp/foo.wav 请分析', ''])('工具已完成后恢复，原图、音频和用户输入仅一次，任务 %j', async text => {
  const { id, calls, snap, events, done } = setup('tool', { audio: true, permission: 'auto', text: 'Continue' })
  const file: FileAttachment = {
    id: 'audio',
    name: 'audio.wav',
    bytes: 1024,
    path: join(root, 'audio.wav'),
    pathOnly: true,
    encoding: 'utf-8',
    text: '',
    lines: 0,
    audio: { durationMs: 500, peaks: [1] },
  }
  const image = {
    id: 'image',
    name: 'cover.png',
    bytes: 8,
    mediaType: 'image/png' as const,
    width: 1,
    height: 1,
    dataBase64: 'iVBORw0KGgo=',
  }
  await host.send(id, { text, files: [file], attachments: text ? [image] : [], clientMessageId: 'mixed' })
  await done()
  const starts = calls('turn/start')
  expect(starts).toHaveLength(2)
  const [a, c] = starts
  expect(a.input).toContainEqual({ type: 'localAudio', path: file.path })
  if (text) expect(a.input).toContainEqual({ type: 'image', url: 'data:image/png;base64,' + image.dataBase64 })
  expect(c).toEqual({
    ...a,
    clientUserMessageId: expect.stringMatching(/^pixelsky-overflow-continue-/),
    input: [{ type: 'text', text: 'Continue', text_elements: [] }],
  })
  expect(c.approvalsReviewer).toBe('auto_review')
  expect(calls('thread/compact/start')).toEqual([{ threadId: a.threadId }])
  for (const method of ['thread/inject_items', 'thread/turns/list', 'thread/read', 'turn/steer'])
    expect(calls(method)).toHaveLength(0)
  const opened = events.filter(e => e.type === 'turn_started')
  expect(opened).toHaveLength(1)
  expect(events.filter(e => e.type === 'input_ack')).toEqual([
    { type: 'input_ack', id: a.clientUserMessageId, state: 'consumed', mode: 'normal' },
  ])
  expect(events.find(e => e.type === 'turn_completed')?.turnId).toBe(opened[0].turnId)
  const items = snap().items
  expect(items.filter(i => i.kind === 'user')).toHaveLength(1)
  expect(items.filter(i => i.kind === 'tool')).toMatchObject([{ status: 'completed' }])
  expect(items.filter(i => i.kind === 'notice' && i.text === overflowNotice)).toHaveLength(1)
  expect(items.some(i => i.kind === 'notice' && i.level === 'error')).toBe(false)
  expect(items.filter(i => i.kind === 'compaction')).toMatchObject([{ status: 'completed' }])
  expect(items.filter(i => i.kind === 'turn_stats')).toHaveLength(1)
  expect(events.find(e => e.type === 'turn_completed')?.usage?.models[astra]).toMatchObject({
    input: 150,
    cacheRead: 150,
    output: 30,
  })
})

it.each(['empty-id', 'late'])('兼容原生空 clientId 和同一批迟到事件，排队消息在恢复后派发 %s', async scenario => {
  const { id, calls, snap, events, done, rpc } = setup(scenario)
  await host.send(id, '第一条')
  await host.send(id, '第二条')
  await done('completed', 2)
  expect(calls('turn/start').map(p => p.input[0].text)).toEqual(['第一条', '继续', '第二条'])
  expect(calls('thread/compact/start')).toHaveLength(1)
  expect(events.filter(e => e.type === 'input_ack')).toHaveLength(2)
  expect(events.some(e => e.type === 'approval_request')).toBe(false)
  if (scenario === 'late') expect(rpc().filter(m => String(m.id).startsWith('stale-') && m.error)).toHaveLength(2)
  expect(snap().queue).toHaveLength(0)
  expect(snap().items.some(i => i.kind === 'notice' && i.level === 'error')).toBe(false)
})

it.each(['disabled', 'missing', 'text', 'manual'])(
  '禁用重试、缺少主线程输入、纯文字错误或人工压缩均不自续 %s',
  async scenario => {
    const { id, calls, snap, done } = setup(scenario)
    if (scenario === 'disabled') host.setRetrySettings(0)
    await host.send(id, scenario === 'manual' ? '/compact' : '测试')
    await done('failed')
    expect(calls('thread/compact/start')).toHaveLength(scenario === 'manual' ? 1 : 0)
    expect(calls('turn/start')).toHaveLength(scenario === 'manual' ? 0 : 1)
    expect(snap().items.filter(i => i.kind === 'notice' && i.level === 'error')).toHaveLength(1)
    expect(snap().items.some(i => i.kind === 'notice' && i.text === overflowNotice)).toBe(false)
  },
)

it.each([
  ['compact-rpc', 1, 'compact rejected'],
  ['compact-fail', 1, 'Codex ran out of room'],
  ['passive', 1, 'compact failed'],
  ['no-item', 1, 'not confirmed'],
  ['timeout', 1, 'timed out'],
  ['error-only', 1, 'compact error only'],
  ['continue-timeout', 2, 'Codex did not respond: turn/start'],
  ['exit', 1, 'process exited'],
  ['continue-rpc', 2, '502 Bad Gateway'],
  ['again', 2, 'Codex ran out of room'],
  ['limited', 2, '429 rate limit exceeded'],
] as const)('恢复失败只结束一次，保留实因并阻止宿主二次派发 %s', async (scenario, count, error) => {
  if (scenario === 'timeout') overflowTimeout.compactMs = 100
  if (scenario === 'error-only') overflowTimeout.errorMs = 100
  if (scenario === 'continue-timeout') overflowTimeout.startMs = 100
  const { id, calls, snap, done } = setup(scenario)
  await host.send(id, '任务')
  await done('failed')
  expect(calls('thread/compact/start')).toHaveLength(1)
  expect(calls('turn/start')).toHaveLength(count)
  expect(snap().queuePaused).toBe(true)
  expect(snap().queue).toEqual([])
  expect(snap().record.lastError).toContain(error)
  expect(snap().items.filter(i => i.kind === 'notice' && i.level === 'error')).toMatchObject([
    { text: expect.stringContaining(error) },
  ])
  expect(snap().flags.steerAvailable).toBe(true)
})

it.each([
  ['tool', 'reset', false, 3],
  ['tool', 'cache', true, 3],
  ['tool', 'normal', true, 3],
  ['first', 'first', true, 2],
  ['compact-fail', 'reset', true, 1],
  ['again', 'cache', true, 2],
  ['disabled', 'reset', true, 1],
] as const)('计费分段 %s / %s，历史 %s，本轮 %i 段，下一轮不串入', async (scenario, meter, history, segments) => {
  const { id, events, done } = setup(scenario, { meter })
  if (scenario === 'disabled') host.setRetrySettings(0)
  if (history) {
    await host.send(id, 'warmup')
    await done()
  }
  await host.send(id, '计量')
  const count = history ? 2 : 1
  await done(segments === 3 || scenario === 'first' ? 'completed' : 'failed', count)
  const usage = () => events.filter(e => e.type === 'turn_completed').at(-1)?.usage?.models['fake-codex']
  const expected = (n: number) => ({
    input: (meter === 'cache' ? 90 : 120) * n,
    output: 9 * n,
    cacheRead: meter === 'cache' ? 20 * n : 0,
    cacheWrite: meter === 'cache' ? 10 * n : 0,
  })
  expect(usage()).toMatchObject(expected(segments))
  await host.send(id, '独立的下一轮')
  await done('completed', count + 1)
  expect(usage()).toMatchObject(expected(1))
})

it('用户主动重试的普通输入仍可单次恢复', async () => {
  const { id, calls, done } = setup('retry')
  const receipt = await host.send(id, '任务')
  await done('failed')
  await host.runQueuedNow(id, receipt.queueId)
  await done('completed', 2)
  expect(calls('turn/start').map(p => p.input[0].text)).toEqual(['任务', '任务', '继续'])
  expect(calls('thread/compact/start')).toHaveLength(1)
})

it('压缩时关闭会话，不发继续，只结束一次', async () => {
  const { id, calls, snap, events } = setup('stop-compact')
  await host.send(id, '任务')
  await vi.waitFor(() => expect(snap().items.some(i => i.kind === 'compaction')).toBe(true))
  await host.shutdown()
  expect(calls('turn/start')).toHaveLength(1)
  expect(events.filter(e => e.type === 'turn_completed')).toMatchObject([{ outcome: 'interrupted' }])
})

it('压缩期间更换原生审核目标，旧 reviewer 不复用，续轮审批交还用户', async () => {
  let model = 'first'
  const { id, calls, done, snap } = setup('permission', {
    permission: 'auto',
    delay: 200,
    text: '审批',
    reviewPlan: () => ({ kind: 'native', model }),
  })
  await host.send(id, '任务')
  await vi.waitFor(() => expect(snap().context?.compacting).toBe(true), { interval: 10 })
  model = 'changed'
  await vi.waitFor(() => expect(snap().pending).toHaveLength(1))
  expect(calls('turn/start')).toMatchObject([
    { approvalsReviewer: 'auto_review' },
    { approvalsReviewer: 'user', approvalPolicy: 'untrusted' },
  ])
  host.answer(id, 'approve', { type: 'allow' })
  await done()
  expect(snap().record.permissionMode).toBe('auto')
})

it('自动恢复失败后，下一条排队消息留在暂停队列，不会误发', async () => {
  const { id, calls, done, snap } = setup('again')
  await host.send(id, '任务')
  const { queueId } = await host.send(id, '之后再做')
  await done('failed')
  expect(snap().queuePaused).toBe(true)
  expect(snap().queue).toMatchObject([{ id: queueId, status: 'queued' }])
  expect(calls('turn/start').map(p => p.input[0].text)).toEqual(['任务', '继续'])
})

it.each(['stop-input', 'stop-compact', 'late-start', 'stop-continue', 'stop-continue-late'])(
  '取消 %s 后无多余续发',
  async scenario => {
    const { id, calls, snap, done } = setup(scenario, { delay: scenario === 'late-start' ? 200 : 0, text: '慢' })
    await host.send(id, '第一条')
    const input = scenario === 'stop-input',
      continuing = scenario.startsWith('stop-continue')
    await vi.waitFor(
      () => {
        if (scenario === 'late-start') expect(calls('thread/compact/start')).toHaveLength(1)
        else if (input) expect(calls('turn/start')).toHaveLength(1)
        else if (continuing) {
          expect(calls('turn/start')).toHaveLength(2)
          expect(snap().flags.steerAvailable).toBe(true)
        } else expect(snap().items.some(i => i.kind === 'compaction')).toBe(true)
      },
      { interval: 10 },
    )
    await host.interrupt(id)
    await done('interrupted')
    if (scenario === 'stop-continue-late') {
      await host.send(id, '下一条')
      await done('completed', 2)
    }
    expect(calls('turn/interrupt')).toHaveLength(1)
    expect(calls('turn/start')).toHaveLength(scenario === 'stop-continue-late' ? 3 : continuing ? 2 : 1)
    expect(calls('thread/compact/start')).toHaveLength(input ? 0 : 1)
    expect(snap().flags.steerAvailable).toBe(true)
  },
)

it('打开线程期间降权，原轮不变，压缩后按计划模式只读续跑', async () => {
  const { id, calls, done } = setup('opening', { permission: 'full' })
  await host.send(id, '任务')
  await vi.waitFor(() => expect(calls('thread/start')).toHaveLength(1), { interval: 5 })
  expect(calls('turn/start')).toHaveLength(0)
  await host.update(id, { permissionMode: 'plan' })
  await done()
  expect(calls('turn/start')).toMatchObject([
    { sandboxPolicy: { type: 'dangerFullAccess' } },
    { sandboxPolicy: { type: 'readOnly' }, collaborationMode: { mode: 'plan' }, approvalsReviewer: 'user' },
  ])
})

it('普通成功开轮响应和终态在同一块内，逐轮先确认输入，plan 切回 edits 时带 default', async () => {
  const { id, calls, done, events } = setup('batch', { permission: 'plan' })
  await host.send(id, '做计划')
  await done()
  await host.update(id, { permissionMode: 'edits' })
  await host.send(id, '实施')
  await done('completed', 2)
  expect(calls('turn/start').map(p => p.collaborationMode?.mode)).toEqual(['plan', 'default'])
  expect(events.filter(e => e.type === 'input_ack' || e.type === 'turn_completed').map(e => e.type)).toEqual([
    'input_ack',
    'turn_completed',
    'input_ack',
    'turn_completed',
  ])
})

it.each(['again', 'continue-rpc'])(
  '续轮失败 %s 已送达，后续普通输入不再注入原图或任务，仍能人工压缩',
  async scenario => {
    const { id, calls, done, snap } = setup(scenario)
    await host.send(id, 'warmup')
    await done()
    const image = {
      id: 'img',
      name: 'a.png',
      bytes: 8,
      mediaType: 'image/png' as const,
      width: 1,
      height: 1,
      dataBase64: 'iVBORw0KGgo=',
    }
    await host.send(id, { text: '用这张图', clientMessageId: 'pictured', attachments: [image] })
    await done('failed', 2)
    expect(snap().record.engineSessions?.codex?.seen).toBe(snap().items.at(-1)?.id)
    expect(snap().queue).toEqual([])
    if (scenario === 'again') {
      await host.compactContext(id)
      await done('completed', 3)
    }
    await host.send(id, '另一个任务')
    await done('completed', scenario === 'again' ? 4 : 3)
    expect(calls('thread/inject_items')).toEqual([])
    expect(calls('turn/start').at(-1).input).toEqual([{ type: 'text', text: '另一个任务', text_elements: [] }])
    expect(snap().items.find(i => i.id === 'pictured')).not.toMatchObject({ dismissed: true })
    expect(snap().items.filter(i => i.kind === 'notice' && i.level === 'error')).toHaveLength(1)
  },
)

it.each([
  ['auto', 'ask'],
  ['full', 'plan'],
  ['ask', 'full'],
] as const)('压缩期间权限只收紧 %s → %s', async (from, to) => {
  const { id, snap, calls, done } = setup('permission', { permission: from, delay: 180 })
  await host.update(id, { fast: true })
  await host.send(id, '任务')
  await vi.waitFor(() => expect(snap().context?.compacting).toBe(true), { interval: 10 })
  expect(snap().flags.steerAvailable).toBe(false)
  await host.update(id, { permissionMode: to, fast: false })
  await done()
  const [a, c] = calls('turn/start')
  expect(c).toMatchObject({ model: 'fake-codex', effort: 'high', serviceTier: 'priority', approvalsReviewer: 'user' })
  if (to === 'plan')
    expect(c).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, collaborationMode: { mode: 'plan' } })
  else expect(c).toMatchObject({ approvalPolicy: 'untrusted', collaborationMode: a.collaborationMode })
  expect(snap().record.permissionMode).toBe(to)
})
