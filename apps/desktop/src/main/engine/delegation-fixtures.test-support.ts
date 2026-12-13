import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ClaudeAdapter, CodexAdapter, EngineHost } from '@pixelsky/engine'
import type { ExtensionLaunch, ImageAttachment, SessionRecord } from '@pixelsky/protocol'
import { expect, onTestFinished, vi } from 'vitest'
import type { DelegationTemplate } from '../../shared/types/delegation'
import { createAppContext } from '../app/context'
import { systemCipher } from '../app/system-cipher'
import { DelegationService } from '../core/delegation/service'
import { Extensions } from '../extensions/ipc'
import { ExtensionService } from '../extensions/service'
import { availableTemplates, DelegationStore, selectTemplate } from '../subagents/templates'
import { initAttachmentMedia } from './attachment-media'
import { astra, attachment, tone } from './audio-fixtures.test-support'
import { DELEGATION_SERVER_NAME, delegationServer } from './delegation-mcp'

vi.mock('electron', () => ({ app: {}, dialog: {}, shell: {}, safeStorage: { isEncryptionAvailable: () => false } }))
type Handler = (...args: unknown[]) => Promise<void>
const mediaHandlers = new Map<string, Handler>()
vi.mock('../ipc/guard', () => ({
  handle: (name: string, handler: Handler) => mediaHandlers.set(name, handler),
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

function launcher(engine: 'claude' | 'codex') {
  const script = new URL(`../../../../../packages/engine/test/fakes/fake-${engine}.mjs`, import.meta.url)
  return { command: process.execPath, args: [fileURLToPath(script)] }
}

export async function delegationFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pixelsky-delegation-')))
  const clients: Client[] = []
  const env = {
    HOME: root,
    USERPROFILE: root,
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
  const store = new DelegationStore(root)
  const settings = () => store.get()
  const catalog = [...templates, listener].map(template => ({ ...template, label: template.name }))
  const available = async () => availableTemplates(settings(), catalog)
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
          FAKE_CODEX_ARGV: codexArgs,
          FAKE_CODEX_STATE_DIR: env.CODEX_HOME,
          FAKE_CODEX_UUID_THREADS: '1',
        },
        launchOptions: () => ({ askQuestions: true, steeringValidated: true }),
        sessionEnv: () => ({ PIXELSKY_CODEX_BASE_URL: 'http://127.0.0.1:1/v1', PIXELSKY_CODEX_TOKEN: 'fixture' }),
      }),
    },
    emit(event) {
      if (event.kind === 'session' && event.event.type === 'turn_completed')
        turns.push({ sessionId: event.sessionId, outcome: event.event.outcome })
      service.event(event)
    },
  })
  const service = new DelegationService({
    host,
    directory: root,
    settings,
    choose: async (prompt, templateId, _parentId, kinds) =>
      selectTemplate(await available(), prompt, templateId, kinds),
    changed: () => {},
  })
  const server = delegationServer({ host, service, settings, available })
  const context = createAppContext()
  context.engine = host
  const extensions = new Extensions(context, null, null, server)
  const registry = new ExtensionService(join(root, 'extensions'), systemCipher, () => env)
  vi.spyOn(extensions, 'get').mockReturnValue(registry)
  onTestFinished(async () => {
    try {
      await Promise.allSettled(clients.map(client => client.close()))
      server.close()
      service.close()
      await host.shutdown()
      registry.close()
    } finally {
      mediaHandlers.clear()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  await service.recover()
  const project = join(root, 'project')
  mkdirSync(project)
  const projectId = host.addProject(project).id
  function parent(engine: 'claude' | 'codex', cwd = mkdtempSync(join(root, 'workspace-'))) {
    return host.createSession({ engine, projectId, permissionMode: 'ask' }, cwd)
  }
  function injected(record: SessionRecord): { url: string; headers: { Authorization: string } } {
    const launch = launches.get(record.id)!
    if (record.engine === 'codex') {
      const key = `mcp_servers.${DELEGATION_SERVER_NAME}`
      const config = launch.codexConfig?.[key] as { url: string; env_http_headers: { Authorization: string } }
      if (!config) throw new Error('Codex 父会话没有派遣入口')
      const args = lines(codexArgs).at(-1) as string[]
      const setting = args.find(arg => arg.startsWith(`${key}=`))
      expect(setting).toContain(config.url)
      expect(setting).toContain(config.env_http_headers.Authorization)
      return { url: config.url, headers: { Authorization: launch.env![config.env_http_headers.Authorization] } }
    }
    const args = lines(claudeLog).at(-1) as string[]
    const file = args[args.indexOf('--mcp-config') + 1]
    expect(file).toBe(launch.mcpFile)
    return JSON.parse(readFileSync(file, 'utf8')).mcpServers[DELEGATION_SERVER_NAME]
  }
  async function connect(record: SessionRecord) {
    const previous = outcomes(record.id)
    await host.send(record.id, '父会话')
    await vi.waitFor(() => expect(outcomes(record.id)).toEqual([...previous, 'completed']), { timeout: 5000 })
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
    await mediaHandlers.get('attachmentMedia:remember')!({}, audio.id, audio.path, audio.bytes, modified)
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
    await mediaHandlers.get('attachmentMedia:bind')!({}, record.id, receipt.queueId)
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
    expect(launches.get(child.id)!.key).not.toContain(DELEGATION_SERVER_NAME)
    if (child.engine === 'codex') {
      expect(lines(codexLog)).toContainEqual(
        expect.objectContaining({
          method: 'thread/start',
          params: expect.objectContaining({ cwd: child.cwd, model: child.model, modelProvider: 'pixelsky' }),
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
  const claudeInputs = () => lines(claudeImages)
  return {
    host,
    store,
    server,
    service,
    parent,
    connect,
    outcomes,
    checkLaunch,
    startMediaTurn,
    codexInputs,
    claudeInputs,
  }
}
