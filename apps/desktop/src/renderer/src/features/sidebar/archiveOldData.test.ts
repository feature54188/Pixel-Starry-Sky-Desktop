import { describe, expect, it, vi } from 'vitest'
import { DAY_MS, planArchive } from './archiveOld'
import { archiveBatch, collectArchiveItems, restoreBatch } from './archiveOldData'

const { archiveSession, closeSessions, getEngineState } = vi.hoisted(() => ({
  archiveSession: vi.fn(),
  closeSessions: vi.fn(),
  getEngineState: vi.fn(),
}))
vi.mock('@/data', () => ({ projects: [] }))
vi.mock('@/data/demo', () => ({ demo: vi.fn(), demoSessionChanges: vi.fn() }))
vi.mock('@/features/engine', () => ({ isLive: true, bridge: { archiveSession }, getEngineState }))
vi.mock('@/features/machines/store', () => ({
  getMachines: () => ({ currentId: 'local' }),
  machineOf: (id: string) => (id.startsWith('ssh-ab~') ? 'ssh-ab' : 'local'),
}))
vi.mock('@/features/channels/store', () => ({
  getChannels: () => ({ sessionBindings: { bound: ['room'] }, sessionChannels: { created: 'room' } }),
}))
vi.mock('@/features/panes/store', () => ({
  getPaneState: () => ({ layout: { root: { type: 'leaf', tabs: ['tab'] } } }),
  paneActions: { closeSessions },
}))

describe('批量归档的真实会话路径', () => {
  it('按当前机器收集，任一子项打开、后台运行、置顶或在频道就保护根', () => {
    const session = (id: string, extra = {}) => ({
      record: { id, projectId: 'p', title: id, updatedAt: DAY_MS, ...extra },
      state: 'idle',
    })
    getEngineState.mockReturnValue({
      projects: [
        { id: 'p', name: '项目' },
        { id: 'ssh-ab~p', name: '远端' },
      ],
      sessions: [
        session('tab', { delegationParentId: 'open' }),
        { ...session('worker', { delegationParentId: 'busy' }), background: 1 },
        session('bound', { delegationParentId: 'joined' }),
        session('created', { delegationParentId: 'fromRoom' }),
        session('star', { delegationParentId: 'pinned', pinnedAt: 1 }),
        session('new', { delegationParentId: 'recent', updatedAt: 99 * DAY_MS }),
        session('old', { delegationParentId: 'eligible' }),
        session('ssh-ab~other', { projectId: 'ssh-ab~p' }),
        ...['open', 'busy', 'joined', 'fromRoom', 'pinned', 'recent', 'eligible'].map(id => session(id)),
      ],
    })
    const now = 100 * DAY_MS
    const items = collectArchiveItems(now)
    const plan = planArchive(items, { days: 14, projectId: null, now })
    expect(items).toHaveLength(7)
    expect(plan.pick.map(item => item.id)).toEqual(['eligible'])
    expect(plan.skip.map(({ item, reason }) => [item.id, reason])).toEqual([
      ['open', 'open'],
      ['busy', 'running'],
      ['joined', 'channel'],
      ['fromRoom', 'channel'],
      ['pinned', 'pinned'],
    ])
  })

  it('归档途中变为运行中不强停，继续处理其余根，撤销只传成功的根', async () => {
    archiveSession.mockRejectedValueOnce(new Error('SESSION_RUNNING'))
    const progress = vi.fn()
    const result = await archiveBatch(['busy', 'ok'], progress)
    expect(result.failed.map(f => f.id)).toEqual(['busy'])
    expect(result.done).toEqual(['ok'])
    expect(progress.mock.calls).toEqual([[1], [2]])
    expect(closeSessions).toHaveBeenCalledExactlyOnceWith(new Set(['ok']))
    expect(await restoreBatch(result.done)).toEqual({ done: ['ok'], failed: [] })
    expect(archiveSession.mock.calls).toEqual([
      ['busy', true, false],
      ['ok', true, false],
      ['ok', false, false],
    ])
    expect(closeSessions).toHaveBeenCalledOnce()
  })
})
