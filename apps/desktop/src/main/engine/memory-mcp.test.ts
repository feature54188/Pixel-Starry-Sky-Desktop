import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { SessionRecord } from '@pixelsky/protocol'
import { createMemoryStore } from '../core/memory/store'
import { resolvePrincipal, resolveScopes, type MemorySessionRecord } from '../core/memory/resolver'
import { issueUserMemoryApproval } from '../core/memory/types'
import { memoryServer, MEMORY_SERVER_NAME, type MemoryServer } from './memory-mcp'

const directories: string[] = []
const servers: MemoryServer[] = []
const clients: Client[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) server.close()
  await Promise.allSettled(clients.splice(0).map(client => client.close()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function record(id: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    projectId: 'project-a',
    cwd: '/work/project-a',
    engine: 'codex',
    engineSessionId: null,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    model: null,
    effort: null,
    permissionMode: 'ask',
    ultracode: false,
    fast: false,
    thinkingSummaries: false,
    lastOutcome: null,
    ...extra,
  }
}

function setup(records: SessionRecord[] = [record('parent')]) {
  const directory = mkdtempSync(join(tmpdir(), 'pixelsky-memory-mcp-'))
  directories.push(directory)
  const path = join(directory, 'memory.sqlite')
  const current = new Map(records.map(value => [value.id, value]))
  const server = memoryServer({
    engine: { sessions: () => [...current.values()].map(value => ({ record: value })) },
    memoryPath: () => path,
  })
  servers.push(server)
  return { server, path, current }
}

function resolverRecords(records: SessionRecord[]): MemorySessionRecord[] {
  return records.map(value => ({
    id: value.id,
    engine: 'local',
    projectId: value.projectId,
    delegationParentId: value.delegationParentId ?? null,
    cwd: value.cwd,
  }))
}

function seed(
  path: string,
  records: SessionRecord[],
  sessionId: string,
  key: string,
  content: string,
  scopeType: 'session' | 'project' | 'client' = 'session',
): void {
  const store = createMemoryStore(path)
  const principal = resolvePrincipal(resolverRecords(records), sessionId)
  const [scope] = resolveScopes(principal, [scopeType])
  const proposal = store.propose(principal, { scope, operation: 'create', key, content }).proposal
  store.applyProposal(issueUserMemoryApproval(proposal.id), { proposalId: proposal.id })
  store.close()
}

async function connect(server: MemoryServer, recordValue: SessionRecord): Promise<Client> {
  const entry = await server.entry(recordValue)
  if (!entry) throw new Error('缺少记忆 MCP 入口')
  expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  const client = new Client({ name: 'memory-test', version: '1' })
  clients.push(client)
  await client.connect(
    new StreamableHTTPClientTransport(new URL(entry.url), {
      requestInit: { headers: { Authorization: `Bearer ${entry.token}` } },
    }),
  )
  expect(client.getServerVersion()?.name).toBe(MEMORY_SERVER_NAME)
  return client
}

function dataOf(result: unknown): Record<string, unknown> {
  const value = result as { content: Array<{ text: string }> }
  return JSON.parse(value.content.map(item => item.text).join('\n')) as Record<string, unknown>
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true
}

describe('pixelsky_memory 回环', () => {
  it('只给本地会话入口，父子会话共享 lineage root，并支持搜索、读取和提议', async () => {
    const parent = record('parent')
    const child = record('child', { delegationParentId: parent.id })
    const records = [parent, child]
    const f = setup(records)
    seed(f.path, records, parent.id, 'deploy', '只作为部署资料')

    const childClient = await connect(f.server, child)
    const parentClient = await connect(f.server, parent)
    const tools = (await childClient.listTools()).tools.map(tool => tool.name)
    expect(tools).toEqual(['memory_search', 'memory_read', 'memory_propose'])
    expect(tools).not.toContain('applyProposal')
    expect(tools).not.toContain('rejectProposal')
    expect(tools).not.toContain('memory_delete')

    const search = await childClient.callTool({
      name: 'memory_search',
      arguments: { scope: 'session', query: 'deploy' },
    })
    expect(isError(search)).toBe(false)
    expect(dataOf(search).items).toMatchObject([{ key: 'deploy', content: '只作为部署资料', scopeId: 'parent' }])

    const read = await parentClient.callTool({
      name: 'memory_read',
      arguments: { scope: ['session'], key: 'deploy' },
    })
    expect(dataOf(read).items).toMatchObject([{ key: 'deploy', scopeId: 'parent' }])

    const proposal = await childClient.callTool({
      name: 'memory_propose',
      arguments: { scope: 'session', operation: 'create', key: 'next', content: '建议资料' },
    })
    expect(isError(proposal)).toBe(false)
    expect(dataOf(proposal).proposal).toMatchObject({
      scopeType: 'session',
      scopeId: 'parent',
      key: 'next',
      status: 'pending',
    })
    expect(f.server.pending()).toHaveLength(1)
    f.server.approve((dataOf(proposal).proposal as { id: string }).id)
    expect(
      dataOf(await parentClient.callTool({ name: 'memory_read', arguments: { scope: 'session', key: 'next' } })).items,
    ).toMatchObject([{ content: '建议资料' }])
  })

  it('拒绝非 local 会话和 scope id 注入，并严格拒绝未知或坏参数', async () => {
    const local = record('local')
    const remote = record('ssh-aaaaaaaa-aaaa~remote')
    const f = setup([local, remote])
    expect(await f.server.entry(remote)).toBeNull()

    const client = await connect(f.server, local)
    const injected = await client.callTool({
      name: 'memory_search',
      arguments: { scope: { type: 'session', id: 'other' }, query: 'x' },
    })
    expect(isError(injected)).toBe(true)
    expect(dataOf(injected).error).toMatchObject({ code: 'INVALID_INPUT' })

    const extra = await client.callTool({
      name: 'memory_search',
      arguments: { scope: 'session', query: 'x', scopeId: 'other' },
    })
    expect(isError(extra)).toBe(true)
    expect(dataOf(extra).error).toMatchObject({ code: 'INVALID_INPUT' })

    const badLimit = await client.callTool({
      name: 'memory_search',
      arguments: { scope: 'session', query: 'x', limit: 0 },
    })
    expect(isError(badLimit)).toBe(true)
    expect(dataOf(badLimit).error).toMatchObject({ code: 'INVALID_INPUT' })

    const crossScopeProposal = await client.callTool({
      name: 'memory_propose',
      arguments: { scope: ['session', 'project'], operation: 'create', key: 'x', content: '资料' },
    })
    expect(isError(crossScopeProposal)).toBe(true)
    expect(dataOf(crossScopeProposal).error).toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('关闭后旧入口不能继续使用', async () => {
    const f = setup()
    const client = await connect(f.server, record('parent'))
    f.server.close()
    await expect(client.listTools()).rejects.toThrow()
  })

  it('按当前会话自动解析项目级和客户端级范围', async () => {
    const current = record('parent')
    const f = setup([current])
    seed(f.path, [current], current.id, 'project-rule', '项目资料', 'project')
    seed(f.path, [current], current.id, 'client-rule', '客户端资料', 'client')
    const client = await connect(f.server, current)
    const result = await client.callTool({
      name: 'memory_search',
      arguments: { scope: ['project', 'client'], query: '资料' },
    })
    expect(dataOf(result).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'client-rule', scopeType: 'client', scopeId: 'local' }),
        expect.objectContaining({ key: 'project-rule', scopeType: 'project', scopeId: 'project-a' }),
      ]),
    )
    expect(dataOf(result).items).toHaveLength(2)
  })
})
