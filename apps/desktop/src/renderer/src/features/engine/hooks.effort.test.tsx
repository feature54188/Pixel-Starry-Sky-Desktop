import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EFFORT_PANEL_FACTORY,
  ENGINES,
  supportsPersistentEffort,
  type Effort,
  type EngineCatalog,
  type PermissionMode,
} from '@pixelsky/protocol'
import { useComposerController, type ComposerController } from './hooks'

const astra = 'gpt-6.3-astra'
const other = 'gpt-6.2-astra'
const previous = ENGINES.codex.caps.efforts
const supported: Effort[] = [...previous, 'persistent']
const bridge = vi.hoisted(() => ({
  createSession: vi.fn().mockResolvedValue({ id: 'new' }),
  updateSession: vi.fn().mockResolvedValue(undefined),
  send: vi.fn().mockResolvedValue(undefined),
  setConfig: vi.fn().mockResolvedValue(undefined),
}))

let catalog: EngineCatalog | null
let defaults: { model: string | null; effort: Effort }
let route: { source: string; selfModel: string | null; model?: string; customModel?: string }
let record: {
  id: string
  engine: 'codex'
  model: string | null
  effort: Effort | null
  delegationParentId?: string
  delegationPermission?: 'inherit' | 'custom'
}
let sessions: Array<{ record: { id: string; permissionMode?: PermissionMode } }> | undefined
let empty: boolean
let report: { model: string | null; efforts: Effort[] } | undefined

vi.mock('@/data', () => ({ isDemo: false }))
vi.mock('@/data/demo', () => ({ demo: () => ({}) }))
vi.mock('@/features/machines/store', () => ({ getMachines: () => ({ currentId: 'local' }) }))
vi.mock('@/features/panes/store', () => ({ notify: vi.fn() }))
vi.mock('./catalog', () => ({ useEngineCatalog: () => catalog }))
vi.mock('./store', () => ({
  bridge,
  getEngineState: () => ({ currentProjectId: 'project' }),
  useEngineState: (select: (state: unknown) => unknown) =>
    select({
      ...(sessions ? { sessions } : {}),
      defaults: { engine: 'codex', ...EFFORT_PANEL_FACTORY, ...defaults },
      engines: [{ id: 'codex', status: 'ready', caps: ENGINES.codex.caps }],
      snapshots: {
        [record.id]: {
          record,
          flags: { efforts: report },
          state: 'idle',
          items: empty ? [] : [{}],
          pending: [],
          tasks: [],
          queue: [],
          subagents: [],
        },
      },
    }),
}))
vi.mock('@/features/account/useAccount', () => ({ useAccount: () => ({}) }))
vi.mock('@/features/account/platform', () => ({
  usePlatform: () => ({ ...route, groups: [], groupId: '1', email: 'demo@example.invalid' }),
  setDefaultSelfModel: (model: string | null) => (route.selfModel = model),
  needsBalance: () => false,
}))
vi.mock('@/features/account/providers', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/account/providers')>()),
  useProviders: () => ({ providers: [{ id: 'api', protocol: 'responses', keyHint: 'demo', models: [] }] }),
}))
vi.mock('@/features/model-channels/channelPrefs', () => ({
  useChannelPrefs: () => undefined,
  getChannelPrefs: () => ({ newTask: { mode: 'last' } }),
}))
vi.mock('@/features/model-channels/newTaskDefault', () => ({ rememberNewTask: vi.fn() }))

function composer(session: string | null = 'session', choose?: Effort): ComposerController {
  let controller: ComposerController
  function Probe() {
    controller = useComposerController(session)!
    if (choose && controller.effort !== choose && controller.efforts.includes(choose)) controller.setEffort(choose)
    return null
  }
  renderToStaticMarkup(<Probe />)
  return controller!
}

function directory(efforts: Effort[], currentModel: string | null = null): EngineCatalog {
  return {
    currentModel,
    outputStyles: [],
    currentOutputStyle: null,
    authType: 'chatgpt',
    models: [
      {
        id: astra,
        label: astra,
        efforts,
        isDefault: true,
        defaultEffort: 'high',
        inputModalities: [],
        ultrafast: true,
      },
    ],
  }
}

beforeEach(() => {
  vi.stubGlobal('window', {})
  route = { source: 'self', selfModel: astra }
  empty = false
  defaults = { model: null, effort: 'high' }
  record = { id: 'session', engine: 'codex', model: astra, effort: 'ultra' }
  sessions = undefined
  catalog = null
  report = undefined
})

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('调度子会话权限控制器', () => {
  it('普通会话没有委派状态，且缺少 sessions 摘要时可正常创建', () => {
    const controller = composer()
    expect(controller.delegation).toBeUndefined()
  })

  it('父摘要可见时读取父权限档位', () => {
    record.id = 'child'
    record.delegationParentId = 'parent'
    record.delegationPermission = 'inherit'
    sessions = [{ record: { id: 'parent', permissionMode: 'full' } }]

    expect(composer('child').delegation?.parentMode).toBe('full')
  })

  it('父摘要不可见时权限档位未知，并将手动设置与恢复跟随发给子会话', () => {
    record.id = 'child'
    record.delegationParentId = 'parent'
    record.delegationPermission = 'custom'
    const controller = composer('child')

    expect(controller.delegation?.parentMode).toBeUndefined()
    controller.setPermissionMode('ask')
    controller.delegation?.follow()

    expect(bridge.updateSession.mock.calls).toEqual([
      ['child', { permissionMode: 'ask' }],
      ['child', { delegationPermission: 'inherit' }],
    ])
  })
})

describe('Codex 模型推理档位', () => {
  it('跟随默认时优先用 currentModel，其次用 isDefault；极快仍按目录判断', () => {
    record.model = null
    catalog = directory(supported)
    expect(composer()).toMatchObject({ efforts: supported, ultrafastAvailable: true })
    catalog.currentModel = other
    expect(composer().efforts).toEqual(previous)
    catalog = directory(previous, `openai/${astra}`)
    expect(composer().efforts).toEqual(previous)
    catalog = { ...catalog, models: [] }
    expect(composer().efforts).toEqual(supported)
  })

  it('同模型进程报告优先于目录；旧目录和空列表不补档，过期报告不沿用', () => {
    catalog = directory(previous)
    expect(composer().efforts).toEqual(previous)
    report = { model: astra, efforts: supported }
    expect(composer().efforts).toEqual(supported)
    report.efforts = []
    expect(composer().efforts).toEqual([])
    report.model = other
    catalog = directory(supported)
    expect(composer().efforts).toEqual(supported)
    catalog = directory([])
    expect(composer().efforts).toEqual([])
  })

  it('主会话原样提交；切到无目录的非目标模型时一起清空', async () => {
    composer().setEffort('persistent')
    expect(bridge.updateSession).toHaveBeenCalledWith('session', { effort: 'persistent' })
    record.effort = 'persistent'
    await composer().applyChoice({ engine: 'codex', channel: 'chatgpt', providerId: null, model: other })
    expect(bridge.updateSession).toHaveBeenLastCalledWith(
      'session',
      expect.objectContaining({ model: other, effort: null }),
    )
    catalog = directory(previous)
    await composer().setModel(astra)
    expect(bridge.updateSession).toHaveBeenLastCalledWith('session', { model: astra, effort: 'high' })
  })

  it('非目标模型即使误报也不能显示、写入或继续发送 Persistent', async () => {
    record.model = other
    record.effort = 'persistent'
    report = { model: other, efforts: supported }
    const current = composer()
    expect(current.efforts).toEqual(previous)
    expect(current.effort).toBeNull()
    current.setEffort('persistent')
    expect(bridge.updateSession).not.toHaveBeenCalled()
    await current.submit('test')
    expect(bridge.updateSession).toHaveBeenCalledWith('session', { effort: null })
    expect(bridge.updateSession).toHaveBeenCalledBefore(bridge.send)
  })

  it('记住的 6.3 选项在同型号新会话恢复，换型号或目录明确不支持时不沿用', async () => {
    defaults = { model: astra, effort: 'persistent' }
    expect(composer(null)).toMatchObject({ effort: 'persistent', effortDefaults: { effort: 'persistent' } })
    route.selfModel = other
    const changed = composer(null)
    expect(changed.effort).toBeNull()
    expect(changed.effortDefaults.effort).toBeNull()
    await changed.submit('test')
    expect(bridge.createSession).toHaveBeenCalledWith(expect.objectContaining({ model: other, effort: null }))
    expect(bridge.setConfig).not.toHaveBeenCalled()
    route.selfModel = null
    catalog = directory(previous)
    expect(composer(null).effort).toBe('high')
    catalog = directory(supported)
    const restored = composer(null)
    expect(restored.effort).toBe('persistent')
    await restored.submit('test')
    expect(bridge.createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: null, effort: 'persistent' }),
    )
  })

  it('已有空会话从 6.2 切到 6.3，首发前宿主按记录校验并记住模型和强度', async () => {
    empty = true
    route.selfModel = other
    record.model = other
    const update = async (id: string, patch: Partial<typeof record>) => {
      const next = { ...record, ...patch, id }
      if (next.effort === 'persistent' && !supportsPersistentEffort(next.engine, next.model)) next.effort = null
      record = next
      if (patch.effort && next.effort) defaults = { model: next.model, effort: next.effort }
    }
    bridge.updateSession.mockImplementationOnce(update).mockImplementationOnce(update)
    const queue: (typeof record)[] = []
    bridge.send.mockImplementationOnce(async () => queue.push({ ...record }))
    await composer().setModel(astra)
    composer().setEffort('persistent')
    expect(bridge.updateSession).toHaveBeenCalledWith('session', { model: astra, effort: 'persistent' })
    await composer().submit('test')
    expect(queue).toMatchObject([{ model: astra, effort: 'persistent' }])
    expect(defaults).toEqual({ model: astra, effort: 'persistent' })
    expect(bridge.setConfig).not.toHaveBeenCalled()
  })

  it.each(['self', 'platform', 'custom'])('新任务 %s 只有模型 ID 也能原样发送，显式保存时绑定型号', async source => {
    const model = source === 'self' ? astra : `gateway/openai/${astra}`
    route = { source, model, selfModel: model, customModel: model }
    const draft = composer(null, 'persistent')
    expect(draft.efforts).toEqual(supported)
    await draft.submit('test')
    expect(bridge.createSession).toHaveBeenCalledWith(expect.objectContaining({ model, effort: 'persistent' }))
    expect(bridge.send).toHaveBeenCalledWith('new', expect.objectContaining({ text: 'test' }))
    expect(bridge.setConfig).not.toHaveBeenCalled()
    await draft.saveEffortDefaults()
    expect(bridge.setConfig.mock.calls[0][1].defaults).toMatchObject({ model, effort: 'persistent' })
  })
})
