import type { EngineHost } from '@pixelsky/engine'
import type { SessionRecord } from '@pixelsky/protocol'
import { expect, it, vi } from 'vitest'
import type { DelegationTemplate } from '../../../shared/types/delegation'
import type { Entry } from './records'
import { canDelegateAuto, createChild, matches, parentRecord } from './session'

const template: DelegationTemplate = {
  id: 'test',
  name: '检查',
  description: '',
  enabled: true,
  engine: 'claude',
  model: 'chosen',
  source: { kind: 'custom', providerId: 'project' },
}

const parent = {
  id: 'parent',
  projectId: 'project',
  engine: 'codex',
  permissionMode: 'auto',
  cwd: '/project',
} as SessionRecord
const autoReviewTarget = { source: 'claude', model: null, groupId: null, providerId: null }

function setup(selected: boolean) {
  const engineConfig = vi.fn(() => ({
    codex: { autoReviewTarget: selected ? autoReviewTarget : null, autoReviewModel: 'legacy' },
  }))
  const createSession = vi.fn((options: SessionRecord) => ({ ...options, id: 'child' }))
  const host = { engineConfig, createSession } as unknown as EngineHost
  return { host, engineConfig }
}

it.each(['omp', 'dot'] as const)('不能通过委派服务直接以 %s 或即将切换到它的会话为父', engine => {
  for (const record of [
    { ...parent, engine },
    { ...parent, nextEngine: engine },
  ]) {
    const host = { record: () => record } as unknown as EngineHost
    expect(() => parentRecord(host, parent.id, true)).toThrow('不能操作子任务')
  }
})

it.each(['execution', 'stored'])('父会话的 %s 权限是计划时拒绝派发和跟进，是询问时只创建询问子会话', side => {
  const { host } = setup(true)
  const changed = { ...parent }
  const execution = side === 'execution' ? changed : parent
  const stored = side === 'stored' ? changed : parent
  host.record = () => execution
  host.loaded = () => ({ record: stored }) as ReturnType<EngineHost['loaded']>
  const initial = parentRecord(host, parent.id, true)
  const previous = createChild(host, initial, template)
  expect(previous.permissionMode).toBe('auto')
  expect(canDelegateAuto(host, initial, previous)).toBe(true)
  for (const mode of ['ask', 'full', 'edits'] as const) {
    changed.permissionMode = mode
    const current = parentRecord(host, parent.id, true)
    expect(current.permissionMode).toBe('ask')
    expect(canDelegateAuto(host, parent, previous)).toBe(false)
    expect(createChild(host, current, template).permissionMode).toBe('ask')
    expect(createChild(host, parent, template).permissionMode).toBe('ask')
  }
  changed.permissionMode = 'plan'
  expect(() => parentRecord(host, parent.id, true)).toThrow('不能操作子任务')
  expect(parentRecord(host, parent.id)).toBe(execution)
  expect(canDelegateAuto(host, parent, previous)).toBe(false)
})

it('重新检查目标、父会话和子能力，不能沿用创建时的授权', () => {
  const { host, engineConfig } = setup(true)
  host.record = () => parent
  const child = createChild(host, parent, template)
  expect(canDelegateAuto(host, parent, { engine: 'codex' })).toBe(true)
  expect(canDelegateAuto(host, parent, { engine: 'omp' })).toBe(false)
  expect(canDelegateAuto(host, parent, { engine: 'dot' })).toBe(false)
  engineConfig.mockReturnValueOnce({ codex: { autoReviewTarget: null, autoReviewModel: 'legacy' } })
  expect(canDelegateAuto(host, parent, child)).toBe(false)
  host.record = () => null
  expect(canDelegateAuto(host, parent, child)).toBe(false)
})

it.each(['codex', 'claude', 'pixel', 'antigravity'] as const)(
  '显式目标允许 %s 子会话自动审核，模型和来源仍来自模板',
  engine => {
    const { host } = setup(true)
    const child = createChild(host, parent, { ...template, engine })
    expect(child).toMatchObject({
      engine,
      model: 'chosen',
      provider: { id: 'project' },
      permissionMode: 'auto',
      rememberChoices: false,
    })
    const entry = { task: { engine, model: template.model }, source: template.source } as Entry
    expect(matches(child, entry)).toBe(true)
    expect(matches({ ...child, provider: { id: 'another' } }, entry)).toBe(false)
    expect(matches({ ...child, permissionMode: 'full' }, entry)).toBe(false)
    const planning = { ...child, permissionMode: 'plan', planReturn: 'auto' } as const
    expect(matches(planning, entry)).toBe(false)
    expect(matches(planning, entry, true)).toBe(true)
    expect(matches({ ...planning, planReturn: 'edits' }, entry, true)).toBe(false)
  },
)

it('只有旧模型名、没有设置接口、非 auto 父或不支持审核的目标一律询问', () => {
  const { host, engineConfig } = setup(true)
  for (const permissionMode of ['ask', 'edits', 'full'] as const)
    expect(createChild(host, { ...parent, permissionMode }, template).permissionMode).toBe('ask')
  const omp = createChild(host, parent, { ...template, engine: 'omp' })
  expect(omp.permissionMode).toBe('ask')
  const entry = { task: { engine: 'omp', model: template.model }, source: template.source } as Entry
  expect(matches({ ...omp, permissionMode: 'auto' }, entry)).toBe(false)
  expect(engineConfig).not.toHaveBeenCalled()
  expect(createChild(setup(false).host, parent, template).permissionMode).toBe('ask')
  const minimal = { createSession: host.createSession } as EngineHost
  expect(createChild(minimal, parent, template).permissionMode).toBe('ask')
})
