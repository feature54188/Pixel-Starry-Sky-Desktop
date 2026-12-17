import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EngineHost, type EngineAdapter, type SessionContext } from '@pixelsky/engine'
import { CHAT_PROJECT_ID, ENGINES, type HostEvent, type SessionRecord, type TurnOutcome } from '@pixelsky/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DelegationSettings, DelegationTask, DelegationTemplate } from '../../../shared/types/delegation'
import * as attachments from './attachments'
import { TaskRecords } from './records'
import { DelegationService } from './service'

const review: DelegationTemplate = {
  id: 'review',
  name: '审查',
  description: '检查实现',
  enabled: true,
  engine: 'claude',
  model: 'exact',
  source: { kind: 'custom', providerId: 'reviewer' },
}

interface Turn {
  context: SessionContext
  turnId: string
  messageId: string
  text: string
}

let directory: string
let host: EngineHost
let parent: SessionRecord
let service: DelegationService
let settings: DelegationSettings
let turns: Turn[]
let events: HostEvent[]
const choose = vi.fn(async (_prompt: string, _templateId?: string) => settings.templates[0])
const changed = vi.fn()
const answer = vi.fn()
const beforeInfo = vi.fn(async () => {})

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>(release => {
    resolve = release
  })
  return { resolve, promise }
}

function finish(turn: Turn, outcome: TurnOutcome = 'completed', error: string | null = null) {
  turn.context.emit({ type: 'turn_completed', turnId: turn.turnId, outcome, error })
}

function reply(turn: Turn, text: string) {
  turn.context.emit({
    type: 'item_completed',
    item: { kind: 'assistant', id: `reply-${turn.turnId}`, text, status: 'completed' },
  })
}

function approval(turn: Turn, requestId: string) {
  turn.context.emit({
    type: 'approval_request',
    request: { requestId, kind: 'tool', itemId: null, title: '请确认', alwaysScopes: [] },
  })
}

const adapter: EngineAdapter = {
  async info() {
    await beforeInfo()
    return { ...ENGINES.claude, status: 'ready', path: 'test', version: '1', message: null }
  },
  createSession(context) {
    let latest: Turn
    return {
      send(text, turnId, messageId) {
        latest = { context, turnId, messageId, text }
        turns.push(latest)
      },
      async interrupt() {
        finish(latest, 'interrupted')
      },
      async close() {},
      async update() {},
      answer,
    }
  },
}

function openHost() {
  return new EngineHost({
    dataDir: join(directory, 'engine'),
    adapters: { claude: adapter },
    reconnectDelays: [40],
    emit(event) {
      events.push(event)
      service.event(event)
    },
  })
}

function openService() {
  return new DelegationService({ host, directory, settings: () => settings, choose, changed })
}

async function restart() {
  service.close()
  await host.shutdown()
  host = openHost()
  service = openService()
  await service.recover()
}

async function started(task: DelegationTask, index = 0): Promise<Turn> {
  const matches = () => turns.filter(turn => turn.context.record().id === task.sessionId)
  await vi.waitFor(() => expect(matches()[index]).toBeDefined(), { interval: 5, timeout: 3000 })
  return matches()[index]
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'pixelsky-delegation-service-'))
  settings = { templates: [structuredClone(review)], maxConcurrent: 2, timeoutMinutes: 2 }
  turns = []
  events = []
  host = openHost()
  service = openService()
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  parent = host.createSession(
    { projectId: host.addProject(directory).id, engine: 'codex', permissionMode: 'full' },
    workspace,
  )
})

afterEach(async () => {
  service.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  await host.shutdown()
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
})

describe('独立子会话与任务归属', () => {
  it('使用副本目录、精确模型与来源，分别回收交错完成的任务，不改默认设置', async () => {
    const create = vi.spyOn(host, 'createSession')
    const first = await service.spawn(parent.id, '检查实现', 'review')
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: parent.projectId,
        delegationParentId: parent.id,
        rememberChoices: false,
        permissionMode: 'full',
        provider: { id: 'reviewer' },
        platform: null,
        model: 'exact',
        engine: 'claude',
      }),
      parent.cwd,
    )
    expect(create.mock.calls[0][0]).not.toHaveProperty('delegationPermission')
    settings.templates[0].source = { kind: 'platform', account: 'test@example.invalid', groupId: '42' }
    const second = await service.spawn(parent.id, '并行')
    const left = await started(first)
    const right = await started(second)
    expect(new Set([parent.id, first.sessionId, second.sessionId]).size).toBe(3)
    expect(left.context.record()).toMatchObject({
      cwd: parent.cwd,
      permissionMode: 'full',
      delegationPermission: 'inherit',
      provider: { id: 'reviewer' },
    })
    expect(right.context.record()).toMatchObject({
      permissionMode: 'full',
      delegationPermission: 'inherit',
      platform: { account: 'test@example.invalid', groupId: '42' },
    })
    const waiting = service.wait(parent.id, first.id, 1000)
    reply(left, '左')
    reply(right, '右')
    finish(right)
    expect(service.read(parent.id, first.id)).toMatchObject({ status: 'running', result: '' })
    finish(left)
    expect(await waiting).toMatchObject({ status: 'completed', result: '左' })
    expect(service.read(parent.id, second.id)).toMatchObject({ status: 'completed', result: '右' })
    expect(JSON.stringify(service.list(parent.id))).not.toContain('test@example.invalid')
    expect(host.open(parent.id).items).toEqual([])
  })

  it('原生无项目对话使用自己在 chats 下的子目录；项目外导入仍用原工作目录', async () => {
    const chat = host.createSession({ projectId: CHAT_PROJECT_ID })
    const first = await service.spawn(chat.id, '无项目')
    const child = host.record(first.sessionId)!
    expect(child.cwd).toBe(join(directory, 'engine', 'chats', child.id))
    expect(child.cwd).not.toBe(chat.cwd)
    finish(await started(first))
    const imported = host.createSession({ projectId: CHAT_PROJECT_ID }, parent.cwd)
    const other = await service.spawn(imported.id, '项目外')
    expect(host.record(other.sessionId)?.cwd).toBe(imported.cwd)
    finish(await started(other))
    await restart()
    const next = await service.send(chat.id, first.id, '跟进')
    expect(next.sessionId).toBe(child.id)
    finish(await started(next, 1))
    const record = host.record(child.id)!
    record.cwd = join(directory, 'engine', 'chats', 'another')
    expect(() => service.read(chat.id, first.id)).toThrow()
    record.cwd = join(directory, 'outside', child.id)
    await expect(service.send(chat.id, first.id, '拒绝')).rejects.toThrow()
  })

  it('跨引擎继承父权限，手动调整后独立跟进，恢复跟随时使用父会话当前权限', async () => {
    const claudeDefault = () =>
      host.createSession({ projectId: parent.projectId, engine: 'claude', rememberChoices: false }).permissionMode
    const originalDefault = claudeDefault()
    const task = await service.spawn(parent.id, '独立调整', 'review')
    const sibling = await service.spawn(parent.id, '保持跟随', 'review')
    const { id, sessionId } = task
    const first = await started(task)
    const other = await started(sibling)
    expect(parent.engine).toBe('codex')
    expect(first.context.record()).toMatchObject({
      engine: 'claude',
      delegationParentId: parent.id,
      delegationPermission: 'inherit',
      permissionMode: 'full',
    })
    expect(other.context.record()).toMatchObject({
      delegationParentId: parent.id,
      delegationPermission: 'inherit',
      permissionMode: 'full',
    })
    finish(first)
    reply(other, '兄弟任务结果')
    finish(other)
    const siblingResult = structuredClone(service.read(parent.id, sibling.id))
    expect(claudeDefault()).toBe(originalDefault)

    await host.update(sessionId, { permissionMode: 'ask' })
    expect(host.record(sessionId)).toMatchObject({ delegationPermission: 'custom', permissionMode: 'ask' })
    expect(host.record(parent.id)?.permissionMode).toBe('full')
    expect(host.record(sibling.sessionId)).toMatchObject({ delegationPermission: 'inherit', permissionMode: 'full' })
    expect(claudeDefault()).toBe(originalDefault)

    await host.update(parent.id, { permissionMode: 'edits' })
    expect(host.record(sessionId)).toMatchObject({ delegationPermission: 'custom', permissionMode: 'ask' })
    expect(host.record(sibling.sessionId)).toMatchObject({ delegationPermission: 'inherit', permissionMode: 'edits' })
    const independent = await service.send(parent.id, id, '按独立权限跟进')
    expect(independent).toMatchObject({ id, sessionId })
    const second = await started(independent, 1)
    expect(second.context.record()).toMatchObject({
      id: sessionId,
      delegationPermission: 'custom',
      permissionMode: 'ask',
    })
    finish(second)

    await host.update(sessionId, { delegationPermission: 'inherit' })
    expect(host.record(sessionId)).toMatchObject({ delegationPermission: 'inherit', permissionMode: 'edits' })
    const inherited = await service.send(parent.id, id, '按当前父权限跟进')
    expect(inherited).toMatchObject({ id, sessionId })
    const third = await started(inherited, 2)
    expect(third.context.record()).toMatchObject({
      id: sessionId,
      delegationPermission: 'inherit',
      permissionMode: 'edits',
    })
    finish(third)
    expect(host.record(parent.id)?.permissionMode).toBe('edits')
    expect(host.record(sibling.sessionId)).toMatchObject({ delegationPermission: 'inherit', permissionMode: 'edits' })
    expect(service.read(parent.id, sibling.id)).toEqual(siblingResult)
    expect(claudeDefault()).toBe(originalDefault)
  })

  it('跟进选模期间父权限从询问提升至完全访问，拒绝旧请求并保留此前结果', async () => {
    await host.update(parent.id, { permissionMode: 'ask' })
    const task = await service.spawn(parent.id, '第一轮', 'review')
    const first = await started(task)
    expect(first.context.record()).toMatchObject({ delegationPermission: 'inherit', permissionMode: 'ask' })
    reply(first, '此前的结果')
    finish(first)
    const previous = structuredClone(service.read(parent.id, task.id))
    expect(previous).toMatchObject({ status: 'completed', result: '此前的结果' })
    const file = join(directory, 'delegation-tasks.json')
    const saved = readFileSync(file, 'utf8')
    const send = vi.spyOn(host, 'send')
    const gate = deferred<DelegationTemplate>()
    choose.mockClear().mockReturnValueOnce(gate.promise)
    const follow = service.send(parent.id, task.id, '按询问权限发起的跟进')
    await vi.waitFor(() => expect(choose).toHaveBeenCalledTimes(1))
    await host.update(parent.id, { permissionMode: 'full' })
    gate.resolve(review)
    await expect(follow).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    expect(turns).toHaveLength(1)
    expect(service.read(parent.id, task.id)).toEqual(previous)
    expect(readFileSync(file, 'utf8')).toBe(saved)
    expect(host.record(task.sessionId)).toMatchObject({ delegationPermission: 'inherit', permissionMode: 'full' })

    const next = await service.send(parent.id, task.id, '按新权限重新跟进')
    expect(next).toMatchObject({ id: task.id, sessionId: task.sessionId })
    const second = await started(next, 1)
    expect(second.context.record()).toMatchObject({ delegationPermission: 'inherit', permissionMode: 'full' })
    finish(second)
  })

  it('拒绝子会话递归、跨父会话读写、计划模式、Dot、远端和已归档会话', async () => {
    const task = await service.spawn(parent.id, '任务')
    const turn = await started(task)
    const other = host.createSession({ projectId: parent.projectId })
    expect(service.list(other.id)).toEqual([])
    expect(() => service.read(other.id, task.id)).toThrow()
    await expect(service.wait(other.id, task.id, 1)).rejects.toThrow()
    await expect(service.stop(other.id, task.id)).rejects.toThrow()
    await expect(service.send(other.id, task.id, '越权')).rejects.toThrow()
    await expect(service.spawn(task.sessionId, '递归')).rejects.toThrow()
    await expect(service.spawn(`ssh-a~${parent.id}`, '远端')).rejects.toThrow()
    const dot = host.createSession({ projectId: parent.projectId, engine: 'dot' })
    await expect(service.spawn(dot.id, 'Dot')).rejects.toThrow()
    choose.mockResolvedValueOnce({ ...review, engine: 'dot' } as unknown as DelegationTemplate)
    await expect(service.spawn(parent.id, 'Dot 模板')).rejects.toThrow()
    await host.update(parent.id, { permissionMode: 'plan' })
    await expect(service.spawn(parent.id, '计划')).rejects.toThrow()
    finish(turn)
    await expect(service.send(parent.id, task.id, '计划')).rejects.toThrow()
    await host.update(parent.id, { permissionMode: 'ask' })
    await host.archiveSession(task.sessionId, true)
    await expect(service.send(parent.id, task.id, '归档')).rejects.toThrow()
    await host.archiveSession(parent.id, true)
    await expect(service.spawn(parent.id, '归档')).rejects.toThrow()
    expect(turns).toHaveLength(1)
  })

  it('跟进不能覆盖人工正在执行的轮次、冒认其他孩子或更换模板、权限与来源', async () => {
    const task = await service.spawn(parent.id, '任务')
    finish(await started(task))
    await host.send(task.sessionId, '手动')
    const manual = await started(task, 1)
    await expect(service.send(parent.id, task.id, '忙')).rejects.toThrow()
    await service.stop(parent.id, task.id)
    expect(host.open(task.sessionId).turnId).toBe(manual.turnId)
    reply(manual, '手动结果')
    finish(manual)
    expect(service.read(parent.id, task.id).result).toBe('')
    settings.templates[0].source = { kind: 'self' }
    await expect(service.send(parent.id, task.id, '模板已换')).rejects.toThrow()
    settings.templates[0] = structuredClone(review)
    const child = host.record(task.sessionId)!
    child.provider = null
    await expect(service.send(parent.id, task.id, '换源')).rejects.toThrow()
    child.provider = { id: 'reviewer' }
    expect(child.delegationPermission).toBe('inherit')
    child.permissionMode = 'edits'
    await expect(service.send(parent.id, task.id, '权限')).rejects.toThrow()
    child.permissionMode = 'full'
    child.delegationParentId = 'different'
    expect(() => service.read(parent.id, task.id)).toThrow()
    expect(turns).toHaveLength(2)
  })
})

describe('自动审核跟进', () => {
  it.each(['父会话降权', '清空审核目标'])('选模时%s，拒绝跟进且保留之前的完整结果', async change => {
    const autoReviewTarget = { source: 'codex', model: null, groupId: null, providerId: null } as const
    await host.setEngineConfig('codex', { autoReviewTarget })
    await host.update(parent.id, { permissionMode: 'auto' })
    const task = await service.spawn(parent.id, '第一轮')
    const first = await started(task)
    expect(first.context.record().permissionMode).toBe('auto')
    reply(first, '此前的结果')
    finish(first)
    const previous = service.read(parent.id, task.id)
    expect(previous).toMatchObject({ status: 'completed', result: '此前的结果' })
    const file = join(directory, 'delegation-tasks.json')
    const saved = readFileSync(file, 'utf8')
    const send = vi.spyOn(host, 'send')
    const gate = deferred<DelegationTemplate>()
    choose.mockClear().mockReturnValueOnce(gate.promise)
    const follow = service.send(parent.id, task.id, '不要覆盖')
    await vi.waitFor(() => expect(choose).toHaveBeenCalledTimes(1))
    if (change === '父会话降权') await host.update(parent.id, { permissionMode: 'ask' })
    else await host.setEngineConfig('codex', { autoReviewTarget: null })
    gate.resolve(review)
    await expect(follow).rejects.toThrow(/自动审核.*询问模式.*重新派发/)
    expect(send).not.toHaveBeenCalled()
    expect(service.read(parent.id, task.id)).toEqual(previous)
    expect(readFileSync(file, 'utf8')).toBe(saved)
    expect(host.record(task.sessionId)).toMatchObject({
      delegationPermission: 'inherit',
      permissionMode: change === '父会话降权' ? 'ask' : 'auto',
    })
    await host.update(task.sessionId, { permissionMode: 'ask' })
    expect(host.record(task.sessionId)).toMatchObject({ delegationPermission: 'custom', permissionMode: 'ask' })
    const next = await service.send(parent.id, task.id, '人工确认')
    expect(next.sessionId).toBe(task.sessionId)
    const confirmed = await started(next, 1)
    expect(confirmed.context.record()).toMatchObject({ delegationPermission: 'custom', permissionMode: 'ask' })
    finish(confirmed)
  })
})

describe('本轮附件委派', () => {
  const file = { id: 'note', name: 'note.txt', text: 'private-note', encoding: 'utf-8', bytes: 12, lines: 1 } as const
  const selected: Awaited<ReturnType<typeof attachments.resolveDelegationAttachments>> = {
    kinds: ['text'],
    files: [file],
  }

  it('无附件不解析，指定附件先解析再选模，复核后才发送且不写入任务记录', async () => {
    const resolve = vi.spyOn(attachments, 'resolveDelegationAttachments').mockResolvedValue(selected)
    const send = vi.spyOn(host, 'send')
    const first = await service.spawn(parent.id, '第一轮')
    finish(await started(first))
    expect(resolve).not.toHaveBeenCalled()
    expect(send.mock.calls[0][1]).toEqual({ text: '第一轮', clientMessageId: expect.any(String) })
    choose.mockClear()
    const follow = await service.send(parent.id, first.id, '追问', ['opaque'])
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(resolve).toHaveBeenNthCalledWith(1, host, parent.id, ['opaque'])
    expect(resolve).toHaveBeenNthCalledWith(2, host, parent.id, ['opaque'])
    expect(choose).toHaveBeenCalledExactlyOnceWith('追问', first.templateId, parent.id, ['text'])
    expect(choose.mock.invocationCallOrder[0]).toBeGreaterThan(resolve.mock.invocationCallOrder[0])
    expect(choose.mock.invocationCallOrder[0]).toBeLessThan(resolve.mock.invocationCallOrder[1])
    expect(send).toHaveBeenLastCalledWith(first.sessionId, {
      text: '追问',
      clientMessageId: expect.any(String),
      files: [file],
    })
    finish(await started(follow, 1))
    expect(readFileSync(join(directory, 'delegation-tasks.json'), 'utf8')).not.toMatch(/opaque|private-note|note.txt/)
    const last = await service.send(parent.id, first.id, '纯文本')
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[2][1]).toEqual({ text: '纯文本', clientMessageId: expect.any(String) })
    finish(await started(last, 2))
  })

  it('未授权先拒绝；选模期间过期不建会话、不派发并释放并发位', async () => {
    settings.maxConcurrent = 1
    const resolve = vi.spyOn(attachments, 'resolveDelegationAttachments')
    const expired = new Error('secret /private/file')
    resolve.mockRejectedValueOnce(expired)
    await expect(service.spawn(parent.id, '越权', undefined, ['wrong'])).rejects.toThrow(/过期/)
    expect(choose).not.toHaveBeenCalled()
    const gate = deferred<DelegationTemplate>()
    choose.mockReturnValueOnce(gate.promise)
    resolve.mockResolvedValueOnce(selected).mockRejectedValueOnce(expired)
    const pending = service.spawn(parent.id, '待选', undefined, ['old'])
    await vi.waitFor(() => expect(choose).toHaveBeenCalledOnce())
    await expect(service.spawn(parent.id, '抢占')).rejects.toThrow(/并发/)
    gate.resolve(review)
    await expect(pending).rejects.toThrow(/过期/)
    expect(service.list(parent.id)).toEqual([])
    expect(host.sessions()).toHaveLength(1)
    finish(await started(await service.spawn(parent.id, '继续')))
  })

  it('跟进复核时模板被停用或父会话变为只规划，原轮次保持不变', async () => {
    const task = await service.spawn(parent.id, '第一轮')
    finish(await started(task))
    const original = service.read(parent.id, task.id)
    const resolve = vi.spyOn(attachments, 'resolveDelegationAttachments')
    for (const revoke of [
      () => (settings.templates[0].enabled = false),
      () => host.update(parent.id, { permissionMode: 'plan' }),
    ]) {
      settings.templates[0].enabled = true
      resolve.mockResolvedValueOnce(selected).mockImplementationOnce(async () => {
        await revoke()
        return selected
      })
      await expect(service.send(parent.id, task.id, '不派发', ['note'])).rejects.toThrow()
      expect(service.read(parent.id, task.id)).toEqual(original)
    }
    expect(turns).toHaveLength(1)
  })
})

describe('轮次、审批与并发', () => {
  it('跟进保留任务和会话 ID，轮次与消息 ID 重置，迟到事件和旧消息更新不能覆盖新结果', async () => {
    const task = await service.spawn(parent.id, '第一轮')
    const first = await started(task)
    reply(first, '旧结果')
    finish(first)
    const stale = [...events]
    const follow = await service.send(parent.id, task.id, '第二轮')
    expect(follow).toMatchObject({ id: task.id, sessionId: task.sessionId, prompt: '第二轮', result: '', error: null })
    const second = await started(task, 1)
    expect(second.messageId).not.toBe(first.messageId)
    for (const event of stale) service.event(event)
    reply(first, '迟到的上一轮')
    finish(first)
    expect(service.read(parent.id, task.id)).toMatchObject({ status: 'running', result: '' })
    finish(second)
    expect(service.read(parent.id, task.id)).toMatchObject({ status: 'completed', result: '' })
    reply(second, '结束后的消息')
    expect(service.read(parent.id, task.id).result).toBe('')
  })

  it('等待最多 30 秒不误报完成；多次阻塞审批只由用户处理，全部解决后才恢复', async () => {
    const task = await service.spawn(parent.id, '需要审批')
    const turn = await started(task)
    vi.useFakeTimers()
    const wait = service.wait(parent.id, task.id, 90_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await wait).toMatchObject({ status: 'running' })
    const waiting = service.wait(parent.id, task.id, 1000)
    approval(turn, 'first')
    approval(turn, 'second')
    expect(await waiting).toMatchObject({ status: 'waiting' })
    turn.context.emit({ type: 'approval_resolved', requestId: 'second' })
    expect((await service.wait(parent.id, task.id, 500)).status).toBe('waiting')
    turn.context.emit({ type: 'approval_resolved', requestId: 'first' })
    expect(service.read(parent.id, task.id).status).toBe('running')
    expect(answer).not.toHaveBeenCalled()
    finish(turn)
  })

  it('引擎进入只规划模式仍保留审批，恢复后不自动批准或提权', async () => {
    const task = await service.spawn(parent.id, '先规划')
    const turn = await started(task)
    turn.context.setPermissionMode('plan')
    approval(turn, 'plan')
    expect(service.read(parent.id, task.id).status).toBe('waiting')
    service.close()
    service = openService()
    await service.recover()
    expect(service.read(parent.id, task.id).status).toBe('waiting')
    expect(answer).not.toHaveBeenCalled()
    turn.context.emit({ type: 'approval_resolved', requestId: 'plan' })
    turn.context.setPermissionMode('ask')
    finish(turn)
    expect(service.read(parent.id, task.id).status).toBe('completed')
  })

  it('全局并发在异步选择前占位，覆盖其他父会话、跟进、审批和选择失败', async () => {
    settings.maxConcurrent = 1
    const other = host.createSession({ projectId: parent.projectId })
    const gate = deferred<DelegationTemplate>()
    choose.mockReturnValueOnce(gate.promise)
    const pending = service.spawn(parent.id, '选择中')
    await expect(service.spawn(other.id, '抢占')).rejects.toThrow('并发')
    gate.resolve(review)
    const task = await pending
    const first = await started(task)
    approval(first, 'wait')
    await expect(service.spawn(other.id, '抢占')).rejects.toThrow('并发')
    finish(first)
    choose.mockRejectedValueOnce(new Error('private'))
    await expect(service.send(parent.id, task.id, '不可用')).rejects.not.toThrow('private')
    const follow = service.send(parent.id, task.id, '下一轮')
    await expect(service.send(parent.id, task.id, '重复')).rejects.toThrow()
    await expect(service.spawn(other.id, '抢占')).rejects.toThrow('并发')
    finish(await started(await follow, 1))
    const last = await service.spawn(other.id, '其他父会话')
    await expect(service.send(parent.id, task.id, '跟进')).rejects.toThrow('并发')
    finish(await started(last))
  })

  it('选择中父会话转只规划，或关闭服务，均不再创建或派发', async () => {
    const gate = deferred<DelegationTemplate>()
    choose.mockReturnValueOnce(gate.promise)
    const pending = service.spawn(parent.id, '选择中')
    await host.update(parent.id, { permissionMode: 'plan' })
    gate.resolve(review)
    await expect(pending).rejects.toThrow()
    await host.update(parent.id, { permissionMode: 'ask' })
    const closing = service.spawn(parent.id, '正在关闭')
    service.close()
    await expect(closing).rejects.toThrow()
    expect(host.sessions()).toHaveLength(1)
  })
})

describe('停止、超时和失败', () => {
  it('派发中撤回延迟至目标轮次启动，停止前保留并发位，不碰其他用户的轮次', async () => {
    settings.maxConcurrent = 1
    const gate = deferred<void>()
    beforeInfo.mockReturnValueOnce(gate.promise)
    const interrupt = vi.spyOn(host, 'interruptTurn')
    const broad = vi.spyOn(host, 'interrupt')
    const task = await service.spawn(parent.id, '启动中')
    expect(host.open(task.sessionId).queue[0].status).toBe('dispatching')
    const waiting = service.wait(parent.id, task.id, 1000)
    expect((await service.stop(parent.id, task.id)).status).toBe('stopped')
    expect((await waiting).status).toBe('stopped')
    expect(interrupt).not.toHaveBeenCalled()
    await expect(service.spawn(parent.id, '占位')).rejects.toThrow('并发')
    gate.resolve()
    const first = await started(task)
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(task.sessionId, first.turnId)
    expect(host.open(task.sessionId).state).toBe('idle')
    const next = await service.send(parent.id, task.id, '再试')
    const second = await started(next, 1)
    finish(first)
    expect(service.read(parent.id, task.id).status).toBe('running')
    finish(second)
    expect(broad).not.toHaveBeenCalled()
  })

  it('仅按当前消息 ID 撤销重连队列，不会继续派发或中断其他消息', async () => {
    const cancel = vi.spyOn(host, 'cancelQueued')
    const interrupt = vi.spyOn(host, 'interruptTurn')
    const task = await service.spawn(parent.id, '排队')
    const first = await started(task)
    finish(first, 'failed', 'ECONNRESET')
    expect(service.read(parent.id, task.id).status).toBe('queued')
    await service.stop(parent.id, task.id)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(task.sessionId, first.messageId)
    expect(host.open(task.sessionId).queue).toEqual([])
    expect(interrupt).not.toHaveBeenCalled()
    expect(service.read(parent.id, task.id).status).toBe('stopped')
  })

  it('失败后真实宿主自动重连接续，取重连轮次的回复，不提前结束', async () => {
    const task = await service.spawn(parent.id, '重连')
    const first = await started(task)
    reply(first, '尚未完成')
    finish(first, 'failed', 'ECONNRESET')
    const second = await started(task, 1)
    expect(second.messageId).toMatch(`${first.messageId}-reconnect-`)
    expect(service.read(parent.id, task.id)).toMatchObject({ status: 'running', result: '' })
    reply(second, '已完成')
    finish(second)
    expect(service.read(parent.id, task.id)).toMatchObject({ status: 'completed', result: '已完成' })
  })

  it('审批中达到任务超时，只中断匹配的轮次一次，延迟完成不覆盖超时', async () => {
    vi.useFakeTimers()
    const interrupt = vi.spyOn(host, 'interruptTurn')
    const task = await service.spawn(parent.id, '超时')
    const turn = await started(task)
    approval(turn, 'ask')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(task.sessionId, turn.turnId)
    finish(turn)
    expect(await service.stop(parent.id, task.id)).toMatchObject({ status: 'timed_out', result: '' })
    expect(answer).not.toHaveBeenCalled()
  })

  it('入队拒绝、引擎启动错误、轮次失败都安全收尾并释放并发位', async () => {
    settings.maxConcurrent = 1
    vi.spyOn(host, 'send').mockRejectedValueOnce(new Error('private send'))
    const task = await service.spawn(parent.id, '入队失败')
    expect(task.status).toBe('failed')
    beforeInfo.mockRejectedValueOnce(new Error('private info'))
    await service.send(parent.id, task.id, '启动失败')
    const failed = await service.wait(parent.id, task.id, 1000)
    expect(failed.status).toBe('failed')
    const retry = await service.send(parent.id, task.id, '本轮失败')
    const turn = await started(retry)
    reply(turn, '不应算完成')
    finish(turn, 'failed', 'private turn')
    const result = service.read(parent.id, task.id)
    expect(result).toMatchObject({ status: 'failed', result: '' })
    expect(JSON.stringify([task, failed, result])).not.toContain('private')
    expect(readFileSync(join(directory, 'delegation-tasks.json'), 'utf8')).not.toContain('private')
  })
})

describe('退出、重启和记录异常', () => {
  it('构造完成但还未 recover 时，仍能关联在途轮次的事件并精确停止', async () => {
    const task = await service.spawn(parent.id, '恢复前完成')
    const other = await service.spawn(parent.id, '恢复前停止')
    const first = await started(task)
    const second = await started(other)
    service.close()
    service = openService()
    reply(first, '已完成')
    finish(first)
    const interrupt = vi.spyOn(host, 'interruptTurn')
    await service.stop(parent.id, other.id)
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(other.sessionId, second.turnId)
    await service.recover()
    expect(service.read(parent.id, task.id)).toMatchObject({ status: 'completed', result: '已完成' })
    expect(service.read(parent.id, other.id)).toMatchObject({ status: 'stopped', result: '' })
  })

  it('关闭解除等待，重连同一宿主恢复审批、沿用原截止时间且不重发', async () => {
    const task = await service.spawn(parent.id, '审批')
    const turn = await started(task)
    const waiting = service.wait(parent.id, task.id, 30_000)
    service.close()
    expect((await waiting).status).toBe('running')
    approval(turn, 'request')
    service = openService()
    await Promise.all([service.recover(), service.recover()])
    expect(service.read(parent.id, task.id).status).toBe('waiting')
    expect(turns).toHaveLength(1)
    service.close()
    vi.spyOn(Date, 'now').mockReturnValue(task.updatedAt + 120_001)
    service = openService()
    await service.recover()
    expect(service.read(parent.id, task.id).status).toBe('timed_out')
    expect(turns).toHaveLength(1)
  })

  it('真正重启后按本轮证据找回漏收的完成事件；不把上次成功当成本次成功', async () => {
    const task = await service.spawn(parent.id, '第一轮')
    const turn = await started(task)
    service.close()
    reply(turn, '第一轮结论')
    finish(turn)
    await restart()
    expect(service.read(parent.id, task.id)).toMatchObject({ status: 'completed', result: '第一轮结论' })
    const next = await service.send(parent.id, task.id, '第二轮')
    const pending = await started(next, 1)
    reply(pending, '只有片段')
    await restart()
    expect(service.read(parent.id, task.id)).toMatchObject({ status: 'failed', result: '' })
    expect(host.open(task.sessionId).queue[0].status).toBe('uncertain')
    expect(turns).toHaveLength(2)
  })

  it('重启留下的暂停队列按原 ID 撤销，不恢复引擎派发', async () => {
    const task = await service.spawn(parent.id, '排队')
    finish(await started(task), 'failed', 'ECONNRESET')
    await restart()
    expect(service.read(parent.id, task.id).status).toBe('stopped')
    expect(host.open(task.sessionId).queue).toEqual([])
    expect(turns).toHaveLength(1)
  })

  it('有界历史只淘汰最旧的终态，不挤掉在途任务', async () => {
    const task = await service.spawn(parent.id, '保留')
    await started(task)
    service.close()
    const records = new TaskRecords(directory)
    const current = records.entries.get(task.id)!
    for (let index = 0; index < 130; index++) {
      records.start({
        ...current,
        task: { ...current.task, id: `task-${index}`, sessionId: `session-${index}`, status: 'completed' },
      })
    }
    const loaded = new TaskRecords(directory)
    expect(loaded.entries.size).toBe(128)
    expect(loaded.entries.has(task.id)).toBe(true)
    expect(loaded.entries.has('task-0')).toBe(false)
    expect(loaded.entries.has('task-129')).toBe(true)
  })

  it.each(['{broken', '{}', '[null]'])('记录损坏时局部停用，不覆盖原文件 %s', async contents => {
    service.close()
    const file = join(directory, 'delegation-tasks.json')
    writeFileSync(file, contents)
    service = openService()
    await service.recover()
    await expect(service.spawn(parent.id, '不可派发')).rejects.toThrow('不可用')
    const normal = host.createSession({ projectId: parent.projectId, engine: 'claude' })
    await host.send(normal.id, '独立消息')
    await vi.waitFor(() => expect(turns).toHaveLength(1))
    finish(turns[0])
    service.close()
    expect(readFileSync(file, 'utf8')).toBe(contents)
    expect(host.open(normal.id).record.lastOutcome).toBe('completed')
  })

  it('通知、事件读取、落盘异常不传播给引擎，大回复截断且调用方不能修改内部记录', async () => {
    changed.mockImplementation(() => {
      throw new Error('通知失败')
    })
    const task = await service.spawn(parent.id, '输出')
    const turn = await started(task)
    const open = vi.spyOn(host, 'open').mockImplementationOnce(() => {
      throw new Error('快照失败')
    })
    expect(() => approval(turn, 'request')).not.toThrow()
    expect(open).toHaveBeenCalled()
    turn.context.emit({ type: 'approval_resolved', requestId: 'request' })
    mkdirSync(join(directory, 'delegation-tasks.json.tmp'))
    reply(turn, '字'.repeat(100_000))
    expect(() => finish(turn)).not.toThrow()
    const result = service.read(parent.id, task.id)
    expect(result.result).toHaveLength(16_000)
    expect(result.result.endsWith('…')).toBe(true)
    result.result = '改写'
    expect(service.list(parent.id)[0].result).not.toBe('改写')
    expect(host.open(task.sessionId).record.lastOutcome).toBe('completed')
  })
})
