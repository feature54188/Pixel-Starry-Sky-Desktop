import { useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/ui'
import type { Session } from '@/data'
import { tr } from '@/i18n/core'
import { reconcileSubsessionOpen } from './projectTreeModel'

const active = (session: Session): boolean =>
  session.status === 'running' || (session.taskState !== undefined && session.taskState !== 'idle')

export interface SubsessionToggle {
  open: boolean
  label: string
  onToggle: () => void
}

/** 父行和列表共用展开状态。只在活动子项变动时协调手动选择，叶子行不挂监听。 */
export function useSubsessionGroup(sessions?: Session[]) {
  const activeSessions = sessions?.length ? sessions.filter(active) : undefined
  const activeIds = activeSessions?.map(session => session.id)
  const [previous, setPrevious] = useState(activeIds)
  const [open, setOpen] = useState(!!activeIds?.length)
  if (previous?.length !== activeIds?.length || activeIds?.some((id, i) => id !== previous?.[i])) {
    setPrevious(activeIds)
    setOpen(reconcileSubsessionOpen(open, previous ?? [], activeIds ?? []))
  }

  if (!sessions || !activeSessions) return null
  const endedSessions = sessions.filter(session => !active(session))
  const running = tr('sidebar.subsessions.running', { count: activeSessions.length })
  const ended = tr('sidebar.subsessions.ended', { count: endedSessions.length })
  const toggle: SubsessionToggle = {
    open,
    label: `${tr('sidebar.subsessions.label')} · ${running} · ${ended}`,
    onToggle: () => setOpen(value => !value),
  }
  return { toggle, activeSessions, endedSessions }
}

/** 父组折叠时保留历史开关，但不渲染列表和左边线。 */
export function SubsessionGroup({
  parentId,
  group,
  renderSession,
}: {
  parentId: string
  group: NonNullable<ReturnType<typeof useSubsessionGroup>>
  renderSession: (session: Session) => ReactNode
}) {
  const [endedOpen, setEndedOpen] = useState(false)
  const { toggle, activeSessions, endedSessions } = group
  if (!toggle.open) return null

  return (
    <div
      data-subsession-group={parentId}
      className="ml-4 flex min-w-0 flex-col gap-px border-l border-line-subtle pl-1.5"
    >
      {activeSessions.map(session => renderSession(session))}
      {endedSessions.length > 0 && (
        <>
          <button
            type="button"
            data-subsession-ended-toggle
            aria-expanded={endedOpen}
            onClick={() => setEndedOpen(value => !value)}
            className="flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-2 pl-5 text-left text-meta text-fg-muted hover:bg-hover hover:text-fg"
          >
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              className={cn('shrink-0 transition-transform duration-150', endedOpen && 'rotate-90')}
            />
            <span className="min-w-0 truncate">{tr('sidebar.subsessions.ended', { count: endedSessions.length })}</span>
          </button>
          {endedOpen && (
            <div data-subsession-ended-list className="flex max-h-52 min-w-0 flex-col gap-px overflow-y-auto">
              {endedSessions.map(session => renderSession(session))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
