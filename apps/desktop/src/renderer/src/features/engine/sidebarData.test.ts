import { describe, expect, it } from 'vitest'
import type { ProjectRecord, SessionSummary } from '@pixelsky/protocol'
import { captureRecency, demoSidebarData, freezeRecency, recentSpansProjects, sidebarData } from './sidebarData'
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
      'child-archived-parent',
      'child-cross-project',
      'child-hidden-parent',
      'child-removed-parent',
      'parent-project',
      'parent-chat',
      'parent-pinned',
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

  it('上级归档、置顶或移除时独立显示，同组归档后重新嵌套', () => {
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
      ['active', 0, 'delegation'],
      ['missing', 0, 'delegation'],
      ['separate', 0, 'delegation'],
    ])
    expect(data.projects[0].archived?.map(r => r.id)).toEqual(['archived'])
    expect(data.projects[0].archived?.[0].childSessions?.map(r => [r.id, r.branch?.depth ?? null])).toEqual([
      ['archivedChild', 0],
    ])
    expect(data.pinned.map(r => r.id)).toEqual(['pin'])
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

  it('普通对话和已归档对话分别嵌套，跨组子任务保持可见', () => {
    const sessions = [
      rec('worker', 9, { projectId: 'chat', delegationParentId: 'main' }),
      rec('other', 8, { projectId: 'chat' }),
      rec('main', 7, { projectId: 'chat' }),
      rec('orphan', 6, { projectId: 'chat', delegationParentId: 'archived' }),
      rec('archivedChild', 5, { projectId: 'chat', delegationParentId: 'archived', archivedAt: 2 }),
      rec('archived', 4, { projectId: 'chat', archivedAt: 1 }),
    ]
    const data = sidebarData([], sessions, {}, String)
    expect(data.chats.map(r => [r.id, r.branch?.depth ?? null, r.branch?.tag ?? null])).toEqual([
      ['other', null, null],
      ['main', null, null],
      ['orphan', 0, 'delegation'],
    ])
    expect(data.chats.find(r => r.id === 'main')?.childSessions?.map(r => r.id)).toEqual(['worker'])
    expect(data.chatsArchived.map(r => [r.id, r.branch?.depth ?? null])).toEqual([['archived', null]])
    expect(data.chatsArchived[0].childSessions?.map(r => [r.id, r.branch?.depth ?? null])).toEqual([
      ['archivedChild', 0],
    ])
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
