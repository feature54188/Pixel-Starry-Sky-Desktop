import type { ComponentProps, MutableRefObject, ReactNode, SetStateAction } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionRow } from './SessionRow'
import { SubsessionGroup } from './SubsessionGroup'
import type { Session } from '@/data'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectRecord, SessionRecord } from '@pixelsky/protocol'
import { setCurrentLocale, tr } from '@/i18n/core'
import type { ConfirmDialog } from '@/ui/ConfirmDialog'
import { SessionActionsProvider, sessionPositionManaged, useSessionActions, type SessionTarget } from './SessionActions'

const fake = vi.hoisted(() => ({
  live: true,
  dotEligible: false,
  machines: {} as Record<string, string>,
  projects: [] as ProjectRecord[],
  records: [] as { record: SessionRecord; state: string }[],
  snapshots: {} as Record<string, { record: SessionRecord; state: string }>,
  archive: vi.fn(),
  pin: vi.fn(),
  bottom: vi.fn(),
  delete: vi.fn(),
  close: vi.fn(),
  retain: vi.fn(),
  confirm: null as ComponentProps<typeof ConfirmDialog> | null,
  // 无 DOM 依赖的 SSR 测试。跨 renderToStaticMarkup 保存 hooks 的值，显式重渲染处理异步操作。
  states: [] as unknown[],
  refs: [] as MutableRefObject<unknown>[],
  endedToggle: null as (() => void) | null,
  stateIndex: 0,
  refIndex: 0,
}))

function captureEndedToggle(type: unknown, props: unknown): void {
  if (type === 'button' && props && typeof props === 'object' && 'data-subsession-ended-toggle' in props)
    fake.endedToggle = (props as { onClick?: () => void }).onClick ?? null
}

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>()
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const index = fake.stateIndex++
      const [value] = actual.useState(() => {
        if (!(index in fake.states))
          fake.states[index] = typeof initial === 'function' ? (initial as () => T)() : initial
        return fake.states[index] as T
      })
      return [
        value,
        (next: SetStateAction<T>) => {
          fake.states[index] = typeof next === 'function' ? (next as (value: T) => T)(fake.states[index] as T) : next
        },
      ]
    },
    useRef: <T,>(initial: T) => {
      const index = fake.refIndex++
      const ref = actual.useRef(initial)
      return (fake.refs[index] ??= ref)
    },
  }
})

vi.mock('react-dom', async original => ({
  ...(await original<typeof import('react-dom')>()),
  createPortal: (node: ReactNode) => node,
}))
vi.mock('react/jsx-runtime', async original => {
  const actual = await original<typeof import('react/jsx-runtime')>()
  return {
    ...actual,
    jsx: (...args: Parameters<typeof actual.jsx>) => {
      captureEndedToggle(args[0], args[1])
      return actual.jsx(...args)
    },
    jsxs: (...args: Parameters<typeof actual.jsxs>) => {
      captureEndedToggle(args[0], args[1])
      return actual.jsxs(...args)
    },
  }
})
vi.mock('@/features/channels/store', () => ({
  channelsLive: false,
  useSessionBindings: () => [],
  useChannels: () => [],
}))
vi.mock('react/jsx-dev-runtime', async original => {
  const actual = await original<typeof import('react/jsx-dev-runtime')>()
  return {
    ...actual,
    jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
      captureEndedToggle(args[0], args[1])
      return actual.jsxDEV(...args)
    },
  }
})

vi.mock('@/features/engine', () => ({
  useEngineState: () => false,
  get isLive() {
    return fake.live
  },
}))
vi.mock('@/features/engine/store', () => ({
  getEngineState: () => ({ projects: fake.projects, sessions: fake.records, snapshots: fake.snapshots }),
  bridge: {
    archiveSession: fake.archive,
    setSessionPinned: fake.pin,
    setSessionBottom: fake.bottom,
    deleteSession: fake.delete,
  },
}))
vi.mock('@/features/panes/store', () => ({ paneActions: { closeSessions: fake.close } }))
vi.mock('@/features/files/store', () => ({ retainSessionFiles: fake.retain }))
vi.mock('@/features/machines/store', () => ({
  machineOf: (id: string) => fake.machines[id] ?? 'local',
}))
vi.mock('@/features/dot/store', () => ({ getDotEligible: () => fake.dotEligible }))
vi.mock('@/features/session/branch/store', () => ({
  sessionRecord: (id: string) => fake.records.find(s => s.record.id === id)?.record,
  sessionBusy: () => false,
  canBranch: () => false,
  branchReadOnly: () => false,
  branchParent: () => null,
}))
vi.mock('@/data/demo', () => ({ demoSessionChanges: () => ({}) }))
vi.mock('@/i18n/I18nProvider', () => ({ useI18n: () => ({ t: tr }) }))
vi.mock('@/ui/ConfirmDialog', () => ({
  ConfirmDialog: (props: ComponentProps<typeof ConfirmDialog>) => {
    fake.confirm = props
    return (
      <section>
        <h2>{props.title}</h2>
        {props.description}
      </section>
    )
  },
}))
vi.mock('@/ui/Toast', () => ({ Toast: ({ children }: { children: ReactNode }) => <aside>{children}</aside> }))
vi.mock('./RenameSessionDialog', () => ({ RenameSessionDialog: () => null }))

let actions: ReturnType<typeof useSessionActions>
function Probe() {
  actions = useSessionActions()
  return null
}
function renderNode(node: ReactNode) {
  fake.stateIndex = 0
  fake.refIndex = 0
  fake.confirm = null
  return renderToStaticMarkup(node)
}
function render() {
  return renderNode(
    <SessionActionsProvider>
      <Probe />
    </SessionActionsProvider>,
  )
}
const record = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord =>
  ({ id, title: id, projectId: 'project', ...extra }) as SessionRecord
const add = (id: string, extra: Partial<SessionRecord> = {}, state = 'idle') => {
  fake.records.push({ record: record(id, extra), state })
}
const target = (id = 'parent', extra: Partial<SessionTarget> = {}): SessionTarget => ({
  id,
  title: id,
  running: false,
  archived: false,
  ...extra,
})
const settle = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  fake.live = true
  fake.dotEligible = false
  fake.machines = {}
  fake.projects = [{ id: 'project', name: 'Project', path: '/test/project', addedAt: 1 }]
  fake.records = []
  fake.snapshots = {}
  fake.states = []
  fake.refs = []
  fake.endedToggle = null
  fake.archive.mockReset().mockResolvedValue(undefined)
  fake.pin.mockReset().mockResolvedValue(undefined)
  fake.bottom.mockReset().mockResolvedValue(undefined)
  fake.delete.mockReset().mockResolvedValue(undefined)
  fake.close.mockReset()
  fake.retain.mockReset()
  setCurrentLocale('zh-CN')
  vi.stubGlobal('document', { querySelector: () => null })
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => callback())
})
afterEach(() => {
  vi.unstubAllGlobals()
  setCurrentLocale('zh-CN')
})

describe('委派位置操作', () => {
  it('项目和未置顶父会话不可见时，独立置顶子项能取消置顶且只调用自身', async () => {
    fake.projects = []
    add('parent', { pinnedAt: null })
    add('child', { delegationParentId: 'parent', pinnedAt: 123 })
    add('sibling', { delegationParentId: 'parent' })
    expect(sessionPositionManaged('child')).toBe(false)
    render()
    await expect(actions.requestResult('pin', target('child', { pinned: true }))).resolves.toBe(true)
    expect(fake.pin).toHaveBeenCalledExactlyOnceWith('child', false)
    expect(fake.bottom).not.toHaveBeenCalled()
    expect(fake.archive).not.toHaveBeenCalled()
  })

  it.each(['pin', 'bottom'] as const)('项目不可见但父会话已置顶时，子项仍不能独立 %s', async action => {
    fake.projects = []
    add('parent', { pinnedAt: 123 })
    add('child', { delegationParentId: 'parent', pinnedAt: 456 })
    expect(sessionPositionManaged('child')).toBe(true)
    render()
    await expect(actions.requestResult(action, target('child', { pinned: true }))).resolves.toBe(false)
    expect(fake.pin).not.toHaveBeenCalled()
    expect(fake.bottom).not.toHaveBeenCalled()
  })

  it('演示模式保留原有位置判断', () => {
    fake.live = false
    add('parent')
    add('child', { delegationParentId: 'parent' })
    expect(sessionPositionManaged('child')).toBe(false)
  })

  it('只限制有效同项目子项，孤立上级、跨项目、普通分叉和环仍独立', () => {
    add('parent')
    add('child', { delegationParentId: 'parent' })
    add('grandchild', { delegationParentId: 'child' })
    add('orphan', { delegationParentId: 'missing' })
    add('cross', { delegationParentId: 'parent', projectId: 'other' })
    add('fork', { forkedFrom: { sessionId: 'parent' } as SessionRecord['forkedFrom'] })
    add('self', { delegationParentId: 'self' })
    add('loop-a', { delegationParentId: 'loop-b' })
    add('loop-b', { delegationParentId: 'loop-a' })
    expect(sessionPositionManaged('child')).toBe(true)
    expect(sessionPositionManaged('grandchild')).toBe(true)
    for (const id of ['parent', 'orphan', 'cross', 'fork', 'self', 'loop-a', 'loop-b']) {
      expect(sessionPositionManaged(id)).toBe(false)
    }
  })

  it.each(['pin', 'bottom'] as const)('阻止子项 %s，不调用父或兄弟，也不会让 requestResult 悬挂', async action => {
    add('parent')
    add('child', { delegationParentId: 'parent' })
    add('sibling', { delegationParentId: 'parent' })
    render()
    await expect(actions.requestResult(action, target('child'))).resolves.toBe(false)
    expect(fake.pin).not.toHaveBeenCalled()
    expect(fake.bottom).not.toHaveBeenCalled()
    expect(fake.archive).not.toHaveBeenCalled()
  })

  it('根与普通分叉保留位置操作，读取真实置顶状态', async () => {
    add('parent', { pinnedAt: 123 })
    add('child', { delegationParentId: 'parent' })
    add('fork', { forkedFrom: { sessionId: 'parent' } as SessionRecord['forkedFrom'] })
    render()
    await expect(actions.requestResult('pin', target('parent'))).resolves.toBe(true)
    expect(fake.pin).toHaveBeenCalledExactlyOnceWith('parent', false)
    render()
    await expect(actions.requestResult('bottom', target('fork'))).resolves.toBe(true)
    expect(fake.bottom).toHaveBeenCalledExactlyOnceWith('fork', true)
  })
})

describe('位置操作的 Dot 与机器可见范围', () => {
  it.each([false, true])('模型菜单的 Dot 父项按资格决定能否管理独立置顶子项（资格 %s）', async eligible => {
    fake.dotEligible = eligible
    add('parent', { engine: 'dot' })
    add('child', { engine: 'claude', delegationParentId: 'parent', pinnedAt: 123 })
    expect(sessionPositionManaged('child')).toBe(eligible)
    render()
    await expect(actions.requestResult('pin', target('child', { pinned: true }))).resolves.toBe(!eligible)
    if (eligible) expect(fake.pin).not.toHaveBeenCalled()
    else expect(fake.pin).toHaveBeenCalledExactlyOnceWith('child', false)
    expect(fake.bottom).not.toHaveBeenCalled()
    expect(fake.archive).not.toHaveBeenCalled()
  })

  it.each([false, true])('带 record.dot 的父项不列入普通侧栏，子项可取消自身置顶（资格 %s）', async eligible => {
    fake.dotEligible = eligible
    add('parent', { engine: 'dot', dot: { account: 'a', id: 'd', threadId: 't' } })
    add('child', { engine: 'claude', delegationParentId: 'parent', pinnedAt: 123 })
    expect(sessionPositionManaged('child')).toBe(false)
    render()
    await expect(actions.requestResult('pin', target('child', { pinned: true }))).resolves.toBe(true)
    expect(fake.pin).toHaveBeenCalledExactlyOnceWith('child', false)
  })

  it.each([false, true])('普通父子不受 Dot 资格影响，位置仍由父项管理（资格 %s）', async eligible => {
    fake.dotEligible = eligible
    add('parent', { engine: 'claude' })
    add('child', { engine: 'claude', delegationParentId: 'parent' })
    expect(sessionPositionManaged('child')).toBe(true)
    render()
    await expect(actions.requestResult('bottom', target('child'))).resolves.toBe(false)
    expect(fake.bottom).not.toHaveBeenCalled()
  })

  it('手动分叉即便保留 delegationParentId 也可独立取消置顶', async () => {
    add('parent')
    add('fork', {
      delegationParentId: 'parent',
      forkedFrom: { sessionId: 'parent' } as SessionRecord['forkedFrom'],
      pinnedAt: 123,
    })
    expect(sessionPositionManaged('fork')).toBe(false)
    render()
    await expect(actions.requestResult('pin', target('fork', { pinned: true }))).resolves.toBe(true)
    expect(fake.pin).toHaveBeenCalledExactlyOnceWith('fork', false)
  })

  it('其他机器上的父记录不管理当前机器单列的置顶子项', async () => {
    fake.machines = { parent: 'remote' }
    add('parent')
    add('child', { delegationParentId: 'parent', pinnedAt: 123 })
    expect(sessionPositionManaged('child')).toBe(false)
    render()
    await expect(actions.requestResult('pin', target('child', { pinned: true }))).resolves.toBe(true)
    expect(fake.pin).toHaveBeenCalledExactlyOnceWith('child', false)
  })

  it('在目标远端机器的项目和父子清单内判断位置管理', async () => {
    fake.machines = { project: 'remote', parent: 'remote', child: 'remote' }
    add('parent')
    add('child', { delegationParentId: 'parent' })
    expect(sessionPositionManaged('child')).toBe(true)
    render()
    await expect(actions.requestResult('pin', target('child'))).resolves.toBe(false)
    expect(fake.pin).not.toHaveBeenCalled()
  })
})

describe('父子归档确认', () => {
  it.each(['zh-CN', 'en-US'] as const)('%s 下 Dot 可见性不会缩小归档确认中的真实家族', locale => {
    add('parent', { engine: 'dot' }, 'running')
    add('child', { engine: 'claude', delegationParentId: 'parent', pinnedAt: 123 })
    expect(sessionPositionManaged('child')).toBe(false)
    setCurrentLocale(locale)
    render()
    actions.request('archive', target())
    const out = render()
    expect(out).toContain(tr('session.archiveFamilyTitle', { title: 'parent' }))
    expect(out).toContain(tr('session.archiveFamilyDescription'))
    expect(out).toContain(tr('session.stopFamilyDescription'))
    expect(fake.archive).not.toHaveBeenCalled()
  })

  it('父会话不可见时，归档确认仍包含真实委派后代', () => {
    fake.projects = []
    add('parent', { pinnedAt: null }, 'running')
    add('child', { delegationParentId: 'parent', pinnedAt: 123 })
    expect(sessionPositionManaged('child')).toBe(false)
    render()
    actions.request('archive', target())
    const out = render()
    expect(out).toContain(tr('session.archiveFamilyTitle', { title: 'parent' }))
    expect(out).toContain(tr('session.archiveFamilyDescription'))
    expect(out).toContain(tr('session.stopFamilyDescription'))
    expect(fake.archive).not.toHaveBeenCalled()
  })

  it.each(['zh-CN', 'en-US'] as const)('%s 下父空闲但子忙，先安全尝试再提示，取消不停止任务', async locale => {
    add('parent')
    add('child', { delegationParentId: 'parent' }, 'running')
    fake.archive.mockRejectedValueOnce(new Error('SESSION_RUNNING'))
    setCurrentLocale(locale)
    render()
    const result = actions.requestResult('archive', target())
    await settle()
    const out = render()
    expect(fake.archive).toHaveBeenCalledExactlyOnceWith('parent', true, false)
    expect(out).toContain(tr('session.archiveFamilyTitle', { title: 'parent' }))
    expect(out).toContain(tr('session.archiveFamilyDescription'))
    expect(out).toContain(tr('session.stopFamilyDescription'))
    fake.confirm!.onCancel()
    await expect(result).resolves.toBe(false)
    expect(fake.archive).toHaveBeenCalledTimes(1)
    expect(fake.close).not.toHaveBeenCalled()
    render()
    expect(fake.confirm).toBeNull()
  })

  it('确认 SESSION_RUNNING 后用 allowRunning=true 重试，完成前没有静默停止', async () => {
    add('parent')
    add('child', { delegationParentId: 'parent' }, 'waiting')
    fake.archive.mockRejectedValueOnce(new Error('SESSION_RUNNING'))
    render()
    const result = actions.requestResult('archive', target())
    await settle()
    render()
    expect(fake.archive.mock.calls).toEqual([['parent', true, false]])
    fake.confirm!.onConfirm()
    await expect(result).resolves.toBe(true)
    expect(fake.archive.mock.calls).toEqual([
      ['parent', true, false],
      ['parent', true, true],
    ])
    expect(fake.close).toHaveBeenCalledExactlyOnceWith(new Set(['parent']))
  })

  it('父忙且有实际后代时直接确认，单独子树也描述它自己的后代', () => {
    add('parent', {}, 'running')
    add('child', { delegationParentId: 'parent' }, 'running')
    add('grandchild', { delegationParentId: 'child' })
    render()
    actions.request('archive', target('child'))
    expect(render()).toContain(tr('session.archiveFamilyTitle', { title: 'child' }))
    expect(fake.archive).not.toHaveBeenCalled()
  })

  it('无忙任务自动归档，不弹确认', async () => {
    add('parent')
    add('child', { delegationParentId: 'parent' })
    render()
    await expect(actions.requestResult('archive', target())).resolves.toBe(true)
    render()
    expect(fake.confirm).toBeNull()
    expect(fake.archive).toHaveBeenCalledExactlyOnceWith('parent', true, false)
  })

  it('子项单独恢复按实际状态操作自身，不改父和兄弟', async () => {
    add('parent', { pinnedAt: 1 })
    add('child', { delegationParentId: 'parent', archivedAt: 123 })
    add('sibling', { delegationParentId: 'parent' })
    render()
    await expect(actions.requestResult('restore', target('child', { positionManaged: true }))).resolves.toBe(true)
    expect(fake.archive).toHaveBeenCalledExactlyOnceWith('child', false, false)
    expect(fake.close).not.toHaveBeenCalled()
  })

  it('普通忙会话保留原归档和停止提示，普通分叉不算委派子任务', () => {
    add('parent', {}, 'running')
    add('fork', { forkedFrom: { sessionId: 'parent' } as SessionRecord['forkedFrom'] })
    render()
    actions.request('archive', target())
    const out = render()
    expect(out).toContain(tr('session.archiveDescription'))
    expect(out).toContain(tr('session.stopDescription'))
    expect(out).not.toContain(tr('session.archiveFamilyDescription'))
    expect(fake.archive).not.toHaveBeenCalled()
  })

  it('删除保持单会话原文案，取消不删除，确认不级联调用', async () => {
    add('parent')
    add('child', { delegationParentId: 'parent' })
    render()
    const canceled = actions.requestResult('delete', target())
    let out = render()
    expect(out).toContain(tr('session.deleteDescription'))
    expect(out).not.toContain(tr('session.archiveFamilyDescription'))
    fake.confirm!.onCancel()
    await expect(canceled).resolves.toBe(false)
    expect(fake.delete).not.toHaveBeenCalled()
    render()
    const accepted = actions.requestResult('delete', target())
    out = render()
    expect(out).toContain(tr('session.deleteTitle', { title: 'parent' }))
    fake.confirm!.onConfirm()
    await expect(accepted).resolves.toBe(true)
    expect(fake.delete).toHaveBeenCalledExactlyOnceWith('parent')
  })
})

describe('父子行菜单和历史折叠', () => {
  it.each([false, true])('委派子行右键菜单隐藏位置操作，保留归档和删除（已归档 %s）', archived => {
    fake.states = [null, false, null, null, null, null, { x: 0, y: 0 }, null]
    const out = renderNode(
      <SessionActionsProvider>
        <SessionRow
          target={target('child', { positionManaged: true, archived })}
          selected={false}
          onSelect={vi.fn()}
          trailing={null}
        >
          child
        </SessionRow>
      </SessionActionsProvider>,
    )
    expect(out).not.toContain('>置顶<')
    expect(out).not.toContain('>置底<')
    expect(out).toContain(archived ? '>取消归档<' : '>归档<')
    expect(out).toContain('>删除…<')
  })

  it('普通独立行的右键菜单保留位置操作', () => {
    fake.states = [null, false, null, null, null, null, { x: 0, y: 0 }, null]
    const out = renderNode(
      <SessionActionsProvider>
        <SessionRow target={target()} selected={false} onSelect={vi.fn()} trailing={null}>
          parent
        </SessionRow>
      </SessionActionsProvider>,
    )
    expect(out).toContain('>置顶<')
    expect(out).toContain('>置底<')
  })

  it('标准渲染真实历史组件，父组关开保留历史开关和限高滚动', () => {
    const endedSessions: Session[] = [
      { id: 'old-a', title: 'old-a', status: 'idle' },
      { id: 'old-b', title: 'old-b', status: 'idle' },
    ]
    const renderGroup = (open: boolean) =>
      renderNode(
        <SubsessionGroup
          parentId="parent"
          group={{ toggle: { open, label: '', onToggle: vi.fn() }, activeSessions: [], endedSessions }}
          renderSession={session => <div key={session.id} data-child-session={session.id} />}
        />,
      )
    expect(renderGroup(true)).not.toContain('data-subsession-ended-list')
    fake.endedToggle!()
    expect(renderGroup(true)).toContain('data-subsession-ended-list')
    expect(renderGroup(false)).toBe('')
    const out = renderGroup(true)
    expect(out).toContain('data-subsession-ended-list')
    expect(out).toContain('flex max-h-52 min-w-0 flex-col gap-px overflow-y-auto')
    expect(out.match(/data-child-session=/g)).toHaveLength(2)
    fake.endedToggle!()
    expect(renderGroup(true)).not.toContain('data-subsession-ended-list')
  })
})
