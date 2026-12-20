import { describe, expect, it } from 'vitest'
import type { ProjectRecord, SessionSummary } from '@pixelsky/protocol'
import {
  captureRecency,
  demoSidebarData,
  freezeRecency,
  hasVisibleDelegationParent,
  recentSpansProjects,
  sidebarData,
  sidebarSource,
} from './sidebarData'
describe('侧栏归档分组', () => {
  it('不用项目的对话单独列在 chats 里，不挂在项目下；归档的列在 chatsArchived，置顶的不列，最近任务里项目名写「对话」', () => {
    const projects: ProjectRecord[] = [{ id: 'p', name: '项目', path: 'test', addedAt: 1 }]
    const at = (id: string, projectId: string, extra: object = {}) => ({
      record: { id, projectId, title: id, updatedAt: 1, ...extra },
      state: 'idle',
    })
    const sessions = [
      at('a', 'chat'),
      at('b', 'p'),
      at('c', 'chat', { archivedAt: 1, bottomedAt: 1 }),
      at('d', 'chat', { pinnedAt: 1 }),
      at('e', 'ssh-1a2b~chat', { archivedAt: 1, pinnedAt: 1 }),
      at('f', 'p', { archivedAt: 1 }),
    ] as SessionSummary[]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.chats.map(s => s.id)).toEqual(['a'])
    // 和项目的归档一样：置顶的也列，置底的排后面
    expect(data.chatsArchived.map(s => s.id)).toEqual(['e', 'c'])
    expect(data.projects[0].archived?.map(s => s.id)).toEqual(['f'])
    expect(data.projects[0].sessions.map(s => s.id)).toEqual(['b'])
    expect(data.recent.find(r => r.id === 'a')).toMatchObject({ projectId: 'chat', project: '对话' })
    expect(data.pinned.map(s => s.id)).toEqual(['d'])
  })
  it('置底在项目尾部；最近先取八条再置底，目标仍可见，普通项顺序稳定', () => {
    const projects: ProjectRecord[] = [{ id: 'p', name: '项目', path: 'test', addedAt: 1 }]
    const sessions = Array.from({ length: 10 }, (_, i) => ({
      record: {
        id: 's' + i,
        projectId: 'p',
        title: '会话' + i,
        updatedAt: 100 - i,
        bottomedAt: i === 0 ? 2 : i === 2 ? 1 : null,
      },
      state: 'idle',
    })) as SessionSummary[]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.projects[0].sessions.map(s => s.id)).toEqual([
      's1',
      's3',
      's4',
      's5',
      's6',
      's7',
      's8',
      's9',
      's2',
      's0',
    ])
    expect(data.recent.map(s => s.id)).toEqual(['s1', 's3', 's4', 's5', 's6', 's7', 's2', 's0'])
    expect(sessions[0].record.id).toBe('s0')
  })
  it('归档与演示重命名 / 置底保持所属列表，标题同步到最近任务', () => {
    const projects = [
      {
        id: 'p',
        name: '项目',
        sessions: [
          { id: 'a', title: 'A', status: 'idle' as const },
          { id: 'c', title: 'C', status: 'idle' as const },
        ],
        archived: [{ id: 'b', title: 'B', status: 'idle' as const, archivedAt: 1 }],
      },
    ]
    const data = demoSidebarData(
      projects,
      [
        { id: 'a', title: 'A', time: '' },
        { id: 'c', title: 'C', time: '' },
      ],
      {
        a: { archivedAt: null, deleted: false, stopped: false, title: '已改名', bottomedAt: 2 },
        b: { archivedAt: 1, deleted: false, stopped: false, title: '归档名称', bottomedAt: 3 },
      },
    )
    expect(data.projects[0].sessions.map(s => s.title)).toEqual(['C', '已改名'])
    expect(data.recent.map(s => s.title)).toEqual(['C', '已改名'])
    expect(data.projects[0].archived[0].title).toBe('归档名称')
    expect(projects[0].sessions[0].title).toBe('A')
  })
  it('置顶的会话只在置顶分组（后置顶的在前、带项目名），归档的不算；演示的置顶改动同样生效', () => {
    const projects: ProjectRecord[] = [
      { id: 'p', name: '项目', path: 'test', addedAt: 1 },
      { id: 'q', name: '另一个', path: 'test2', addedAt: 2 },
    ]
    const sessions = [
      { record: { id: 'a', projectId: 'p', title: 'A', updatedAt: 3, pinnedAt: 5 }, state: 'idle' },
      { record: { id: 'b', projectId: 'p', title: 'B', updatedAt: 2 }, state: 'idle' },
      { record: { id: 'c', projectId: 'q', title: 'C', updatedAt: 1, pinnedAt: 9 }, state: 'running' },
      { record: { id: 'd', projectId: 'q', title: 'D', updatedAt: 0, pinnedAt: 7, archivedAt: 4 }, state: 'idle' },
    ] as SessionSummary[]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.pinned.map(s => [s.id, s.project, s.status])).toEqual([
      ['c', '另一个', 'running'],
      ['a', '项目', 'idle'],
    ])
    expect(data.projects.map(p => p.sessions.map(s => s.id))).toEqual([['b'], []])
    expect(data.projects[1].archived?.map(s => s.id)).toEqual(['d'])

    const demo = demoSidebarData(
      [
        {
          id: 'p',
          name: '项目',
          sessions: [
            { id: 'a', title: 'A', status: 'idle' as const, pinnedAt: 1 },
            { id: 'b', title: 'B', status: 'running' as const },
          ],
        },
      ],
      [],
      {
        a: { archivedAt: null, deleted: false, stopped: false, pinnedAt: null },
        b: { archivedAt: null, deleted: false, stopped: false, pinnedAt: 3 },
      },
    )
    expect(demo.pinned.map(s => s.id)).toEqual(['b'])
    expect(demo.projects[0].sessions.map(s => s.id)).toEqual(['a'])
  })
  it('先过滤归档再取最近八条，项目保留归档入口', () => {
    const projects: ProjectRecord[] = [{ id: 'p', name: '项目', path: 'test', addedAt: 1 }]
    const sessions = Array.from({ length: 12 }, (_, i) => ({
      record: { id: 's' + i, projectId: 'p', title: '会话' + i, updatedAt: i, archivedAt: i < 3 ? 10 : null },
      state: 'idle',
    })) as SessionSummary[]
    const data = sidebarData(projects, sessions, { s0: true, s4: true }, String)
    expect(data.recent).toHaveLength(8)
    expect(data.recent[0].id).toBe('s3')
    expect(data.projects[0].archived).toHaveLength(3)
  })
  it('演示归档、恢复与删除仅根据内存覆盖，不改原始数据', () => {
    const projects = [
      {
        id: 'p',
        name: '项目',
        sessions: [{ id: 'a', title: 'A', status: 'idle' as const }],
        archived: [{ id: 'b', title: 'B', status: 'idle' as const, archivedAt: 1 }],
      },
    ]
    const data = demoSidebarData(projects, [{ id: 'a', title: 'A', time: '' }], {
      a: { archivedAt: 2, deleted: false, stopped: true },
      b: { archivedAt: null, deleted: false, stopped: true },
    })
    expect(data.projects[0].sessions.map(s => s.id)).toEqual(['b'])
    expect(data.projects[0].archived.map(s => s.id)).toEqual(['a'])
    expect(data.recent.map(s => s.id)).toEqual(['b'])
    expect(projects[0].sessions[0].id).toBe('a')
  })
})

describe('最近任务只在跨项目时显示（docs/ui/conversation-ux-2.md §2.3）', () => {
  it('一个项目不显示，两个项目显示；演示数据没有项目 id 时按项目名', () => {
    const projects: ProjectRecord[] = [
      { id: 'a', name: 'A', path: 'a', addedAt: 1 },
      { id: 'b', name: 'B', path: 'b', addedAt: 2 },
    ]
    const session = (id: string, projectId: string) =>
      ({ record: { id, projectId, title: id, updatedAt: 1 }, state: 'idle' }) as SessionSummary
    const one = sidebarData(projects, [session('s1', 'a'), session('s2', 'a')], {}, String)
    expect(one.recent.map(r => r.projectId)).toEqual(['a', 'a'])
    expect(recentSpansProjects(one.recent)).toBe(false)
    const two = sidebarData(projects, [session('s1', 'a'), session('s2', 'b')], {}, String)
    expect(recentSpansProjects(two.recent)).toBe(true)
    expect(recentSpansProjects([{ project: 'A' }, { project: 'B' }])).toBe(true)
    expect(recentSpansProjects([])).toBe(false)
  })
})

describe('后台子智能体还在跑', () => {
  it('会话空着但后台还在跑：算运行中（不显示成有新回复），项目和运行条都算上', () => {
    const projects: ProjectRecord[] = [{ id: 'p', name: '项目', path: 'test', addedAt: 1 }]
    const sessions = [
      { record: { id: 'a', projectId: 'p', title: 'A', updatedAt: 2 }, state: 'idle', background: 3 },
      { record: { id: 'b', projectId: 'p', title: 'B', updatedAt: 1 }, state: 'idle' },
    ] as SessionSummary[]
    const data = sidebarData(projects, sessions, { a: true, b: true }, String)
    expect(data.projects[0].running).toBe(true)
    expect(data.projects[0].sessions.map(s => [s.id, s.status])).toEqual([
      ['a', 'running'],
      ['b', 'unread'],
    ])
  })
})

describe('鼠标在侧栏里时冻结按最近活动的排序', () => {
  const projects: ProjectRecord[] = [{ id: 'p', name: '项目', path: 'test', addedAt: 1 }]
  const session = (id: string, updatedAt: number, extra: Record<string, unknown> = {}) =>
    ({ record: { id, projectId: 'p', title: id, updatedAt, ...extra }, state: 'idle' }) as SessionSummary
  /** 宿主给的顺序：updatedAt 从新到旧 */
  const host = (list: SessionSummary[]) => [...list].sort((a, b) => b.record.updatedAt - a.record.updatedAt)
  const ids = (data: ReturnType<typeof sidebarData>) => data.projects[0].sessions.map(s => s.id)
  const before = [session('a', 30), session('b', 20), session('c', 10)]

  it('冻结后某个会话有了新活动，位置不动，时间标签照常更新；解冻后换到最前', () => {
    const frozen = captureRecency(host(before))
    const after = host([session('a', 30), session('b', 20), session('c', 99)])
    const data = sidebarData(projects, after, {}, String, frozen)
    expect(ids(data)).toEqual(['a', 'b', 'c'])
    expect(data.projects[0].sessions.find(s => s.id === 'c')?.time).toBe('99')
    expect(data.recent.map(s => s.id)).toEqual(['a', 'b', 'c'])
    expect(ids(sidebarData(projects, after, {}, String, null))).toEqual(['c', 'a', 'b'])
    expect(ids(sidebarData(projects, after, {}, String))).toEqual(['c', 'a', 'b'])
  })

  it('冻结期间新建的会话马上出现在最前面（最近任务里也是）', () => {
    const frozen = captureRecency(host(before))
    const after = host([...before, session('n', 100)])
    const data = sidebarData(projects, after, {}, String, frozen)
    expect(ids(data)).toEqual(['n', 'a', 'b', 'c'])
    expect(data.recent.map(s => s.id)).toEqual(['n', 'a', 'b', 'c'])
  })

  it('删除、归档、置顶、取消置顶、置底立即生效，其余会话保持冻结的顺序', () => {
    const frozen = captureRecency(host(before))
    const moved = host([session('a', 30), session('b', 77), session('c', 10)])
    // 删除 a
    expect(
      ids(
        sidebarData(
          projects,
          moved.slice(0).filter(s => s.record.id !== 'a'),
          {},
          String,
          frozen,
        ),
      ),
    ).toEqual(['b', 'c'])
    // 归档 a：从列表里出去，进归档
    const archived = host([session('a', 30, { archivedAt: 5 }), session('b', 77), session('c', 10)])
    const archivedData = sidebarData(projects, archived, {}, String, frozen)
    expect(ids(archivedData)).toEqual(['b', 'c'])
    expect(archivedData.projects[0]?.archived?.map(s => s.id)).toEqual(['a'])
    // 置顶 c：进置顶分组，项目里不再有
    const pinned = sidebarData(
      projects,
      host([session('a', 30), session('b', 77), session('c', 10, { pinnedAt: 8 })]),
      {},
      String,
      frozen,
    )
    expect(pinned.pinned.map(s => s.id)).toEqual(['c'])
    expect(ids(pinned)).toEqual(['a', 'b'])
    // 取消置顶：回到冻结时它的位置（不是最前）
    expect(ids(sidebarData(projects, moved, {}, String, frozen))).toEqual(['a', 'b', 'c'])
    // 置底 a：排到最后，剩下的仍是冻结顺序
    const bottomed = sidebarData(
      projects,
      host([session('a', 30, { bottomedAt: 9 }), session('b', 77), session('c', 10)]),
      {},
      String,
      frozen,
    )
    expect(ids(bottomed)).toEqual(['b', 'c', 'a'])
  })

  it('多个置顶之间按置顶先后排，不受冻结影响', () => {
    const frozen = captureRecency(host(before))
    const list = host([session('a', 90, { pinnedAt: 1 }), session('b', 20, { pinnedAt: 2 }), session('c', 10)])
    expect(sidebarData(projects, list, {}, String, frozen).pinned.map(s => s.id)).toEqual(['b', 'a'])
  })

  it('换项目、改名后按冻结的位置排进新项目', () => {
    const two: ProjectRecord[] = [...projects, { id: 'q', name: '另一个', path: 'q', addedAt: 2 }]
    const frozen = captureRecency(host(before))
    const list = host([session('a', 30), session('b', 20, { projectId: 'q', title: '新名字' }), session('c', 99)])
    const data = sidebarData(two, list, {}, String, frozen)
    expect(data.projects[0].sessions.map(s => s.id)).toEqual(['a', 'c'])
    expect(data.projects[1]?.sessions.map(s => [s.id, s.title])).toEqual([['b', '新名字']])
  })

  it('freezeRecency：没有快照原样返回，不改输入数组；冻结的 updatedAt 相同保持原顺序', () => {
    const list = host(before)
    expect(freezeRecency(list, null)).toBe(list)
    expect(freezeRecency(list, new Map())).toBe(list)
    const tie = new Map([
      ['a', 5],
      ['b', 5],
      ['c', 5],
    ])
    expect(freezeRecency([session('c', 1), session('a', 3), session('b', 2)], tie).map(s => s.record.id)).toEqual([
      'c',
      'a',
      'b',
    ])
    expect(list.map(s => s.record.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('开分支的会话挂在上级下面（docs/ui/branch-merge.md §4）', () => {
  it('紧跟在上级后面按层缩进，带标签；上级不在列表里时单独显示', () => {
    const projects: ProjectRecord[] = [{ id: 'p', name: '项目', path: 'test', addedAt: 1 }]
    const branch = (copyId: string | null, extra = {}) => ({
      copyId,
      gitBranch: copyId ? 'pixelsky/x' : null,
      baseBranch: 'main',
      startCommit: copyId ? 'abc' : null,
      startAfter: null,
      mergedAt: null,
      ...extra,
    })
    const rec = (id: string, updatedAt: number, parent?: string, b?: ReturnType<typeof branch>, more = {}) => ({
      record: {
        id,
        projectId: 'p',
        title: id,
        updatedAt,
        ...(parent ? { forkedFrom: { sessionId: parent, title: parent }, branch: b } : {}),
        ...more,
      },
      state: 'idle',
    })
    const sessions = [
      rec('b1', 9, 'main', branch('c1')),
      rec('other', 8),
      rec('b2', 7, 'b1', branch(null)),
      rec('main', 6),
      rec('done', 5, 'main', branch('c2', { mergedAt: 1, copyRemoved: true })),
      rec('orphan', 4, 'archived', branch('c3')),
      rec('archived', 3, undefined, undefined, { archivedAt: 1 }),
    ] as SessionSummary[]
    const rows = sidebarData(projects, sessions, {}, String).projects[0].sessions
    expect(rows.map(r => [r.id, r.branch?.depth ?? null, r.branch?.tag ?? null])).toEqual([
      ['other', null, null],
      ['main', null, null],
      ['b1', 1, 'copy'],
      ['b2', 2, 'shared'],
      ['done', 1, 'merged'],
      ['orphan', 0, 'copy'],
    ])
  })
})

describe('侧栏调度子会话', () => {
  const projects: ProjectRecord[] = [
    { id: 'p', name: '项目', path: 'test', addedAt: 1 },
    { id: 'q', name: '项目', path: 'other', addedAt: 2 },
  ]
  const rec = (id: string, updatedAt: number, more = {}): SessionSummary =>
    ({
      record: { id, projectId: 'p', title: id, updatedAt, ...more },
      state: 'idle',
    }) as SessionSummary

  const machineOf = (id: string) => (id.includes('~') ? id.split('~')[0] : 'local')

  it.each([
    { dotVisible: false, fromGroup: false, listed: false },
    { dotVisible: true, fromGroup: false, listed: true },
    { dotVisible: false, fromGroup: true, listed: false },
    { dotVisible: true, fromGroup: true, listed: false },
  ])(
    'Dot 可见性 $dotVisible、来自 Dot 组 $fromGroup 时，侧栏与位置操作使用同一父项清单',
    ({ dotVisible, fromGroup, listed }) => {
      const sessions = [
        rec('leaf', 3, { engine: 'codex', delegationParentId: 'child' }),
        rec('child', 2, { engine: 'codex', delegationParentId: 'parent', pinnedAt: 1 }),
        rec('parent', 1, { engine: 'dot', ...(fromGroup ? { dot: { account: 'a', id: 'd', threadId: 't' } } : {}) }),
      ]
      const source = sidebarSource(projects, sessions, 'local', dotVisible, machineOf)
      const data = sidebarData(source.projects, source.sessions, {}, String)
      expect(hasVisibleDelegationParent('child', source.projects, source.sessions)).toBe(listed)
      expect(hasVisibleDelegationParent('leaf', source.projects, source.sessions)).toBe(true)
      expect(data.recent.map(r => r.id)).toEqual([listed ? 'parent' : 'child'])
      const child = { id: 'child', pinnedAt: 1, childSessions: [{ id: 'leaf' }] }
      if (listed) {
        expect(data.projects[0].sessions).toMatchObject([{ id: 'parent', childSessions: [child] }])
        expect(data.pinned).toEqual([])
      } else {
        expect(data.projects[0].sessions).toEqual([])
        expect(data.pinned).toMatchObject([child])
      }
      // 隐藏只影响展示和位置入口，原始清单仍包含父和后代。
      expect(hasVisibleDelegationParent('child', projects, sessions)).toBe(true)
    },
  )

  it('按目标机器隔离项目和会话，即使错误引用另一台机器的父 ID 也不会接到它下面', () => {
    const remoteProject = { ...projects[0], id: 'ssh-ab~p' }
    const all = [...projects, remoteProject]
    const sessions = [
      rec('ssh-ab~child', 6, { projectId: remoteProject.id, delegationParentId: 'ssh-ab~parent' }),
      rec('ssh-ab~parent', 5, { projectId: remoteProject.id }),
      rec('localChild', 4, { delegationParentId: 'wsl-cd~parent', pinnedAt: 1 }),
      rec('wsl-cd~parent', 3),
      rec('local', 2),
    ]
    const local = sidebarSource(all, sessions, 'local', true, machineOf)
    expect(local.projects).toEqual(projects)
    expect(local.sessions.map(s => s.record.id)).toEqual(['localChild', 'local'])
    expect(hasVisibleDelegationParent('localChild', local.projects, local.sessions)).toBe(false)
    expect(sidebarData(local.projects, local.sessions, {}, String).pinned.map(s => s.id)).toEqual(['localChild'])
    const remote = sidebarSource(all, sessions, 'ssh-ab', true, machineOf)
    expect(remote.projects).toEqual([remoteProject])
    expect(remote.sessions.map(s => s.record.id)).toEqual(['ssh-ab~child', 'ssh-ab~parent'])
    expect(hasVisibleDelegationParent('ssh-ab~child', remote.projects, remote.sessions)).toBe(true)
    expect(sidebarData(remote.projects, remote.sessions, {}, String).projects[0].sessions).toMatchObject([
      { id: 'ssh-ab~parent', childSessions: [{ id: 'ssh-ab~child' }] },
    ])
  })

  it('同一列表中的新旧子任务折入主会话，保留子任务顺序和最近记录顺序', () => {
    const sessions = [
      rec('new', 9, { delegationParentId: 'main', delegationPermission: 'inherit' }),
      rec('other', 8),
      rec('old', 7, { delegationParentId: 'main' }),
      rec('main', 6),
      rec('manual', 5, { delegationParentId: 'main', delegationPermission: 'custom' }),
    ]
    const data = sidebarData(projects, sessions, {}, String)
    const rows = data.projects[0].sessions
    expect(rows.map(r => r.id)).toEqual(['other', 'main'])
    expect(rows[1].childSessions?.map(r => [r.id, r.branch?.depth ?? null, r.branch?.tag ?? null])).toEqual([
      ['new', 0, 'delegation'],
      ['old', 0, 'delegation'],
      ['manual', 0, 'delegation'],
    ])
    expect(data.recent.map(r => r.id)).toEqual(['other', 'main'])
    expect(sessions[0].record.branch).toBeUndefined()
    expect(sessions[0].record.forkedFrom).toBeUndefined()
  })

  it('同组父会话只输出一次，子任务保留 waiting / starting 状态', () => {
    const sessions = [
      { ...rec('waiting', 9, { delegationParentId: 'main' }), state: 'waiting' },
      { ...rec('ended', 8, { delegationParentId: 'main' }), state: 'idle' },
      { ...rec('main', 7), state: 'idle' },
      { ...rec('starting', 6, { delegationParentId: 'main' }), state: 'starting' },
    ] as SessionSummary[]
    const rows = sidebarData(projects, sessions, {}, String).projects[0].sessions
    expect(rows.map(row => row.id)).toEqual(['main'])
    expect(rows[0].childSessions?.map(child => [child.id, child.taskState])).toEqual([
      ['waiting', 'waiting'],
      ['ended', 'idle'],
      ['starting', 'starting'],
    ])
  })

  it('最近任务省略项目、聊天或置顶中可见父会话的同项目子项，保留孤儿和不可见父项的子项', () => {
    const sessions = [
      rec('child-project', 140, { delegationParentId: 'parent-project' }),
      rec('child-chat', 139, { projectId: 'chat', delegationParentId: 'parent-chat' }),
      rec('child-pinned', 138, { delegationParentId: 'parent-pinned' }),
      rec('orphan', 137, { delegationParentId: 'removed' }),
      rec('child-archived-parent', 136, { delegationParentId: 'parent-archived' }),
      rec('child-cross-project', 135, { delegationParentId: 'parent-cross' }),
      rec('child-hidden-parent', 134, { projectId: 'missing-project', delegationParentId: 'parent-hidden' }),
      rec('child-removed-parent', 133, { delegationParentId: 'parent-removed' }),
      rec('parent-project', 30),
      rec('parent-chat', 29, { projectId: 'chat' }),
      rec('parent-pinned', 28, { pinnedAt: 1 }),
      rec('parent-archived', 27, { archivedAt: 1 }),
      rec('parent-cross', 26, { projectId: 'q' }),
      rec('parent-hidden', 25, { projectId: 'missing-project' }),
    ]
    const data = sidebarData(projects, sessions, {}, String)

    expect(data.projects[0].sessions.map(row => row.id)).toContain('parent-project')
    expect(data.chats.map(row => row.id)).toContain('parent-chat')
    expect(data.pinned.map(row => row.id)).toContain('parent-pinned')
    expect(data.recent.map(row => row.id)).toEqual([
      'orphan',
      'child-cross-project',
      'child-hidden-parent',
      'child-removed-parent',
      'parent-project',
      'parent-chat',
      'parent-pinned',
      'parent-cross',
    ])
  })

  it('真实分支和子任务可以按实际父子关系混排', () => {
    const fork = (parent: string) => ({
      forkedFrom: { sessionId: parent, title: parent },
      branch: {
        copyId: null,
        gitBranch: null,
        baseBranch: 'main',
        startCommit: null,
        startAfter: null,
        mergedAt: null,
      },
    })
    const sessions = [
      rec('nested', 9, fork('worker')),
      rec('worker', 8, { delegationParentId: 'branch' }),
      rec('other', 7),
      rec('branch', 6, fork('main')),
      rec('main', 5),
    ]
    const rows = sidebarData(projects, sessions, {}, String).projects[0].sessions
    expect(rows.map(r => [r.id, r.branch?.depth ?? null, r.branch?.tag ?? null])).toEqual([
      ['other', null, null],
      ['main', null, null],
      ['branch', 1, 'shared'],
      ['nested', 3, 'shared'],
    ])
    expect(rows.find(r => r.id === 'branch')?.childSessions?.map(r => r.id)).toEqual(['worker'])
  })

  it('未归档子项随父归档，未置顶子项随父置顶，只有上级移除时单列', () => {
    const sessions = [
      rec('active', 9, { delegationParentId: 'archived' }),
      rec('missing', 8, { delegationParentId: 'removed' }),
      rec('separate', 7, { delegationParentId: 'pin' }),
      rec('archivedChild', 6, { delegationParentId: 'archived', archivedAt: 2 }),
      rec('archived', 5, { archivedAt: 1 }),
      rec('pin', 4, { pinnedAt: 1 }),
    ]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.projects[0].sessions.map(r => [r.id, r.branch?.depth, r.branch?.tag])).toEqual([
      ['missing', 0, 'delegation'],
    ])
    expect(data.projects[0].archived?.map(r => r.id)).toEqual(['archived'])
    expect(data.projects[0].archived?.[0].childSessions?.map(r => [r.id, r.archivedAt])).toEqual([
      ['active', null],
      ['archivedChild', 2],
    ])
    expect(data.pinned.map(r => r.id)).toEqual(['pin'])
    expect(data.pinned[0].childSessions).toMatchObject([{ id: 'separate', pinnedAt: null, projectId: 'p' }])
    expect(data.recent.map(r => r.id)).toEqual(['missing', 'pin'])
  })

  it('旧记录重载时按根的位置和时间排序，独立置顶、归档的子项保留真实状态，不改原记录', () => {
    const sessions = [
      rec('pinnedChild', 12, { delegationParentId: 'main', pinnedAt: 99 }),
      rec('archivedChild', 11, { delegationParentId: 'main', archivedAt: 3 }),
      rec('both', 10, { delegationParentId: 'pin', archivedAt: 4, pinnedAt: 5 }),
      rec('main', 9, { bottomedAt: 8 }),
      rec('pin', 8, { pinnedAt: 2 }),
      rec('anotherPin', 7, { pinnedAt: 3 }),
      rec('other', 6),
    ]
    const loaded = JSON.parse(JSON.stringify(sessions)) as SessionSummary[]
    const data = sidebarData(projects, loaded, {}, String)
    expect(data.projects[0].sessions.map(r => r.id)).toEqual(['other', 'main'])
    expect(data.projects[0].archived).toEqual([])
    expect(data.projects[0].sessions[1].childSessions).toMatchObject([
      { id: 'pinnedChild', pinnedAt: 99, archivedAt: null, bottomedAt: null },
      { id: 'archivedChild', pinnedAt: null, archivedAt: 3 },
    ])
    expect(data.pinned.map(r => r.id)).toEqual(['anotherPin', 'pin'])
    expect(data.pinned[1].childSessions).toMatchObject([{ id: 'both', archivedAt: 4, pinnedAt: 5 }])
    expect(data.recent.map(r => r.id)).toEqual(['pin', 'anotherPin', 'other', 'main'])
    expect(loaded).toEqual(sessions)
  })

  it('普通分支不随上级置顶或归档，分支自己的委派子项仍跟随分支', () => {
    const fork = (parent: string) => ({ forkedFrom: { sessionId: parent, title: parent }, branch: { copyId: 'c' } })
    const data = sidebarData(
      projects,
      [
        rec('copy', 9, fork('pin')),
        rec('worker', 8, { delegationParentId: 'copy', pinnedAt: 5 }),
        rec('other', 7, fork('archived')),
        rec('pin', 6, { pinnedAt: 3 }),
        rec('archived', 5, { archivedAt: 1 }),
      ],
      {},
      String,
    )
    expect(data.projects[0].sessions).toMatchObject([
      { id: 'copy', branch: { depth: 0, tag: 'copy' }, childSessions: [{ id: 'worker' }] },
      { id: 'other', branch: { depth: 0, tag: 'copy' } },
    ])
    expect(data.pinned.map(r => r.id)).toEqual(['pin'])
    expect(data.projects[0].archived?.map(r => r.id)).toEqual(['archived'])
    expect(data.recent.map(r => r.id)).toEqual(['copy', 'other', 'pin'])
  })

  it.each([{ pinnedAt: 1 }, { archivedAt: 2 }])('从子任务手动分叉保留权限字段，位置独立于原上级 %o', position => {
    const inherited = {
      delegationParentId: 'main',
      delegationPermission: 'custom',
      forkedFrom: { sessionId: 'child', title: 'child' },
    }
    const sessions = [
      rec('own', 10, { delegationParentId: 'fork', forkedFrom: null }),
      rec('fork', 9, inherited),
      rec('child', 8, { delegationParentId: 'main' }),
      rec('main', 7, position),
    ]
    const data = sidebarData(projects, sessions, {}, String)
    const rows = data.projects[0].sessions
    expect(rows).toMatchObject([{ id: 'fork', childSessions: [{ id: 'own', branch: { tag: 'delegation' } }] }])
    expect(rows[0].branch).toBeUndefined()
    expect(rows[0].delegationParentId).toBeUndefined()
    expect(data.recent[0].id).toBe('fork')
    expect(data.recent[0]).not.toHaveProperty('branch')
    expect('pinnedAt' in position ? data.pinned : data.projects[0].archived).toMatchObject([
      { id: 'main', childSessions: [{ id: 'child' }] },
    ])
    expect(hasVisibleDelegationParent('fork', projects, sessions)).toBe(false)
    expect(hasVisibleDelegationParent('own', projects, sessions)).toBe(true)
    expect(sessions[1].record).toMatchObject(inherited)
  })

  it('双字段手动分支按实际分叉来源缩进，仍可承接自己的委派后代', () => {
    const sessions = [
      rec('copy', 9, {
        delegationParentId: 'main',
        forkedFrom: { sessionId: 'child', title: 'child' },
        branch: { copyId: 'c' },
      }),
      rec('own', 8, { delegationParentId: 'copy' }),
      rec('child', 7, { delegationParentId: 'main' }),
      rec('other', 6),
      rec('main', 5),
    ]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.projects[0].sessions).toMatchObject([
      { id: 'other' },
      { id: 'main', childSessions: [{ id: 'child' }] },
      { id: 'copy', branch: { depth: 2, tag: 'copy' }, childSessions: [{ id: 'own' }] },
    ])
    expect(data.recent.map(row => row.id)).toEqual(['copy', 'other', 'main'])
    expect(data.recent[0]).toMatchObject({ branch: { depth: 0, tag: 'copy' } })
    expect(hasVisibleDelegationParent('copy', projects, sessions)).toBe(false)
  })

  it('缺失项目时可见的置顶根仍能承接子项，不可见根不吞掉子项', () => {
    const sessions = [
      rec('child', 9, { delegationParentId: 'pin' }),
      rec('pin', 8, { pinnedAt: 5 }),
      rec('leaf', 8, { delegationParentId: 'visible' }),
      rec('visible', 7, { delegationParentId: 'invisible', pinnedAt: 3 }),
      rec('invisible', 6, { archivedAt: 2 }),
      rec('orphan', 5, { delegationParentId: 'invisible' }),
    ]
    const data = sidebarData([], sessions, {}, String)
    expect(data.pinned).toMatchObject([
      { id: 'pin', childSessions: [{ id: 'child' }] },
      { id: 'visible', childSessions: [{ id: 'leaf' }] },
    ])
    expect(data.recent.map(r => r.id)).toEqual(['pin', 'visible', 'orphan'])
  })

  it('位置操作与可见嵌套一致，项目缺失时单独置顶的子根可取消置顶，后代仍由它管理', () => {
    const sessions = [
      rec('leaf', 6, { delegationParentId: 'pin' }),
      rec('pin', 5, { delegationParentId: 'hidden', pinnedAt: 1 }),
      rec('hidden', 4),
      rec('archived', 3, { pinnedAt: 2, archivedAt: 1 }),
      rec('standalone', 2, { delegationParentId: 'archived', pinnedAt: 3 }),
      rec('chatRoot', 1, { projectId: 'chat' }),
      rec('chatChild', 0, { projectId: 'chat', delegationParentId: 'chatRoot' }),
    ]
    const data = sidebarData([], sessions, {}, String)
    expect(data.pinned.map(row => row.id)).toEqual(['standalone', 'pin'])
    expect(data.pinned[1].childSessions?.map(row => row.id)).toEqual(['leaf'])
    for (const id of ['pin', 'standalone', 'hidden', 'chatRoot', 'missing']) {
      expect(hasVisibleDelegationParent(id, [], sessions)).toBe(false)
    }
    expect(hasVisibleDelegationParent('leaf', [], sessions)).toBe(true)
    expect(hasVisibleDelegationParent('chatChild', [], sessions)).toBe(true)
    expect(hasVisibleDelegationParent('pin', projects, sessions)).toBe(true)
    expect(hasVisibleDelegationParent('standalone', projects, sessions)).toBe(true)
  })

  it('环、自指和指向环的会话全部单列，不能从最近任务或普通项目消失', () => {
    const sessions = [
      rec('self', 9, { delegationParentId: 'self' }),
      rec('x', 8, { delegationParentId: 'y' }),
      rec('y', 7, { delegationParentId: 'x' }),
      rec('z', 6, { delegationParentId: 'y' }),
      rec('pin', 5, { delegationParentId: 'x', pinnedAt: 1 }),
    ]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.projects[0].sessions.map(r => r.id)).toEqual(['self', 'x', 'y', 'z'])
    expect(data.pinned.map(r => r.id)).toEqual(['pin'])
    expect(data.recent.map(r => r.id)).toEqual(['self', 'x', 'y', 'z', 'pin'])
    expect(data.projects[0].sessions.every(r => !r.childSessions)).toBe(true)
  })

  it('多层旧记录从最深子项开始到达时，按直接父级逐层嵌套且不递归爆栈', () => {
    const sessions = Array.from({ length: 12000 }, (_, i) =>
      rec(String(i), i, i ? { delegationParentId: String(i - 1), archivedAt: i % 2 ? 3 : null } : { pinnedAt: 1 }),
    ).reverse()
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.projects[0].sessions).toEqual([])
    expect(data.projects[0].archived).toEqual([])
    expect(data.recent.map(r => r.id)).toEqual(['0'])
    let rows = data.pinned
    let depth = 0
    while (rows.length === 1 && rows[0].id === String(depth) && depth < sessions.length) {
      rows = rows[0].childSessions ?? []
      depth++
    }
    expect(depth).toBe(sessions.length)
    expect(rows).toEqual([])
  })

  it('项目和会话同名时依照 ID 区分，不跨项目挂接', () => {
    const sessions = [
      rec('childQ', 9, { projectId: 'q', title: '子任务', delegationParentId: 'parentP' }),
      rec('childP', 8, { title: '子任务', delegationParentId: 'parentP' }),
      rec('parentQ', 7, { projectId: 'q', title: '主会话' }),
      rec('parentP', 6, { title: '主会话' }),
    ]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.projects[0].sessions.map(r => [r.id, r.branch?.depth ?? null])).toEqual([['parentP', null]])
    expect(data.projects[0].sessions[0].childSessions?.map(r => r.id)).toEqual(['childP'])
    expect(data.projects[1].sessions.map(r => [r.id, r.branch?.depth ?? null])).toEqual([
      ['childQ', 0],
      ['parentQ', null],
    ])
  })

  it('置顶列表只折入同项目的父子，保留孤儿和项目信息且不重复列入项目', () => {
    const sessions = [
      rec('worker', 9, { pinnedAt: 3, delegationParentId: 'main' }),
      rec('foreign', 8, { projectId: 'q', pinnedAt: 2, delegationParentId: 'main' }),
      rec('main', 7, { pinnedAt: 1 }),
    ]
    const data = sidebarData(projects, sessions, {}, String)
    expect(data.pinned.map(r => r.id)).toEqual(['foreign', 'main'])
    expect(data.pinned.find(r => r.id === 'main')?.childSessions?.map(r => r.id)).toEqual(['worker'])
    expect(data.pinned.find(r => r.id === 'main')?.childSessions?.[0]).toMatchObject({
      projectId: 'p',
      project: '项目',
      branch: { depth: 0, tag: 'delegation' },
    })
    expect(data.pinned.find(r => r.id === 'foreign')).toMatchObject({
      projectId: 'q',
      branch: { depth: 0, tag: 'delegation' },
    })
    expect(data.projects.flatMap(p => p.sessions)).toEqual([])
  })

  it('普通对话和已归档对话按根嵌套，跨组子项不重复', () => {
    const sessions = [
      rec('worker', 9, { projectId: 'chat', delegationParentId: 'main' }),
      rec('other', 8, { projectId: 'chat' }),
      rec('main', 7, { projectId: 'chat' }),
      rec('activeChild', 6, { projectId: 'chat', delegationParentId: 'archived' }),
      rec('archivedChild', 5, { projectId: 'chat', delegationParentId: 'archived', archivedAt: 2 }),
      rec('archived', 4, { projectId: 'chat', archivedAt: 1 }),
    ]
    const data = sidebarData([], sessions, {}, String)
    expect(data.chats.map(r => [r.id, r.branch?.depth ?? null, r.branch?.tag ?? null])).toEqual([
      ['other', null, null],
      ['main', null, null],
    ])
    expect(data.chats.find(r => r.id === 'main')?.childSessions?.map(r => r.id)).toEqual(['worker'])
    expect(data.chatsArchived.map(r => [r.id, r.branch?.depth ?? null])).toEqual([['archived', null]])
    expect(data.chatsArchived[0].childSessions?.map(r => [r.id, r.branch?.depth ?? null])).toEqual([
      ['activeChild', 0],
      ['archivedChild', 0],
    ])
    expect(data.recent.map(r => r.id)).toEqual(['other', 'main'])
  })

  it('远端无项目对话的多级子项随根置顶，不与本机对话混排', () => {
    const remote = { projectId: 'ssh-ab~chat' }
    const sessions = [
      rec('ssh-ab~leaf', 9, { ...remote, delegationParentId: 'ssh-ab~worker' }),
      rec('local', 8, { projectId: 'chat', delegationParentId: 'ssh-ab~parent' }),
      rec('ssh-ab~worker', 7, { ...remote, delegationParentId: 'ssh-ab~parent', archivedAt: 4 }),
      rec('ssh-ab~parent', 6, { ...remote, pinnedAt: 2 }),
    ]
    const data = sidebarData([], sessions, {}, String)
    expect(data.chats.map(r => r.id)).toEqual(['local'])
    expect(data.chatsArchived).toEqual([])
    expect(data.pinned).toMatchObject([
      {
        id: 'ssh-ab~parent',
        project: '对话',
        childSessions: [{ id: 'ssh-ab~worker', archivedAt: 4, childSessions: [{ id: 'ssh-ab~leaf' }] }],
      },
    ])
    expect(data.recent.map(r => r.id)).toEqual(['local', 'ssh-ab~parent'])
  })

  it('冻结最近排序时保留冻结后的同级顺序', () => {
    const sessions = [
      rec('first', 9, { delegationParentId: 'main' }),
      rec('second', 8, { delegationParentId: 'main' }),
      rec('main', 7),
    ]
    const frozen = new Map([
      ['first', 5],
      ['second', 6],
      ['main', 7],
    ])
    const data = sidebarData(projects, sessions, {}, String, frozen)
    expect(data.projects[0].sessions.map(r => r.id)).toEqual(['main'])
    expect(data.projects[0].sessions[0].childSessions?.map(r => r.id)).toEqual(['second', 'first'])
  })
})
