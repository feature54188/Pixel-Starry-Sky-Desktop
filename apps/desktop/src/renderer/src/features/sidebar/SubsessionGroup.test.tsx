import { useState, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n/I18nProvider'
import type { Session } from '@/data'
import { PinnedList } from './PinnedList'
import { SessionItem } from './SessionItem'
import { statusOf } from './sessionStatusModel'
import { useRowStatus } from './useRowStatus'
import { useSubsessionGroup } from './SubsessionGroup'
import { SessionRow } from './SessionRow'
import { setCurrentLocale } from '@/i18n/core'

vi.mock('@/features/engine', () => ({ isLive: false, useEngineState: () => false }))
vi.mock('@/features/engine/store', () => ({}))
vi.mock('@/features/panes/store', () => ({}))
vi.mock('@/features/machines/store', () => ({ machineOf: () => 'local' }))
vi.mock('@/features/channels/store', () => ({
  useSessionBindings: () => [],
  useChannels: () => [],
  useSessionChannel: () => null,
}))
const actions = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('./SessionActions', () => ({ useSessionActions: () => ({ busy: false, request: actions.request }) }))
beforeEach(() => actions.request.mockClear())
vi.mock('./SessionStatusCard', () => ({
  StatusHover: ({ children, className }: { children: ReactNode; className: string }) => (
    <span className={className}>{children}</span>
  ),
}))
vi.mock('./useRowStatus', () => ({
  useRowStatus: vi.fn((_id: string, input: Parameters<typeof statusOf>[0]) => statusOf(input)),
}))

const child = (id: string, taskState: Session['taskState']): Session => ({
  id,
  title: id,
  status: taskState && taskState !== 'idle' ? 'running' : 'idle',
  taskState,
})

const html = (childSessions: Session[], pinned = false, extra: Partial<Session> = {}, inChannel = false): string => {
  const session = { ...child('parent', 'idle'), pinnedAt: pinned ? 1 : null, childSessions, ...extra }
  return renderToStaticMarkup(
    <I18nProvider>
      {pinned ? (
        <PinnedList sessions={[session]} selectedSessionId={null} onSelectSession={vi.fn()} />
      ) : (
        <SessionItem
          session={session}
          selectedSessionId={null}
          selected={false}
          onSelect={vi.fn()}
          inChannel={inChannel}
        />
      )}
    </I18nProvider>,
  )
}

const ended = [child('done', 'idle'), child('old', undefined)]

describe('父行子任务折叠', () => {
  it.each([false, true])('后台仍运行的 idle 或未知前台状态子项保留在活动区（置顶 %s）', pinned => {
    for (const taskState of ['idle', undefined] as const) {
      const background: Session = { ...child('background', taskState), status: 'running' }
      const out = html([background, ...ended], pinned)
      expect(out).toMatch(/data-subsession-toggle[^>]*aria-expanded="true"/)
      expect(out).toContain('title="子任务 · 运行中 1 · 已结束 2"')
      expect(out).toMatch(/data-subsession-group="parent"[^>]*><div data-session-item="background"/)
      expect(out).toMatch(/data-subsession-ended-toggle[^>]*aria-expanded="false"/)
      expect(out).not.toContain('data-subsession-ended-list')
      expect(out).not.toContain('data-session-row="done"')
    }
  })

  it('只有未读标记的 idle 子项仍视为已结束，父组默认合上', () => {
    const out = html([{ ...child('unread', 'idle'), status: 'unread' }])
    expect(out).toContain('title="子任务 · 运行中 0 · 已结束 1"')
    expect(out).toMatch(/data-subsession-toggle[^>]*aria-expanded="false"/)
    expect(out).not.toContain('data-subsession-group')
  })

  it.each(['idle', 'running', 'unread'] as const)('无子项的 %s 行保留原状态位置，没有箭头、边线或列表', status => {
    const out = html([], false, { status })
    expect(out).toContain('data-session-row="parent"')
    expect(out).not.toContain('data-subsession-')
    expect(out).toContain('style="padding-left:28px"')
    expect(out).toContain('absolute left-[5px] flex w-3.5')
    if (status !== 'idle') expect(out).toContain('data-session-mark="' + status + '"')
  })

  it.each([false, true])('全结束只显示父行，主选择按钮在箭头之前且互为同级（置顶 %s）', pinned => {
    const out = html(ended, pinned)
    expect(out).toMatch(
      /data-session-row="parent"[^>]*><button [^>]*title="parent"[^>]*>[^]*?<\/button><button type="button" data-subsession-toggle/,
    )
    expect(out).toContain('title="子任务 · 运行中 0 · 已结束 2"')
    expect(out).toContain('aria-label="子任务 · 运行中 0 · 已结束 2"')
    expect(out).toContain('aria-expanded="false"')
    expect(out).not.toContain('data-subsession-group')
    expect(out).not.toContain('data-subsession-ended-toggle')
    expect(out).not.toContain('>子任务<')
    if (pinned) expect(out).toContain('lucide-pin ')
  })

  it.each(['waiting', 'starting', 'running'] as const)('%s 直接列在父行下，结束历史仍单独收起', taskState => {
    const out = html([child('active', taskState), ...ended])
    expect(out).toMatch(/data-subsession-toggle[^>]*aria-expanded="true"/)
    expect(out).toContain('title="子任务 · 运行中 1 · 已结束 2"')
    expect(out).toMatch(/data-subsession-group="parent"[^>]*><div data-session-item="active"/)
    expect(out).toMatch(/data-subsession-ended-toggle[^>]*aria-expanded="false"/)
    expect(out).toContain('>已结束 2<')
    expect(out).not.toContain('data-subsession-ended-list')
    expect(out).not.toContain('data-session-row="done"')
    expect(out).not.toContain('>子任务<')
  })

  it('活动子项还可独立折叠自己的子任务，保留状态和分支信息', () => {
    const nested = { ...child('nested', 'running'), childSessions: ended }
    const out = html([nested], false, { status: 'running', branch: { depth: 1, tag: 'delegation' } })
    expect(out.match(/data-subsession-toggle/g)).toHaveLength(2)
    expect(out.match(/data-subsession-toggle[^>]*style="left:4px"/g)).toHaveLength(2)
    expect(out.match(/left-\[28px\][^>]*><span data-session-mark="running"/g)).toHaveLength(2)
    expect(out).toContain('data-branch-tag="delegation"')
    expect(out).toMatch(/data-session-row="nested".*?data-subsession-toggle[^>]*aria-expanded="false"/)
    expect(out).not.toContain('data-subsession-group="nested"')
  })
})

describe('委派子行的位置与归档操作', () => {
  it.each([false, true])('嵌套子行隐藏置顶入口，根行仍有入口（置顶 %s）', pinned => {
    const out = html([child('nested', 'running')], pinned)
    expect(out.match(/aria-label="(?:取消置顶|置顶)"/g)).toHaveLength(1)
    expect(out.match(/aria-label="归档"/g)).toHaveLength(2)
    expect(out).toContain('data-session-row="nested"')
  })

  it.each([false, true])('已归档子行显示恢复，父行仍显示归档（置顶 %s）', pinned => {
    const out = html([{ ...child('nested', 'running'), archivedAt: 123 }], pinned)
    expect(out).toMatch(/data-session-row="nested"[^>]*data-archived="true"/)
    expect(out.match(/aria-label="取消归档"/g)).toHaveLength(1)
    expect(out.match(/aria-label="归档"/g)).toHaveLength(1)
  })

  it('缺失上级和普通分支没有被嵌套时仍可独立置顶', () => {
    const orphan = html([], false, { delegationParentId: 'missing' })
    const branch = html([], false, { branch: { depth: 1, tag: 'copy' } })
    expect(orphan).toContain('aria-label="置顶"')
    expect(branch).toContain('aria-label="置顶"')
  })
})

describe('父行箭头位置与数量提示', () => {
  it.each([
    { status: 'idle', depth: 0, inChannel: false, indent: 28 },
    { status: 'running', depth: 0, inChannel: false, indent: 46 },
    { status: 'unread', depth: 0, inChannel: false, indent: 46 },
    { status: 'idle', depth: 1, inChannel: false, indent: 42 },
    { status: 'running', depth: 1, inChannel: false, indent: 46 },
    { status: 'running', depth: 3, inChannel: false, indent: 70 },
    { status: 'idle', depth: 0, inChannel: true, indent: 44 },
    { status: 'running', depth: 0, inChannel: true, indent: 46 },
  ] as const)(
    '$status / 分支层级 $depth / 频道 $inChannel 的箭头固定在状态格左侧',
    ({ status, depth, inChannel, indent }) => {
      const branch: Session['branch'] = depth ? { depth, tag: 'delegation' } : undefined
      const out = html(ended, false, { status, branch }, inChannel)
      expect(out).toContain('style="padding-left:' + indent + 'px"')
      expect(out).toMatch(/data-subsession-toggle[^>]*style="left:4px"[^>]*absolute flex h-6 w-5/)
      expect(out).not.toContain('[&gt;button]')
      if (status === 'idle') expect(out).not.toContain('data-session-mark')
      else {
        expect(out).toContain('absolute left-[28px] flex w-3.5')
        expect(out).toContain('data-session-mark="' + status + '"')
      }
    },
  )

  it('警示图标也在箭头与标题之间，保留右侧提示', () => {
    vi.mocked(useRowStatus).mockReturnValueOnce(statusOf({ running: false, unread: false, folderMissing: true }))
    const out = html(ended)
    expect(out).toMatch(/data-subsession-toggle[^>]*style="left:4px"/)
    expect(out).toMatch(/padding-left:46px[^>]*><span [^>]*left-\[28px\][^>]*><span data-session-mark="folder"/)
    expect(out).toContain('font-semibold text-danger')
  })

  it.each(['idle', 'running'] as const)('置顶 %s 行的箭头同列，图钉和右侧状态保留', status => {
    const out = html(ended, true, { status })
    expect(out).toMatch(/data-subsession-toggle[^>]*style="left:4px"/)
    expect(out).toContain('style="padding-left:28px"')
    expect(out).toContain('lucide-pin ')
    expect(out).not.toContain('data-session-mark')
    if (status === 'running') expect(out).toContain('data-status-dot="running"')
  })

  it('复用英文词条提供活动和历史数量提示', () => {
    function Probe() {
      const group = useSubsessionGroup([child('active', 'running'), ...ended])
      return <span>{group?.toggle.label}</span>
    }
    try {
      setCurrentLocale('en-US')
      expect(renderToStaticMarkup(<Probe />)).toBe('<span>Subtasks · 1 active · 2 ended</span>')
    } finally {
      setCurrentLocale('zh-CN')
    }
  })
})

describe('子任务状态与交互回调', () => {
  it('前台结束但后台继续时保留展开和手动折叠，新增后台自动展开，全部结束才收起', () => {
    const foreground = child('worker', 'running')
    const background: Session = { ...child('worker', 'idle'), status: 'running' }
    const newBackground: Session = { ...child('new-worker', 'idle'), status: 'running' }
    const done = child('worker', 'idle')
    const newDone = child('new-worker', 'idle')
    const steps = [
      { sessions: [foreground], open: true, count: 1 },
      { sessions: [background], open: true, count: 1, toggle: true },
      { sessions: [background], open: false, count: 1 },
      { sessions: [background, newBackground], open: true, count: 2 },
      { sessions: [done, newBackground], open: true, count: 1 },
      { sessions: [done, newDone], open: false, count: 0 },
      { sessions: [background, newDone], open: true, count: 1 },
    ]
    let checks = 0
    function Probe() {
      const [step, setStep] = useState(0)
      const [settled, setSettled] = useState(-1)
      const current = steps[step]
      const group = useSubsessionGroup(current.sessions)
      if (settled !== step) {
        setSettled(step)
        return null
      }
      expect(group?.toggle.open).toBe(current.open)
      expect(group?.activeSessions).toHaveLength(current.count)
      expect(group?.endedSessions).toHaveLength(current.sessions.length - current.count)
      checks++
      if (current.toggle) group!.toggle.onToggle()
      if (step < steps.length - 1) setStep(step + 1)
      return null
    }
    renderToStaticMarkup(<Probe />)
    expect(checks).toBe(steps.length)
  })

  it('手动折叠保留，新增活动自动展开，最后任务结束自动收起，全结束仍能手动展开', () => {
    const a = child('a', 'running')
    const b = child('b', 'waiting')
    const c = child('c', 'starting')
    const steps = [
      { sessions: [a, b], open: true, toggle: true },
      { sessions: [{ ...a, taskState: 'waiting' as const }, b], open: false },
      { sessions: [a, ...ended], open: false },
      { sessions: [a, c, ...ended], open: true },
      { sessions: ended, open: false, toggle: true },
      { sessions: ended, open: true, toggle: true },
      { sessions: ended, open: false },
    ]
    let checks = 0
    function Probe() {
      const [step, setStep] = useState(0)
      const [settled, setSettled] = useState(-1)
      const current = steps[step]
      const group = useSubsessionGroup(current.sessions)
      // 每步先让 React 完成活动 ID 的状态协调，再验证稳定结果。
      if (settled !== step) {
        setSettled(step)
        return null
      }
      expect(group?.toggle.open).toBe(current.open)
      checks++
      if (current.toggle) group!.toggle.onToggle()
      if (step < steps.length - 1) setStep(step + 1)
      return null
    }
    renderToStaticMarkup(<Probe />)
    expect(checks).toBe(steps.length)
  })

  it('主选择按钮与原生展开按钮互为同级，展开按钮保留键盘焦点样式', () => {
    const out = renderToStaticMarkup(
      <I18nProvider>
        <SessionRow
          target={{ id: 'parent', title: 'parent', pinned: false, archived: false, running: false }}
          selected={false}
          onSelect={vi.fn()}
          trailing={null}
          subsessionToggle={{ open: false, label: '子任务 · 运行中 0 · 已结束 2', onToggle: vi.fn() }}
        >
          parent
        </SessionRow>
      </I18nProvider>,
    )
    expect(out).toMatch(/<button[^>]*title="parent"[^>]*>parent<\/button><button type="button" data-subsession-toggle/)
    expect(out).toMatch(/data-subsession-toggle[^>]*focus-visible:ring-2/)
  })
})
