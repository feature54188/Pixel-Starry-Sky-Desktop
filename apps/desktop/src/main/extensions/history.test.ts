import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ExtensionLaunch, Item, SessionRecord } from '@pixelsky/protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AppContext } from '../app/context'
import type { ChannelToolsServer } from '../channels/channel-mcp'
import { HISTORY_SERVER_NAME, historyServer } from '../engine/history-mcp'
import { Extensions } from './ipc'
import { ExtensionService } from './service'

vi.mock('electron', () => ({}))
vi.mock('../ipc/guard', () => ({}))
vi.mock('../workspace/resolve', () => ({}))

const key = `mcp_servers.${HISTORY_SERVER_NAME}`
const single = { codex: { id: 'native', seen: null } }
const user = (text: string): Item => ({ kind: 'user', id: text, text, engine: 'codex', createdAt: 0 })

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'history-launch-'))
  const cipher = { available: () => false, encrypt: String, decrypt: String }
  const service = new ExtensionService(join(cwd, 'extensions'), cipher, () => ({}))
  const items: Record<string, Item[]> = {
    main: [user('早期约定用蓝色')],
    other: [user('另一段对话用红色')],
    child: [user('子任务用绿色')],
  }
  const history = historyServer({ engine: { historyItems: async id => items[id], body: () => null } })
  const forSession = vi.fn<ChannelToolsServer['forSession']>(async () => null)
  const extensions = new Extensions({ channelTools: { forSession } } as unknown as AppContext, history)
  vi.spyOn(extensions, 'get').mockReturnValue(service)
  onTestFinished(() => {
    history.close()
    service.close()
    rmSync(cwd, { recursive: true, force: true })
  })
  const prepare = (fields: Partial<SessionRecord> = {}) =>
    extensions.prepare({ id: 'main', projectId: 'project', cwd, engine: 'codex', ...fields } as SessionRecord)
  return { prepare, items, forSession }
}

async function connect(launch: ExtensionLaunch) {
  const config = launch.codexConfig?.[key] as { url: string; env_http_headers: { Authorization: string } }
  expect(config.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  const Authorization = launch.env![config.env_http_headers.Authorization]
  const client = new Client({ name: 'test', version: '1' })
  onTestFinished(() => client.close())
  await client.connect(
    new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: { Authorization } } }),
  )
  return client
}

async function search(client: Client, query: string, extra: Record<string, string> = {}) {
  const result = await client.callTool({ name: 'search', arguments: { query, ...extra } })
  expect(result.isError).toBeFalsy()
  return (result.content as { text: string }[])[0].text
}

describe('当前对话历史工具的扩展准备', () => {
  it('Codex 首轮和单引擎续聊复用同一入口，每次查询读取最新条目', async () => {
    const { prepare, items } = fixture()
    const first = await prepare()
    expect(first.allowTools).toEqual(['mcp__pixelsky_history'])
    const client = await connect(first)
    const { tools } = await client.listTools()
    expect(tools.find(t => t.name === 'search')?.annotations?.readOnlyHint).toBe(true)
    expect(await search(client, '早期约定')).toContain('#1 [用户] 早期约定用蓝色')
    expect(await search(client, '下一步')).toContain('没有找到')
    items.main = [...items.main, user('下一步写测试')]
    const next = await prepare({ engineSessions: single })
    expect(next.key).toBe(first.key)
    expect(next.codexConfig).toEqual(first.codexConfig)
    expect(next.env).toEqual(first.env)
    expect(await search(client, '下一步')).toContain('#2 [用户] 下一步写测试')
    const resumed = await connect(next)
    const searchTool = (await resumed.listTools()).tools.find(t => t.name === 'search')
    expect(Object.keys(searchTool!.inputSchema.properties ?? {}).sort()).toEqual(['limit', 'query'])
    expect(await search(resumed, '早期约定')).toContain('#1 [用户] 早期约定用蓝色')
  })

  it('同项目的其他对话和委派子会话只能搜自己的内容，参数不能换目标', async () => {
    const { prepare } = fixture()
    const main = await connect(await prepare({ engineSessions: single }))
    const other = await connect(await prepare({ id: 'other' }))
    const child = await connect(await prepare({ id: 'child', delegationParentId: 'main' }))
    expect(await search(main, '红色', { sessionId: 'other', id: 'other', path: 'other' })).toContain('没有找到')
    expect(await search(other, '红色')).toContain('#1 [用户] 另一段对话用红色')
    expect(await search(other, '蓝色')).toContain('没有找到')
    expect(await search(child, '绿色')).toContain('#1 [用户] 子任务用绿色')
    expect(await search(child, '蓝色', { sessionId: 'main' })).toContain('没有找到')
    expect(await search(main, '绿色')).toContain('没有找到')
  })

  it('SSH、WSL、Dot 和隔离会话不带入口或免审规则', async () => {
    const { prepare, forSession } = fixture()
    forSession.mockResolvedValueOnce({ isolated: true, tools: null, entry: null })
    const isolated = await prepare()
    expect(isolated.strictMcp).toBe(true)
    forSession.mockRejectedValueOnce(new Error('频道暂不可用'))
    for (const launch of [
      isolated,
      await prepare(),
      await prepare({ id: 'ssh-ab~main' }),
      await prepare({ projectId: 'wsl-ab~chat' }),
      await prepare({ delegationParentId: 'ssh-ab~parent' }),
      await prepare({ engine: 'dot' }),
    ]) {
      expect(launch.codexConfig?.[key]).toBeUndefined()
      expect(launch.allowTools).toBeUndefined()
      expect(launch.key).not.toContain(HISTORY_SERVER_NAME)
    }
  })

  it('其他本机引擎沿用各自的入口', async () => {
    const { prepare } = fixture()
    const omp = await prepare({ engine: 'omp' })
    const [{ name, url, token }] = omp.ownTools!
    expect(name).toBe(HISTORY_SERVER_NAME)
    const server = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }
    expect((await prepare({ engine: 'antigravity' })).acpMcp).toContainEqual({ ...server, name, own: true })
    for (const engine of ['claude', 'pixel'] as const) {
      const launch = await prepare({ engine })
      expect(JSON.parse(readFileSync(launch.mcpFile!, 'utf8')).mcpServers[name]).toEqual(server)
      launch.dispose?.()
    }
  })
})
