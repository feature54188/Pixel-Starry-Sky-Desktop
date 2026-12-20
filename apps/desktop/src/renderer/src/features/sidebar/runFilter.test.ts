import { describe, expect, it } from 'vitest'
import type { Project, Session } from '@/data'
import type { SessionLane } from '@/features/board/sessionLanes'
import { filterProjects, filterSessions, laneMatches } from './runFilter'

const lanes = new Map<string, SessionLane>([
  ['run', 'running'],
  ['ask', 'waiting'],
  ['err', 'failed'],
  ['new', 'unread'],
])
const project = (id: string, sessions: string[]): Project => ({
  id,
  name: id,
  expanded: false,
  sessions: sessions.map(s => ({ id: s, title: s, status: 'idle' })),
  archived: [{ id: `${id}-old`, title: 'old', status: 'idle' }],
})

describe('侧栏按状态筛选', () => {
  it('运行中只认 running；等你包括等你处理、出错、已暂停、新回复', () => {
    expect(laneMatches('running', 'running')).toBe(true)
    expect(laneMatches('waiting', 'running')).toBe(false)
    for (const lane of ['waiting', 'failed', 'paused', 'unread'] as const)
      expect(laneMatches(lane, 'waiting')).toBe(true)
    expect(laneMatches('running', 'waiting')).toBe(false)
    expect(laneMatches(undefined, 'waiting')).toBe(false)
  })
  it('项目只留符合的会话、全部展开、不带归档；没有符合的项目不显示', () => {
    const out = filterProjects(
      [project('a', ['run', 'idle']), project('b', ['ask', 'err', 'new']), project('c', ['x'])],
      lanes,
      'waiting',
    )
    expect(out.map(p => p.id)).toEqual(['b'])
    expect(out[0].sessions.map(s => s.id)).toEqual(['ask', 'err', 'new'])
    expect(out[0]).toMatchObject({ expanded: true, archived: [] })
    expect(filterProjects([project('a', ['run', 'idle'])], lanes, 'running')[0].sessions.map(s => s.id)).toEqual([
      'run',
    ])
  })
  it('置顶的会话同样筛', () => {
    expect(filterSessions([{ id: 'run' }, { id: 'ask' }, { id: 'idle' }], lanes, 'running')).toEqual([{ id: 'run' }])
  })

  it('活动子会话筛选时保留父行，只带出命中的子项', () => {
    const parent = {
      id: 'parent',
      title: 'parent',
      status: 'idle' as const,
      childSessions: [
        { id: 'run', title: 'run', status: 'running' as const, taskState: 'running' as const },
        { id: 'ask', title: 'ask', status: 'running' as const, taskState: 'waiting' as const },
      ],
    }
    expect(filterSessions([parent], lanes, 'running')).toEqual([
      { ...parent, childSessions: [parent.childSessions[0]] },
    ])
    expect(filterSessions([parent], lanes, 'waiting')).toEqual([
      { ...parent, childSessions: [parent.childSessions[1]] },
    ])
  })

  it('多级筛选保留全部命中路径和兄弟顺序，命中根也要剪掉未命中后代，不改输入', () => {
    const root = {
      id: 'root',
      pinnedAt: 1,
      childSessions: [
        { id: 'skip', childSessions: [{ id: 'none' }] },
        { id: 'left', title: '左', childSessions: [{ id: 'ask' }, { id: 'run' }] },
        { id: 'right', childSessions: [{ id: 'err' }, { id: 'idle' }, { id: 'new' }] },
      ],
    }
    const rows = [root, { id: 'missing' }, { id: 'second' }]
    const before = structuredClone(rows)
    const withRoots = new Map(lanes).set('root', 'running').set('second', 'running')
    expect(filterSessions(rows, withRoots, 'running')).toEqual([
      { id: 'root', pinnedAt: 1, childSessions: [{ id: 'left', title: '左', childSessions: [{ id: 'run' }] }] },
      { id: 'second' },
    ])
    expect(filterSessions(rows, withRoots, 'waiting')).toEqual([
      {
        id: 'root',
        pinnedAt: 1,
        childSessions: [
          { id: 'left', title: '左', childSessions: [{ id: 'ask' }] },
          { id: 'right', childSessions: [{ id: 'err' }, { id: 'new' }] },
        ],
      },
    ])
    expect(rows).toEqual(before)
  })

  it('12000 层只命中最深节点时保留完整路径，未命中时整组排除', () => {
    const depth = 12000
    let root: Session = { id: 'run', title: 'leaf', status: 'running' }
    for (let i = depth - 2; i >= 0; i--)
      root = { id: String(i), title: 'parent', status: 'idle', childSessions: [root] }
    const projects = [{ ...project('p', []), sessions: [root] }]
    const out = filterProjects(projects, lanes, 'running')
    expect(out).toHaveLength(1)
    let path = out[0].sessions
    let count = 0
    while (path.length === 1 && count < depth - 1 && path[0].id === String(count)) {
      path = path[0].childSessions ?? []
      count++
    }
    expect(count).toBe(depth - 1)
    expect(path.map(s => s.id)).toEqual(['run'])
    expect(filterProjects(projects, lanes, 'waiting')).toEqual([])
  })
})
