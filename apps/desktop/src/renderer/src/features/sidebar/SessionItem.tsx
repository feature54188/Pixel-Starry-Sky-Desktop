import { useI18n } from '@/i18n/I18nProvider'
import { tr } from '../../i18n/core'
import { cn } from '@/ui'
import { SessionMarks, SessionStatusMark, StatusLabel, ringOf } from './SessionMarks'
import { StatusHover } from './SessionStatusCard'
import { useRowStatus } from './useRowStatus'
import type { SessionCard, SessionLane } from '@/features/board/sessionLanes'
import { LANE_LABEL, LANE_TONE } from './RunStatusPill'
import type { Session } from '@/data'
import { SessionRow } from './SessionRow'
import { useSessionChannel } from '@/features/channels/store'
import { SubsessionGroup, useSubsessionGroup } from './SubsessionGroup'

/**
 * 项目下面的对话（docs/ui/sidebar-styles.md「大文件夹」版）：标题和项目名对齐，状态挂在项目文件夹图标正下方，
 * 右边是时间（有问题的写「等你 / 要登录 / 出错…」）；新回复的标题用主色加粗，当前打开的有底色。
 * 状态格放什么见 sessionStatusModel.statusOf（docs/ui/sidebar-status-icons.md），PR 图标在右边时间前面；鼠标停在行上弹出详情和操作
 */
export function SessionItem({
  session,
  selectedSessionId,
  selected,
  onSelect,
  lane,
  card,
  reason,
  flipKey,
  inChannel,
  lanes,
  cards,
  positionManaged,
}: {
  session: Session
  selectedSessionId: string | null
  selected: boolean
  onSelect: (id: string) => void
  /** 看板 / 胶囊里的分类，决定标题左边的状态 */
  lane?: SessionLane
  /** 看板卡片（等你批准的请求、错误原文、队列）；没有要处理的就没有 */
  card?: SessionCard
  /** 侧栏按状态筛选时：右边写原因（等你处理 / 出错 / 运行中…），代替时间 */
  reason?: boolean
  /** 换顺序时滑动用的标记（useFlip），见 SessionRow */
  flipKey?: string
  /** 在频道收成的那一行下面（docs/ui/sidebar-channel-fold.md）：多缩进一级，不再写 # 频道名 */
  inChannel?: boolean
  /** 分类与状态卡片从列表层一次计算，供折入子任务行复用 */
  lanes?: ReadonlyMap<string, SessionLane>
  cards?: ReadonlyMap<string, SessionCard>
  /** 仅由有效的 childSessions 嵌套传入，不按分支标签推断。 */
  positionManaged?: boolean
}) {
  useI18n()
  const itemLane = lane ?? lanes?.get(session.id)
  const itemCard = card ?? cards?.get(session.id)
  const running = session.status === 'running'
  const unread = session.status === 'unread'
  const fresh = unread || itemLane === 'unread'
  // 协作频道派活开出来的会话（docs/ui/channels-phase-b.md §2.4）
  const named = useSessionChannel(session.id)
  const channel = inChannel ? null : named
  const status = useRowStatus(session.id, { card: itemCard, running, unread })
  const ring = ringOf(selected)
  const group = useSubsessionGroup(session.childSessions)
  const indent = session.branch?.depth ? 28 + Math.min(session.branch.depth, 3) * 14 : inChannel ? 44 : 28
  return (
    <div data-session-item={session.id} className="flex min-w-0 flex-col gap-px">
      <SessionRow
        target={{
          id: session.id,
          title: session.title,
          bottomed: !!session.bottomedAt,
          pinned: !!session.pinnedAt,
          archived: !!session.archivedAt,
          running,
          positionManaged,
        }}
        selected={selected}
        onSelect={onSelect}
        flipKey={flipKey}
        indent={group && status.mark ? Math.max(indent, 46) : indent}
        subsessionToggle={group?.toggle}
        trailing={
          reason && itemLane ? (
            <span className={cn('shrink-0 text-meta', LANE_TONE[itemLane])}>{tr(LANE_LABEL[itemLane])}</span>
          ) : status.label ? (
            <StatusLabel status={status} ring={ring} />
          ) : (
            <SessionMarks running={running} unread={unread} time={session.time} status={status} ring={ring} />
          )
        }
      >
        {/* 父行的状态格在箭头后，左右至少留 4px。没有图标时也保留整行悬停。 */}
        <StatusHover
          sessionId={session.id}
          title={session.title}
          status={status}
          card={itemCard}
          className={cn('absolute', group ? 'left-[28px]' : 'left-[5px]', 'flex w-3.5 items-center justify-center')}
        >
          {status.mark && <SessionStatusMark status={status} ring={ring} />}
        </StatusHover>
        {!!session.branch?.depth && (
          <span
            aria-hidden
            className="-mt-2.5 -mr-1 h-3 w-2.5 shrink-0 rounded-bl-md border-b border-l border-fg-faint/70"
          />
        )}
        <span
          className={cn(
            'min-w-0 truncate',
            !channel && !session.branch && 'flex-1',
            fresh && 'font-semibold text-accent-fg',
          )}
        >
          {session.title}
        </span>
        {session.branch && (
          <span
            data-branch-tag={session.branch.tag}
            className={cn(
              'mr-auto inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 text-[10.5px] font-medium',
              session.branch.tag === 'copy' || session.branch.tag === 'delegation'
                ? 'bg-accent-soft text-accent-fg'
                : 'bg-subtle text-fg-muted',
            )}
          >
            {tr(`branch.tag.${session.branch.tag}`)}
          </span>
        )}
        {channel && <span className="max-w-[45%] shrink-0 truncate text-meta text-fg-faint"># {channel}</span>}
      </SessionRow>
      {group && (
        <SubsessionGroup
          parentId={session.id}
          group={group}
          renderSession={child => (
            <SessionItem
              key={child.id}
              positionManaged
              session={child}
              selectedSessionId={selectedSessionId}
              selected={child.id === selectedSessionId}
              onSelect={onSelect}
              lane={lanes?.get(child.id)}
              card={cards?.get(child.id)}
              reason={reason}
              lanes={lanes}
              cards={cards}
              flipKey={flipKey ? `${flipKey}/${child.id}` : child.id}
            />
          )}
        />
      )}
    </div>
  )
}
