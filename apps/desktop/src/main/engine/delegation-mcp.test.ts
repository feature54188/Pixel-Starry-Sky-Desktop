import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { EngineHost } from '@pixelsky/engine'
import { IPC_CONTRACT, type HostEvent, type IpcChannelName, type SessionRecord } from '@pixelsky/protocol'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_DELEGATION_SETTINGS, type DelegationTemplate } from '../../shared/types/delegation'
import type { AppContext } from '../app/context'
import { Lifecycle } from '../app/lifecycle'
import * as attachments from '../core/delegation/attachments'
import * as delegation from '../core/delegation/service'
import { DelegationService } from '../core/delegation/service'
import { delegationCatalog } from '../subagents/catalog'
import { initDelegation } from '../subagents/delegation-ipc'
import { DELEGATION_SERVER_NAME } from './delegation-mcp'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('../ipc/guard', () => ({
  handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
}))
vi.mock('../subagents/catalog', () => ({ delegationCatalog: vi.fn() }))

async function invoke(channel: IpcChannelName, ...args: unknown[]): Promise<unknown> {
  return handlers.get(channel)!({}, ...args)
}

const template: DelegationTemplate = {
  id: 'build',
  name: '构建检查',
  description: '检查编译错误',
  enabled: true,
  engine: 'codex',
  model: 'test-model',
  source: { kind: 'platform', groupId: '42', account: 'private-account' },
}
const settings = { ...DEFAULT_DELEGATION_SETTINGS, templates: [template] }
const options = [{ ...template, label: 'fixture' }]
const image = {
  id: 'image',
  name: 'image.png',
  bytes: 8,
  mediaType: 'image/png' as const,
  width: 1,
  height: 1,
  dataBase64: 'iVBORw0KGgo=',
}
const resolved = { attachments: [image], kinds: ['image' as const] }

const platform = { groupId: '42', account: 'private-account' }
const provider = { id: 'fixture-provider' }
const gateway = { engine: 'codex' as const, model: template.model, platform }

async function fixture(corrupt?: 'delegation' | 'delegation-tasks') {
  const directory = mkdtempSync(join(tmpdir(), 'delegation-ipc-'))
  if (corrupt) writeFileSync(join(directory, corrupt + '.json'), '{broken')
  const records = new Map<string, SessionRecord>()
  const record = (id: string, fields: Partial<SessionRecord> = {}) => {
    const value = {
      id,
      engine: 'claude',
      projectId: 'project',
      cwd: directory,
      permissionMode: 'ask',
      ...fields,
    } as SessionRecord
    records.set(id, value)
    return value
  }
  const owner = record('owner')
  const sibling = record('sibling', { engine: 'codex' })
  const snapshot = (id: string) => ({ record: records.get(id), state: 'idle', pending: [], queue: [], items: [] })
  const createSession = vi.fn((input: Partial<SessionRecord>) =>
    record(`child-${records.size}`, input.delegationParentId ? { ...input, delegationPermission: 'inherit' } : input),
  )
  const host = {
    record: (id: string) => records.get(id) ?? null,
    engineConfig: () => ({ codex: { autoReviewTarget: { source: 'claude' } } }),
    createSession,
    open: snapshot,
    openSession: (id: string) => ({ snapshot: snapshot(id), seq: 0 }),
    send: async (_id: string, input: { clientMessageId: string }) => ({ queueId: input.clientMessageId }),
  } as unknown as EngineHost
  const sessionMember = vi.fn<() => { isolated?: boolean; tools?: object } | null>(() => null)
  const broadcast = vi.fn()
  const ctx = {
    engine: host,
    channels: { sessionMember },
    hostListeners: new Set(),
    lifecycle: new Lifecycle(),
    events: { broadcast },
  } as unknown as AppContext
  const clients: Client[] = []
  onTestFinished(async () => {
    await Promise.allSettled(clients.map(client => client.close()))
    await ctx.lifecycle.shutdown()
    rmSync(directory, { recursive: true, force: true })
  })
  const catalog = vi.mocked(delegationCatalog).mockReset().mockResolvedValue(options)
  const server = initDelegation(ctx, host, directory, directory)!
  await server.recover()
  const connect = async (parent = owner) => {
    const entry = await server.entry(parent)
    expect(entry).not.toBeNull()
    const client = new Client({ name: 'test', version: '1' })
    clients.push(client)
    await client.connect(
      new StreamableHTTPClientTransport(new URL(entry!.url), {
        requestInit: { headers: { Authorization: `Bearer ${entry!.token}` } },
      }),
    )
    return client
  }
  return {
    settingsFile: join(directory, 'delegation.json'),
    ctx,
    owner,
    sibling,
    server,
    catalog,
    record,
    records,
    createSession,
    sessionMember,
    connect,
    broadcast,
  }
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, failed = false) {
  const result = await client.callTool({ name, arguments: args })
  expect(result.isError === true, name).toBe(failed)
  const content = result.content as { type: string; text: string }[]
  expect(content).toMatchObject([{ type: 'text' }])
  return JSON.parse(content[0].text)
}

afterEach(() => {
  vi.restoreAllMocks()
  handlers.clear()
})

describe('Codex 本机调度', () => {
  it.each([
    ['gateway', true, true, false],
    ['all', true, true, true],
    ['off', false, false, false],
  ] as const)('%s 按平台、自定义、自有选择接管，非 Codex 保持原样', async (codexDispatch, hosted, custom, self) => {
    const { server, owner, record, catalog } = await fixture()
    await invoke('delegation:set', { ...DEFAULT_DELEGATION_SETTINGS, codexDispatch })
    for (const [parent, managed] of [
      [record('platform', gateway), hosted],
      [record('custom', { ...gateway, platform: null, provider }), custom],
      [record('self', { ...gateway, platform: null }), self],
      [owner, false],
    ] as const) {
      expect(server.managesCodex(parent)).toBe(managed)
      expect(!!(await server.entry(parent))).toBe(managed)
    }
    const parent = record('saved', gateway)
    await invoke('delegation:set', { ...settings, codexDispatch })
    expect(server.managesCodex(parent)).toBe(hosted)
    expect(await server.entry(parent)).not.toBeNull()
    expect(await server.entry(owner)).not.toBeNull()
    expect(catalog).not.toHaveBeenCalled()
  })

  it.each(['omp', 'dot'] as const)('排队的 Codex 仍接管，下一引擎 %s 禁止派发和挂载入口', async nextEngine => {
    const { server, record, sessionMember, catalog, connect, createSession } = await fixture()
    const parent = record('queued', gateway)
    const client = await connect(parent)
    parent.nextEngine = nextEngine
    parent.platform = null
    // 宿主准备扩展时，排队项覆盖 engine 和来源，仍保留会话的 nextEngine。
    const queued = { ...parent, ...gateway }
    expect(server.managesCodex(queued)).toBe(true)
    expect(await server.entry(queued)).toBeNull()
    expect((await client.listTools()).tools).toEqual([])
    await call(client, 'spawn_subagent', { prompt: '已换引擎' }, true)
    expect(createSession).not.toHaveBeenCalled()
    expect(catalog).not.toHaveBeenCalled()
    expect(server.managesCodex({ ...queued, platform: null, provider })).toBe(true)
    expect(server.managesCodex({ ...queued, platform: null })).toBe(false)
    expect(server.managesCodex({ ...queued, engine: nextEngine, nextEngine: 'codex' })).toBe(false)
    expect(server.managesCodex({ ...queued, delegationParentId: 'owner' })).toBe(false)
    expect(server.managesCodex({ ...queued, archivedAt: 1 })).toBe(false)
    expect(server.managesCodex({ ...queued, projectId: 'ssh~remote' })).toBe(false)
    sessionMember.mockReturnValue({ isolated: true })
    expect(server.managesCodex(queued)).toBe(false)
    sessionMember.mockReturnValue(null)
    await invoke('delegation:set', { ...settings, codexDispatch: 'all' })
    expect(server.managesCodex({ ...queued, platform: null })).toBe(true)
    expect(await server.entry(queued)).toBeNull()
    await invoke('delegation:set', { ...settings, codexDispatch: 'off' })
    expect(server.managesCodex(queued)).toBe(false)
  })

  it('频道未就绪只保留接管意图，明确隔离、受限、远端及子会话不接管', async () => {
    const { ctx, server, record, sessionMember } = await fixture()
    const parent = record('p', gateway)
    const channels = ctx.channels
    ctx.channels = null
    expect(server.managesCodex(parent)).toBe(true)
    expect(await server.entry(parent)).toBeNull()
    ctx.channels = channels
    sessionMember.mockImplementation(() => {
      throw new Error('频道不可用')
    })
    expect(server.managesCodex(parent)).toBe(true)
    expect(await server.entry(parent)).toBeNull()
    for (const member of [{ isolated: true }, { tools: { mode: 'only', ids: [] } }]) {
      sessionMember.mockReturnValue(member)
      expect(server.managesCodex(parent)).toBe(false)
      expect(await server.entry(parent)).toBeNull()
    }
    sessionMember.mockReturnValue(null)
    for (const excluded of [
      record('p~remote', gateway),
      record('remote', { ...gateway, projectId: 'ssh~project' }),
      record('child', { ...gateway, delegationParentId: 'p' }),
      record('archived', { ...gateway, archivedAt: 1 }),
    ]) {
      expect(server.managesCodex(excluded)).toBe(false)
      expect(await server.entry(excluded)).toBeNull()
    }
    expect(await server.entry(parent)).not.toBeNull()
  })

  it('服务构造失败仍按实时设置接管，保留关闭和恢复接口', async () => {
    vi.spyOn(delegation, 'DelegationService').mockImplementation(function () {
      throw new Error('fixture')
    })
    const { server, ctx, record, sibling, sessionMember } = await fixture()
    const parent = record('p', gateway)
    expect(ctx.hostListeners.size).toBe(0)
    expect(server.managesCodex(parent)).toBe(true)
    expect(server.managesCodex(sibling)).toBe(false)
    await invoke('delegation:set', { ...settings, codexDispatch: 'all' })
    expect(server.managesCodex(sibling)).toBe(true)
    expect(await server.entry(parent)).toBeNull()
    sessionMember.mockReturnValue({ isolated: true })
    expect(server.managesCodex(parent)).toBe(false)
    sessionMember.mockReturnValue(null)
    await invoke('delegation:set', { ...settings, codexDispatch: 'off' })
    expect(server.managesCodex(parent)).toBe(false)
    server.close()
  })

  it('恢复失败关闭服务后仍保留接管意图', async () => {
    vi.spyOn(DelegationService.prototype, 'recover').mockRejectedValueOnce(new Error('fixture'))
    const { server, ctx, record } = await fixture()
    const parent = record('p', gateway)
    expect(ctx.hostListeners.size).toBe(0)
    expect(server.managesCodex(parent)).toBe(true)
    expect(await server.entry(parent)).toBeNull()
  })

  it('任务文件损坏时保留接管，设置可读但不虚构可用入口', async () => {
    const { record, server } = await fixture('delegation-tasks')
    const parent = record('p', gateway)
    expect(server.managesCodex(parent)).toBe(true)
    expect(await server.entry(parent)).toBeNull()
    expect(await invoke('delegation:get')).toEqual(DEFAULT_DELEGATION_SETTINGS)
  })

  it('设置损坏时 IPC 明确报错且不可覆盖，外部修好后重试恢复真实设置和派发', async () => {
    const { record, server, settingsFile, connect, catalog, broadcast, sibling } = await fixture('delegation')
    const original = readFileSync(settingsFile)
    const parent = record('p', gateway)
    expect(server.managesCodex(parent)).toBe(true)
    expect(server.managesCodex(sibling)).toBe(false)
    expect(await server.entry(parent)).toBeNull()
    await expect(invoke('delegation:get')).rejects.toThrow(/修复.*重试/)
    await expect(invoke('delegation:set', DEFAULT_DELEGATION_SETTINGS)).rejects.toThrow(/修复.*重试/)
    expect(readFileSync(settingsFile)).toEqual(original)
    expect(await server.entry(parent)).toBeNull()
    expect(catalog).not.toHaveBeenCalled()
    expect(broadcast).not.toHaveBeenCalled()

    const repaired = { ...settings, codexDispatch: 'all', maxConcurrent: 5 }
    const bytes = Buffer.from(JSON.stringify(repaired))
    writeFileSync(settingsFile, bytes)
    await expect(invoke('delegation:set', DEFAULT_DELEGATION_SETTINGS)).rejects.toThrow(/重试/)
    expect(await invoke('delegation:get')).toEqual(repaired)
    expect(readFileSync(settingsFile)).toEqual(bytes)
    expect(server.managesCodex(sibling)).toBe(true)
    const client = await connect(parent)
    expect(await call(client, 'list_subagent_templates')).toMatchObject([{ id: template.id }])
    expect(await call(client, 'spawn_subagent', { prompt: '修复后派发' })).toMatchObject({ templateId: template.id })
    expect(await invoke('delegation:set', settings)).toEqual(settings)
    expect(broadcast).toHaveBeenCalledWith('delegation:changed')
  })

  it('已挂载 MCP 时设置损坏，停发并保留查停能力，重试后同一连接可再派发', async () => {
    const { record, server, connect, settingsFile, createSession } = await fixture()
    const parent = record('p', gateway)
    const client = await connect(parent)
    const task = await call(client, 'spawn_subagent', { prompt: '第一轮' })
    const damaged = JSON.stringify({ ...settings, codexDispatch: 'broken' })
    writeFileSync(settingsFile, damaged)
    await expect(invoke('delegation:get')).rejects.toThrow(/重试/)
    expect(server.managesCodex(parent)).toBe(true)
    expect(await call(client, 'list_subagent_templates')).toEqual([])
    expect(await call(client, 'list_subagent_attachments')).toEqual([])
    expect(await call(client, 'read_subagent', { taskId: task.id })).toEqual(task)
    expect(await call(client, 'stop_subagent', { taskId: task.id })).toMatchObject({ status: 'stopped' })
    await call(client, 'spawn_subagent', { prompt: '拒绝新任务' }, true)
    await call(client, 'send_subagent', { taskId: task.id, prompt: '拒绝跟进' }, true)
    expect(createSession).toHaveBeenCalledOnce()
    expect(readFileSync(settingsFile, 'utf8')).toBe(damaged)
    writeFileSync(settingsFile, JSON.stringify(DEFAULT_DELEGATION_SETTINGS))
    expect(await invoke('delegation:get')).toEqual(DEFAULT_DELEGATION_SETTINGS)
    expect(await call(client, 'send_subagent', { taskId: task.id, prompt: '修复后跟进' })).toMatchObject({
      sessionId: task.sessionId,
    })
  })

  it('目录加载中配置损坏，提交派发前复核磁盘状态，不使用先前的临时模板', async () => {
    const { record, connect, settingsFile, catalog, createSession, server } = await fixture()
    const parent = record('p', gateway)
    const client = await connect(parent)
    catalog.mockImplementationOnce(async () => {
      writeFileSync(settingsFile, '{broken')
      return options
    })
    const result = await call(client, 'spawn_subagent', { prompt: '损坏时拒绝' }, true)
    expect(result.error).not.toMatch(/delegation.json|broken/)
    expect(createSession).not.toHaveBeenCalled()
    expect(server.managesCodex(parent)).toBe(true)
    expect(await server.entry(parent)).toBeNull()
    expect(readFileSync(settingsFile, 'utf8')).toBe('{broken')
  })

  it('无模型或双来源不猜线路，全停用不恢复原生派发', async () => {
    const { server, record, catalog } = await fixture()
    for (const parent of [
      record('missing', { ...gateway, model: null }),
      record('empty', { ...gateway, model: '' }),
      record('both', { ...gateway, provider }),
      record('bad-group', { ...gateway, platform: { ...platform, groupId: '1'.repeat(21) } }),
      record('bad-account', { ...gateway, platform: { ...platform, account: 'bad account' } }),
    ]) {
      expect(server.managesCodex(parent)).toBe(true)
      expect(await server.entry(parent)).toBeNull()
    }
    const parent = record('p', gateway)
    await invoke('delegation:set', { ...settings, templates: [{ ...template, enabled: false }] })
    expect(server.managesCodex(parent)).toBe(true)
    expect(await server.entry(parent)).toBeNull()
    expect(catalog).not.toHaveBeenCalled()
  })
})

describe('Codex 临时模板', () => {
  it.each([
    { source: template.source, parent: gateway, codexDispatch: 'gateway' },
    {
      source: { kind: 'custom', providerId: provider.id },
      parent: { ...gateway, platform: null, provider },
      codexDispatch: 'gateway',
    },
    { source: { kind: 'self' }, parent: { ...gateway, platform: null }, codexDispatch: 'all' },
  ] as const)(
    '无保存模板时只派往父会话的 $source.kind 模型并按原线路跟进',
    async ({ source, parent, codexDispatch }) => {
      const { ctx, connect, record, catalog, records, createSession, server } = await fixture()
      const config = { ...DEFAULT_DELEGATION_SETTINGS, codexDispatch }
      if (codexDispatch === 'all') await invoke('delegation:set', config)
      catalog.mockResolvedValue([{ ...options[0], source, inputModalities: ['text'] }])
      const client = await connect(record('p', { ...parent, permissionMode: 'full' }))
      expect(catalog).not.toHaveBeenCalled()
      const listed = await call(client, 'list_subagent_templates')
      expect(listed).toMatchObject([{ engine: 'codex', imageInput: false, audioInput: false }])
      expect(JSON.stringify(listed)).not.toMatch(/private-account|fixture-provider|test-model/)
      const templateId = listed[0].id
      expect(catalog).toHaveBeenCalledExactlyOnceWith(ctx, {
        ...config,
        templates: [expect.objectContaining({ id: templateId, model: parent.model, source, enabled: true })],
      })
      await expect(
        invoke('delegation:set', { ...config, templates: [{ ...template, id: templateId }] }),
      ).rejects.toThrow(/标识/)
      const task = await call(client, 'spawn_subagent', { prompt: '检查', templateId })
      expect(task).toMatchObject({ templateId, engine: 'codex', status: 'queued' })
      const child = records.get(task.sessionId)!
      expect(child).toMatchObject({
        delegationParentId: 'p',
        engine: 'codex',
        model: parent.model,
        platform: parent.platform,
        provider: source.kind === 'custom' ? provider : null,
        permissionMode: 'full',
        delegationPermission: 'inherit',
      })
      expect(server.managesCodex(child)).toBe(false)
      expect(await server.entry(child)).toBeNull()
      const taskId = task.id
      expect(await call(client, 'wait_subagent', { taskId, timeoutMs: 1 })).toMatchObject({ status: 'queued' })
      await call(client, 'stop_subagent', { taskId })
      expect(await call(client, 'send_subagent', { taskId, prompt: '继续' })).toMatchObject({
        templateId,
        sessionId: child.id,
        status: 'queued',
      })
      expect(createSession).toHaveBeenCalledOnce()
      expect(catalog).toHaveBeenCalledTimes(3)
      expect(await invoke('delegation:get')).toEqual(config)
    },
  )

  it('执行记录和存储线路不同不能派发，auto 降权后不能沿用授权跟进', async () => {
    const { ctx, connect, record, createSession, records } = await fixture()
    const parent = record('p', { ...gateway, permissionMode: 'auto' })
    const stored = { ...parent, platform: { ...platform, groupId: '77' } }
    Object.assign(ctx.engine!, { loaded: () => ({ record: stored }) })
    const client = await connect(parent)
    await call(client, 'spawn_subagent', { prompt: '不同线路' }, true)
    expect(createSession).not.toHaveBeenCalled()
    stored.platform = platform
    const task = await call(client, 'spawn_subagent', { prompt: '同线路' })
    expect(records.get(task.sessionId)).toMatchObject({
      delegationParentId: parent.id,
      permissionMode: 'auto',
      delegationPermission: 'inherit',
    })
    await call(client, 'stop_subagent', { taskId: task.id })
    const stopped = await call(client, 'read_subagent', { taskId: task.id })
    expect(stopped).toMatchObject({ status: 'stopped' })
    stored.permissionMode = 'ask'
    const follow = await call(client, 'send_subagent', { taskId: task.id, prompt: '降权' }, true)
    expect(follow.error).toBeTypeOf('string')
    expect(follow.error).toMatch(/自动审核.*询问模式.*重新派发/)
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(records.get(task.sessionId)?.permissionMode).toBe('auto')
    expect(await call(client, 'read_subagent', { taskId: task.id })).toEqual(stopped)
  })

  it('同名模型不能借用其他来源或账号，换组后旧模板和跟进失效，仍可查停', async () => {
    const { connect, record, catalog, createSession } = await fixture()
    const parent = record('p', gateway)
    const client = await connect(parent)
    const task = await call(client, 'spawn_subagent', { prompt: '自动选择' })
    const taskId = task.id
    parent.platform = { ...platform, groupId: '7' }
    expect(await call(client, 'list_subagent_templates')).toEqual([])
    await call(client, 'spawn_subagent', { prompt: '无匹配' }, true)
    expect(await call(client, 'read_subagent', { taskId })).toEqual(task)
    expect(await call(client, 'stop_subagent', { taskId })).toMatchObject({ status: 'stopped' })
    const other = { ...options[0], source: { kind: 'platform' as const, ...parent.platform } }
    catalog.mockResolvedValue([{ ...other, source: { ...other.source, account: 'other' } }])
    expect(await call(client, 'list_subagent_templates')).toEqual([])
    catalog.mockResolvedValue([other])
    const [current] = await call(client, 'list_subagent_templates')
    expect(current.id).not.toBe(task.templateId)
    await call(client, 'spawn_subagent', { prompt: '旧线路', templateId: task.templateId }, true)
    await call(client, 'send_subagent', { taskId, prompt: '换组' }, true)
    expect(createSession).toHaveBeenCalledOnce()
  })

  it('新增真实模板后仅选真实模板，原模板失效或全部停用时不再生成同路模板', async () => {
    const { connect, record, catalog, createSession, server } = await fixture()
    const parent = record('p', gateway)
    const client = await connect(parent)
    const first = await call(client, 'spawn_subagent', { prompt: '同路' })
    await call(client, 'stop_subagent', { taskId: first.id })
    await invoke('delegation:set', settings)
    await call(client, 'send_subagent', { taskId: first.id, prompt: '旧任务' }, true)
    catalog.mockResolvedValueOnce([])
    expect(await call(client, 'list_subagent_templates')).toEqual([])
    expect(await call(client, 'list_subagent_templates')).toMatchObject([{ id: template.id }])
    const saved = await call(client, 'spawn_subagent', { prompt: '原模板' })
    expect(saved.templateId).toBe(template.id)
    await invoke('delegation:set', { ...settings, templates: [{ ...template, enabled: false }] })
    expect(server.managesCodex(parent)).toBe(true)
    expect(await server.entry(parent)).not.toBeNull()
    expect(await call(client, 'list_subagent_templates')).toEqual([])
    expect(await call(client, 'list_subagent_attachments')).toEqual([])
    await call(client, 'spawn_subagent', { prompt: '已停用' }, true)
    await call(client, 'stop_subagent', { taskId: saved.id })
    await call(client, 'send_subagent', { taskId: saved.id, prompt: '禁止跟进' }, true)
    expect(createSession).toHaveBeenCalledTimes(2)
  })

  it('选模中换源、停用接管或新增停用模板，均拒绝派发并释放并发位', async () => {
    const { connect, record, catalog, createSession } = await fixture()
    const parent = record('p', gateway)
    const client = await connect(parent)
    const config = { ...DEFAULT_DELEGATION_SETTINGS, maxConcurrent: 1 }
    for (const revoke of [
      () => {
        parent.platform = { ...platform, account: 'changed' }
      },
      () => invoke('delegation:set', { ...config, codexDispatch: 'off' }),
      () => invoke('delegation:set', { ...config, templates: [{ ...template, enabled: false }] }),
    ]) {
      parent.platform = platform
      await invoke('delegation:set', config)
      catalog.mockImplementationOnce(async () => {
        await revoke()
        return options
      })
      await call(client, 'spawn_subagent', { prompt: '选择中' }, true)
    }
    expect(catalog).toHaveBeenCalledTimes(3)
    expect(createSession).not.toHaveBeenCalled()
    await invoke('delegation:set', config)
    await call(client, 'spawn_subagent', { prompt: '重新选择' })
    expect(createSession).toHaveBeenCalledOnce()
  })

  it('仅列本轮附件，重查同路模型输入能力，附件异步处理中撤权不泄露也不派发', async () => {
    const { connect, record, catalog, createSession } = await fixture()
    const parent = record('p', gateway)
    const client = await connect(parent)
    const metadata = { id: 'opaque', name: 'photo.png', kind: 'image' as const, bytes: 123 }
    const list = vi.spyOn(attachments, 'listDelegationAttachments').mockResolvedValue([metadata])
    const resolve = vi.spyOn(attachments, 'resolveDelegationAttachments').mockResolvedValue(resolved)
    catalog.mockResolvedValueOnce([])
    expect(await call(client, 'list_subagent_attachments')).toEqual([])
    expect(list).not.toHaveBeenCalled()
    expect(await call(client, 'list_subagent_attachments')).toEqual([metadata])
    const args = { prompt: '看图', attachmentIds: [metadata.id] }
    catalog.mockResolvedValueOnce([{ ...options[0], inputModalities: ['text'] }])
    expect((await call(client, 'spawn_subagent', args, true)).error).toMatch(/不支持/)
    resolve.mockResolvedValueOnce(resolved).mockImplementationOnce(async () => {
      parent.model = 'changed'
      return resolved
    })
    await call(client, 'spawn_subagent', args, true)
    expect(createSession).not.toHaveBeenCalled()
    parent.model = gateway.model
    const task = await call(client, 'spawn_subagent', args)
    await call(client, 'stop_subagent', { taskId: task.id })
    catalog.mockResolvedValueOnce([{ ...options[0], inputModalities: ['text'] }])
    expect((await call(client, 'send_subagent', { ...args, taskId: task.id }, true)).error).toMatch(/不支持/)
    list.mockImplementationOnce(async () => {
      await invoke('delegation:set', { ...DEFAULT_DELEGATION_SETTINGS, codexDispatch: 'off' })
      return [metadata]
    })
    expect(await call(client, 'list_subagent_attachments')).toEqual([])
    expect(await call(client, 'read_subagent', { taskId: task.id })).toMatchObject({ status: 'stopped' })
    expect(createSession).toHaveBeenCalledOnce()
  })
})

describe('pixelsky_delegation', () => {
  it('非接管会话默认关闭，只有本机支持的父会话挂载；准备入口和列工具不加载目录', async () => {
    const { server, owner, record, catalog, connect } = await fixture()
    expect(await server.entry(owner)).toBeNull()
    await invoke('delegation:set', { ...settings, templates: [{ ...template, enabled: false }] })
    expect(await server.entry(owner)).toBeNull()
    await invoke('delegation:set', settings)
    for (const excluded of [
      record('ssh-abc~remote'),
      record('wsl-abc~remote'),
      record('remote', { projectId: 'ssh-abc~project' }),
      record('dot', { engine: 'dot' }),
      record('omp', { engine: 'omp' }),
      record('archived', { archivedAt: 1 }),
      record('child', { delegationParentId: owner.id }),
    ]) {
      expect(await server.entry(excluded)).toBeNull()
      expect(await invoke('delegation:list', excluded.id)).toEqual([])
      await expect(invoke('delegation:stop', excluded.id, 'task')).rejects.toThrow()
    }
    const client = await connect()
    expect(client.getServerVersion()?.name).toBe(DELEGATION_SERVER_NAME)
    const { tools } = await client.listTools()
    expect(Object.fromEntries(tools.map(tool => [tool.name, tool.annotations?.readOnlyHint]))).toEqual({
      list_subagent_attachments: true,
      list_subagent_templates: true,
      list_subagents: true,
      read_subagent: true,
      wait_subagent: true,
      spawn_subagent: false,
      send_subagent: false,
      stop_subagent: false,
    })
    for (const name of ['spawn_subagent', 'send_subagent']) {
      expect(tools.find(tool => tool.name === name)?.inputSchema.properties?.attachmentIds).toMatchObject({
        type: 'array',
        minItems: 1,
        maxItems: 10,
        uniqueItems: true,
        items: { type: 'string' },
      })
    }
    expect(tools.every(tool => tool.inputSchema.additionalProperties === false)).toBe(true)
    expect(catalog).not.toHaveBeenCalled()
  })

  it('每个令牌只操作自己的任务，停用后仍能查停，不能再发起或续发', async () => {
    const { server, owner, sibling, connect, catalog, createSession, records } = await fixture()
    await invoke('delegation:set', settings)
    const first = await connect()
    const second = await connect(sibling)
    const task = await call(first, 'spawn_subagent', { prompt: '编译' })
    expect(catalog).toHaveBeenCalledTimes(1)
    expect(task).toMatchObject({ templateId: 'build', engine: 'codex', status: 'queued', result: '', error: null })
    expect(await server.entry(records.get(task.sessionId)!)).toBeNull()
    expect(await call(second, 'list_subagents')).toEqual([])
    const args = { taskId: task.id }
    for (const name of ['read_subagent', 'stop_subagent', 'wait_subagent', 'send_subagent']) {
      await call(second, name, name === 'send_subagent' ? { ...args, prompt: '越界' } : args, true)
    }
    await expect(invoke('delegation:stop', sibling.id, task.id)).rejects.toThrow()
    await invoke('delegation:set', DEFAULT_DELEGATION_SETTINGS)
    expect(await server.entry(sibling)).toBeNull()
    expect(await server.entry(owner)).not.toBeNull()
    expect(await call(first, 'list_subagent_templates')).toEqual([])
    expect(await call(first, 'read_subagent', args)).toEqual(task)
    expect(await call(first, 'stop_subagent', args)).toMatchObject({ status: 'stopped' })
    await call(first, 'spawn_subagent', { prompt: '再发' }, true)
    await call(first, 'send_subagent', { ...args, prompt: '再发' }, true)
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(catalog).toHaveBeenCalledTimes(1)
  })

  it('每次校验频道限制、父会话和模板可用性，选择失败给出操作提示，不透传异常', async () => {
    const { connect, catalog, owner, sessionMember, createSession, records } = await fixture()
    await invoke('delegation:set', settings)
    const client = await connect()
    const args = { prompt: '编译', templateId: template.id }
    for (const member of [{ isolated: true }, { tools: { mode: 'only', ids: [] } }]) {
      sessionMember.mockReturnValue(member)
      expect((await client.listTools()).tools).toEqual([])
      expect(await invoke('delegation:list', owner.id)).toEqual([])
      await call(client, 'spawn_subagent', args, true)
    }
    sessionMember.mockReturnValue(null)
    owner.permissionMode = 'plan'
    await call(client, 'spawn_subagent', args, true)
    expect(catalog).not.toHaveBeenCalled()
    owner.permissionMode = 'ask'
    catalog.mockResolvedValueOnce([])
    const error = await call(client, 'spawn_subagent', args, true)
    expect(error.error).toMatch(/list_subagent_templates.*templateId.*list_subagents/)
    catalog.mockRejectedValueOnce(new Error('raw secret private-account'))
    const failed = await call(client, 'list_subagent_templates', {}, true)
    expect(failed.error).not.toMatch(/raw|secret|private-account/)
    owner.delegationParentId = 'another'
    await call(client, 'spawn_subagent', args, true)
    records.delete(owner.id)
    await call(client, 'list_subagents', {}, true)
    expect(createSession).not.toHaveBeenCalled()
  })

  it('拒绝非法参数、额外路由字段，等待不超过 30 秒', async () => {
    const { connect, createSession } = await fixture()
    await invoke('delegation:set', settings)
    const client = await connect()
    for (const args of [
      {},
      { prompt: '' },
      { prompt: ' ' },
      { prompt: 1 },
      { prompt: 'a'.repeat(16_001) },
      { prompt: '任务', templateId: null },
      { prompt: '任务', templateId: '../file' },
      { prompt: '任务', parentId: 'other' },
      { prompt: '任务', path: '/private/input' },
      { prompt: '任务', dataBase64: 'aGVsbG8=' },
      { prompt: '任务', files: [] },
      { prompt: '任务', attachments: [] },
      { prompt: '任务', remote: true },
      { prompt: '任务', inputModalities: ['image', 'audio'] },
    ]) {
      await call(client, 'spawn_subagent', args, true)
    }
    await call(client, 'list_subagents', { parentId: 'other' }, true)
    expect(createSession).not.toHaveBeenCalled()
    const task = await call(client, 'spawn_subagent', { prompt: '编译' })
    const wait = vi.spyOn(DelegationService.prototype, 'wait').mockResolvedValue({ ...task, parentId: 'owner' })
    for (const timeoutMs of [null, -1, 0, 2.5, '20'])
      await call(client, 'wait_subagent', { taskId: task.id, timeoutMs }, true)
    expect(wait).not.toHaveBeenCalled()
    await call(client, 'wait_subagent', { taskId: task.id, timeoutMs: 80_000 })
    expect(wait).toHaveBeenCalledWith('owner', task.id, 30_000)
  })

  it('两个派发入口仅接受不重复的有界 opaque id，非法参数不交给附件解析或选模', async () => {
    const { connect, catalog } = await fixture()
    await invoke('delegation:set', settings)
    const client = await connect()
    const resolve = vi.spyOn(attachments, 'resolveDelegationAttachments')
    const invalid = [
      null,
      'id',
      [],
      [null],
      [1],
      [{}],
      [''],
      ['../private'],
      ['a~remote'],
      ['data:image/png;base64,AA=='],
      ['id', 'id'],
      ['a'.repeat(129)],
      Array.from({ length: 11 }, (_, index) => String(index)),
    ]
    for (const attachmentIds of invalid) {
      for (const name of ['spawn_subagent', 'send_subagent']) {
        const args = { prompt: '任务', attachmentIds, ...(name === 'send_subagent' && { taskId: 'task' }) }
        expect((await call(client, name, args, true)).error).toMatch(/attachmentIds/)
      }
    }
    await call(client, 'list_subagent_attachments', { parentId: 'sibling' }, true)
    expect(resolve).not.toHaveBeenCalled()
    expect(catalog).not.toHaveBeenCalled()
  })

  it('只返回本轮附件的安全元数据，停用、隔离和异步查找期间撤权均不泄露', async () => {
    const { connect, ctx, sessionMember, catalog } = await fixture()
    await invoke('delegation:set', settings)
    const client = await connect()
    const metadata = { id: 'opaque', name: 'photo.png', kind: 'image' as const, bytes: 123 }
    const entry = { ...metadata, name: 'C:\\private\\photo.png', path: '/private/photo.png', dataBase64: 'raw' }
    const list = vi.spyOn(attachments, 'listDelegationAttachments').mockResolvedValue([entry])
    expect(await call(client, 'list_subagent_attachments')).toEqual([metadata])
    expect(list).toHaveBeenCalledExactlyOnceWith(ctx.engine, 'owner')
    list.mockImplementationOnce(async () => {
      sessionMember.mockReturnValue({ isolated: true })
      return [entry]
    })
    const denied = await call(client, 'list_subagent_attachments', {}, true)
    expect(JSON.stringify(denied)).not.toMatch(/photo|private|opaque|raw/)
    await call(client, 'list_subagent_attachments', {}, true)
    sessionMember.mockReturnValue(null)
    await invoke('delegation:set', DEFAULT_DELEGATION_SETTINGS)
    expect(await call(client, 'list_subagent_attachments')).toEqual([])
    expect(list).toHaveBeenCalledTimes(2)
    expect(catalog).not.toHaveBeenCalled()
  })

  it('目录变动实时生效，图像不支持或复核时频道撤权不建子会话', async () => {
    const { connect, catalog, createSession, sessionMember } = await fixture()
    await invoke('delegation:set', { ...settings, templates: [{ ...template, inputModalities: ['image'] }] })
    const client = await connect()
    const resolve = vi.spyOn(attachments, 'resolveDelegationAttachments').mockResolvedValue(resolved)
    catalog.mockResolvedValue([{ ...options[0], inputModalities: ['text'] }])
    expect(await call(client, 'list_subagent_templates')).toMatchObject([{ imageInput: false, audioInput: false }])
    const args = { prompt: '看图', templateId: template.id, attachmentIds: ['opaque'] }
    expect((await call(client, 'spawn_subagent', args, true)).error).toMatch(/不支持.*list_subagent_templates/)
    expect(resolve).toHaveBeenCalledOnce()
    catalog.mockResolvedValue(options)
    resolve.mockResolvedValueOnce(resolved).mockImplementationOnce(async () => {
      sessionMember.mockReturnValue({ tools: {} })
      return resolved
    })
    await call(client, 'spawn_subagent', args, true)
    expect(resolve).toHaveBeenCalledTimes(3)
    expect(createSession).not.toHaveBeenCalled()
  })

  it('auto 子会话跟进重查同一目标，原线路撤销看图能力不能换到另一线路', async () => {
    const { connect, owner, catalog, records, createSession } = await fixture()
    owner.permissionMode = 'auto'
    const other = {
      ...options[0],
      id: 'other',
      source: { ...template.source, kind: 'platform' as const, groupId: '77', account: 'private-account' },
    }
    await invoke('delegation:set', { ...settings, templates: [template, other] })
    const client = await connect()
    const resolve = vi.spyOn(attachments, 'resolveDelegationAttachments').mockResolvedValue(resolved)
    const task = await call(client, 'spawn_subagent', {
      prompt: '看图',
      templateId: template.id,
      attachmentIds: ['opaque'],
    })
    expect(records.get(task.sessionId)).toMatchObject({ permissionMode: 'auto', platform: { groupId: '42' } })
    await call(client, 'stop_subagent', { taskId: task.id })
    catalog.mockResolvedValue([{ ...options[0], inputModalities: ['text'] }, other])
    const follow = { prompt: '再看', taskId: task.id, attachmentIds: ['opaque'] }
    expect((await call(client, 'send_subagent', follow, true)).error).toMatch(/不支持/)
    expect(resolve).toHaveBeenCalledTimes(3)
    expect(await call(client, 'read_subagent', { taskId: task.id })).toMatchObject({ status: 'stopped' })
    catalog.mockResolvedValue([...options, other])
    owner.permissionMode = 'ask'
    expect((await call(client, 'send_subagent', follow, true)).error).toMatch(/自动审核.*询问模式.*重新派发/)
    expect(await call(client, 'read_subagent', { taskId: task.id })).toMatchObject({ status: 'stopped' })
    owner.permissionMode = 'auto'
    expect(await call(client, 'send_subagent', follow)).toMatchObject({
      sessionId: task.sessionId,
      templateId: template.id,
    })
    expect(createSession).toHaveBeenCalledOnce()
    expect(catalog).toHaveBeenCalledTimes(4)
  })

  it('目录请求期间转为隔离会话也不能派发，且每次派发仅加载一次目录', async () => {
    const { connect, sessionMember, catalog, createSession } = await fixture()
    await invoke('delegation:set', settings)
    const client = await connect()
    catalog.mockImplementationOnce(async () => {
      sessionMember.mockReturnValue({ isolated: true })
      return options
    })
    await call(client, 'spawn_subagent', { prompt: '编译' }, true)
    expect(catalog).toHaveBeenCalledOnce()
    expect(createSession).not.toHaveBeenCalled()
  })

  it('只输出有界任务字段，隐藏账号、凭据和原始提示词', async () => {
    const { connect, owner } = await fixture()
    await invoke('delegation:set', settings)
    const client = await connect()
    const templates = await call(client, 'list_subagent_templates')
    expect(templates).toEqual([
      {
        id: 'build',
        name: '构建检查',
        engine: 'codex',
        description: '检查编译错误',
        imageInput: true,
        audioInput: false,
      },
    ])
    const task = await call(client, 'spawn_subagent', { prompt: 'hidden-prompt' })
    const privateText = 'private-account user@example.com Bearer sensitive sk-abcdefgh apiKey=hidden;'
    vi.spyOn(DelegationService.prototype, 'read').mockReturnValue({
      ...task,
      parentId: owner.id,
      prompt: 'hidden-prompt',
      result: privateText + '长'.repeat(20_000),
      error: privateText + '错'.repeat(800),
    })
    const reply = await call(client, 'read_subagent', { taskId: task.id })
    expect(JSON.stringify(reply)).not.toMatch(/private-account|example.com|sensitive|abcdefgh|hidden|parentId/)
    expect(reply.result.length).toBeLessThanOrEqual(16_000)
    expect(reply.error.length).toBeLessThanOrEqual(500)
  })
})

describe('调度 IPC', () => {
  it('本机 IPC 读写设置、查全目录、列出并停止任务，设置与任务变更都广播', async () => {
    const { ctx, owner, catalog, connect, broadcast } = await fixture()
    expect(handlers.size).toBe(5)
    for (const name of handlers.keys()) {
      expect(IPC_CONTRACT[name as IpcChannelName]).toEqual({ kind: 'invoke', route: 'local', trust: 'sender' })
    }
    expect(await invoke('delegation:get')).toEqual(DEFAULT_DELEGATION_SETTINGS)
    await expect(invoke('delegation:set', { ...settings, maxConcurrent: 0 })).rejects.toThrow()
    expect(broadcast).not.toHaveBeenCalled()
    expect(await invoke('delegation:set', settings)).toEqual(settings)
    expect(await invoke('delegation:get')).toEqual(settings)
    expect(await invoke('delegation:catalog')).toEqual(options)
    expect(catalog).toHaveBeenCalledWith(ctx)
    expect(broadcast).toHaveBeenCalledExactlyOnceWith('delegation:changed')
    const client = await connect()
    const task = await call(client, 'spawn_subagent', { prompt: '编译' })
    expect(await invoke('delegation:list', owner.id)).toMatchObject([{ id: task.id, parentId: owner.id }])
    const beforeStop = broadcast.mock.calls.length
    expect(beforeStop).toBeGreaterThanOrEqual(2)
    expect(await invoke('delegation:stop', owner.id, task.id)).toMatchObject({ status: 'stopped' })
    expect(broadcast.mock.calls.length).toBeGreaterThan(beforeStop)
    expect(broadcast.mock.calls.every(args => args.length === 1 && args[0] === 'delegation:changed')).toBe(true)
  })

  it('宿主恢复、事件和退出有隔离，异常不打断其他监听者', async () => {
    const recover = vi.spyOn(DelegationService.prototype, 'recover')
    vi.spyOn(DelegationService.prototype, 'event').mockImplementation(() => {
      throw new Error('事件失败')
    })
    const close = vi.spyOn(DelegationService.prototype, 'close')
    const { ctx, server } = await fixture()
    expect(recover).toHaveBeenCalledOnce()
    expect(ctx.hostListeners.size).toBe(1)
    for (const listener of ctx.hostListeners) expect(() => listener({ kind: 'sessions' } as HostEvent)).not.toThrow()
    await ctx.lifecycle.shutdown()
    server.close()
    expect(ctx.hostListeners.size).toBe(0)
    expect(close).toHaveBeenCalledOnce()
  })
})
