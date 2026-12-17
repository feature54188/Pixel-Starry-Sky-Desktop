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
  it('新建委派子会话默认继承权限，auto 无显式目标可用且 OMP 降为 ask', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'auto' })
    const child = host.createSession({ ...target(parent), engine: 'codex' })
    expect(child).toMatchObject({ permissionMode: 'auto', delegationPermission: 'inherit' })
    await host.send(child.id, '使用默认审核')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(1))
    expect(runtime.sessions[0].record().permissionMode).toBe('auto')

    await host.setEngineConfig('codex', { autoReviewTarget })
    const options = { ...target(parent), permissionMode: 'auto' as const }
    for (const engine of ['codex', 'claude', 'pixel', 'antigravity'] as const)
      expect(host.createSession({ ...options, engine })).toMatchObject({
        permissionMode: 'auto',
        delegationPermission: 'inherit',
      })
    const omp = host.createSession({ ...target(parent), engine: 'omp' })
    expect(omp).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
    await expect(host.update(omp.id, { permissionMode: 'auto' })).rejects.toThrow('子会话引擎不支持自动审核')
    await expect(host.update(omp.id, { permissionMode: 'plan', planReturn: 'auto' })).rejects.toThrow(
      '子会话引擎不支持自动审核',
    )
    expect(() => host.createSession({ ...target(parent), permissionMode: 'full' })).toThrow(
      '子会话不能自行指定高于或不同于父会话的权限',
    )
    const nonDelegatingParent = host.createSession({ projectId, engine: 'omp' })
    expect(() => host.createSession(target(nonDelegatingParent))).toThrow('父会话')
    for (const permissionMode of ['full', 'ask', 'edits'] as const) {
      await host.update(parent.id, { permissionMode })
      expect(() => host.createSession(options)).toThrow('子会话不能自行指定高于或不同于父会话的权限')
    }
  })

  it('校验入队及跟进，父执行与保存权限冲突时子会话降为 ask，plan 仍禁止派发', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const child = host.createSession(target(parent))
    expect(child).toMatchObject({ permissionMode: 'auto', delegationPermission: 'inherit' })
    await host.send(parent.id, '派发')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(1))
    await host.update(parent.id, { permissionMode: 'plan' })
    expect(host.loaded(parent.id)?.record.permissionMode).toBe('plan')
    expect(host.record(parent.id)?.permissionMode).toBe('auto')
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
    expect(() => host.createSession(target(parent))).toThrow('父会话')
    await expect(host.send(child.id, '父会话处于 plan')).rejects.toThrow('父会话')

    await host.update(parent.id, { permissionMode: 'ask' })
    expect(host.loaded(parent.id)?.record.permissionMode).toBe('ask')
    expect(host.record(parent.id)?.permissionMode).toBe('auto')
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
    const askChild = host.createSession(target(parent))
    expect(askChild).toMatchObject({
      permissionMode: 'ask',
      delegationPermission: 'inherit',
    })
    await host.send(askChild.id, '以 ask 跟进')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2))
    expect(runtime.sessions[1].record().permissionMode).toBe('ask')

    await host.update(parent.id, { permissionMode: 'auto' })
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'auto', delegationPermission: 'inherit' })
    expect(host.record(askChild.id)).toMatchObject({ permissionMode: 'auto', delegationPermission: 'inherit' })
    await host.setEngineConfig('codex', { autoReviewTarget: null })
    const defaultAutoChild = host.createSession(target(parent))
    await host.send(defaultAutoChild.id, '使用默认审核')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(3))
    expect(runtime.sessions[2].record().permissionMode).toBe('auto')
    expect(host.open(defaultAutoChild.id).queue).toMatchObject([{ status: 'running' }])
  })

  it('入队后异步准备期间父会话权限变化，不向引擎发送旧请求', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id, permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const child = host.createSession({ ...target(parent), engine: 'codex' })
    runtime.validateInput.mockImplementationOnce(async () => {
      await host.update(parent.id, { permissionMode: 'full' })
    })
    await host.send(child.id, '执行')
    await vi.waitFor(() => expect(host.open(child.id).queue[0]?.status).toBe('failed'))
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'full', delegationPermission: 'inherit' })
    expect(runtime.sessions).toHaveLength(0)
  })

  it('父会话降权时停止不回调宿主的原生审核子轮次，不影响询问子会话', async () => {
    const parent = host.createSession({ projectId: host.addProject(root).id, permissionMode: 'auto' })
    await host.setEngineConfig('codex', { autoReviewTarget })
    const options = { ...target(parent), engine: 'codex' as const }
    const child = host.createSession({ ...options, permissionMode: 'auto' })
    const manual = host.createSession({ ...options, permissionMode: 'ask' })
    await host.send(child.id, '自动审核')
    await host.send(manual.id, '人工确认')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2))
    await host.update(parent.id, { permissionMode: 'ask' })
    expect(runtime.interrupt).toHaveBeenCalledTimes(1)
    expect(host.open(child.id).queuePaused).toBe(true)
    expect(host.open(manual.id).queuePaused).not.toBe(true)
  })

  it('Claude 实时降权失败时只中断跟随子会话，保留同父自选 full 子会话', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'full' })
    const child = host.createSession({ ...target(parent), engine: 'claude' })
    const custom = host.createSession({ ...target(parent), engine: 'claude' })
    await host.update(custom.id, { permissionMode: 'full' })
    expect(host.record(custom.id)).toMatchObject({ permissionMode: 'full', delegationPermission: 'custom' })

    await host.send(child.id, '跟随运行')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(1))
    await host.send(custom.id, '独立运行')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2))
    expect(runtime.sessions[0].record().permissionMode).toBe('full')
    expect(runtime.sessions[1].record().permissionMode).toBe('full')

    runtime.update.mockClear()
    runtime.update.mockRejectedValueOnce(new Error('实时降权失败'))
    await host.update(parent.id, { permissionMode: 'ask' })

    await vi.waitFor(() => expect(runtime.interrupt).toHaveBeenCalledTimes(1))
    expect(runtime.update.mock.calls).toEqual([[{ permissionMode: 'ask' }, true]])
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')
    expect(host.open(child.id).queuePaused).toBe(true)
    expect(host.record(custom.id)).toMatchObject({ permissionMode: 'full', delegationPermission: 'custom' })
    expect(runtime.sessions[1].record().permissionMode).toBe('full')
    expect(host.open(custom.id).queuePaused).not.toBe(true)
  })

  it('运行中的 Codex 子会话跟随和手动提权都只保存到下一轮', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'ask' })
    const child = host.createSession({ ...target(parent), engine: 'codex' })

    await host.send(child.id, '正在运行')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(1))
    runtime.update.mockClear()

    await host.update(parent.id, { permissionMode: 'edits' })
    expect(host.loaded(child.id)?.record).toMatchObject({
      permissionMode: 'edits',
      delegationPermission: 'inherit',
    })
    expect(host.record(child.id)?.permissionMode).toBe('ask')
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')

    runtime.sessions[0].setPermissionMode('ask')
    expect(host.loaded(child.id)?.record.permissionMode).toBe('edits')
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')
    runtime.sessions[0].setPermissionMode('edits')
    expect(host.loaded(child.id)?.record.permissionMode).toBe('edits')
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')
    await vi.waitFor(() => expect(runtime.update).toHaveBeenCalledTimes(1))
    runtime.update.mockClear()

    await host.update(child.id, { permissionMode: 'full' })
    expect(host.loaded(child.id)?.record).toMatchObject({
      permissionMode: 'full',
      delegationPermission: 'custom',
    })
    expect(host.record(child.id)?.permissionMode).toBe('ask')
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')
    expect(runtime.update).not.toHaveBeenCalled()
    expect(runtime.interrupt).not.toHaveBeenCalled()
    expect(host.open(child.id).queuePaused).not.toBe(true)

    runtime.sessions[0].setPermissionMode('ask')
    expect(host.loaded(child.id)?.record.permissionMode).toBe('full')
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')
    runtime.sessions[0].setPermissionMode('full')
    expect(host.loaded(child.id)?.record.permissionMode).toBe('full')
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')
    await vi.waitFor(() => expect(runtime.update).toHaveBeenCalledTimes(1))
    runtime.update.mockClear()

    const turnId = host.open(child.id).turnId!
    runtime.sessions[0].emit({
      type: 'turn_completed',
      turnId,
      outcome: 'completed',
      error: null,
    })
    await host.send(child.id, '下一轮运行')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2))
    expect(host.open(child.id).turnId).not.toBe(turnId)
    expect(host.record(child.id)?.permissionMode).toBe('full')
    expect(runtime.sessions[1].record().permissionMode).toBe('full')
    expect(host.loaded(child.id)?.record.delegationPermission).toBe('custom')
  })

  it('父会话降权时中断活动的 full Codex 子会话，但不影响独立会话', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'full' })
    const child = host.createSession({ ...target(parent), engine: 'codex' })
    const independent = host.createSession({ projectId, engine: 'codex', permissionMode: 'full' })

    await host.send(child.id, '正在运行')
    await host.send(independent.id, '独立运行')
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2))

    await host.update(parent.id, { permissionMode: 'ask' })
    expect(runtime.interrupt).toHaveBeenCalledTimes(1)
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
    expect(runtime.sessions[0].record().permissionMode).toBe('ask')
    expect(host.open(child.id).queuePaused).toBe(true)
    expect(host.record(independent.id)?.permissionMode).toBe('full')
    expect(host.open(independent.id).queuePaused).not.toBe(true)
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
    const manual = host.createSession({ ...options, permissionMode: 'ask' })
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

  it.each(['parent', 'target', 'changed'])('审核中撤销或变更授权 %s，丢弃迟到的允许', async change => {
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
    if (change === 'parent') {
      expect(host.record(child.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
      await expect(context.reviewApproval!(request)).resolves.toBeNull()
      expect(runtime.reviewApproval).toHaveBeenCalledTimes(2)
    } else {
      expect(host.record(child.id)).toMatchObject({ permissionMode: 'auto', delegationPermission: 'inherit' })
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

  it('主会话权限变化只同步跟随子项，自选可恢复跟随且不会载入历史', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, permissionMode: 'ask' })
    const custom = host.createSession(target(parent))
    const sibling = host.createSession({ ...target(parent), engine: 'codex' })
    expect(custom).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
    expect(sibling).toMatchObject({ permissionMode: 'ask', delegationPermission: 'inherit' })
    expect(host.loaded(sibling.id) ?? null).toBeNull()

    await host.update(custom.id, { permissionMode: 'ask' })
    expect(host.record(custom.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'custom' })
    await host.update(parent.id, { permissionMode: 'full' })
    expect(host.record(custom.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'custom' })
    expect(host.record(sibling.id)).toMatchObject({ permissionMode: 'full', delegationPermission: 'inherit' })
    expect(host.loaded(sibling.id) ?? null).toBeNull()

    await host.update(parent.id, { permissionMode: 'edits' })
    expect(host.record(custom.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'custom' })
    expect(host.record(sibling.id)).toMatchObject({ permissionMode: 'edits', delegationPermission: 'inherit' })
    await host.update(custom.id, { delegationPermission: 'inherit' })
    expect(host.record(custom.id)).toMatchObject({ permissionMode: 'edits', delegationPermission: 'inherit' })
    await expect(host.update(custom.id, { permissionMode: 'full', delegationPermission: 'inherit' })).rejects.toThrow()
    expect(host.record(custom.id)).toMatchObject({ permissionMode: 'edits', delegationPermission: 'inherit' })
    expect(host.loaded(sibling.id) ?? null).toBeNull()
  })

  it('重载后仍是独立子会话，可继承 full 或单独保存 ask，不能再委派或被引擎提权', async () => {
    const projectId = host.addProject(root).id
    const parent = host.createSession({ projectId, engine: 'codex', permissionMode: 'full' })
    await host.setEngineConfig('claude', {
      defaults: { model: 'original', effort: 'low', permissionMode: 'full' },
      rememberChoices: true,
    })
    const defaults = host.defaults()
    const original = host.engineDefaults('claude')
    const sameEngineChild = host.createSession({ ...target(parent), engine: 'codex' })
    expect(sameEngineChild).toMatchObject({ permissionMode: 'full', delegationPermission: 'inherit' })
    const child = host.createSession({ ...target(parent), effort: 'high', provider }, parent.cwd)
    expect(child.id).not.toBe(parent.id)
    expect(child).toMatchObject({
      ...target(parent),
      permissionMode: 'full',
      delegationPermission: 'inherit',
      provider,
      engineSessionId: null,
    })
    expect(host.open(child.id).items).toEqual([])
    await host.update(child.id, { permissionMode: 'ask' })
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'custom' })
    expect(host.record(sameEngineChild.id)).toMatchObject({
      permissionMode: 'full',
      delegationPermission: 'inherit',
    })
    await host.update(child.id, { title: '子任务', effort: 'max', model: 'chosen' })
    expect(host.defaults()).toEqual(defaults)
    expect(host.engineDefaults('claude')).toEqual(original)
    await host.shutdown()
    const { sessions, update } = openHost()
    expect(host.record(child.id)).toMatchObject({
      ...target(parent),
      provider,
      title: '子任务',
      permissionMode: 'ask',
      delegationPermission: 'custom',
    })
    expect(host.record(parent.id)).not.toHaveProperty('delegationParentId')
    expect(() => host.createSession(target(child))).toThrow('不能再创建')
    await host.send(child.id, '执行')
    await vi.waitFor(() => expect(sessions).toHaveLength(1))
    expect(sessions[0].record()).toMatchObject({
      ...target(parent),
      provider,
      permissionMode: 'ask',
      delegationPermission: 'custom',
    })
    expect(() => host.answer(child.id, 'request', { type: 'allow_all' })).toThrow('不能提升权限')
    sessions[0].setPermissionMode('full')
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith({ permissionMode: 'ask' }))
    expect(host.record(child.id)).toMatchObject({ permissionMode: 'ask', delegationPermission: 'custom' })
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
    expect(() => host.createSession({ ...options, permissionMode: 'full' })).toThrow(
      '子会话不能自行指定高于或不同于父会话的权限',
    )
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
    const userManaged = host.createSession(target(parent))
    await host.update(userManaged.id, { permissionMode: 'auto' })
    expect(host.record(userManaged.id)).toMatchObject({ permissionMode: 'auto', delegationPermission: 'custom' })
    await host.update(userManaged.id, { permissionMode: 'plan', planReturn: 'full' })
    expect(host.record(userManaged.id)).toMatchObject({
      permissionMode: 'plan',
      planReturn: 'full',
      delegationPermission: 'custom',
    })
    await expect(
      host.update(userManaged.id, { delegationPermission: 'inherit', permissionMode: 'ask' }),
    ).rejects.toThrow()
    await expect(host.update(userManaged.id, { delegationPermission: 'inherit', planReturn: 'ask' })).rejects.toThrow()
    await host.update(userManaged.id, { delegationPermission: 'inherit' })
    expect(host.record(userManaged.id)).toMatchObject({
      permissionMode: 'plan',
      planReturn: host.record(parent.id)?.permissionMode,
      delegationPermission: 'inherit',
    })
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
