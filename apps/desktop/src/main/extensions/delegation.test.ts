import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineId, SessionRecord } from '@pixelsky/protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AppContext } from '../app/context'
import { DELEGATION_SERVER_NAME } from '../engine/delegation-mcp'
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
  const entry = vi.fn(async () => endpoint)
  const forSession = vi.fn<() => Promise<{ isolated?: boolean; tools?: object } | null>>(async () => null)
  const ctx = { channelTools: { forSession } } as unknown as AppContext
  const extensions = new Extensions(ctx, { entry: async () => history, close: vi.fn() }, null, {
    entry,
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
    return launch
  }
  return { prepare, entry, forSession }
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
    const config = launch.codexConfig?.[`mcp_servers.${DELEGATION_SERVER_NAME}`] as {
      url: string
      env_http_headers: { Authorization: string }
    }
    expect(config.url).toBe(endpoint.url)
    expect(launch.env?.[config.env_http_headers.Authorization]).toBe(authorization)
    expect(JSON.stringify(launch.codexConfig)).not.toContain(endpoint.token)
    expect(launch.allowTools).toEqual([`mcp__${HISTORY_SERVER_NAME}`])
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
    const { entry, forSession, prepare } = fixture()
    expect((await prepare('dot')).key).toBe('')
    expect((await prepare('omp')).ownTools).toEqual([{ name: HISTORY_SERVER_NAME, ...history }])
    await prepare('codex', { id: 'ssh-abb~parent' })
    await prepare('codex', { delegationParentId: 'parent' })
    forSession.mockResolvedValueOnce({ isolated: true })
    expect((await prepare('claude')).strictMcp).toBe(true)
    forSession.mockResolvedValueOnce({ tools: { mode: 'only', ids: [] } })
    await prepare('codex')
    forSession.mockRejectedValueOnce(new Error('频道不可用'))
    await prepare('codex')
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
