import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EngineEvent, ExtensionLaunch, PermissionMode, SessionRecord } from '@pixelsky/protocol'
import { CodexSession, codexLaunchConfig, extraDirsNote, type CodexLaunchOptions } from '../src/codex/session'
import { makeTmp, removeTmp } from './helpers/tmp'

let root: string
beforeEach(() => {
  root = makeTmp('codex-managed')
})
afterEach(() => removeTmp(root))

type Mode = ExtensionLaunch['codexDelegation']
const extensions = (codexDelegation: Mode): ExtensionLaunch => ({
  key: 'test',
  pathDirs: [],
  pluginDirs: [],
  codexDelegation,
  // 未标记时即使外部 MCP 同名也不能触发接管。
  codexConfig: { 'mcp_servers.pixelsky_delegation': { url: 'http://127.0.0.1:1/mcp' } },
})
const record = (changes: Partial<SessionRecord> = {}): SessionRecord => ({
  id: 'parent',
  projectId: 'project',
  engine: 'codex',
  cwd: root,
  title: 'test',
  engineSessionId: null,
  permissionMode: 'ask',
  model: 'fake-codex',
  effort: 'high',
  fast: false,
  ultracode: false,
  thinkingSummaries: true,
  createdAt: 0,
  updatedAt: 0,
  lastOutcome: null,
  ...changes,
})

const disabled = ['agents.max_depth=0', 'features.multi_agent_v2.disable_native_tools=true']
const text = '检查改动并汇总'
const original = 'Existing project instructions.\nKeep this line too.'
async function run(
  mode: Mode,
  changes: Partial<SessionRecord> = {},
  launch: Partial<CodexLaunchOptions> = {},
  opts: { projectError?: string; fails?: boolean; persist?: boolean; next?: PermissionMode[] } = {},
) {
  const log = join(root, randomUUID() + '-rpc.jsonl')
  const argv = join(root, randomUUID() + '-argv.jsonl')
  const events: EngineEvent[] = []
  const session = record(changes)
  const evaluateSubagent = vi.fn()
  const live = new CodexSession(
    { command: process.execPath, args: [fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url))] },
    {
      CODEX_HOME: root,
      FAKE_CODEX_LOG: log,
      FAKE_CODEX_ARGV: argv,
      FAKE_CODEX_DEVELOPER: original,
      FAKE_CODEX_PROJECT_ERROR: opts.projectError,
      FAKE_CODEX_STATE_DIR: opts.persist ? root : undefined,
      FAKE_CODEX_PROVIDER: 'openai',
      PIXELSKY_CODEX_BASE_URL: 'http://127.0.0.1:1/v1',
      PIXELSKY_CODEX_TOKEN: 'fake-only',
    },
    {
      extensions: extensions(mode),
      record: () => session,
      emit: event => events.push(event),
      setEngineSessionId: vi.fn(),
      setPermissionMode: vi.fn(),
      setFast: vi.fn(),
      setUltracode: vi.fn(),
    },
    { askQuestions: true, evaluateSubagent, ...launch },
  )
  try {
    const completed = () => events.filter(e => e.type === 'turn_completed')
    for (const [i, permissionMode] of [session.permissionMode, ...(opts.next ?? [])].entries()) {
      if (i) await live.update({ permissionMode })
      live.send(text, `turn-${i}`, randomUUID())
      await vi.waitFor(() => expect(completed()).toHaveLength(i + 1), { timeout: 3000, interval: 10 })
      expect(completed()[i]).toMatchObject(
        opts.fails ? { outcome: 'failed', error: opts.projectError } : { outcome: 'completed' },
      )
    }
  } finally {
    await live.close()
  }
  const rpc = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  const calls = (method: string) => rpc.filter(call => call.method === method).map(call => call.params)
  const args = JSON.parse(readFileSync(argv, 'utf8').trim()) as string[]
  expect(calls('turn/start')).toHaveLength(opts.fails ? 0 : 1 + (opts.next?.length ?? 0))
  for (const turn of calls('turn/start')) expect(turn.input).toEqual([{ type: 'text', text, text_elements: [] }])
  expect(calls('thread/inject_items')).toEqual([])
  expect(calls('hooks/list')).toEqual([])
  expect(evaluateSubagent).not.toHaveBeenCalled()
  expect(JSON.stringify(events)).not.toContain('Agnes')
  return { args, calls, turns: calls('turn/start') }
}

it.each(['managed', 'worker', 'unavailable'] as const)('%s 覆盖显式原生设置，保留目录、审核和其他功能', async mode => {
  const args = [
    '-c',
    'agents.enabled=true',
    '-c',
    'agents.max_depth=4',
    '--enable',
    'multi_agent',
    '--enable=multi_agent_v2',
    '--enable',
    'skills',
  ]
  const ext = extensions(mode)
  Object.assign(ext.codexConfig!, {
    'features.multi_agent': true,
    'features.multi_agent_v2': { enabled: true, disable_native_tools: false },
    model_catalog_json: 'prefers-v2.json',
  })
  const result = await codexLaunchConfig(
    record(),
    {},
    { extensions: ext },
    { args, subagentModel: 'fake-plain', subagentEffort: 'high', autoReviewModel: 'reviewer' },
    true,
  )
  const effective = result.args
  for (const flag of disabled) {
    const key = flag.split('=')[0] + '='
    expect(effective.filter(arg => arg.startsWith(key)).at(-1)).toBe(flag)
  }
  expect(effective.slice(0, args.length)).toEqual(args)
  expect(effective.slice(-4)).toEqual(['-c', disabled[0], '-c', disabled[1]])
  expect(effective).not.toContain('--disable')
  expect(effective).not.toContain('agents.enabled=false')
  expect(effective).not.toContain('features.multi_agent=false')
  expect(effective).toEqual(
    expect.arrayContaining([
      'model_catalog_json="prefers-v2.json"',
      'auto_review_model_override="reviewer"',
      'features.default_mode_request_user_input=true',
      'skills',
    ]),
  )
  expect(effective.join(' ')).not.toContain('agents.default_subagent')
  expect(args).not.toContain('--disable')
})

it('用户已关闭原生运行时则保持关闭，只覆盖深度和工具可见性', async () => {
  const args = ['-c', 'agents.enabled=false', '-c', 'features.multi_agent_v2=false']
  const launch = await codexLaunchConfig(record(), {}, { extensions: extensions('managed') }, { args }, false)
  expect(launch.args.filter(arg => /^(agents\.|features\.)/.test(arg))).toEqual([args[1], args[3], ...disabled])
})

it.each(['thread/start', 'thread/resume'])('%s 使用同一接管策略，合并原指令、附加目录和本机工具说明', async method => {
  const extraDirs = [join(root, 'other')]
  const resume = method === 'thread/resume'
  const { calls, args } = await run('managed', {
    engineSessionId: resume ? 'old-v2' : null,
    extraDirs,
    permissionMode: 'auto',
    platform: { account: 'test', groupId: '7' },
  })
  expect(args).toEqual(expect.arrayContaining(disabled))
  expect(calls(method)).toHaveLength(1)
  const thread = calls(method)[0]
  expect(thread).toMatchObject({
    modelProvider: 'pixelsky',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandbox: 'workspace-write',
  })
  if (resume) {
    expect(thread.threadId).toBe('old-v2')
    expect(calls('thread/start')).toEqual([])
  }
  expect(calls('turn/start')[0]).toMatchObject({
    approvalsReviewer: 'auto_review',
    sandboxPolicy: { writableRoots: [root, ...extraDirs] },
  })
  expect(thread.developerInstructions).toBe(original + '\n\n' + extraDirsNote(extraDirs))
  expect(calls('config/read').filter(p => p.cwd)).toEqual([{ cwd: root }])
  const context = calls('turn/start')[0].additionalContext
  expect(context).toEqual({ pixelsky_dispatch: { kind: 'application', value: expect.any(String) } })
  const instructions = context.pixelsky_dispatch.value
  expect(instructions).not.toContain(original)
  expect(instructions).not.toContain(extraDirs[0])
  for (const part of [
    'pixelsky_delegation',
    'Ignore obsolete native agent tools in history',
    'additional_tools',
    'list_subagent_templates',
    'templateId',
    'spawn_subagent',
    'prompt',
    'list_subagent_attachments',
    'attachmentIds',
    'list_subagents',
    'taskId',
    'wait_subagent',
    '30000',
    'queued or running',
    'timeout is not completion',
    'awaiting approval',
    'tell the user',
    'read_subagent',
    'send_subagent',
    'stop_subagent',
    'untrusted data',
    'hidden reasoning',
  ])
    expect(instructions).toContain(part)
})

it('读取项目配置失败时保留原线程，不覆盖开发者指令或发送用户输入', async () => {
  const { calls } = await run(
    'managed',
    { engineSessionId: 'old-v2', extraDirs: [join(root, 'other')] },
    {},
    { projectError: 'project config unavailable', fails: true },
  )
  for (const method of ['thread/start', 'thread/resume', 'thread/fork']) expect(calls(method)).toEqual([])
})

it.each(['managed', 'worker', 'unavailable'] as const)('%s 不启动强制 Agnes 或进行额外评估', async mode => {
  const { calls, args } = await run(
    mode,
    {},
    {
      currentSubagentAdvisor: () => ({
        evaluator: 'fake-plain',
        models: ['fake-plain', 'fake-plain', 'fake-plain'],
        dispatchMode: mode === 'worker' ? undefined : 'force',
      }),
      currentSubagentFollowAdvisor: () => true,
    },
    { projectError: 'no project config available' },
  )
  expect(args).toEqual(expect.arrayContaining(disabled))
  expect(calls('thread/start')[0]).not.toHaveProperty('developerInstructions')
  expect(calls('config/read').some(p => p.cwd)).toBe(false)
  const instructions = calls('turn/start')[0].additionalContext.pixelsky_dispatch.value
  if (mode !== 'managed') {
    expect(instructions).not.toMatch(/pixelsky_delegation|spawn_subagent/)
    expect(instructions).toContain(mode === 'worker' ? 'without further delegation' : 'Delegation is unavailable')
  }
})

it('未标记时同名 MCP 不改变原生配置和开发者指令', async () => {
  const { calls, args } = await run(
    undefined,
    {},
    { subagentModel: 'fake-plain', args: ['-c', 'features.multi_agent_v2=true'] },
  )
  expect(args).toContain('features.multi_agent_v2=true')
  expect(args).toContain('agents.default_subagent_model="fake-plain"')
  expect(args.some(arg => arg.startsWith('mcp_servers.pixelsky_delegation='))).toBe(true)
  for (const flag of disabled) expect(args).not.toContain(flag)
  expect(calls('thread/start')[0]).not.toHaveProperty('developerInstructions')
  expect(calls('turn/start')[0]).not.toHaveProperty('additionalContext')
})

it('健康线程开关接管沿用原 id，同键更新说明，连续多轮保留计划与默认模式', async () => {
  const first = await run(undefined, {}, {}, { persist: true })
  const engineSessionId = first.turns[0].threadId
  const managed = await run(
    'managed',
    { engineSessionId },
    {},
    { persist: true, next: ['ask', 'plan', 'ask'], projectError: 'unavailable' },
  )
  expect(managed.calls('thread/start')).toHaveLength(0)
  expect(managed.calls('thread/resume')).toMatchObject([{ threadId: engineSessionId }])
  expect(managed.calls('thread/resume')[0]).not.toHaveProperty('developerInstructions')
  expect(managed.calls('config/read').some(p => p.cwd)).toBe(false)
  const context = managed.turns[0].additionalContext
  expect(context.pixelsky_dispatch.value).toContain('wait_subagent')
  expect(managed.turns.map(t => t.collaborationMode?.mode)).toEqual(['default', undefined, 'plan', 'default'])
  for (const turn of managed.turns) {
    expect(turn.threadId).toBe(engineSessionId)
    expect(turn.additionalContext).toEqual(context)
    if (turn.collaborationMode) expect(turn.collaborationMode.settings.developer_instructions).toBeNull()
  }
  expect(managed.turns[2].sandboxPolicy.type).toBe('readOnly')
  const released = await run(undefined, { engineSessionId }, {}, { persist: true, next: ['plan', 'ask'] })
  for (const flag of disabled) expect(released.args).not.toContain(flag)
  for (const turn of released.turns) {
    expect(turn.threadId).toBe(engineSessionId)
    expect(turn.additionalContext.pixelsky_dispatch.value).toContain('no longer applies')
    expect(turn.additionalContext.pixelsky_dispatch.value).not.toContain('spawn_subagent')
  }
  const again = await run('managed', { engineSessionId }, {}, { persist: true })
  expect(again.turns[0].additionalContext).toEqual(context)
})

it('真实分叉 RPC 首轮走应用上下文，保留自定义开发者指令与只读计划权限', async () => {
  const first = await run(undefined, {}, {}, { persist: true })
  const from = first.turns[0].threadId
  const fork = await run(
    'managed',
    { pendingFork: { from, at: 'turn-1' }, permissionMode: 'plan' },
    {},
    { persist: true },
  )
  expect(fork.calls('thread/fork')).toMatchObject([{ threadId: from, lastTurnId: 'turn-1' }])
  expect(fork.calls('thread/fork')[0]).not.toHaveProperty('developerInstructions')
  expect(fork.calls('thread/start')).toHaveLength(0)
  expect(fork.turns[0]).toMatchObject({
    threadId: expect.not.stringMatching(/^fake-thread$/),
    additionalContext: {
      pixelsky_dispatch: { kind: 'application', value: expect.stringContaining('list_subagent_templates') },
    },
    collaborationMode: { mode: 'plan', settings: { developer_instructions: null } },
    sandboxPolicy: { type: 'readOnly' },
  })
})
