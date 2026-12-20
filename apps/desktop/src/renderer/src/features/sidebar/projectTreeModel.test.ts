import { describe, expect, it } from 'vitest'
import type { Session } from '@/data'
import type { SessionLane } from '@/features/board/sessionLanes'
import {
  ARCHIVED_PAGE,
  extraConversations,
  flattenSessions,
  foldChannels,
  nextBatchCount,
  projectCounts,
  projectFolders,
  reconcileSubsessionOpen,
  reconcileExpandedScope,
  sessionOwnerScope,
  sessionTreeCount,
  visibleArchived,
  visibleSessions,
} from './projectTreeModel'

const session = (id: string, status: 'idle' | 'running' | 'unread' = 'idle') => ({ id, title: id, status })

describe('项目标题的状态数', () => {
  it('等你批准 / 出错 / 暂停算等你，在跑算运行，新回复都不算', () => {
    const lanes = new Map<string, SessionLane>([
      ['a', 'running'],
      ['b', 'waiting'],
      ['c', 'failed'],
      ['d', 'unread'],
    ])
    // e 没进看板分类但状态是 running（刚开始跑）也算
    const sessions = [
      session('a', 'running'),
      session('b', 'running'),
      session('c'),
      session('d', 'unread'),
      session('e', 'running'),
    ]
    expect(projectCounts(sessions, lanes)).toEqual({ running: 2, waiting: 2 })
  })

  it('折入父会话的活动子项仍计入项目标题状态', () => {
    expect(projectCounts([{ ...session('parent'), childSessions: [session('child', 'running')] }], new Map())).toEqual({
      running: 1,
      waiting: 0,
    })
  })
})

describe('调度子任务折叠状态', () => {
  it('新活动子任务自动展开，最后一个结束时收起', () => {
    expect(reconcileSubsessionOpen(false, ['a'], ['a', 'b'])).toBe(true)
    expect(reconcileSubsessionOpen(true, ['a'], [])).toBe(false)
  })

  it('批量活动项只重排时保留手动折叠，同样数量换入新任务时展开', () => {
    const ids = Array.from({ length: 12000 }, (_, i) => String(i))
    expect(reconcileSubsessionOpen(false, ids, [...ids].reverse())).toBe(false)
    expect(reconcileSubsessionOpen(false, ids, [...ids.slice(1), 'new'])).toBe(true)
  })

  it('非最后一个子任务结束或没有状态变化时保留手动折叠', () => {
    expect(reconcileSubsessionOpen(false, ['a', 'b'], ['b'])).toBe(false)
    expect(reconcileSubsessionOpen(false, ['a'], ['a'])).toBe(false)
    expect(reconcileSubsessionOpen(true, [], [])).toBe(true)
  })
})

describe('先列哪几个对话', () => {
  const sessions = Array.from({ length: 9 }, (_, i) => session(`s${i}`))
  const none = new Map<string, SessionLane>()

  it('不超过 5 个全部列出', () => {
    expect(visibleSessions(sessions.slice(0, 5), { all: false, selected: null, lanes: none })).toEqual({
      shown: sessions.slice(0, 5),
      hidden: 0,
    })
  })

  it('先列 5 个，后面的只露当前打开的和有状态的', () => {
    const list = sessions.map(s => (s.id === 's7' ? session('s7', 'unread') : s))
    const lanes = new Map<string, SessionLane>([['s6', 'waiting']])
    const { shown, hidden } = visibleSessions(list, { all: false, selected: 's8', lanes })
    expect(shown.map(s => s.id)).toEqual(['s0', 's1', 's2', 's3', 's4', 's6', 's7', 's8'])
    expect(hidden).toBe(1)
  })

  it('父会话在前五项外时，活动或选中的子会话仍能带出父组', () => {
    const list = [...sessions.slice(0, 8), { ...session('parent'), childSessions: [session('worker', 'running')] }]
    const { shown } = visibleSessions(list, { all: false, selected: null, lanes: none })
    expect(shown.map(s => s.id)).toContain('parent')
    expect(visibleSessions(list, { all: false, selected: 'worker', lanes: none }).shown.map(s => s.id)).toContain(
      'parent',
    )
  })

  it('点了「还有 N 个」全部列出', () => {
    expect(visibleSessions(sessions, { all: true, selected: null, lanes: none })).toEqual({
      shown: sessions,
      hidden: 0,
    })
  })

  it('渐进分批展开（5 → +10 → +20 → +30…），且运行中/选中项不吃掉新批次名额', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(extraConversations)).toEqual([0, 10, 30, 60, 100, 150, 210])
    expect(extraConversations(Infinity)).toBe(Infinity)
    expect(nextBatchCount(0, 200)).toBe(10)
    expect(nextBatchCount(1, 190)).toBe(20)
    expect(nextBatchCount(2, 12)).toBe(12)

    const many = Array.from({ length: 40 }, (_, i) => session(`s${i}`, i === 6 || i === 7 ? 'running' : 'idle'))
    const lanes = new Map<string, SessionLane>([['s8', 'waiting']])
    // 初始 5 条 + s6/s7/s8 例外 = 8 条，隐藏 32 条
    const p0 = visibleSessions(many, { all: false, additional: extraConversations(0), selected: 's35', lanes })
    expect(p0.shown.map(s => s.id)).toEqual(['s0', 's1', 's2', 's3', 's4', 's6', 's7', 's8', 's35'])
    expect(p0.hidden).toBe(31)

    // 第 1 次点击：从隐藏的 31 条里准确多露 10 条（不被运行中 s6/s7/s8 吃掉名额）
    const p1 = visibleSessions(many, { all: false, additional: extraConversations(1), selected: 's35', lanes })
    expect(p1.shown).toHaveLength(19)
    expect(p1.hidden).toBe(21)

    // 第 2 次点击（累计额外 +30）：再多露 20 条，只剩 1 条隐藏
    const p2 = visibleSessions(many, { all: false, additional: extraConversations(2), selected: 's35', lanes })
    expect(p2.shown).toHaveLength(39)
    expect(p2.hidden).toBe(1)

    // Shift+点击（Infinity）：全部展开
    const all = visibleSessions(many, { all: false, additional: extraConversations(Infinity), selected: 's35', lanes })
    expect(all.shown).toHaveLength(40)
    expect(all.hidden).toBe(0)
  })
})

describe('折入父行的子会话计数', () => {
  it('可在项目和归档总数或批量操作时恢复扁平会话集合', () => {
    const parent = {
      ...session('parent'),
      childSessions: [{ ...session('worker'), childSessions: [session('nested')] }],
    }
    expect(flattenSessions([parent]).map(s => s.id)).toEqual(['parent', 'worker', 'nested'])
  })
})

describe('多层委派树', () => {
  const group = (id: string, leaf: Session): Session => ({
    ...session(id),
    childSessions: [{ ...session(id + '-middle'), childSessions: [leaf] }],
  })

  it('按父行、各自后代、后续兄弟的顺序展开，计数不重复', () => {
    const left = group('left', session('leaf', 'running'))
    const right = session('right', 'running')
    const rows = [{ ...session('root'), childSessions: [left, right] }, session('last')]
    const flat = flattenSessions(rows)
    expect(flat.map(row => row.id)).toEqual(['root', 'left', 'left-middle', 'leaf', 'right', 'last'])
    expect(flat[1]).toBe(left)
    expect(sessionTreeCount(rows)).toBe(6)
    expect(projectCounts(rows, new Map([['leaf', 'waiting']]))).toEqual({ running: 1, waiting: 1 })
  })

  it('12000 层委派仍能计数、扁平化、定位会话和分页', () => {
    const depth = 12000
    let root: Session = session(String(depth - 1), 'running')
    for (let i = depth - 2; i >= 0; i--) root = { ...session(String(i)), childSessions: [root] }
    const rows = [root]
    const leafId = String(depth - 1)
    expect(projectCounts(rows, new Map([['1', 'failed']]))).toEqual({ running: 1, waiting: 1 })
    expect(sessionTreeCount(rows)).toBe(depth)
    const flat = flattenSessions(rows)
    expect(flat).toHaveLength(depth)
    expect(flat.every((s, i) => s.id === String(i))).toBe(true)
    expect(sessionOwnerScope(leafId, [], [], [{ id: 'project', sessions: rows }])).toBe('project')
    expect(sessionOwnerScope('absent', rows, [], [])).toBeNull()
    const list = [...Array.from({ length: 6 }, (_, i) => session('s' + i)), root]
    expect(visibleSessions(list, { all: false, selected: null, lanes: new Map() }).shown.at(-1)).toBe(root)
    expect(visibleArchived(list, 5, null).shown.at(-1)).toBe(root)
  })

  it('无项目对话和归档对话的子项、孙项都属于 chat，项目归档后代仍属于项目', () => {
    const chats = [group('chat', session('leaf'))]
    const archived = [group('old', session('history'))]
    for (const id of ['chat-middle', 'leaf', 'old-middle', 'history']) {
      const activeScope = sessionOwnerScope(id, chats, archived, [])
      expect(activeScope).toBe('chat')
      const expanded = { scope: 'chat', pages: 1 }
      expect(
        reconcileExpandedScope(expanded, {
          selectedSessionId: id,
          prevSelectedSessionId: 'chat',
          activeScope,
          collapsedIds: new Set(),
        }),
      ).toBe(expanded)
    }
    expect(sessionOwnerScope('history', [], [], [{ id: 'p', sessions: [], archived }])).toBe('p')
  })

  it('活动、选中、有新回复或看板状态的孙项额外带出父组，不占展开名额', () => {
    const first = Array.from({ length: 5 }, (_, i) => session('s' + i))
    const list = [
      ...first,
      group('selected', session('pick')),
      group('running', session('active', 'running')),
      group('waiting', { ...session('ask'), taskState: 'waiting' }),
      group('marked', session('card')),
      group('unread', session('new', 'unread')),
      session('extra'),
      group('hidden', session('idle')),
    ]
    const { shown, hidden } = visibleSessions(list, {
      all: false,
      selected: 'pick',
      additional: 1,
      lanes: new Map([['card', 'paused']]),
    })
    expect(shown.slice(5).map(s => s.id)).toEqual(['selected', 'running', 'waiting', 'marked', 'unread', 'extra'])
    expect(hidden).toBe(1)
  })

  it('归档分页保留选中或有活动的孙项所在根，只有 id 的普通后代不影响分页', () => {
    const list = [
      session('first'),
      group('idle', session('idleLeaf')),
      { id: 'minimal', childSessions: [{ id: 'onlyId' }] },
      group('selected', session('pick')),
      group('running', session('active', 'running')),
      group('starting', { ...session('new'), taskState: 'starting' }),
    ]
    const { shown, hidden } = visibleArchived(list, 1, 'pick')
    expect(shown.map(row => row.id)).toEqual(['first', 'selected', 'running', 'starting'])
    expect(hidden).toBe(2)
  })
})

describe('手风琴式自动收缩', () => {
  const chats = [session('c1')]
  const projects = [
    { id: 'p1', sessions: [session('a1'), session('a2')], archived: [session('a3')] },
    { id: 'p2', sessions: [session('b1')] },
  ]

  it('识别当前会话归属的分组或项目', () => {
    expect(sessionOwnerScope('c1', chats, [], projects)).toBe('chat')
    expect(sessionOwnerScope('a3', chats, [], projects)).toBe('p1')
    expect(sessionOwnerScope('b1', chats, [], projects)).toBe('p2')
    expect(sessionOwnerScope('missing', chats, [], projects)).toBeNull()
  })

  it('切到别的项目会话或折叠当前项目时自动收缩，在本项目内浏览不收缩', () => {
    const state = { scope: 'p1', pages: 2 }
    // 仍在 p1 内切换会话：不收缩
    expect(
      reconcileExpandedScope(state, {
        selectedSessionId: 'a2',
        prevSelectedSessionId: 'a1',
        activeScope: 'p1',
        collapsedIds: new Set(),
      }),
    ).toEqual(state)
    // 原先选在 p2，但用户刚刚手动展开 p1（selectedSessionId 没变）：不误收缩
    expect(
      reconcileExpandedScope(state, {
        selectedSessionId: 'b1',
        prevSelectedSessionId: 'b1',
        activeScope: 'p2',
        collapsedIds: new Set(),
      }),
    ).toEqual(state)
    // 原先选在 p2 的 b1、展开了 p1，又点到 p2 的另一个会话 b2：自动收缩 p1
    expect(
      reconcileExpandedScope(state, {
        selectedSessionId: 'b2',
        prevSelectedSessionId: 'b1',
        activeScope: 'p2',
        collapsedIds: new Set(),
      }),
    ).toBeNull()
    // 用户从 p1 切到 p2 的会话：自动收缩
    expect(
      reconcileExpandedScope(state, {
        selectedSessionId: 'b1',
        prevSelectedSessionId: 'a1',
        activeScope: 'p2',
        collapsedIds: new Set(),
      }),
    ).toBeNull()
    // 折叠 p1：自动重置，再次展开回到前 5 个
    expect(
      reconcileExpandedScope(state, {
        selectedSessionId: 'a1',
        prevSelectedSessionId: 'a1',
        activeScope: 'p1',
        collapsedIds: new Set(['p1']),
      }),
    ).toBeNull()
  })
})

describe('多文件夹项目的文件夹', () => {
  it('主文件夹在前、编号 0，附加文件夹从 1 起，有名字用名字', () => {
    expect(
      projectFolders({
        path: 'D:/PixelSky',
        folders: [{ path: 'D:/PixelSky-cloud', name: 'cloud' }, { path: 'E:\\docs' }],
      }),
    ).toEqual([
      { index: 0, name: 'PixelSky', path: 'D:/PixelSky' },
      { index: 1, name: 'cloud', path: 'D:/PixelSky-cloud' },
      { index: 2, name: 'docs', path: 'E:\\docs' },
    ])
  })

  it('单文件夹项目没有', () => {
    expect(projectFolders({ path: 'D:/PixelSky' })).toEqual([])
    expect(projectFolders({ path: 'D:/PixelSky', folders: [] })).toEqual([])
  })
})

describe('已归档先列几个', () => {
  const archived = Array.from({ length: 120 }, (_, i) => ({ id: `a${i}` }))
  it('不超过上限全列', () => {
    expect(visibleArchived(archived.slice(0, 10), ARCHIVED_PAGE, null)).toEqual({
      shown: archived.slice(0, 10),
      hidden: 0,
    })
  })
  it('超过上限只列前 limit 个，点「还有 N 个」后上限加一页', () => {
    expect(visibleArchived(archived, ARCHIVED_PAGE, null)).toEqual({
      shown: archived.slice(0, ARCHIVED_PAGE),
      hidden: 120 - ARCHIVED_PAGE,
    })
    expect(visibleArchived(archived, ARCHIVED_PAGE * 3, null).hidden).toBe(0)
  })
  it('当前打开的归档会话在后面也列出来', () => {
    const { shown, hidden } = visibleArchived(archived, ARCHIVED_PAGE, 'a99')
    expect(shown.at(-1)?.id).toBe('a99')
    expect(hidden).toBe(120 - ARCHIVED_PAGE - 1)
  })
  it('当前打开的已归档子会话会带出其父行', () => {
    const list = [...archived.slice(0, 51), { id: 'parent', childSessions: [{ id: 'child' }] }]
    const { shown, hidden } = visibleArchived(list, ARCHIVED_PAGE, 'child')
    expect(shown.at(-1)?.id).toBe('parent')
    expect(hidden).toBe(1)
  })
})

describe('频道的会话收成一行（sidebar-channel-fold.md）', () => {
  const none = new Map<string, SessionLane>()
  // 5 个频道成员都在最前面（刚刚活动），后面 6 个项目自己的对话
  const members = ['m1', 'm2', 'm3', 'm4', 'm5'].map(id => session(id))
  const own = ['o1', 'o2', 'o3', 'o4', 'o5', 'o6'].map(id => session(id))
  const channelOf = (id: string) => (id.startsWith('m') ? 'MV制作' : null)

  it('同一频道 2 个以上收成一行，放在最近那个的位置；「先列 5 个」只算项目自己的', () => {
    const {
      entries,
      hidden,
      own: count,
    } = foldChannels([...members, ...own], {
      channelOf,
      all: false,
      selected: null,
      lanes: none,
    })
    expect(entries.map(e => (e.kind === 'channel' ? `#${e.name}:${e.sessions.length}` : e.session.id))).toEqual([
      '#MV制作:5',
      'o1',
      'o2',
      'o3',
      'o4',
      'o5',
    ])
    expect([hidden, count]).toEqual([1, 6])
  })

  it('频道只有 1 个会话时照常一行；频道行带在跑、等你的数目', () => {
    const lanes = new Map<string, SessionLane>([
      ['m1', 'running'],
      ['m2', 'waiting'],
    ])
    const { entries } = foldChannels([session('m1', 'running'), session('m2'), session('x')], {
      channelOf: id => (id === 'x' ? '别的频道' : channelOf(id)),
      all: false,
      selected: null,
      lanes,
    })
    expect(entries[0]).toMatchObject({ kind: 'channel', running: 1, waiting: 1 })
    expect(entries[1]).toMatchObject({ kind: 'session', session: { id: 'x' } })
  })

  it('不收（筛选时传 channelOf 返回 null）就和原来一样', () => {
    const { entries, hidden } = foldChannels([...members, ...own], {
      channelOf: () => null,
      all: false,
      selected: null,
      lanes: none,
    })
    expect(entries).toHaveLength(5)
    expect(hidden).toBe(6)
  })
})
