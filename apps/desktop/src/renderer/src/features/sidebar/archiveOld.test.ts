import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@pixelsky/protocol'
import {
  archiveFamilyItems,
  DAY_MS,
  idleLabel,
  isRunningError,
  parseDays,
  planArchive,
  skipReason,
  type ArchiveItem,
} from './archiveOld'

const now = 1_000 * DAY_MS
const item = (id: string, idle: number, extra: Partial<ArchiveItem> = {}): ArchiveItem => ({
  id,
  title: id,
  projectId: 'p1',
  projectName: 'p1',
  lastActive: now - idle * DAY_MS,
  pinned: false,
  running: false,
  open: false,
  channel: false,
  ...extra,
})

describe('按委派家族归档旧会话', () => {
  const session = (id: string, days: number, more = {}) =>
    ({
      record: { id, title: id, projectId: 'p1', updatedAt: now - days * DAY_MS, ...more },
      state: 'idle',
    }) as SessionSummary
  const options = {
    names: new Map([
      ['p1', '项目一'],
      ['p2', '项目二'],
    ]),
    opened: new Set(['open']),
    running: (s: SessionSummary) => s.state !== 'idle',
    inChannel: (id: string) => id === 'channel',
  }
  const plan = (items: ArchiveItem[]) => planArchive(items, { days: 14, now, projectId: null })

  it('只列根一次，用全组最后活动时间，已归档的中间层也参与判断', () => {
    const sessions = [
      session('leaf', 2, { delegationParentId: 'middle' }),
      session('middle', 20, { delegationParentId: 'root', archivedAt: 1 }),
      session('root', 50),
      session('old', 60),
      session('child', 17, { delegationParentId: 'old' }),
      session('recentArchived', 1, { delegationParentId: 'other', archivedAt: 1 }),
      session('other', 40),
    ]
    const before = structuredClone(sessions)
    const items = archiveFamilyItems(sessions, options)
    expect(items).toEqual([
      item('root', 2, { projectName: '项目一' }),
      item('old', 17, { projectName: '项目一' }),
      item('other', 1, { projectName: '项目一' }),
    ])
    expect(plan(items).pick.map(i => i.id)).toEqual(['old'])
    expect(sessions).toEqual(before)
  })

  it('任一成员受保护则整组跳过，保留原有优先级', () => {
    const items = archiveFamilyItems(
      [
        session('open', 50, { delegationParentId: 'middle' }),
        session('middle', 40, { delegationParentId: 'root' }),
        session('channel', 50, { delegationParentId: 'root' }),
        { ...session('worker', 25, { delegationParentId: 'root' }), state: 'waiting' },
        session('pinned', 33, { delegationParentId: 'root', archivedAt: 1, pinnedAt: 3 }),
        session('root', 55),
      ],
      options,
    )
    expect(items).toMatchObject([{ id: 'root', open: true, running: true, pinned: true, channel: true }])
    expect(plan(items).skip.map(s => s.reason)).toEqual(['pinned'])
    expect(plan(items).pick).toEqual([])
  })

  it('从子任务手动分叉独立参与批量归档，只汇总自己的委派后代', () => {
    const fork = { delegationParentId: 'main', forkedFrom: { sessionId: 'child', title: 'child' } }
    const items = archiveFamilyItems(
      [
        session('main', 80, { pinnedAt: 1 }),
        session('child', 50, { delegationParentId: 'main' }),
        session('fork', 40, fork),
        session('worker', 20, { delegationParentId: 'fork' }),
        session('branch', 30, { ...fork, branch: { copyId: 'c' } }),
        session('open', 25, { delegationParentId: 'branch' }),
      ],
      options,
    )
    expect(plan(items).pick).toEqual([item('fork', 20, { projectName: '项目一' })])
    expect(plan(items).skip.map(({ item, reason }) => [item.id, reason])).toEqual([
      ['main', 'pinned'],
      ['branch', 'open'],
    ])
  })

  it('已归档根不单选子项，孤儿、跨项目、分支、环和自指各自独立', () => {
    const items = archiveFamilyItems(
      [
        session('hidden', 40, { delegationParentId: 'archived' }),
        session('archived', 40, { archivedAt: 1 }),
        session('orphan', 40, { delegationParentId: 'missing' }),
        session('foreign', 40, { delegationParentId: 'archived', projectId: 'p2' }),
        session('fork', 40, { forkedFrom: { sessionId: 'archived' }, branch: {} }),
        session('self', 40, { delegationParentId: 'self' }),
        session('x', 40, { delegationParentId: 'y' }),
        session('y', 40, { delegationParentId: 'x' }),
      ],
      options,
    )
    expect(plan(items).pick.map(i => i.id)).toEqual(['orphan', 'foreign', 'fork', 'self', 'x', 'y'])
    expect(items[1].projectName).toBe('项目二')
  })
})

describe('planArchive', () => {
  it('只取超过天数的，最久的在前；刚好 14 天不算', () => {
    const plan = planArchive([item('a', 20), item('b', 14), item('c', 60), item('d', 3)], {
      days: 14,
      projectId: null,
      now,
    })
    expect(plan.pick.map(i => i.id)).toEqual(['c', 'a'])
    expect(plan.skip).toEqual([])
  })

  it('置顶 / 运行中 / 开着 / 频道绑定的进不会归档分组，并写原因', () => {
    const plan = planArchive(
      [
        item('pin', 30, { pinned: true }),
        item('run', 30, { running: true }),
        item('open', 30, { open: true }),
        item('chan', 30, { channel: true }),
        item('ok', 30),
        item('new', 1, { pinned: true }),
      ],
      { days: 14, projectId: null, now },
    )
    expect(plan.pick.map(i => i.id)).toEqual(['ok'])
    expect(plan.skip.map(s => [s.item.id, s.reason])).toEqual([
      ['pin', 'pinned'],
      ['run', 'running'],
      ['open', 'open'],
      ['chan', 'channel'],
    ])
  })

  it('范围限定到一个项目', () => {
    const plan = planArchive([item('a', 30), item('b', 30, { projectId: 'p2' })], {
      days: 14,
      projectId: 'p2',
      now,
    })
    expect(plan.pick.map(i => i.id)).toEqual(['b'])
  })

  it('原因优先级：置顶 > 运行中 > 开着 > 频道', () => {
    expect(skipReason(item('x', 1, { pinned: true, running: true, open: true, channel: true }))).toBe('pinned')
    expect(skipReason(item('x', 1, { running: true, open: true }))).toBe('running')
    expect(skipReason(item('x', 1, { open: true, channel: true }))).toBe('open')
    expect(skipReason(item('x', 1))).toBeNull()
  })
})

describe('parseDays', () => {
  it('只收 1 到 3650 的整数', () => {
    expect(parseDays('45')).toBe(45)
    expect(parseDays(' 7 ')).toBe(7)
    for (const bad of ['', '0', '-3', '1.5', 'abc', '3651', '99999']) expect(parseDays(bad)).toBeNull()
  })
})

describe('idleLabel', () => {
  it('天 / 周 / 月', () => {
    expect(idleLabel(now - 15 * DAY_MS, now)).toEqual({ key: 'archiveOld.ago.w', n: 2 })
    expect(idleLabel(now - 9 * DAY_MS, now)).toEqual({ key: 'archiveOld.ago.d', n: 9 })
    expect(idleLabel(now - 21 * DAY_MS, now)).toEqual({ key: 'archiveOld.ago.w', n: 3 })
    expect(idleLabel(now - 60 * DAY_MS, now)).toEqual({ key: 'archiveOld.ago.m', n: 2 })
  })
})

describe('isRunningError', () => {
  it('认出主进程的 SESSION_RUNNING，其它错误不算', () => {
    expect(isRunningError('Error invoking remote method: Error: SESSION_RUNNING')).toBe(true)
    expect(isRunningError('SESSION_NOT_FOUND')).toBe(false)
  })
})
