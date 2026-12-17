import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineId, SessionRecord } from '@pixelsky/protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AppContext } from '../app/context'
import { DELEGATION_SERVER_NAME } from '../engine/delegation-mcp'
import type { LocalMcpEntry } from '../engine/local-mcp'
import { HISTORY_SERVER_NAME } from '../engine/history-mcp'
import { Extensions } from './ipc'
import { ExtensionService } from './service'

vi.mock('electron', () => ({}))
vi.mock('../ipc/guard', () => ({}))
vi.mock('../workspace/resolve', () => ({}))

const endpoint = { url: 'http://127.0.0.1:41234/mcp', token: 'delegation-fixture' }
const history = { url: 'http://127.0.0.1:41235/mcp', token: 'history-fixture' }
const authorization = `Bearer ${endpoint.token}`

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'delegation-launch-'))
  const cipher = { available: () => false, encrypt: String, decrypt: String }
  const service = new ExtensionService(join(root, 'extensions'), cipher, () => ({}))
  const entry = vi.fn<() => Promise<LocalMcpEntry | null>>(async () => endpoint)
  const managesCodex = vi.fn(() => false)
  const forSession = vi.fn<() => Promise<{ isolated?: boolean; tools?: object } | null>>(async () => null)
  const ctx = { channelTools: { forSession } } as unknown as AppContext
  const extensions = new Extensions(ctx, { entry: async () => history, close: vi.fn() }, null, {
    entry,
    managesCodex,
    close: vi.fn(),
  })
  vi.spyOn(extensions, 'get').mockReturnValue(service)
  onTestFinished(() => {
    service.close()
    rmSync(root, { recursive: true, force: true })
  })
  async function prepare(engine: EngineId, fields: Partial<SessionRecord> = {}) {
    const record = { id: 'parent', projectId: 'project', cwd: root, engine, ...fields } as SessionRecord
    const launch = await extensions.prepare(record)
    expect(launch.key).not.toContain(endpoint.token)
    expect(launch.allowTools ?? []).not.toContain(`mcp__${DELEGATION_SERVER_NAME}`)
    if (engine !== 'codex') expect(launch.codexDelegation).toBeUndefined()
    return launch
  }
  return { prepare, entry, managesCodex, forSession, service }
}

describe('跨引擎调度启动参数与审批隔离', () => {
  it.each(['claude', 'pixel'] as const)('%s 的 MCP 文件包含独立入口，只有历史服务免审批', async engine => {
    const { prepare } = fixture()
    const launch = await prepare(engine)
    const { mcpServers } = JSON.parse(readFileSync(launch.mcpFile!, 'utf8'))
    expect(mcpServers[DELEGATION_SERVER_NAME]).toEqual({
      type: 'http',
      url: endpoint.url,
      headers: { Authorization: authorization },
    })
    expect(launch.key).toContain(DELEGATION_SERVER_NAME)
    expect(launch.allowTools).toEqual([`mcp__${HISTORY_SERVER_NAME}`])
    launch.dispose?.()
  })

  it('Codex 通过环境变量传递授权，不写入启动配置或免审批规则', async () => {
    const { prepare } = fixture()
    const launch = await prepare('codex')
    expect(launch.codexDelegation).toBeUndefined()
    const config = launch.codexConfig?.[`mcp_servers.${DELEGATION_SERVER_NAME}`] as {
      url: string
      env_http_headers: { Authorization: string }
    }
    expect(config.url).toBe(endpoint.url)
    expect(launch.env?.[config.env_http_headers.Authorization]).toBe(authorization)
    expect(JSON.stringify(launch.codexConfig)).not.toContain(endpoint.token)
    expect(launch.allowTools).toEqual([`mcp__${HISTORY_SERVER_NAME}`])
  })

  it('同一入口接管、退出、失效或变为子会话都换进程，普通会话保留原 key', async () => {
    const { prepare, entry, managesCodex } = fixture()
    const normal = await prepare('codex')
    managesCodex.mockReturnValue(true)
    const managed = await prepare('codex')
    expect(managed.codexDelegation).toBe('managed')
    expect(managed.codexConfig).toEqual(normal.codexConfig)
    expect(managed.allowTools).toEqual([`mcp__${HISTORY_SERVER_NAME}`])
    entry.mockResolvedValueOnce(null)
    const unavailable = await prepare('codex')
    expect(unavailable.codexDelegation).toBe('unavailable')
    managesCodex.mockReturnValue(false)
    expect((await prepare('codex')).key).toBe(normal.key)
    entry.mockResolvedValueOnce(null)
    const bare = await prepare('codex')
    const worker = await prepare('codex', { delegationParentId: 'owner' })
    expect(worker.codexDelegation).toBe('worker')
    expect(worker.codexConfig).toEqual(bare.codexConfig)
    expect(new Set([normal.key, managed.key, unavailable.key, bare.key, worker.key]).size).toBe(5)
  })

  it.each(['omp', 'dot'] as const)('下一轮选 %s 时只保留当前 Codex 的接管意图，不申请入口', async nextEngine => {
    const { prepare, entry, managesCodex } = fixture()
    const normal = await prepare('codex', { nextEngine })
    expect(normal.codexDelegation).toBeUndefined()
    managesCodex.mockReturnValue(true)
    const queued = await prepare('codex', { nextEngine })
    expect(queued.codexDelegation).toBe('unavailable')
    expect(queued.key).not.toBe(normal.key)
    expect(queued.codexConfig?.[`mcp_servers.${DELEGATION_SERVER_NAME}`]).toBeUndefined()
    expect(queued.codexConfig?.[`mcp_servers.${HISTORY_SERVER_NAME}`]).toMatchObject({ url: history.url })
    const worker = await prepare('codex', { nextEngine, delegationParentId: 'owner' })
    expect(worker.codexDelegation).toBe('worker')
    expect(entry).not.toHaveBeenCalled()
  })

  it('超时、异常和非回环入口均不可用，恢复后重试', async () => {
    const { prepare, entry, managesCodex } = fixture()
    managesCodex.mockReturnValue(true)
    entry.mockImplementationOnce(() => new Promise(() => {}))
    vi.useFakeTimers()
    try {
      const pending = prepare('codex')
      await vi.advanceTimersByTimeAsync(5000)
      expect((await pending).codexDelegation).toBe('unavailable')
    } finally {
      vi.useRealTimers()
    }
    entry.mockRejectedValueOnce(new Error('listen failed'))
    expect((await prepare('codex')).codexDelegation).toBe('unavailable')
    entry.mockResolvedValueOnce({ ...endpoint, url: 'https://external.invalid/mcp' })
    const invalid = await prepare('codex')
    expect(invalid.codexDelegation).toBe('unavailable')
    expect(Object.values(invalid.env ?? {})).not.toContain(authorization)
    expect((await prepare('codex')).codexDelegation).toBe('managed')
  })

  it('外部同名配置、最终配置缺失或授权丢失不能触发接管', async () => {
    const { prepare, entry, managesCodex, service } = fixture()
    const key = `mcp_servers.${DELEGATION_SERVER_NAME}`
    const launch = service.launch.bind(service)
    const spy = vi.spyOn(service, 'launch')
    const external = { url: endpoint.url, env_http_headers: { Authorization: 'EXTERNAL' } }
    spy.mockImplementationOnce((...args) => ({
      ...launch(...args),
      codexConfig: { [key]: external },
      env: { EXTERNAL: 'Bearer external' },
    }))
    managesCodex.mockReturnValue(true)
    entry.mockResolvedValueOnce(null)
    expect((await prepare('codex')).codexDelegation).toBe('unavailable')
    spy.mockImplementationOnce((...args) => ({ ...launch(...args), codexConfig: {} }))
    expect((await prepare('codex')).codexDelegation).toBe('unavailable')
    spy.mockImplementationOnce((...args) => ({ ...launch(...args), env: {} }))
    expect((await prepare('codex')).codexDelegation).toBe('unavailable')
  })

  it('Antigravity 只保留原只读服务的 own 标记', async () => {
    const { prepare } = fixture()
    const launch = await prepare('antigravity')
    expect(launch.acpMcp?.find(server => server.name === HISTORY_SERVER_NAME)?.own).toBe(true)
    const delegated = launch.acpMcp?.find(server => server.name === DELEGATION_SERVER_NAME)
    expect(delegated).toMatchObject({ type: 'http', url: endpoint.url, headers: { Authorization: authorization } })
    expect(delegated?.own).toBeUndefined()
  })

  it('跳过 Dot、OMP、SSH、子会话、隔离、受限或权限未知的频道', async () => {
    const { entry, forSession, prepare, managesCodex } = fixture()
    managesCodex.mockReturnValue(true)
    expect((await prepare('dot')).key).toBe('')
    expect((await prepare('omp')).ownTools).toEqual([{ name: HISTORY_SERVER_NAME, ...history }])
    expect((await prepare('codex', { id: 'ssh-abb~parent' })).codexDelegation).toBeUndefined()
    expect((await prepare('codex', { projectId: 'wsl-abc~project' })).codexDelegation).toBeUndefined()
    expect((await prepare('codex', { delegationParentId: 'parent' })).codexDelegation).toBe('worker')
    forSession.mockResolvedValueOnce({ isolated: true })
    expect((await prepare('codex')).codexDelegation).toBeUndefined()
    forSession.mockResolvedValueOnce({ isolated: true })
    expect((await prepare('claude')).strictMcp).toBe(true)
    forSession.mockResolvedValueOnce({ tools: { mode: 'only', ids: [] } })
    expect((await prepare('codex')).codexDelegation).toBeUndefined()
    expect(managesCodex).not.toHaveBeenCalled()
    forSession.mockRejectedValueOnce(new Error('频道不可用'))
    expect((await prepare('codex')).codexDelegation).toBe('unavailable')
    expect(entry).not.toHaveBeenCalled()
  })

  it('调度端口启动失败不影响主会话原有的 MCP', async () => {
    const { entry, prepare } = fixture()
    entry.mockRejectedValueOnce(new Error('listen failed'))
    const launch = await prepare('codex')
    expect(launch.codexConfig?.[`mcp_servers.${HISTORY_SERVER_NAME}`]).toMatchObject({ url: history.url })
    expect(launch.codexConfig?.[`mcp_servers.${DELEGATION_SERVER_NAME}`]).toBeUndefined()
    expect(launch.key).not.toContain(DELEGATION_SERVER_NAME)
  })
})
