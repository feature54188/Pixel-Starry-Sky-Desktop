import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ClaudeAdapter, CodexAdapter, EngineHost, ENGINES, type EngineAdapter } from '@pixelsky/engine'
import type { ExtensionLaunch, ImageAttachment, SessionRecord } from '@pixelsky/protocol'
import { expect, onTestFinished, vi } from 'vitest'
import type { DelegationSettings, DelegationTemplate } from '../../shared/types/delegation'
import { createAppContext } from '../app/context'
import { systemCipher } from '../app/system-cipher'
import { Extensions } from '../extensions/ipc'
import { ExtensionService } from '../extensions/service'
import { delegationCatalog } from '../subagents/catalog'
import { initDelegation } from '../subagents/delegation-ipc'
import { initAttachmentMedia } from './attachment-media'
import { astra, attachment, tone } from './audio-fixtures.test-support'
import * as delegation from './delegation-mcp'

vi.mock('electron', () => ({ app: {}, dialog: {}, shell: {}, safeStorage: { isEncryptionAvailable: () => false } }))
vi.mock('../subagents/catalog', () => ({ delegationCatalog: vi.fn() }))
type Handler = (...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
vi.mock('../ipc/guard', () => ({
  handle: (name: string, handler: Handler) => handlers.set(name, handler),
}))

export const templates = [
  {
    id: 'compiler',
    name: '编译检查',
    description: '构建工具',
    enabled: true,
    engine: 'codex',
    model: 'gpt-test-build',
    source: { kind: 'platform', groupId: '42', account: 'test@example.invalid' },
  },
  {
    id: 'editor',
    name: '文案校对',
    description: '修订文字',
    enabled: true,
    engine: 'claude',
    model: 'claude-test-editor',
    source: { kind: 'custom', providerId: 'fixture-editor' },
  },
] satisfies DelegationTemplate[]

export const listener = { ...templates[0], id: 'listener', name: '听写', description: '语音转录', model: astra }

// 显式启用原生功能，并设置与接管覆盖相反的值，验证顺序和解除接管后的恢复。
const userSettings = ['agents.enabled=true', 'agents.max_depth=4', 'features.multi_agent_v2.disable_native_tools=false']
const userArgs = ['--enable', 'multi_agent', '--enable=multi_agent_v2', ...userSettings.flatMap(arg => ['-c', arg])]
type DispatchMode = NonNullable<ExtensionLaunch['codexDelegation']> | 'ordinary' | 'released'
const projectInstructions = 'Keep the original project instructions.'

function checkDispatchArgs(args: string[], mode: DispatchMode) {
  const limited = mode !== 'ordinary' && mode !== 'released'
  const userStart = args.indexOf(userArgs[0])
  expect(userStart).toBeGreaterThanOrEqual(0)
  const userEnd = userStart + userArgs.length
  expect(args.slice(userStart, userEnd)).toEqual(userArgs)
  expect(args.join(' ')).not.toMatch(/--disable[= ]multi_agent(?:_v2)?\b/)
  const native = args.filter(arg => /^(?:agents\.(?:enabled|max_depth)|features\.multi_agent)/.test(arg))
  const overrides = limited ? ['agents.max_depth=0', 'features.multi_agent_v2.disable_native_tools=true'] : []
  expect(native).toEqual([...userSettings, ...overrides])
  for (const override of overrides) {
    const index = args.indexOf(override)
    expect(args[index - 1]).toBe('-c')
    expect(index).toBeGreaterThanOrEqual(userEnd)
    expect(index).toBeGreaterThan(args.findLastIndex(arg => arg.startsWith('mcp_servers.')))
  }
  if (mode === 'worker' || mode === 'unavailable')
    expect(args.join(' ')).not.toContain(delegation.DELEGATION_SERVER_NAME)
}

function launcher(engine: 'claude' | 'codex') {
  const script = new URL(`../../../../../packages/engine/test/fakes/fake-${engine}.mjs`, import.meta.url)
  return { command: process.execPath, args: [fileURLToPath(script)] }
}

// 只接收切换后的下一轮。排队、引擎交接和启动参数仍由真实宿主与 Extensions 处理。
function handoffAdapter(engine: 'omp' | 'dot'): EngineAdapter {
  return {
    info: async () => ({ ...ENGINES[engine], status: 'ready', version: 'fake', path: 'fake', message: null }),
    createSession: ctx => ({
      send(_text, turnId) {
        queueMicrotask(() => ctx.emit({ type: 'turn_completed', turnId, outcome: 'completed', error: null }))
      },
      async interrupt() {},
      async close() {},
      async update() {},
      answer() {},
    }),
  }
}

export async function delegationFixture({ extraFolder = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pixelsky-delegation-')))
  const clients: Client[] = []
  const env = {
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    CODEX_HOME: join(root, 'codex'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
  }
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  const projectsDir = join(env.CLAUDE_CONFIG_DIR, 'projects')
  const gateway = join(root, 'gateway.json')
  const codexLog = join(root, 'codex.jsonl')
  const codexArgs = join(root, 'codex-argv.log')
  const claudeLog = join(root, 'claude.log')
  const claudeEnv = join(root, 'claude-env.json')
  const claudeImages = join(root, 'claude-images.jsonl')
  const locks = join(root, 'codex-locks')
  const context = createAppContext()
  context.channels = { sessionMember: () => null } as unknown as typeof context.channels
  vi.spyOn(context.events, 'broadcast').mockImplementation(() => {})
  vi.mocked(delegationCatalog).mockResolvedValue([
    ...[...templates, listener].map(template => ({ ...template, label: template.name })),
    {
      engine: 'codex',
      model: 'gpt-test-custom',
      source: { kind: 'custom', providerId: 'fixture-codex' },
      label: '测试',
    },
  ])
  const turns: { sessionId: string; outcome: string }[] = []
  const launches = new Map<string, ExtensionLaunch>()
  const host = new EngineHost({
    dataDir: join(root, 'engine'),
    extensions: async record => {
      const launch = await extensions.prepare(record)
      launches.set(record.id, launch)
      return launch
    },
    adapters: {
      omp: handoffAdapter('omp'),
      dot: handoffAdapter('dot'),
      claude: new ClaudeAdapter({
        launcher: launcher('claude'),
        projectsDir,
        env: {
          ...env,
          FAKE_CLAUDE_PROJECTS: projectsDir,
          FAKE_CLAUDE_LOG: claudeLog,
          FAKE_CLAUDE_ENV_LOG: claudeEnv,
          FAKE_CLAUDE_IMAGES: claudeImages,
        },
        sessionEnv(record) {
          if (!record.provider) return {}
          const route = { ANTHROPIC_BASE_URL: `http://127.0.0.1:1/${record.provider.id}` }
          writeFileSync(gateway, JSON.stringify({ env: route }))
          return { ...route, PIXELSKY_GATEWAY_SETTINGS: gateway }
        },
      }),
      codex: new CodexAdapter({
        launcher: launcher('codex'),
        env: {
          ...env,
          FAKE_CODEX_LOG: codexLog,
          FAKE_CODEX_DEVELOPER: projectInstructions,
          FAKE_CODEX_ARGV: codexArgs,
          FAKE_CODEX_STATE_DIR: env.CODEX_HOME,
          FAKE_CODEX_UUID_THREADS: '1',
          FAKE_CODEX_LOCK_DIR: locks,
        },
        launchOptions: () => ({ askQuestions: true, steeringValidated: true, args: [...userArgs] }),
        sessionEnv: () => ({ PIXELSKY_CODEX_BASE_URL: 'http://127.0.0.1:1/v1', PIXELSKY_CODEX_TOKEN: 'fixture' }),
      }),
    },
    emit(event) {
      if (event.kind === 'session' && event.event.type === 'turn_completed')
        turns.push({ sessionId: event.sessionId, outcome: event.event.outcome })
      for (const listener of context.hostListeners) listener(event)
    },
  })
  context.engine = host
  // 与桌面端走同一个初始化、设置和模板选择路径。保留实例供子会话禁止二次派发的断言使用。
  const create = vi.spyOn(delegation, 'delegationServer')
  const server = initDelegation(context, host, root, root)
  const service = create.mock.calls[0]?.[0].service
  create.mockRestore()
  const store = {
    get: () => handlers.get('delegation:get')!({}) as DelegationSettings,
    set: (settings: DelegationSettings) => handlers.get('delegation:set')!({}, settings) as DelegationSettings,
  }
  const extensions = new Extensions(context, null, null, server)
  const registry = new ExtensionService(join(root, 'extensions'), systemCipher, () => env)
  vi.spyOn(extensions, 'get').mockReturnValue(registry)
  onTestFinished(async () => {
    try {
      await Promise.allSettled(clients.map(client => client.close()))
      server.close()
      await host.shutdown()
      registry.close()
    } finally {
      handlers.clear()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  await server.recover()
  const project = join(root, 'project')
  mkdirSync(project)
  const projectId = host.addProject(project).id
  const folder = extraFolder ? mkdtempSync(join(root, 'extra-')) : null
  if (folder) host.setProjectFolders(projectId, [folder])
  function parent(engine: 'claude' | 'codex', cwd = mkdtempSync(join(root, 'workspace-'))) {
    return host.createSession({ engine, projectId, permissionMode: 'ask' }, cwd)
  }
  function codexParent(route: Pick<SessionRecord, 'model' | 'platform' | 'provider'>) {
    return host.createSession({ engine: 'codex', projectId, permissionMode: 'ask', ...route }, project)
  }
  function codexPid(id: string) {
    const thread = host.record(id)!.engineSessionId
    const pid = Number(readFileSync(join(locks, `${thread}.pid`), 'utf8'))
    expect(pid).toBeGreaterThan(0)
    return pid
  }
  function injected(record: SessionRecord): { url: string; headers: { Authorization: string } } {
    const launch = launches.get(record.id)!
    if (record.engine === 'codex') {
      const key = `mcp_servers.${delegation.DELEGATION_SERVER_NAME}`
      const config = launch.codexConfig?.[key] as { url: string; env_http_headers: { Authorization: string } }
      if (!config) throw new Error('Codex 父会话没有派遣入口')
      const args = lines(codexArgs).at(-1) as string[]
      const setting = args.find(arg => arg.startsWith(`${key}=`))
      expect(setting).toContain(config.url)
      expect(setting).toContain(config.env_http_headers.Authorization)
      const authorization = launch.env![config.env_http_headers.Authorization]
      expect(authorization).toMatch(/^Bearer .+/)
      const token = authorization.slice('Bearer '.length)
      expect(launch.key).not.toContain(token)
      expect(JSON.stringify(args)).not.toContain(token)
      expect(launch.allowTools ?? []).not.toContain(`mcp__${delegation.DELEGATION_SERVER_NAME}`)
      return { url: config.url, headers: { Authorization: authorization } }
    }
    const args = lines(claudeLog).at(-1) as string[]
    const file = args[args.indexOf('--mcp-config') + 1]
    expect(file).toBe(launch.mcpFile)
    return JSON.parse(readFileSync(file, 'utf8')).mcpServers[delegation.DELEGATION_SERVER_NAME]
  }
  async function runParent(record: SessionRecord) {
    const previous = outcomes(record.id)
    await host.send(record.id, '父会话')
    await vi.waitFor(() => expect(outcomes(record.id)).toEqual([...previous, 'completed']), { timeout: 5000 })
    return launches.get(record.id)!
  }
  async function connect(record: SessionRecord) {
    await runParent(record)
    const entry = injected(record)
    expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const client = new Client({ name: 'delegation-test', version: '1' })
    clients.push(client)
    await client.connect(
      new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }),
    )
    return client
  }
  async function startMediaTurn(record: SessionRecord) {
    initAttachmentMedia(host, root, root)
    const audio = attachment(root, 'wav', tone())
    const modified = Math.floor(statSync(audio.path!).mtimeMs)
    await handlers.get('attachmentMedia:remember')!({}, audio.id, audio.path, audio.bytes, modified)
    const dataBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
    const image: ImageAttachment = {
      id: 'parent-image',
      name: 'sample.png',
      mediaType: 'image/png',
      bytes: Buffer.byteLength(dataBase64, 'base64'),
      width: 1,
      height: 1,
      dataBase64,
    }
    const note = { id: 'note', name: 'note.txt', text: 'private-note', bytes: 12, lines: 1, encoding: 'utf-8' as const }
    const receipt = await host.send(record.id, {
      clientMessageId: 'parent-media',
      text: '父会话缓停',
      attachments: [image],
      files: [audio, note],
    })
    await handlers.get('attachmentMedia:bind')!({}, record.id, receipt.queueId)
    await vi.waitFor(() => expect(host.loaded(record.id)?.queue[0]?.delivered).toBe(true), { timeout: 5000 })
    return { image, audio, note }
  }
  function lines(file: string): unknown[] {
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
  }
  function checkLaunch(child: SessionRecord) {
    expect(launches.get(child.id)!.key).not.toContain(delegation.DELEGATION_SERVER_NAME)
    if (child.engine === 'codex') {
      expect(launches.get(child.id)?.codexDelegation).toBe('worker')
      expect(launches.get(child.id)?.codexConfig?.[`mcp_servers.${delegation.DELEGATION_SERVER_NAME}`]).toBeUndefined()
      expect(lines(codexLog)).toContainEqual(
        expect.objectContaining({
          method: 'thread/start',
          params: expect.objectContaining({
            cwd: child.cwd,
            model: child.model,
            modelProvider: child.provider ? 'pixelsky-custom' : 'pixelsky',
          }),
        }),
      )
    } else {
      const args = lines(claudeLog).at(-1) as string[]
      expect(args[args.indexOf('--model') + 1]).toBe(child.model)
      expect(JSON.parse(readFileSync(claudeEnv, 'utf8')).base).toBe('http://127.0.0.1:1/fixture-editor')
      const folder = child.cwd.replace(/[^A-Za-z0-9]/g, '-')
      expect(readFileSync(join(projectsDir, folder, `${child.engineSessionId}.jsonl`), 'utf8')).not.toBe('')
    }
  }
  const outcomes = (sessionId: string) => turns.filter(turn => turn.sessionId === sessionId).map(turn => turn.outcome)
  function codexInputs() {
    type Input = { type: string; path?: string; text?: string; url?: string }
    const calls = lines(codexLog) as { method: string; params: { input: Input[] } }[]
    return calls.filter(call => call.method === 'turn/start').map(call => call.params.input)
  }
  function checkCodexDispatch(mode: DispatchMode, permissionMode: 'ask' | 'full' = 'ask') {
    checkDispatchArgs(lines(codexArgs).at(-1) as string[], mode)
    // 只检查当前轮次的同名上下文，旧线程的历史中可以保留先前的说明。
    type Params = {
      threadId: string
      developerInstructions?: string
      additionalContext?: { pixelsky_dispatch?: { kind: string; value: string } }
      collaborationMode?: { settings?: { developer_instructions?: string } }
      input: { text?: string }[]
    }
    const calls = lines(codexLog) as { method: string; params: Params }[]
    const thread = calls.findLast(call => ['thread/start', 'thread/resume', 'thread/fork'].includes(call.method))!
    const turn = calls.findLast(call => call.method === 'turn/start')!.params
    if (permissionMode === 'full')
      expect(turn).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
    else expect(turn).toMatchObject({ approvalPolicy: 'untrusted', sandboxPolicy: { type: 'workspaceWrite' } })
    if (folder) {
      expect(thread.params.developerInstructions).toContain(projectInstructions)
      expect(thread.params.developerInstructions).toContain(folder)
      expect(turn).toMatchObject({ sandboxPolicy: { writableRoots: [project, folder] } })
    } else expect(thread.params.developerInstructions).toBeUndefined()
    const dispatch = turn.additionalContext?.pixelsky_dispatch
    if (mode === 'ordinary') {
      expect(turn.additionalContext).toBeUndefined()
      return turn.threadId
    }
    expect(dispatch).toMatchObject({ kind: 'application', value: expect.any(String) })
    const instructions = dispatch!.value
    expect(thread.params.developerInstructions ?? '').not.toContain(instructions)
    expect(turn.collaborationMode?.settings?.developer_instructions ?? '').not.toContain(instructions)
    const input = turn.input.map(part => part.text).join('\n')
    expect(input).not.toContain('pixelsky_dispatch')
    expect(input).not.toContain(instructions)
    if (mode === 'managed') {
      for (const name of [
        'pixelsky_delegation',
        'list_subagent_templates',
        'spawn_subagent',
        'wait_subagent',
        'read_subagent',
        'list_subagents',
        'send_subagent',
        'stop_subagent',
        'additional_tools',
      ])
        expect(instructions).toContain(name)
    } else {
      expect(instructions).not.toMatch(/pixelsky_delegation|spawn_subagent/)
      if (mode === 'released') {
        expect(thread.method).toBe('thread/resume')
        expect(instructions).toContain('managed delegation')
        expect(instructions).toContain('no longer applies')
      } else if (mode === 'worker') expect(instructions).toMatch(/without further delegation/i)
      else expect(instructions).toMatch(/delegation is unavailable/i)
    }
    return turn.threadId
  }
  const claudeInputs = () => lines(claudeImages)
  return {
    host,
    store,
    server,
    service,
    parent,
    codexParent,
    codexPid,
    checkCodexDispatch,
    runParent,
    context,
    extensions,
    launches,
    connect,
    outcomes,
    checkLaunch,
    startMediaTurn,
    codexInputs,
    claudeInputs,
  }
}
