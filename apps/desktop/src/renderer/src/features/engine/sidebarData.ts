import {
  bottomOrder,
  delegationFamilies,
  isChatProject,
  pinnedOrder,
  type ProjectRecord,
  type SessionSummary,
} from '@pixelsky/protocol'
import type { Project, RecentItem, Session, SessionStatus } from '@/data/types'
import type { DemoSessionChange } from '@/data/types'
import { tr } from '@/i18n/core'
import { tuiBusy } from '@/features/terminal/tuiActivity'
import { listedSessions } from '@/features/dot/visibility'
/** 会话所属项目的显示名：内置「对话」写「对话」；项目已移除时 undefined */
export const orChat = (name: string | undefined, projectId: string | null | undefined): string | undefined =>
  name ?? (isChatProject(projectId) ? tr('sidebar.Sidebar.chat') : undefined)
/**
 * 运行中，或这一轮说完了但后台子智能体还在跑（docs/ui/notifications.md §7），
 * 或在终端模式里干活（宿主看不到终端里的引擎，按输出节奏判断，docs/ui/tui-toggle.md §5.5）。
 * 终端那部分读的是全局状态：hook 里用的要另外订阅 useTuiBusy
 */
export const busy = (s: SessionSummary): boolean =>
  s.state !== 'idle' || !!s.background || (!!s.record.tui && tuiBusy().has(s.record.id))
/** 侧栏「置顶」分组里的会话：带上所属项目名 */
export type PinnedSession = Session & { project?: string; projectId?: string }
/** 冻结快照：会话 ID → 冻结那一刻的 updatedAt（侧栏按「最近」排的那把钥匙） */
export type RecencyFreeze = ReadonlyMap<string, number>

/** 抓一份冻结快照：鼠标进侧栏时调用 */
export function captureRecency(sessions: readonly SessionSummary[]): RecencyFreeze {
  return new Map(sessions.map(s => [s.record.id, s.record.updatedAt]))
}

/**
 * 冻结「按最近活动自动排序」：快照里的会话按冻结时的 updatedAt 排（相同保持原顺序），
 * 快照里没有的（冻结期间新建的）用它真实的 updatedAt，所以排在最前面。
 * 只冻结这一把钥匙：置顶 / 置底 / 归档 / 换项目 / 改名都不看它，照旧即时生效（下游的 bottomOrder / pinnedOrder 是稳定排序）。
 * 没有快照（没冻结）时原样返回
 */
export function freezeRecency(sessions: SessionSummary[], frozen: RecencyFreeze | null | undefined): SessionSummary[] {
  if (!frozen?.size) return sessions
  const key = (s: SessionSummary): number => frozen.get(s.record.id) ?? s.record.updatedAt
  return sessions
    .map((s, i) => ({ s, i, k: key(s) }))
    .sort((a, b) => b.k - a.k || a.i - b.i)
    .map(x => x.s)
}

/** 侧栏展示与位置操作共用可见范围。归档确认仍按完整会话清单检查。 */
export function sidebarSource(
  projects: readonly ProjectRecord[],
  sessions: readonly SessionSummary[],
  machineId: string,
  dotVisible: boolean,
  machineOf: (id: string) => string,
): { projects: ProjectRecord[]; sessions: SessionSummary[] } {
  return {
    projects: projects.filter(p => machineOf(p.id) === machineId),
    sessions: listedSessions(
      sessions.filter(s => machineOf(s.record.id) === machineId),
      dotVisible,
    ),
  }
}

/** 项目移除后，只有未归档的置顶项能作为可见根。协议按父先子后列出每组成员。 */
function sidebarDelegations(projects: readonly Pick<ProjectRecord, 'id'>[], sessions: readonly SessionSummary[]) {
  const projectIds = new Set(projects.map(p => p.id))
  const records = new Map(sessions.map(({ record }) => [record.id, record]))
  const { membersByRoot } = delegationFamilies(records.values())
  const parents = new Map<string, string>()
  const positions = new Map<string, SessionSummary['record']>()
  for (const [rootId, members] of membersByRoot) {
    const root = records.get(rootId)!
    const listed = projectIds.has(root.projectId) || isChatProject(root.projectId)
    for (const id of members) {
      const record = records.get(id)!
      const parent = record.delegationParentId
      const inherited = parent && id !== rootId && positions.get(parent)
      if (parent && inherited) {
        parents.set(id, parent)
        positions.set(id, inherited)
      } else if (listed || (record.pinnedAt && !record.archivedAt)) {
        positions.set(id, record)
      }
    }
  }
  return { records, parents, positions }
}

/** 发起位置操作时按侧栏的实际嵌套关系复核一次。渲染时直接复用 childSessions。 */
export function hasVisibleDelegationParent(
  id: string,
  projects: readonly Pick<ProjectRecord, 'id'>[],
  sessions: readonly SessionSummary[],
): boolean {
  return sidebarDelegations(projects, sessions).parents.has(id)
}

export function sidebarData(
  projects: ProjectRecord[],
  allSessions: SessionSummary[],
  unread: Record<string, boolean>,
  time: (stamp: number) => string,
  /** 鼠标在侧栏里时的冻结快照；null / 不传是不冻结 */
  frozen?: RecencyFreeze | null,
): {
  projects: Project[]
  /** 不用项目的对话（没归档、没置顶的），按最近活动排 */
  chats: Session[]
  /** 归档了的不用项目的对话（「对话」分组底下的「已归档 N 个」） */
  chatsArchived: Session[]
  pinned: PinnedSession[]
  recent: Array<RecentItem & { status: SessionStatus }>
} {
  const sessions = freezeRecency(allSessions, frozen)
  const status = (s: SessionSummary): SessionStatus => (busy(s) ? 'running' : unread[s.record.id] ? 'unread' : 'idle')
  const row = (s: SessionSummary) => ({
    id: s.record.id,
    title: s.record.title,
    status: status(s),
    taskState: s.state,
    time: time(s.record.updatedAt),
    archivedAt: s.record.archivedAt ?? null,
    bottomedAt: s.record.bottomedAt ?? null,
    pinnedAt: s.record.pinnedAt ?? null,
    // 手动分叉保留原始委派权限字段，侧栏只显示分叉本身的身份。
    ...(s.record.forkedFrom == null && s.record.delegationParentId
      ? { delegationParentId: s.record.delegationParentId, branch: { depth: 0, tag: 'delegation' as const } }
      : s.record.branch
        ? { branch: { depth: 0, tag: branchTag(s.record.branch) } }
        : {}),
  })
  const names = new Map(projects.map(p => [p.id, p.name]))
  const nameOf = (projectId: string): string | undefined => orChat(names.get(projectId), projectId)
  const { records, parents, positions } = sidebarDelegations(projects, sessions)
  const lists = () => ({ sessions: [] as SessionSummary[], archived: [] as SessionSummary[], running: false })
  const byProject = new Map(projects.map(p => [p.id, lists()]))
  const chat = lists()
  const pins: SessionSummary[] = []
  const recentRoots: SessionSummary[] = []

  // 位置取可见根，行数据仍取各自的记录。
  for (const s of sessions) {
    const { record } = s
    const { id, projectId } = record
    const list = isChatProject(projectId) ? chat : byProject.get(projectId)
    const position = positions.get(id) ?? record
    if (!parents.has(id) && !record.archivedAt && recentRoots.length < 8) recentRoots.push(s)

    if (list && !list.running && !record.archivedAt && busy(s)) list.running = true
    if (position.archivedAt) list?.archived.push(s)
    else if (position.pinnedAt) pins.push(s)
    else list?.sessions.push(s)
  }

  const grouped = (list: SessionSummary[], order: 'regular' | 'pinned' = 'regular'): PinnedSession[] => {
    const rows = list.map(s => {
      const item = row(s)
      const { projectId } = s.record
      return order === 'pinned' ? { ...item, project: nameOf(projectId), projectId } : item
    })
    const nested = nestBranches(rows.sort(order === 'pinned' ? pinnedOrder : bottomOrder), id => {
      const delegated = parents.get(id)
      if (delegated) return delegated
      const record = records.get(id)!
      const parent = record.branch && record.forkedFrom?.sessionId
      return parent && records.get(parent)?.projectId === record.projectId ? parent : null
    })
    return groupDelegatedSessions(nested, parents)
  }
  const result = projects.map(p => {
    const list = byProject.get(p.id)!
    return {
      id: p.id,
      name: p.name,
      path: p.path,
      ...(p.folders?.length ? { folders: p.folders } : {}),
      expanded: true,
      running: list.running,
      sessions: grouped(list.sessions),
      archived: grouped(list.archived),
    }
  })
  // 折入父会话的子项不占最近任务的名额，仍然先取前八条再置底。
  const recent = recentRoots
    .map(s => ({
      ...row(s),
      project: nameOf(s.record.projectId),
      projectId: s.record.projectId,
    }))
    .sort(bottomOrder)
  return {
    projects: result,
    chats: grouped(chat.sessions),
    chatsArchived: grouped(chat.archived),
    pinned: grouped(pins, 'pinned'),
    recent,
  }
}

/** 只连接已确认能显示的委派边。直接连接新建的行对象，无需递归复制整棵树。 */
function groupDelegatedSessions(rows: PinnedSession[], parents: ReadonlyMap<string, string>): PinnedSession[] {
  const byId = new Map(rows.map(row => [row.id, row]))
  const roots: PinnedSession[] = []
  for (const row of rows) {
    const parentId = parents.get(row.id)
    const parent = parentId && byId.get(parentId)
    if (!parent) {
      roots.push(row)
      continue
    }
    if (row.branch) row.branch.depth = 0
    parent.childSessions ??= []
    parent.childSessions.push(row)
  }
  return roots
}
/** 侧栏标签：分支（副本里）/ 同目录 / 已合并 */
function branchTag(b: NonNullable<SessionSummary['record']['branch']>): 'copy' | 'shared' | 'merged' {
  return b.copyRemoved || b.mergedAt ? 'merged' : b.copyId ? 'copy' : 'shared'
}

/**
 * 分支（docs/ui/branch-merge.md §4）和调度子会话挂在上级下面：上级在同一个列表里时紧跟在它后面、按层缩进，
 * 子会话之间保持原来的先后；上级不在列表里的照常单独显示
 */
export function nestBranches<T extends Pick<Session, 'id' | 'branch'>>(
  rows: T[],
  parentOf: (id: string) => string | null,
): T[] {
  const ids = new Set(rows.map(r => r.id))
  const children = new Map<string, T[]>()
  const top: T[] = []
  for (const r of rows) {
    const p = parentOf(r.id)
    if (p && p !== r.id && ids.has(p)) {
      const siblings = children.get(p)
      if (siblings) siblings.push(r)
      else children.set(p, [r])
    } else top.push(r)
  }
  const out: T[] = []
  const seen = new Set<string>()
  // 逆序入栈，保持原先的前序遍历，旧数据里的深层嵌套不会耗尽调用栈。
  const stack = top.reverse().map(r => ({ r, depth: 0 }))
  while (stack.length) {
    const { r, depth } = stack.pop()!
    if (seen.has(r.id)) continue
    seen.add(r.id)
    out.push(r.branch ? { ...r, branch: { ...r.branch, depth } } : r)
    const group = children.get(r.id)
    if (group) for (let i = group.length - 1; i >= 0; i--) stack.push({ r: group[i], depth: depth + 1 })
  }
  // 环（不该有）：剩下的按原样放在最后
  for (const r of rows) if (!seen.has(r.id)) out.push(r)
  return out
}

/** 最近任务来自两个以上项目才显示：只有一个项目时它和项目列表完全重复（docs/ui/conversation-ux-2.md §2.3） */
export function recentSpansProjects(recent: Array<Pick<RecentItem, 'projectId' | 'project'>>): boolean {
  return new Set(recent.map(r => r.projectId ?? r.project ?? '')).size > 1
}

/** 停止只压掉「运行中」；传了 store 的未读就以它为准（归档后恢复的会话也能标未读） */
function demoStatus(status: SessionStatus, unread: boolean | undefined, tracked: boolean): SessionStatus {
  if (!tracked || status === 'running') return status
  return unread ? 'unread' : 'idle'
}

export function demoSidebarData(
  projects: Project[],
  recent: RecentItem[],
  changes: Record<string, DemoSessionChange>,
  /** 传了就以它为准判断未读（演示模式也走引擎 store 的未读） */
  unread?: Record<string, true>,
) {
  const deleted = (id: string) => changes[id]?.deleted
  const map = (s: Project['sessions'][number]) => ({
    ...s,
    title: changes[s.id]?.title ?? s.title,
    bottomedAt: changes[s.id]?.bottomedAt === undefined ? (s.bottomedAt ?? null) : changes[s.id].bottomedAt,
    pinnedAt: changes[s.id]?.pinnedAt === undefined ? (s.pinnedAt ?? null) : changes[s.id].pinnedAt,
    archivedAt: changes[s.id] ? changes[s.id].archivedAt : (s.archivedAt ?? null),
    status: demoStatus(changes[s.id]?.stopped ? 'idle' : s.status, unread?.[s.id], !!unread),
  })
  const result = projects.map(p => {
    const all = [...p.sessions, ...(p.archived ?? [])].filter(s => !deleted(s.id)).map(map)
    return {
      ...p,
      sessions: all.filter(s => !s.archivedAt && !s.pinnedAt).sort(bottomOrder),
      archived: all.filter(s => s.archivedAt).sort(bottomOrder),
      running: all.some(s => !s.archivedAt && s.status === 'running'),
    }
  })
  const pinned = projects
    .flatMap(p =>
      [...p.sessions, ...(p.archived ?? [])]
        .filter(s => !deleted(s.id))
        .map(map)
        .filter(s => !s.archivedAt && s.pinnedAt)
        .map(s => ({ ...s, project: p.name, projectId: p.id })),
    )
    .sort(pinnedOrder)
  const active = new Map([...result.flatMap(p => p.sessions), ...pinned].map(s => [s.id, s] as const)),
    allIds = new Set(projects.flatMap(p => [...p.sessions, ...(p.archived ?? [])].map(s => s.id)))
  const restored = projects.flatMap(p =>
    (p.archived ?? [])
      .filter(s => active.has(s.id))
      .map(s => ({ id: s.id, title: s.title, project: p.name, time: s.time ?? '' })),
  )
  return {
    projects: result,
    chats: [] as Session[],
    chatsArchived: [] as Session[],
    pinned,
    recent: [...restored, ...recent]
      .filter(s => !deleted(s.id) && (!allIds.has(s.id) || active.has(s.id)))
      .map(s => ({
        ...s,
        title: changes[s.id]?.title ?? s.title,
        bottomedAt: active.get(s.id)?.bottomedAt ?? changes[s.id]?.bottomedAt ?? null,
        pinnedAt: active.get(s.id)?.pinnedAt ?? changes[s.id]?.pinnedAt ?? null,
        status: active.get(s.id)?.status,
      }))
      .slice(0, 8)
      .sort(bottomOrder),
  }
}
