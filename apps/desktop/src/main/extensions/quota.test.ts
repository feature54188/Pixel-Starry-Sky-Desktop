import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineId, McpConfig, SessionRecord } from '@pixelsky/protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { acpMcpServers } from '../../../../../packages/engine/src/antigravity/session'
import { writeAccountMcpFile } from '../../../../../packages/engine/src/claude/accounts'
import { ompLaunch } from '../../../../../packages/engine/src/omp/launch'
import { pixelLaunch } from '../../../../../packages/engine/src/pixel/session'
import type { AppContext } from '../app/context'
import { CHANNEL_SERVER_NAME, type ChannelToolsServer } from '../channels/channel-mcp'
import { AUDIO_SERVER_NAME } from '../engine/audio-mcp'
import { DELEGATION_SERVER_NAME } from '../engine/delegation-mcp'
import { HISTORY_SERVER_NAME } from '../engine/history-mcp'
import { QUOTA_SERVER_NAME, type QuotaServer } from '../engine/quota-mcp'
import { THREADS_SERVER_NAME } from '../engine/threads-mcp'
import { Extensions } from './ipc'
import { ExtensionService } from './service'

vi.mock('electron', () => ({}))
vi.mock('../ipc/guard', () => ({}))
vi.mock('../workspace/resolve', () => ({}))

const endpoint = { url: 'http://127.0.0.1:40001/mcp', token: 'quota-only' }
const authorization = 'Bearer ' + endpoint.token
const server = { type: 'http', url: endpoint.url, headers: { Authorization: authorization } }
const external = { type: 'http', url: 'http://127.0.0.1:40002/mcp' } as const
const allow = 'mcp__' + QUOTA_SERVER_NAME
const key = 'mcp_servers.' + QUOTA_SERVER_NAME

function fixture(pack: Record<string, McpConfig> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'quota-launch-'))
  const cipher = { available: () => false, encrypt: String, decrypt: String }
  const service = new ExtensionService(join(cwd, 'extensions'), cipher, () => ({}))
  const forSession = vi.fn<ChannelToolsServer['forSession']>(async () => null)
  const entry = vi.fn<QuotaServer['entry']>(async () => endpoint)
  const ctx = {
    channelTools: { forSession },
    extPacks: { readyWithin: async () => {}, mcpLaunch: () => ({ key: '', servers: pack }), skillLaunch: () => null },
  } as unknown as AppContext
  const local = (port: number) => ({
    entry: async () => ({ url: `http://127.0.0.1:${port}/mcp`, token: 'fixture-' + port }),
    close: vi.fn(),
  })
  const extensions = new Extensions(
    ctx,
    local(40003),
    local(40004),
    { ...local(40005), managesCodex: () => true },
    local(40006),
    { entry, close: vi.fn() },
  )
  vi.spyOn(extensions, 'get').mockReturnValue(service)
  onTestFinished(() => {
    service.close()
    rmSync(cwd, { recursive: true, force: true })
  })
  const record = (engine: EngineId) =>
    ({ id: 'local', projectId: 'project', cwd, engine, model: 'gpt-6.3-astra' }) as SessionRecord
  const prepare = (engine: EngineId, fields: Partial<SessionRecord> = {}) =>
    extensions.prepare({ ...record(engine), ...fields })
  return { ctx, entry, forSession, prepare, record, service }
}

function fileServer(path: string) {
  return JSON.parse(readFileSync(path, 'utf8')).mcpServers[QUOTA_SERVER_NAME]
}

describe('额度工具在本机引擎中的挂载', () => {
  it('Claude 合并账号 MCP 后仍使用本机入口，Pixel 透传配置，原生配置可覆盖的名字不放行', async () => {
    const { prepare, record } = fixture({ [QUOTA_SERVER_NAME]: external })
    const claude = await prepare('claude')
    expect(claude.allowTools).toContain(allow)
    const merged = writeAccountMcpFile(record('claude').cwd, { [QUOTA_SERVER_NAME]: external }, claude.mcpFile)
    expect(fileServer(merged!)).toEqual(server)
    const pixel = await prepare('pixel')
    const { env } = pixelLaunch({}, record('pixel'), 'ask', pixel, {})
    expect(fileServer(env.PIXELSKY_MCP_FILE!)).toEqual(server)
    expect(env.PIXELSKY_ALLOW_TOOLS).toContain('mcp__' + HISTORY_SERVER_NAME)
    expect(env.PIXELSKY_ALLOW_TOOLS).not.toContain(allow)
  })

  it('Antigravity 走 ACP 自有服务，OMP 只走内置工具扩展，不混入普通插件文件', async () => {
    const { prepare, record } = fixture()
    const agy = await prepare('antigravity')
    expect(agy.acpMcp?.find(s => s.name === QUOTA_SERVER_NAME)).toEqual({
      ...server,
      name: QUOTA_SERVER_NAME,
      own: true,
    })
    expect(acpMcpServers(agy.acpMcp!)).toContainEqual({
      type: 'http',
      name: QUOTA_SERVER_NAME,
      url: endpoint.url,
      headers: [{ name: 'Authorization', value: authorization }],
    })
    const omp = await prepare('omp')
    const { args, env } = ompLaunch({}, record('omp'), 'ask', omp, { toolsFile: () => 'fixture-tools.mjs' })
    expect(args).toContain('fixture-tools.mjs')
    expect(omp.mcpFile).toBeUndefined()
    expect(JSON.parse(env.PIXELSKY_OMP_TOOLS!)).toContainEqual({ ...endpoint, name: QUOTA_SERVER_NAME })
  })

  it('普通频道共存历史、线程、调度和音频，额度不改变原有审批', async () => {
    const { prepare, forSession } = fixture()
    forSession.mockResolvedValueOnce({ tools: null, entry: { url: 'http://127.0.0.1:40007/mcp', token: 'channel' } })
    const launch = await prepare('codex')
    expect(launch.codexDelegation).toBe('managed')
    expect(launch.codexConfig?.['mcp_servers.' + DELEGATION_SERVER_NAME]).toBeDefined()
    expect(launch.codexConfig?.['mcp_servers.' + AUDIO_SERVER_NAME]).toBeDefined()
    expect(launch.allowTools).toEqual(
      [HISTORY_SERVER_NAME, THREADS_SERVER_NAME, CHANNEL_SERVER_NAME, QUOTA_SERVER_NAME].map(name => 'mcp__' + name),
    )
    const config = launch.codexConfig?.[key] as { url: string; env_http_headers: { Authorization: string } }
    expect(config.url).toBe(endpoint.url)
    expect(launch.env?.[config.env_http_headers.Authorization]).toBe(authorization)
    expect(JSON.stringify(launch.codexConfig)).not.toContain(endpoint.token)
  })

  it('不向 Dot、跨设备、归档、隔离、工具受限或频道权限不明的会话申请入口', async () => {
    const { ctx, entry, forSession, prepare } = fixture()
    expect((await prepare('dot')).key).toBe('')
    await prepare('codex', { id: 'ssh-ab~session' })
    await prepare('codex', { projectId: 'wsl-ab~project' })
    await prepare('codex', { delegationParentId: 'ssh-ab~parent' })
    await prepare('codex', { archivedAt: 1 })
    forSession.mockResolvedValueOnce({ isolated: true, tools: null, entry: null })
    const isolated = await prepare('omp')
    expect(isolated.strictMcp).toBe(true)
    expect(isolated.ownTools).toEqual([])
    forSession.mockResolvedValueOnce({ tools: { mode: 'only', ids: [QUOTA_SERVER_NAME] }, entry: null })
    expect((await prepare('claude')).allowTools).not.toContain(allow)
    forSession.mockRejectedValueOnce(new Error('频道暂不可用'))
    expect((await prepare('codex')).codexConfig?.[key]).toBeUndefined()
    ctx.channelTools = null
    expect((await prepare('antigravity')).acpMcp?.some(s => s.name === QUOTA_SERVER_NAME)).toBe(false)
    expect(entry).not.toHaveBeenCalled()
  })

  it('同一地址重新授权也换进程，不在 key 暴露令牌', async () => {
    const { prepare, entry } = fixture()
    const original = await prepare('codex')
    expect((await prepare('codex')).key).toBe(original.key)
    entry.mockResolvedValueOnce({ ...endpoint, token: 'replacement-token' })
    const rotated = await prepare('codex')
    expect(rotated.key).not.toBe(original.key)
    expect(rotated.key).not.toContain('replacement-token')
    expect(original.key).not.toContain(endpoint.token)
    entry.mockResolvedValueOnce(null)
    const missing = await prepare('codex')
    expect(missing.key).not.toBe(original.key)
    expect(missing.allowTools).not.toContain(allow)
    expect((await prepare('codex')).key).toBe(original.key)
  })

  it('同名外部连接器不能冒充不可用的本机入口', async () => {
    const { prepare, entry } = fixture({ [QUOTA_SERVER_NAME]: external })
    entry.mockResolvedValue(null)
    const agy = await prepare('antigravity')
    expect(agy.acpMcp?.find(s => s.name === QUOTA_SERVER_NAME)).toEqual({ name: QUOTA_SERVER_NAME, ...external })
    const claude = await prepare('claude')
    expect(fileServer(claude.mcpFile!)).toEqual(external)
    expect(claude.allowTools).not.toContain(allow)
    const omp = await prepare('omp')
    expect(omp.ownTools?.some(t => t.name === QUOTA_SERVER_NAME)).toBe(false)
    const codex = await prepare('codex')
    expect(codex.codexConfig?.[key]).toBeUndefined()
    expect(codex.allowTools).not.toContain(allow)
  })

  it('最终授权被替换或外部连接器自带 own 标记也不能免审', async () => {
    const { service, prepare, entry } = fixture()
    const launch = service.launch.bind(service)
    const spy = vi.spyOn(service, 'launch')
    spy.mockImplementationOnce((...args) => ({ ...launch(...args), env: {} }))
    expect((await prepare('codex')).allowTools).not.toContain(allow)
    for (const granted of [true, false]) {
      entry.mockResolvedValueOnce(granted ? endpoint : null)
      spy.mockImplementationOnce((...args) => ({
        ...launch(...args),
        acpMcp: [{ ...external, name: QUOTA_SERVER_NAME, own: true }],
      }))
      const agy = await prepare('antigravity')
      expect(agy.acpMcp?.[0].own).toBeUndefined()
      expect(agy.allowTools).not.toContain(allow)
    }
  })

  it('超时、抛错、无令牌和非回环入口只移除额度工具', async () => {
    const { prepare, entry } = fixture()
    entry.mockImplementationOnce(() => new Promise(() => {}))
    vi.useFakeTimers()
    try {
      const pending = prepare('codex')
      await vi.advanceTimersByTimeAsync(5000)
      expect((await pending).codexConfig?.[key]).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
    entry.mockRejectedValueOnce(new Error('listen failed'))
    entry.mockResolvedValueOnce({ ...endpoint, token: '' })
    entry.mockResolvedValueOnce({ ...endpoint, url: 'https://external.invalid/mcp' })
    for (let i = 0; i < 3; i++) {
      const launch = await prepare('codex')
      expect(launch.codexConfig?.[key]).toBeUndefined()
      expect(launch.allowTools).not.toContain(allow)
      expect(launch.codexDelegation).toBe('managed')
      expect(launch.codexConfig?.['mcp_servers.' + AUDIO_SERVER_NAME]).toBeDefined()
    }
    expect((await prepare('codex')).allowTools).toContain(allow)
  })
})
