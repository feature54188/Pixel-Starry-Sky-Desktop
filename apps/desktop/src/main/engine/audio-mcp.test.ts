import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { SessionRecord } from '@pixelsky/protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { astra, custom, platform, tone } from './audio-fixtures.test-support'
import { AUDIO_SERVER_NAME, audioServer } from './audio-mcp'

function fixture(fields: Partial<SessionRecord> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'audio-mcp-'))
  const path = '合成.wav'
  writeFileSync(join(cwd, path), tone())
  const session = { id: 'local', projectId: 'project', engine: 'codex', model: astra, cwd, ...fields } as SessionRecord
  const records = new Map([[session.id, session]])
  const record = (id: string) => records.get(id) ?? null
  const engineCatalog = vi.fn<() => Promise<{ currentModel?: string | null }>>(async () => ({}))
  const sessionMember = vi.fn<(id: string) => { tools?: object; isolated?: boolean } | null>(() => null)
  const server = audioServer({ engine: { record, engineCatalog }, channels: { sessionMember } })
  const clients: Client[] = []
  onTestFinished(async () => {
    await Promise.allSettled(clients.map(client => client.close()))
    server.close()
    rmSync(cwd, { recursive: true, force: true })
  })
  const connect = async (launch = session) => {
    const entry = await server.entry(launch)
    expect(entry).not.toBeNull()
    const client = new Client({ name: 'audio-test', version: '1' })
    clients.push(client)
    await client.connect(
      new StreamableHTTPClientTransport(new URL(entry!.url), {
        requestInit: { headers: { Authorization: `Bearer ${entry!.token}` } },
      }),
    )
    expect(client.getServerVersion()?.name).toBe(AUDIO_SERVER_NAME)
    const call = (args: Record<string, unknown> = {}, name = 'read_audio') =>
      client.callTool({ name, arguments: { path, ...args } })
    const list = async () => (await client.listTools()).tools
    return { entry, call, list }
  }
  return { server, session, record, records, engineCatalog, sessionMember, connect }
}

const denied = { isError: true, content: [{ type: 'text' }] }

describe('pixelsky_audio 回环', () => {
  it.each([
    { name: 'self', fields: {} },
    { name: 'custom', fields: { ...custom, model: `openai/${astra}` } },
    { name: 'platform', fields: platform },
    { name: 'delegate', fields: { delegationParentId: 'parent' } },
  ])('$name：只列出 read_audio，直接返回文本和可听 WAV，不探测显式型号', async ({ fields }) => {
    const { connect, engineCatalog } = fixture(fields)
    const { list, call } = await connect()
    expect(await list()).toMatchObject([
      {
        name: 'read_audio',
        annotations: { readOnlyHint: false },
        inputSchema: {
          required: ['path'],
          additionalProperties: false,
          properties: { start: { default: 0 }, duration: { default: 30, maximum: 60 } },
        },
      },
    ])
    const result = await call({ start: 0.125, duration: 1 })
    expect(result.isError).not.toBe(true)
    expect(result.content).toMatchObject([
      { type: 'text', text: '0.125–0.250 s, mono 24 kHz PCM16' },
      { type: 'audio', mimeType: 'audio/wav' },
    ])
    const wav = Buffer.from((result.content as { data: string }[])[1].data, 'base64')
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.readUInt32LE(24)).toBe(24_000)
    expect(wav.length).toBe(44 + 6000)
    expect(wav.subarray(44).some(byte => byte > 0)).toBe(true)
    expect(engineCatalog).not.toHaveBeenCalled()
  })

  it('不支持的型号、引擎、远程、归档、目录身份不符或无宿主均无入口', async () => {
    const { server, session, engineCatalog, record } = fixture()
    for (const patch of [
      { model: 'gpt-6.2-astra' },
      { model: `${astra}-mini` },
      { model: `vendor//${astra}` },
      { model: '' },
      { model: undefined },
      { engine: 'claude', model: null },
      { engine: 'pixel' },
      { engine: 'antigravity' },
      { engine: 'omp' },
      { engine: 'dot' },
      { nextEngine: 'pixel' },
      { archivedAt: 10 },
      { id: 'ssh-ab~other' },
      { projectId: 'wsl-ab~other' },
      { delegationParentId: 'ssh-ab~remote' },
      { extraDirs: [tmpdir()] },
      { cwd: tmpdir() },
      { branch: { copyRemoved: true } },
    ])
      expect(await server.entry({ ...session, ...patch } as SessionRecord)).toBeNull()
    expect(engineCatalog).not.toHaveBeenCalled()
    for (const ctx of [{ engine: null }, { engine: { record }, channels: null }]) {
      const unavailable = audioServer(ctx)
      expect(await unavailable.entry(session)).toBeNull()
      unavailable.close()
    }
    const noCatalog = audioServer({ engine: { record } })
    expect(await noCatalog.entry({ ...session, model: null })).toBeNull()
    noCatalog.close()
  })

  it('跟随默认只用非强制 Codex 目录；合并并发查询，失败或切换后立即关闭，恢复后可读', async () => {
    const { session, server, connect, engineCatalog } = fixture({ model: null })
    await expect(server.entry(session)).resolves.toBeNull()
    engineCatalog.mockRejectedValueOnce(new Error('目录不可用'))
    await expect(server.entry(session)).resolves.toBeNull()
    engineCatalog.mockClear().mockResolvedValue({ currentModel: astra })
    const [first, second] = await Promise.all([server.entry(session), server.entry(session)])
    expect(first).not.toBeNull()
    expect(first).toEqual(second)
    expect(engineCatalog).toHaveBeenCalledExactlyOnceWith('codex')
    const { list, call } = await connect()
    expect(await list()).toHaveLength(1)
    expect((await call()).isError).not.toBe(true)
    engineCatalog.mockResolvedValue({ currentModel: 'gpt-6.2-astra' })
    expect(await list()).toEqual([])
    expect(await call()).toMatchObject(denied)
    engineCatalog.mockResolvedValue({ currentModel: `vendor//${astra}` })
    expect(await list()).toEqual([])
    expect(await call()).toMatchObject(denied)
    engineCatalog.mockResolvedValueOnce({ currentModel: astra }).mockResolvedValueOnce({ currentModel: null })
    expect(await call()).toMatchObject(denied)
    engineCatalog.mockResolvedValue({ currentModel: `vendor/${astra}` })
    expect((await call()).isError).not.toBe(true)
  })

  it('按排队快照准备入口，执行模型生效前、切走后及关闭后不可读', async () => {
    const { records, session, server, connect } = fixture()
    const previous = { ...session, model: 'gpt-6.2-astra' }
    records.set(session.id, previous)
    const { list, call } = await connect()
    expect(await list()).toEqual([])
    expect(await call()).toMatchObject(denied)
    records.set(session.id, session)
    expect(await list()).toHaveLength(1)
    expect((await call()).isError).not.toBe(true)
    records.set(session.id, previous)
    expect(await call()).toMatchObject(denied)
    records.set(session.id, session)
    server.close()
    expect(await server.entry(session)).toBeNull()
  })

  it('每次复核频道及父频道权限；读取期间收回授权不返回音频', async () => {
    const { sessionMember, server, session, connect } = fixture({ delegationParentId: 'parent' })
    const { list, call } = await connect()
    sessionMember.mockImplementation(id => (id === 'parent' ? { tools: { mode: 'only', ids: [] } } : null))
    expect(await server.entry(session)).toBeNull()
    expect(await list()).toEqual([])
    sessionMember.mockReturnValue({ isolated: true })
    expect(await call()).toMatchObject(denied)
    sessionMember.mockImplementationOnce(() => {
      throw new Error('频道未就绪')
    })
    expect(await list()).toEqual([])
    sessionMember.mockReturnValueOnce(null).mockReturnValueOnce(null)
    expect(await call()).toMatchObject(denied)
    sessionMember.mockReturnValue(null)
    expect((await call()).isError).not.toBe(true)
  })

  it('不同会话令牌独立；拒绝替换记录、参数越权、工作区改变和无效调用，不泄露路径', async () => {
    const { records, session, server, connect } = fixture()
    const other = { ...session, id: 'other' }
    records.set(other.id, other)
    const { entry, list, call } = await connect()
    expect((await server.entry(other))?.token).not.toBe(entry?.token)
    for (const args of [
      { path: '../private.wav' },
      { sessionId: other.id },
      { duration: 61 },
      { path: 'https://test/a.mp3' },
    ]) {
      const result = await call(args)
      expect(result).toMatchObject(denied)
      expect(JSON.stringify(result)).not.toContain(session.cwd)
    }
    expect(await call({}, 'spawn_subagent')).toMatchObject(denied)
    expect((await call()).isError).not.toBe(true)
    for (const replacement of [
      other,
      { ...session, cwd: tmpdir() },
      { ...session, extraDirs: [tmpdir()] },
      { ...session, projectId: 'other' },
    ]) {
      records.set(session.id, replacement)
      expect(await list()).toEqual([])
      expect(await call()).toMatchObject(denied)
    }
    records.delete(session.id)
    expect(await call()).toMatchObject(denied)
  })
})
