import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_PROJECT_ID, ENGINES, type ApprovalRequest, type SessionRecord } from '@pixelsky/protocol'
import type { EngineAdapter, SessionContext } from '../src/adapter'
import { reviewOrAsk } from '../src/approval-review'
import type { EngineHostOptions } from '../src/host/context'
import { EngineHost } from '../src/host'
import { queueSettings } from '../src/queue'
import { makeTmp, removeTmp } from './helpers/tmp'

let root: string
let host: EngineHost
let runtime: ReturnType<typeof openHost>
const autoReviewTarget = { source: 'codex', model: null, groupId: null, providerId: null } as const
const request: ApprovalRequest = { requestId: 'review', kind: 'tool', title: '操作', itemId: null, alwaysScopes: [] }
const platform = { groupId: '7', account: 'user@example.test' }
const provider = { id: 'custom' }
const target = (parent: SessionRecord) => ({
  projectId: parent.projectId,
  delegationParentId: parent.id,
  engine: 'claude' as const,
  model: 'chosen',
})

function directory(name: string): string {
  const path = join(root, name)
  mkdirSync(path)
  return path
}

function openHost() {
  const sessions: SessionContext[] = []
  const update = vi.fn(async () => {})
  const interrupt = vi.fn(async () => {})
  const reviewApproval = vi.fn<NonNullable<EngineHostOptions['reviewApproval']>>().mockResolvedValue(null)
  const validateInput = vi.fn(async () => {})
  const adapter: EngineAdapter = {
    info: async () => ({ ...ENGINES.claude, status: 'ready', version: 'test', path: 'test', message: null }),
    createSession: context => ({
      send: () => sessions.push(context),
      interrupt,
      close: async () => {},
      answer: () => {},
      update,
    }),
  }
  host = new EngineHost({
    dataDir: join(root, 'data'),
    adapters: {
      claude: adapter,
      codex: { ...adapter, info: async () => ({ ...(await adapter.info()), ...ENGINES.codex }) },
    },
    emit: () => {},
    reviewApproval,
    validateInput,
    codexReviewPlan: record => {
      const selected = host.engineConfig().codex.autoReviewTarget
      return selected?.source === 'codex' && !record.provider
        ? { kind: 'native', model: selected.model }
        : { kind: 'external' }
    },
  })
  return { sessions, update, interrupt, reviewApproval, validateInput }
}

beforeEach(() => {
  root = makeTmp('delegation')
  runtime = openHost()
})

afterEach(async () => {
  await host.shutdown()
  removeTmp(root)
})

describe('独立委派会话', () => {
  it('只有 auto 父会话、显式共用目标和支持审核的引擎才能创建 auto 子会话，省略权限仍然询问', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'auto' })
    const options = { ...target(parent), permissionMode: 'auto' as const }
    await host.setEngineConfig('codex', { autoReviewModel: 'legacy' })
    expect(() => host.createSession(options)).toThrow('询问模式')
    await host.setEngineConfig('codex', { autoReviewTarget })
    for (const engine of ['codex', 'claude', 'pixel', 'antigravity'] as const)
      expect(host.createSession({ ...options, engine }).permissionMode).toBe('auto')
    expect(() => host.createSession({ ...options, engine: 'omp' })).toThrow('询问模式')
    const omp = host.createSession({ projectId, engine: 'omp' })
    expect(() => host.createSession(target(omp))).toThrow('父会话')
    const child = host.createSession(target(parent))
    expect(child.permissionMode).toBe('ask')
    await expect(host.update(child.id, { permissionMode: 'auto' })).rejects.toThrow('提升权限')
    await expect(host.update(child.id, { permissionMode: 'plan', planReturn: 'auto' })).rejects.toThrow('提升权限')
    for (const permissionMode of ['full', 'ask', 'edits'] as const) {
      await host.update(parent.id, { permissionMode })
      expect(() => host.createSession(options)).toThrow('询问模式')
    }
  })

  it('校验入队及跟进，即使父会话仍按旧权限运行，也按已经降权的设置拦住子会话', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const child = host.createSession({ ...target(parent), permissionMode: 'auto' })
    await host.send(parent.id, '派发')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(1))
    await host.update(parent.id, { permissionMode: 'plan' })
    expect(host.loaded(parent.id)?.record.permissionMode).toBe('plan')
    expect(host.record(parent.id)?.permissionMode).toBe('auto')
    expect(() => host.createSession(target(parent))).toThrow('父会话')
    await host.update(parent.id, { permissionMode: 'ask' })
    expect(host.loaded(parent.id)?.record.permissionMode).toBe('ask')
    expect(host.record(parent.id)?.permissionMode).toBe('auto')
    expect(host.createSession({ ...target(parent), permissionMode: 'ask' }).permissionMode).toBe('ask')
    await expect(host.send(child.id, '跟进')).rejects.toThrow('提升权限')
    expect(() => host.createSession({ ...target(parent), permissionMode: 'auto' })).toThrow('询问模式')
    await host.update(parent.id, { permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget: null })
    await expect(host.send(child.id, '目标已清除')).rejects.toThrow('提升权限')
    expect(host.open(child.id).queue).toHaveLength(0)
    await host.update(child.id, { permissionMode: 'ask' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    await expect(host.update(child.id, { permissionMode: 'auto' })).rejects.toThrow('提升权限')
    await host.send(child.id, '人工确认')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2))
    expect(runtime.sessions[1].record().permissionMode).toBe('ask')
  })

  it('入队后异步准备期间父会话降权，不向引擎发送', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id, permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const child = host.createSession({ ...target(parent), permissionMode: 'auto' })
    runtime.validateInput.mockImplementationOnce(async () => {
      await host.update(parent.id, { permissionMode: 'full' })
    })
    await host.send(child.id, '执行')
    await vi.waitFor(() => expect(host.open(child.id).queue[0]?.status).toBe('failed'))
    expect(runtime.sessions).toHaveLength(0)
  })

  it('父会话降权时停止不回调宿主的原生审核子轮次，不影响询问子会话', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id, permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const options = { ...target(parent), engine: 'codex' as const }
    const child = host.createSession({ ...options, permissionMode: 'auto' })
    const manual = host.createSession(options)
    await host.send(child.id, '自动审核')
    await host.send(manual.id, '人工确认')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2))
    await host.update(parent.id, { permissionMode: 'ask' })
    expect(runtime.interrupt).toHaveBeenCalledTimes(1)
    expect(host.open(child.id).queuePaused).toBe(true)
    expect(host.open(manual.id).queuePaused).not.toBe(true)
  })

  it.each([
    ['清空', null],
    ['更换模型', { ...autoReviewTarget, model: 'another' }],
    ['切换来源', { ...autoReviewTarget, source: 'claude' }],
  ] as const)('共用审核目标%s时只停止正在运行的原生自动审核子轮次', async (_change, next) => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const options = { ...target(parent), engine: 'codex' as const }
    const native = host.createSession({ ...options, permissionMode: 'auto' })
    const manual = host.createSession(options)
    const external = host.createSession({ ...options, provider, permissionMode: 'auto' })
    const idle = host.createSession({ ...options, permissionMode: 'auto' })
    for (const record of [parent, native, manual, external]) await host.send(record.id, '执行')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(4))

    await host.setEngineConfig('codex', { autoReviewTarget: { ...autoReviewTarget } })
    await host.setEngineConfig('codex', {
      autoReviewTarget: { ...autoReviewTarget, groupId: '7', providerId: 'ignored' },
    })
    await host.setEngineConfig('codex', { autoReviewModel: 'legacy' })
    await expect(
      host.setEngineConfig('codex', { autoReviewTarget: { ...autoReviewTarget, source: 'custom' } }),
    ).rejects.toThrow('自动审核模型不对')
    expect(runtime.interrupt).not.toHaveBeenCalled()

    await host.setEngineConfig('codex', { autoReviewTarget: next })
    expect(runtime.interrupt).toHaveBeenCalledTimes(1)
    expect(host.open(native.id).queuePaused).toBe(true)
    for (const record of [parent, manual, external, idle]) {
      expect(host.open(record.id).queuePaused).not.toBe(true)
      expect(host.record(record.id)?.permissionMode).toBe(record.permissionMode)
    }
  })

  it.each(['parent', 'target', 'changed'])('审核中撤销或变更授权 %s，迟到的允许交回人工', async change => {
    const parent = host.createSession({ projectId: host.addProject(root).id, permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const child = host.createSession({ ...target(parent), permissionMode: 'auto' })
    await host.send(child.id, '审核这一步')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(1))
    const context = runtime.sessions[0]
    runtime.reviewApproval.mockResolvedValueOnce('deny')
    await expect(context.reviewApproval!(request)).resolves.toBe('deny')
    expect(runtime.reviewApproval).toHaveBeenCalledWith(
      expect.objectContaining({ id: child.id }),
      request,
      '审核这一步',
    )
    const answer = vi.fn()
    let finish!: (decision: 'allow') => void
    runtime.reviewApproval.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)))
    reviewOrAsk(context, request, () => true, answer)
    if (change === 'parent') await host.update(parent.id, { permissionMode: 'ask' })
    else
      await host.setEngineConfig('codex', {
        autoReviewTarget: change === 'target' ? null : { ...autoReviewTarget, model: 'other' },
      })
    finish('allow')
    await vi.waitFor(() => expect(host.open(child.id).pending).toContainEqual(request))
    expect(answer).not.toHaveBeenCalled()
    if (change !== 'changed') {
      await expect(context.reviewApproval!(request)).resolves.toBeNull()
      expect(runtime.reviewApproval).toHaveBeenCalledTimes(2)
    }
  })

  it('审核子会话计划批准后只能恢复原档；父会话降权后改回询问，不能再升档', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id, permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const child = host.createSession({ ...target(parent), permissionMode: 'auto' })
    await host.send(child.id, '计划')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(1))
    const context = runtime.sessions[0]
    context.setPermissionMode('plan')
    expect(context.record()).toMatchObject({ permissionMode: 'plan', planReturn: 'auto' })
    context.setPermissionMode('ask')
    expect(context.record().permissionMode).toBe('auto')
    context.setPermissionMode('plan')
    await host.update(parent.id, { permissionMode: 'ask' })
    context.setPermissionMode('ask')
    expect(context.record()).toMatchObject({ permissionMode: 'ask', planReturn: null })
    context.setPermissionMode('auto')
    expect(context.record().permissionMode).toBe('ask')
  })

  it('重载后仍是独立子会话，不能再委派，不继承完全放行或改写默认值', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'full' })
    await host.setEngineConfig('claude', {
      defaults: { model: 'original', effort: 'low', permissionMode: 'full' },
      rememberChoices: true,
    })
    const defaults = host.defaults()
    const original = host.engineDefaults('claude')
    const child = host.createSession({ ...target(parent), effort: 'high', provider }, parent.cwd)
    expect(child.id).not.toBe(parent.id)
    expect(child).toMatchObject({ ...target(parent), permissionMode: 'ask', provider, engineSessionId: null })
    expect(host.open(child.id).items).toEqual([])
    await host.update(child.id, { title: '子任务', effort: 'max', model: 'chosen' })
    expect(host.defaults()).toEqual(defaults)
    expect(host.engineDefaults('claude')).toEqual(original)
    await host.shutdown()
    const { sessions, update } = openHost()
    expect(host.record(child.id)).toMatchObject({ ...target(parent), provider, title: '子任务' })
    expect(host.record(parent.id)).not.toHaveProperty('delegationParentId')
    expect(() => host.createSession(target(child))).toThrow('不能再创建')
    await host.send(child.id, '执行')
    await vi.waitFor(() => expect(sessions).toHaveLength(1))
    expect(sessions[0].record()).toMatchObject({ ...target(parent), provider, permissionMode: 'ask' })
    expect(() => host.answer(child.id, 'request', { type: 'allow_all' })).toThrow('不能提升权限')
    sessions[0].setPermissionMode('full')
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith({ permissionMode: 'ask' }))
    expect(host.record(child.id)?.permissionMode).toBe('ask')
    expect(host.engineDefaults('claude')).toEqual(original)
    const normal = host.createSession({ projectId, engine: 'claude', effort: 'high' })
    expect(normal).toMatchObject({ model: 'original', permissionMode: 'full' })
    expect(host.engineDefaults('claude').effort).toBe('high')
    await host.update(normal.id, { model: 'changed', platform })
    expect(host.engineDefaults('claude').model).toBe('changed')
    expect(host.record(normal.id)?.platform).toEqual(platform)
  })

  it('拒绝不存在、归档、跨项目的父会话以及不完整或提权的目标', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id })
    const options = target(parent)
    for (const delegationParentId of ['', 'missing'])
      expect(() => host.createSession({ ...options, delegationParentId })).toThrow('父会话')
    expect(() => host.createSession({ ...options, projectId: CHAT_PROJECT_ID })).toThrow('不属于')
    for (const model of [undefined, null, '', '   '])
      expect(() => host.createSession({ ...options, model })).toThrow('模型')
    expect(() => host.createSession({ ...options, engine: undefined })).toThrow('引擎')
    expect(() => host.createSession({ ...options, engine: 'dot' })).toThrow('引擎')
    expect(() => host.createSession({ ...options, permissionMode: 'full' })).toThrow('询问模式')
    expect(() => host.createSession({ ...options, provider, platform })).toThrow('额度来源')
    expect(() => host.createSession({ ...options, provider: { id: '' } })).toThrow('接口')
    expect(() => host.createSession({ ...options, platform: { ...platform, account: '' } })).toThrow('平台线路')
    await host.archiveSession(parent.id, true)
    expect(() => host.createSession(options)).toThrow('父会话')
    expect(host.sessions()).toHaveLength(1)
  })

  it('只规划、Dot 和已移除副本不能作为父会话', () => {
    const projectId = host.addProject(root).id
    const plan = host.createSession({ projectId, permissionMode: 'plan' })
    const dot = host.createSession({ projectId, engine: 'dot' })
    const removed = host.createSession({ projectId }, directory('removed'))
    removed.branch = {
      copyId: 'old',
      gitBranch: null,
      baseBranch: null,
      startCommit: null,
      startAfter: null,
      mergedAt: null,
      copyRemoved: true,
    }
    for (const parent of [plan, dot, removed]) expect(() => host.createSession(target(parent))).toThrow('父会话')
  })

  it('普通项目与副本都按父会话的目录快照，不引入新加的文件夹或同项目其他副本', () => {
    const project = host.addProject(directory('project'))
    const copy = directory('copy')
    const extra = directory('extra')
    const later = directory('later')
    const parent = host.createSession({ projectId: project.id })
    host.setProjectFolders(project.id, [extra])
    const copied = host.createSession({ projectId: project.id }, copy)
    host.setProjectFolders(project.id, [later])
    const child = host.createSession(target(parent), project.path)
    expect(child.cwd).toBe(project.path)
    expect(child.extraDirs).toBeUndefined()
    const other = host.createSession(target(copied))
    expect(other.cwd).toBe(copy)
    expect(other.extraDirs).toEqual([extra])
    expect(other.extraDirs).not.toBe(copied.extraDirs)
    expect(() => host.createSession(target(copied), project.path)).toThrow('工作目录')
    expect(() => host.createSession(target(parent), copy)).toThrow('工作目录')
    expect(host.createSession({ projectId: project.id }).extraDirs).toEqual([later])
  })

  it('无项目对话新建独立空目录，已有外部工作目录不替换成其他目录', () => {
    const parent = host.createSession({ projectId: CHAT_PROJECT_ID })
    const child = host.createSession({ ...target(parent), permissionMode: 'ask', rememberChoices: false }, parent.cwd)
    expect(child.cwd).toBe(join(root, 'data', 'chats', child.id))
    expect(child.cwd).not.toBe(parent.cwd)
    expect(existsSync(child.cwd)).toBe(true)
    expect(child.extraDirs).toBeUndefined()
    const imported = host.createSession({ projectId: CHAT_PROJECT_ID }, directory('external'))
    expect(host.createSession(target(imported)).cwd).toBe(imported.cwd)
    expect(() => host.createSession(target(parent), imported.cwd)).toThrow('工作目录')
  })

  it('更新与入队都不能绕开模板的引擎、模型、接口、线路或账号', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id })
    const child = host.createSession({ ...target(parent), platform })
    for (const patch of [
      { engine: 'codex' as const },
      { model: null },
      { model: 'other' },
      { platform: null },
      { platform: null, provider },
      { platform: { ...platform, groupId: '8' } },
      { platform: { ...platform, account: 'other@example.test' } },
    ]) {
      await expect(host.update(child.id, patch)).rejects.toThrow('不能更换')
      await expect(
        host.send(child.id, {
          text: '执行',
          clientMessageId: 'changed',
          settings: { ...queueSettings(child), ...patch },
        }),
      ).rejects.toThrow('不能更换')
    }
    await expect(host.update(child.id, { permissionMode: 'auto' })).rejects.toThrow('提升权限')
    await expect(host.update(child.id, { permissionMode: 'plan', planReturn: 'full' })).rejects.toThrow('提升权限')
    const custom = host.createSession({ ...target(parent), provider })
    await expect(host.update(custom.id, { provider: { id: 'other' } })).rejects.toThrow('不能更换')
    expect(host.open(child.id).queue).toHaveLength(0)
    expect(host.record(child.id)).toEqual(child)
  })

  it('恢复队列在派发前核对已存的设置，不用缺省来源替代指定接口', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id })
    const child = host.createSession({ ...target(parent), provider })
    await host.shutdown()
    const item = { id: 'old', text: '执行', status: 'queued', settings: { ...queueSettings(child), provider: null } }
    writeFileSync(join(root, 'data', 'sessions', child.id, 'queue.json'), JSON.stringify({ version: 1, items: [item] }))
    const { sessions } = openHost()
    host.resumeQueue(child.id)
    await vi.waitFor(() =>
      expect(host.open(child.id).queue[0]).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('不能更换'),
      }),
    )
    expect(sessions).toHaveLength(0)
    expect(host.record(child.id)?.provider).toEqual(provider)
  })
})
