import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, ListTree } from 'lucide-react'
import { cn } from '@/ui'
import type { Session } from '@/data'
import { tr } from '@/i18n/core'
import { reconcileSubsessionOpen } from './projectTreeModel'

const active = (session: Session): boolean => session.taskState !== undefined && session.taskState !== 'idle'

/** 父会话下的调度子任务。活动子项默认展开，结束历史单独折叠并限高滚动。 */
export function SubsessionGroup({
  parentId,
  sessions,
  renderSession,
}: {
  parentId: string
  sessions: Session[]
  renderSession: (session: Session) => ReactNode
}) {
  const activeSessions = sessions.filter(active)
  const endedSessions = sessions.filter(session => !active(session))
  const activeIds = activeSessions.map(session => session.id)
  const activeKey = activeIds.join('\u0000')
  const previousActive = useRef(activeIds)
  const [open, setOpen] = useState(activeIds.length > 0)
  const [endedOpen, setEndedOpen] = useState(false)

  useEffect(() => {
    const nextActive = activeKey ? activeKey.split('\u0000') : []
    const previous = previousActive.current
    setOpen(value => reconcileSubsessionOpen(value, previous, nextActive))
    previousActive.current = nextActive
  }, [activeKey])

  return (
    <div
      data-subsession-group={parentId}
      className="ml-4 flex min-w-0 flex-col gap-px border-l border-line-subtle pl-1.5"
    >
      <button
        type="button"
        data-subsession-toggle
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        className="flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-meta text-fg-muted hover:bg-hover hover:text-fg"
      >
        <ChevronRight
          size={12}
          strokeWidth={1.75}
          className={cn('shrink-0 transition-transform duration-150', open && 'rotate-90')}
        />
        <ListTree size={12} strokeWidth={1.5} className="shrink-0" />
        <span className="min-w-0 truncate">{tr('sidebar.subsessions.label')}</span>
        <span className="ml-auto shrink-0 tabular-nums">
          {tr('sidebar.subsessions.running', { count: activeSessions.length })} ·{' '}
          {tr('sidebar.subsessions.ended', { count: endedSessions.length })}
        </span>
      </button>
      {open && (
        <div className="flex min-w-0 flex-col gap-px">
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
                <span className="min-w-0 truncate">
                  {tr('sidebar.subsessions.ended', { count: endedSessions.length })}
                </span>
              </button>
              {endedOpen && (
                <div data-subsession-ended-list className="flex max-h-52 min-w-0 flex-col gap-px overflow-y-auto">
                  {endedSessions.map(session => renderSession(session))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
