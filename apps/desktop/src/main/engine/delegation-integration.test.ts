import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CHAT_PROJECT_ID } from '@pixelsky/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { DelegationTask, DelegationTemplate } from '../../shared/types/delegation'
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
