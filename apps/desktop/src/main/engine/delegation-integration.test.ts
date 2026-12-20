import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CHAT_PROJECT_ID } from '@pixelsky/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { DelegationTask, DelegationTemplate } from '../../shared/types/delegation'
import * as delegation from '../core/delegation/service'
import { delegationFixture, listener, templates } from './delegation-fixtures.test-support'

type ToolTask = Pick<DelegationTask, 'id' | 'sessionId' | 'templateId' | 'engine' | 'status' | 'result' | 'error'>

async function call<Value = ToolTask>(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const content = result.content
  if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text')
    throw new Error(`${name} 没有返回单条文本`)
  if (result.isError) throw new Error(`${name}: ${content[0].text}`)
  return JSON.parse(content[0].text) as Value
}

const wait = (client: Client, taskId: string) => call(client, 'wait_subagent', { taskId, timeoutMs: 5000 })

async function configured() {
  const fixture = await delegationFixture()
  fixture.store.set({ ...fixture.store.get(), templates })
  return fixture
}

describe('跨引擎派遣：MCP 回环 → 会话宿主 → CLI 协议 → 任务结果', () => {
  it('默认无模板不挂入口，开启后同一父会话下一轮才收到工具', async () => {
    const { host, parent, server, store, connect, outcomes } = await delegationFixture()
    const record = parent('claude')
    expect(await server.entry(record)).toBeNull()
    await host.send(record.id, '普通对话')
    await vi.waitFor(() => expect(outcomes(record.id)).toEqual(['completed']), { timeout: 5000 })
    expect(host.sessions()).toHaveLength(1)
    expect(host.open(record.id).items).toContainEqual(
      expect.objectContaining({ kind: 'assistant', text: '收到：普通对话' }),
    )
    store.set({ ...store.get(), templates })
    const client = await connect(record)
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name).sort()).toEqual([
      'list_subagent_attachments',
      'list_subagent_templates',
      'list_subagents',
      'read_subagent',
      'send_subagent',
      'spawn_subagent',
      'stop_subagent',
      'wait_subagent',
    ])
    expect(await call(client, 'list_subagents')).toEqual([])
  })

  it('仅按本轮 id 选取图片和文本，Claude 收到原图；跟进不重发，跨会话和过期引用失效', async () => {
    const { host, parent, connect, startMediaTurn, claudeInputs, outcomes } = await configured()
    const owner = parent('codex')
    const client = await connect(owner)
    const sibling = await connect(parent('codex', owner.cwd))
    const { image, audio, note } = await startMediaTurn(owner)
    const listed = await call<{ id: string; kind: string }[]>(client, 'list_subagent_attachments')
    expect(listed).toEqual([
      { id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,128}$/), kind: 'image', name: image.name, bytes: image.bytes },
      { id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,128}$/), kind: 'audio', name: audio.name, bytes: audio.bytes },
      { id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,128}$/), kind: 'text', name: note.name, bytes: note.bytes },
    ])
    expect(JSON.stringify(listed)).not.toContain(audio.path)
    expect(listed[0].id).not.toBe(image.id)
    const args = { prompt: '文案校对', templateId: 'editor', attachmentIds: [listed[0].id] }
    await expect(call(sibling, 'spawn_subagent', args)).rejects.toThrow(/过期/)
    const task = await call(client, 'spawn_subagent', args)
    expect(await wait(client, task.id)).toMatchObject({ engine: 'claude', status: 'completed' })
    const follow = { taskId: task.id, prompt: '跟进' }
    await expect(call(client, 'send_subagent', { ...follow, attachmentIds: [listed[1].id] })).rejects.toThrow(/不支持/)
    await call(client, 'send_subagent', follow)
    expect(await wait(client, task.id)).toMatchObject({ sessionId: task.sessionId, status: 'completed' })
    await call(client, 'send_subagent', { ...follow, attachmentIds: [listed[2].id] })
    expect(await wait(client, task.id)).toMatchObject({ sessionId: task.sessionId, status: 'completed' })
    const sha256 = createHash('sha256').update(image.dataBase64, 'base64').digest('hex')
    expect(claudeInputs()).toMatchObject([
      { text: args.prompt, images: [{ bytes: image.bytes, mediaType: image.mediaType, sha256 }] },
      { text: follow.prompt, images: [] },
      { text: expect.stringContaining(note.text), images: [] },
    ])
    await host.interrupt(owner.id)
    await vi.waitFor(() => expect(outcomes(owner.id)).toEqual(['completed', 'interrupted']), { timeout: 5000 })
    expect(await call(client, 'list_subagent_attachments')).toEqual([])
    await expect(call(client, 'send_subagent', { ...follow, attachmentIds: args.attachmentIds })).rejects.toThrow(
      /过期/,
    )
    expect(outcomes(task.sessionId)).toEqual(['completed', 'completed', 'completed'])
    expect(host.sessions()).toHaveLength(3)
  }, 15000)

  it('音频先按能力选到 Astra，Codex 的两轮 turn/start 均是原生音频，绝不降级为路径文本', async () => {
    const { host, parent, connect, store, startMediaTurn, codexInputs } = await configured()
    store.set({ ...store.get(), templates: [...templates, listener] })
    const owner = parent('codex')
    const client = await connect(owner)
    const { image, audio } = await startMediaTurn(owner)
    const options = await call<{ id: string; audioInput: boolean }[]>(client, 'list_subagent_templates')
    expect(options.filter(item => item.audioInput).map(item => item.id)).toEqual([listener.id])
    const listed = await call<{ id: string; kind: string }[]>(client, 'list_subagent_attachments')
    const audioId = listed.find(item => item.kind === 'audio')!.id
    const imageId = listed.find(item => item.kind === 'image')!.id
    const args = { prompt: '文案校对', attachmentIds: [audioId] }
    await expect(call(client, 'spawn_subagent', { ...args, templateId: 'compiler' })).rejects.toThrow(/不支持/)
    expect(host.sessions()).toHaveLength(1)
    const task = await call(client, 'spawn_subagent', args)
    expect(await wait(client, task.id)).toMatchObject({ templateId: listener.id, status: 'completed' })
    expect(host.record(task.sessionId)).toMatchObject({ engine: listener.engine, model: listener.model })
    const follow = { taskId: task.id, prompt: '图音对照', attachmentIds: [imageId, audioId] }
    await call(client, 'send_subagent', follow)
    expect(await wait(client, task.id)).toMatchObject({ sessionId: task.sessionId, status: 'completed' })
    const [first, second] = codexInputs().slice(-2)
    for (const [parts, prompt] of [
      [first, args.prompt],
      [second, follow.prompt],
    ] as const) {
      expect(parts.filter(part => part.type === 'text').map(part => part.text)).toEqual([prompt])
      const sounds = parts.filter(part => part.type === 'localAudio')
      expect(sounds).toHaveLength(1)
      expect(sounds[0].path).not.toBe(audio.path)
      expect(readFileSync(sounds[0].path!)).toEqual(readFileSync(audio.path!))
    }
    expect(first.some(part => part.type === 'image')).toBe(false)
    expect(second).toContainEqual({ type: 'image', url: `data:${image.mediaType};base64,${image.dataBase64}` })
    expect(host.sessions()).toHaveLength(2)
    await host.interrupt(owner.id)
  }, 15000)

  it.each([
    { engine: 'codex', selected: templates[1], mode: '自动', args: {} },
    { engine: 'claude', selected: templates[0], mode: '显式', args: { templateId: 'compiler' } },
  ] as const)('$engine → $selected.engine：$mode 选择及双轮回收', async ({ engine, selected, args }) => {
    const { host, parent, server, service, connect, outcomes, checkLaunch } = await configured()
    const record = parent(engine)
    const client = await connect(record)
    const listed = await call<Pick<DelegationTemplate, 'id'>[]>(client, 'list_subagent_templates')
    expect(listed.map(template => template.id).sort()).toEqual(['compiler', 'editor'])
    const first = await call(client, 'spawn_subagent', { prompt: '文案校对第一轮', ...args })
    const taskId = first.id
    const identity = { id: taskId, sessionId: first.sessionId, templateId: selected.id, engine: selected.engine }
    expect(first).toMatchObject(identity)
    expect(await wait(client, taskId)).toMatchObject({
      ...identity,
      status: 'completed',
      result: '收到：文案校对第一轮',
      error: null,
    })
    const child = host.record(first.sessionId)!
    expect(child.id).not.toBe(record.id)
    expect(child).toMatchObject({
      delegationParentId: record.id,
      projectId: record.projectId,
      cwd: record.cwd,
      engine: selected.engine,
      model: selected.model,
      provider: selected.source.kind === 'custom' ? { id: selected.source.providerId } : null,
      platform: selected.source.kind === 'platform' ? { groupId: '42', account: 'test@example.invalid' } : null,
      permissionMode: 'ask',
    })
    checkLaunch(child)
    expect(await server.entry(child)).toBeNull()
    await expect(service.spawn(child.id, '文案校对')).rejects.toThrow()
    const sent = await call(client, 'send_subagent', { taskId, prompt: '第二轮' })
    expect(sent).toMatchObject(identity)
    expect(sent.result).not.toContain('第一轮')
    const next = { ...identity, status: 'completed', result: '收到：第二轮', error: null }
    expect(await wait(client, taskId)).toMatchObject(next)
    expect(await call(client, 'read_subagent', { taskId })).toMatchObject(next)
    expect(outcomes(child.id)).toEqual(['completed', 'completed'])
    expect(outcomes(record.id)).toEqual(['completed'])
    expect(host.sessions()).toHaveLength(2)
  })

  it('无项目对话也能从独立工作目录派遣', async () => {
    const { host, connect, checkLaunch } = await configured()
    const record = host.createSession({ projectId: CHAT_PROJECT_ID, engine: 'codex', permissionMode: 'ask' })
    const client = await connect(record)
    const task = await call(client, 'spawn_subagent', { prompt: '文案校对' })
    expect(await wait(client, task.id)).toMatchObject({ status: 'completed', result: '收到：文案校对' })
    const child = host.record(task.sessionId)!
    expect(child.cwd).not.toBe(record.cwd)
    expect(child.cwd).toBe(join(dirname(record.cwd), child.id))
    checkLaunch(child)
  })

  it('运行中的子任务跟随父会话置顶，确认归档后停止，恢复后可在原任务继续跟进', async () => {
    const { host, parent, connect, outcomes, codexInputs } = await configured()
    const owner = parent('claude')
    const client = await connect(owner)
    const { id: taskId, sessionId } = await call(client, 'spawn_subagent', { prompt: '编译检查缓停' })
    const identity = { id: taskId, sessionId, engine: 'codex' }
    await vi.waitFor(
      () => expect(host.open(sessionId).items.some(item => item.kind === 'assistant' && item.text)).toBe(true),
      { timeout: 5000 },
    )
    const { pinnedAt } = host.setSessionPinned(owner.id, true)
    expect(pinnedAt).toBeGreaterThan(0)
    expect(host.record(sessionId)).toMatchObject({ delegationParentId: owner.id, pinnedAt })

    await expect(host.archiveSession(owner.id, true)).rejects.toThrow('SESSION_RUNNING')
    for (const id of [owner.id, sessionId]) expect(host.record(id)).toMatchObject({ pinnedAt, archivedAt: null })
    expect(host.open(sessionId)).toMatchObject({ state: 'running', queuePaused: false })
    expect(outcomes(sessionId)).toEqual([])
    expect(await call(client, 'read_subagent', { taskId })).toMatchObject({ ...identity, status: 'running' })

    await host.archiveSession(owner.id, true, true)
    const archivedAt = host.record(owner.id)?.archivedAt
    expect(archivedAt).toBeGreaterThan(0)
    expect(host.record(sessionId)).toMatchObject({ delegationParentId: owner.id, pinnedAt, archivedAt })
    expect(host.open(sessionId)).toMatchObject({ state: 'idle', turnId: null, queue: [] })
    expect(outcomes(sessionId)).toEqual(['interrupted'])
    expect((await client.callTool({ name: 'read_subagent', arguments: { taskId } })).isError).toBe(true)

    await host.archiveSession(owner.id, false)
    for (const id of [owner.id, sessionId]) expect(host.record(id)).toMatchObject({ pinnedAt, archivedAt: null })
    expect(await call(client, 'list_subagents')).toMatchObject([{ ...identity, status: 'stopped' }])
    expect(host.open(sessionId)).toMatchObject({ state: 'idle', turnId: null, queue: [] })
    expect(codexInputs()).toHaveLength(1)
    await call(client, 'send_subagent', { taskId, prompt: '恢复后跟进' })
    expect(await wait(client, taskId)).toMatchObject({ ...identity, status: 'completed', result: '收到：恢复后跟进' })
    expect(outcomes(sessionId)).toEqual(['interrupted', 'completed'])
    expect(codexInputs()).toHaveLength(2)
    expect(host.sessions()).toHaveLength(2)
  }, 15000)

  it('同目录不同父会话不能互读或操作，停止只中断目标子会话', async () => {
    const { host, parent, connect, outcomes } = await configured()
    const owner = parent('claude')
    const sibling = parent('claude', owner.cwd)
    const first = await connect(owner)
    const second = await connect(sibling)
    const held = await call(first, 'spawn_subagent', { prompt: '编译检查缓停' })
    const taskId = held.id
    const streaming = (sessionId: string) =>
      vi.waitFor(
        () => expect(host.open(sessionId).items.some(item => item.kind === 'assistant' && item.text)).toBe(true),
        { timeout: 5000 },
      )
    await streaming(held.sessionId)
    expect(await call(second, 'list_subagents')).toEqual([])
    for (const [name, args] of [
      ['read_subagent', { taskId }],
      ['wait_subagent', { taskId, timeoutMs: 100 }],
      ['send_subagent', { taskId, prompt: '越界跟进' }],
      ['stop_subagent', { taskId }],
    ] as const) {
      expect((await second.callTool({ name, arguments: args })).isError, name).toBe(true)
    }
    expect(await call(first, 'wait_subagent', { taskId, timeoutMs: 10 })).toMatchObject({ status: 'running' })
    expect(await call(first, 'read_subagent', { taskId })).toMatchObject({ status: 'running' })
    const other = await call(second, 'spawn_subagent', { prompt: '编译检查慢' })
    await streaming(other.sessionId)
    expect(host.record(other.sessionId)?.cwd).toBe(sibling.cwd)
    expect(host.record(held.sessionId)?.cwd).toBe(owner.cwd)
    expect(outcomes(held.sessionId)).toEqual([])
    expect(await call(first, 'stop_subagent', { taskId })).toMatchObject({ id: taskId, status: 'stopped' })
    expect(await wait(second, other.id)).toMatchObject({ status: 'completed', result: '收到：编译检查慢' })
    await vi.waitFor(() => expect(outcomes(held.sessionId)).toEqual(['interrupted']), { timeout: 5000 })
    expect(outcomes(other.sessionId)).toEqual(['completed'])
    expect(await call(first, 'list_subagents')).toMatchObject([{ id: taskId, status: 'stopped' }])
    expect(await call(second, 'list_subagents')).toMatchObject([{ id: other.id, status: 'completed' }])
    const follow = await first.callTool({ name: 'send_subagent', arguments: { taskId: other.id, prompt: '越界跟进' } })
    expect(follow.isError).toBe(true)
  }, 15000)
})

const platform = { model: templates[0].model, platform: { groupId: '42', account: 'test@example.invalid' } }
const custom = { model: 'gpt-test-custom', provider: { id: 'fixture-codex' } }

describe('Codex 本机接管：真实设置、扩展和 CLI 启动', () => {
  it.each([platform, custom])(
    '$model 无模板时同线路独立派发，子进程不递归，结果可读并可跟进',
    async route => {
      const { host, codexParent, connect, launches, checkCodexDispatch, codexPid, store, checkLaunch, server } =
        await delegationFixture()
      const owner = codexParent(route)
      const client = await connect(owner)
      expect(launches.get(owner.id)?.codexDelegation).toBe('managed')
      checkCodexDispatch('managed')
      const listed = await call<{ id: string; engine: string }[]>(client, 'list_subagent_templates')
      expect(listed).toMatchObject([{ engine: 'codex' }])
      expect(JSON.stringify(listed)).not.toContain(platform.platform.account)
      expect(JSON.stringify(listed)).not.toContain(custom.provider.id)
      const task = await call(client, 'spawn_subagent', { templateId: listed[0].id, prompt: '第一轮核对' })
      const taskId = task.id
      expect(await wait(client, taskId)).toMatchObject({ status: 'completed', result: '收到：第一轮核对' })
      const child = host.record(task.sessionId)!
      expect(child).toMatchObject({
        engine: 'codex',
        delegationParentId: owner.id,
        model: owner.model,
        provider: owner.provider ?? null,
        platform: owner.platform ?? null,
        permissionMode: 'ask',
        delegationPermission: 'inherit',
      })
      expect(codexPid(owner.id)).not.toBe(codexPid(child.id))
      checkLaunch(child)
      expect(await server.entry(child)).toBeNull()
      const workerThread = checkCodexDispatch('worker')
      await call(client, 'send_subagent', { taskId, prompt: '跟进核对' })
      expect(await wait(client, taskId)).toMatchObject({ status: 'completed' })
      expect(checkCodexDispatch('worker')).toBe(workerThread)
      expect(await call(client, 'read_subagent', { taskId })).toMatchObject({
        sessionId: child.id,
        result: '收到：跟进核对',
      })
      expect(store.get().templates).toEqual([])
      expect(host.sessions()).toHaveLength(2)
    },
    15000,
  )

  it('父会话提权后子会话跟随、手动降权，再恢复继承', async () => {
    const { host, codexParent, connect, checkCodexDispatch } = await delegationFixture()
    const owner = codexParent(platform)
    const client = await connect(owner)
    await host.update(owner.id, { permissionMode: 'full' })
    expect(host.record(owner.id)?.permissionMode).toBe('full')

    const listed = await call<{ id: string }[]>(client, 'list_subagent_templates')
    const task = await call(client, 'spawn_subagent', {
      templateId: listed[0].id,
      prompt: '检查完整权限的继承',
    })
    expect(await wait(client, task.id)).toMatchObject({ status: 'completed' })

    const child = host.record(task.sessionId)!
    expect(child).toMatchObject({
      delegationParentId: owner.id,
      delegationPermission: 'inherit',
      permissionMode: 'full',
    })
    const thread = checkCodexDispatch('worker', 'full')

    await host.update(child.id, { permissionMode: 'ask', delegationPermission: 'custom' })
    expect(host.record(child.id)).toMatchObject({
      delegationPermission: 'custom',
      permissionMode: 'ask',
    })
    await call(client, 'send_subagent', { taskId: task.id, prompt: '按手动权限跟进' })
    expect(await wait(client, task.id)).toMatchObject({ status: 'completed' })
    expect(await call<{ sessionId: string }>(client, 'read_subagent', { taskId: task.id })).toMatchObject({
      sessionId: child.id,
    })
    expect(checkCodexDispatch('worker')).toBe(thread)

    await host.update(child.id, { delegationPermission: 'inherit' })
    expect(host.record(child.id)).toMatchObject({
      delegationPermission: 'inherit',
      permissionMode: 'full',
    })
    await call(client, 'send_subagent', { taskId: task.id, prompt: '恢复继承后跟进' })
    expect(await wait(client, task.id)).toMatchObject({ status: 'completed' })
    expect(await call<{ sessionId: string }>(client, 'read_subagent', { taskId: task.id })).toMatchObject({
      sessionId: child.id,
    })
    expect(checkCodexDispatch('worker', 'full')).toBe(thread)
  }, 15000)

  it('接管时保留额外目录、原有项目指令及逐次审批，调度说明单独传递', async () => {
    const { codexParent, connect, checkCodexDispatch } = await delegationFixture({ extraFolder: true })
    await connect(codexParent(platform))
    checkCodexDispatch('managed')
  })

  it('显式派给 Claude，审批留在子会话，批准后才能收回结果并跟进', async () => {
    const { host, codexParent, connect, checkLaunch, launches, checkCodexDispatch } = await configured()
    const owner = codexParent(platform)
    const client = await connect(owner)
    expect(launches.get(owner.id)?.codexDelegation).toBe('managed')
    checkCodexDispatch('managed')
    const listed = await call<{ id: string }[]>(client, 'list_subagent_templates')
    expect(listed.map(item => item.id).sort()).toEqual(['compiler', 'editor'])
    const task = await call(client, 'spawn_subagent', { templateId: 'editor', prompt: '写文件' })
    const taskId = task.id
    expect(await wait(client, taskId)).toMatchObject({ engine: 'claude', status: 'waiting' })
    expect(host.open(owner.id).pending).toEqual([])
    const child = host.open(task.sessionId)
    expect(child.pending).toHaveLength(1)
    expect(child.record.permissionMode).toBe('ask')
    expect(launches.get(task.sessionId)?.codexDelegation).toBeUndefined()
    await host.answer(task.sessionId, child.pending[0].requestId, { type: 'allow' })
    expect(await wait(client, taskId)).toMatchObject({ status: 'completed', result: '完成' })
    checkLaunch(host.record(task.sessionId)!)
    await call(client, 'send_subagent', { taskId, prompt: '复核文案' })
    expect(await wait(client, taskId)).toMatchObject({ status: 'completed' })
    expect(await call(client, 'read_subagent', { taskId })).toMatchObject({
      sessionId: task.sessionId,
      result: '收到：复核文案',
    })
  }, 15000)

  it('自有默认不接管，同一入口切换 all 和 off 均换进程并保留 MCP', async () => {
    const { parent, connect, launches, checkCodexDispatch, codexPid, store } = await configured()
    const owner = parent('codex')
    await connect(owner)
    const original = launches.get(owner.id)!
    expect(original.codexDelegation).toBeUndefined()
    const threadId = checkCodexDispatch('ordinary')
    expect(threadId).toBeTruthy()
    const first = codexPid(owner.id)
    store.set({ ...store.get(), codexDispatch: 'all' })
    await connect(owner)
    expect(launches.get(owner.id)?.codexDelegation).toBe('managed')
    expect(checkCodexDispatch('managed')).toBe(threadId)
    const second = codexPid(owner.id)
    expect(second).not.toBe(first)
    store.set({ ...store.get(), codexDispatch: 'off' })
    const client = await connect(owner)
    expect(codexPid(owner.id)).not.toBe(second)
    expect(launches.get(owner.id)?.key).toBe(original.key)
    expect(launches.get(owner.id)?.codexDelegation).toBeUndefined()
    expect(checkCodexDispatch('released')).toBe(threadId)
    expect(await call(client, 'list_subagents')).toEqual([])
  }, 15000)

  it.each(['omp', 'dot'] as const)(
    '排队 Codex 后切到 %s：旧队列项禁用派发，新引擎正常接手',
    async engine => {
      const { host, extensions, codexParent, launches, codexPid, checkCodexDispatch, codexInputs, outcomes } =
        await delegationFixture()
      const prepare = vi.spyOn(extensions, 'prepare')
      const { id } = codexParent(platform)
      await host.send(id, '首轮等待审批')
      await vi.waitFor(() => expect(host.open(id).pending).toHaveLength(1), { timeout: 5000 })
      const firstPid = codexPid(id)
      expect(launches.get(id)?.codexDelegation).toBe('managed')
      checkCodexDispatch('managed')
      await host.send(id, '排队的 Codex 消息等待审批')
      await host.update(id, { engine, model: null, platform: null })
      const snapshot = host.open(id)
      expect(snapshot.record).toMatchObject({ engine: 'codex', nextEngine: engine, platform: null })
      expect(snapshot.queue[1]).toMatchObject({ status: 'queued', settings: { engine: 'codex', ...platform } })
      await host.answer(id, snapshot.pending[0].requestId, { type: 'allow' })
      await vi.waitFor(
        () => {
          expect(outcomes(id)).toEqual(['completed'])
          expect(host.open(id).pending).toHaveLength(1)
        },
        { timeout: 5000 },
      )
      expect(prepare).toHaveBeenLastCalledWith(
        expect.objectContaining({ engine: 'codex', nextEngine: engine, ...platform }),
      )
      expect(codexInputs().at(-1)).toContainEqual(
        expect.objectContaining({ type: 'text', text: '排队的 Codex 消息等待审批' }),
      )
      expect(codexPid(id)).not.toBe(firstPid)
      checkCodexDispatch('unavailable')
      expect(launches.get(id)?.codexDelegation).toBe('unavailable')

      await host.send(id, '切换后的消息')
      await host.answer(id, host.open(id).pending[0].requestId, { type: 'allow' })
      await vi.waitFor(() => expect(outcomes(id)).toEqual(['completed', 'completed', 'completed']), { timeout: 5000 })
      expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ engine, nextEngine: null, platform: null }))
      expect(launches.get(id)?.codexDelegation).toBeUndefined()
      expect(launches.get(id)?.key).not.toContain('pixelsky_delegation')
      expect(host.open(id).record.engine).toBe(engine)
      expect(codexInputs()).toHaveLength(2)
    },
    15000,
  )

  it('下一轮不能委派时，归档、非本机、自有默认和 off 仍不接管', async () => {
    const { extensions, codexParent, server, store } = await delegationFixture()
    const entry = vi.spyOn(server, 'entry')
    const queued = { ...codexParent(platform), nextEngine: 'omp' as const }
    for (const record of [
      { ...queued, archivedAt: 1 },
      { ...queued, id: 'ssh-abc~other' },
      { ...queued, projectId: 'wsl-abc~other' },
      { ...queued, platform: null },
    ]) {
      expect((await extensions.prepare(record)).codexDelegation).toBeUndefined()
    }
    store.set({ ...store.get(), codexDispatch: 'off' })
    expect((await extensions.prepare(queued)).codexDelegation).toBeUndefined()
    expect(entry).not.toHaveBeenCalled()
  })

  it('本机服务构造失败仍关闭原生派发，off 保留原启动参数', async () => {
    const constructor = vi.spyOn(delegation, 'DelegationService').mockImplementationOnce(function () {
      throw new Error('fixture')
    })
    const { codexParent, runParent, checkCodexDispatch, store } = await delegationFixture().finally(() =>
      constructor.mockRestore(),
    )
    const owner = codexParent(platform)
    expect((await runParent(owner)).codexDelegation).toBe('unavailable')
    checkCodexDispatch('unavailable')
    store.set({ ...store.get(), codexDispatch: 'off' })
    expect((await runParent(owner)).codexDelegation).toBeUndefined()
    checkCodexDispatch('released')
  })

  it('频道尚未就绪时禁用派发，就绪后恢复；全停用不换线路或恢复原生', async () => {
    const { context, codexParent, runParent, checkCodexDispatch, connect, store } = await delegationFixture()
    const owner = codexParent(platform)
    const channels = context.channels
    context.channels = null
    const unavailable = await runParent(owner)
    expect(unavailable.codexDelegation).toBe('unavailable')
    checkCodexDispatch('unavailable')
    context.channels = channels
    await connect(owner)
    checkCodexDispatch('managed')
    store.set({ ...store.get(), templates: templates.map(template => ({ ...template, enabled: false })) })
    const disabled = await runParent(owner)
    expect(disabled.codexDelegation).toBe('unavailable')
    checkCodexDispatch('unavailable')
    store.set({ ...store.get(), codexDispatch: 'off' })
    expect((await runParent(owner)).codexDelegation).toBeUndefined()
    checkCodexDispatch('released')
  }, 15000)
})
