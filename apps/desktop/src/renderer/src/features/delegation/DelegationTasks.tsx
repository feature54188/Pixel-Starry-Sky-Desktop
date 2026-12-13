import { useCallback, useState } from 'react'
import { ArrowUpRight, CircleAlert, RefreshCw, Square, Workflow, X } from 'lucide-react'
import { ENGINES } from '@pixelsky/protocol'
import { tr } from '@/i18n/core'
import { Button, cn, EngineIcon, IconButton, Popover } from '@/ui'
import type { DelegationBridge, DelegationTask } from '../../../../shared/types/delegation'
import { canStop, parentTasks } from './delegation'
import { delegationBridge, useDelegationData, useDelegationText } from './useDelegation'

interface TaskProps {
  parentId: string
  onOpen: (sessionId: string) => void
}

export function DelegationTasks(props: TaskProps) {
  const bridge = delegationBridge()
  if (!props.parentId || !bridge?.list || !bridge.stop) return null
  return <TaskMenu key={props.parentId} {...props} bridge={bridge} />
}

function TaskMenu({ parentId, onOpen, bridge }: TaskProps & { bridge: DelegationBridge }) {
  const text = useDelegationText()
  const [open, setOpen] = useState(false)
  const read = useCallback(
    async (host: DelegationBridge) => parentTasks(await host.list(parentId), parentId),
    [parentId],
  )
  const { value: tasks = [], failed, refresh, write } = useDelegationData(bridge, read)
  if (!open && !tasks.length && !failed) return null

  const waiting = tasks.filter(task => task.status === 'waiting').length
  const active = tasks.filter(task => canStop(task.status)).length
  const label = failed
    ? text('tasksFailed')
    : `${text('tasks')} · ${tasks.length}${waiting ? ` · ${text('waiting')} ${waiting}` : ''}`
  const stop = async (task: DelegationTask) => {
    if (task.parentId !== parentId || !canStop(task.status)) return
    await write(async () => {
      const stopped = await bridge.stop(parentId, task.id)
      if (stopped.parentId !== parentId || stopped.id !== task.id) throw new Error(text('stopFailed'))
    })
  }
  return (
    <div className="no-drag inline-flex shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        aria-label={label}
        onClick={() => setOpen(!open)}
        className={cn(
          'press flex h-7 items-center gap-1.5 rounded-md px-2 text-meta tabular-nums hover:bg-hover',
          waiting || failed ? 'bg-warn/10 text-warn-fg' : active ? 'bg-accent-soft text-accent-fg' : 'text-fg-muted',
        )}
      >
        {failed ? <CircleAlert size={15} /> : <Workflow size={15} />}
        <span className="hidden @xl:inline">{waiting ? text('waiting') : text('tasks')}</span>
        {tasks.length > 0 && (waiting || tasks.length)}
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        role="dialog"
        aria-label={text('tasks')}
        bare
        className="flex max-h-[min(70vh,36rem)] w-[26rem] flex-col"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line-subtle py-2 pr-2 pl-4">
          <h3 className="flex-1 text-ui font-semibold text-fg">
            {text('tasks')} · {tasks.length}
          </h3>
          <IconButton icon={X} label={tr('panes.PaneView.close')} onClick={() => setOpen(false)} />
        </div>
        <div className="min-h-0 divide-y divide-line-subtle overflow-y-auto overscroll-contain">
          {failed ? (
            <div role="alert" className="flex items-center justify-between gap-2 px-4 py-3 text-meta text-danger">
              {text('tasksFailed')}
              <Button icon={RefreshCw} onClick={refresh}>
                {tr('channels.task.retry')}
              </Button>
            </div>
          ) : !tasks.length ? (
            <p className="px-4 py-3 text-meta text-fg-muted">{text('tasksEmpty')}</p>
          ) : (
            tasks.map(task => (
              <TaskRow
                key={task.id}
                task={task}
                onOpen={() => {
                  setOpen(false)
                  onOpen(task.sessionId)
                }}
                onStop={() => stop(task)}
              />
            ))
          )}
        </div>
      </Popover>
    </div>
  )
}

export function TaskRow({
  task,
  onOpen,
  onStop,
}: {
  task: DelegationTask
  onOpen: () => void
  onStop: () => Promise<void>
}) {
  const text = useDelegationText()
  const [stopping, setStopping] = useState(false)
  const [failed, setFailed] = useState(false)
  const { status } = task
  const waiting = status === 'waiting'
  const statusLabel =
    status === 'waiting' || status === 'timed_out' ? text(status) : tr(`session.live.agentTrace.${status}`)
  const stop = async () => {
    if (stopping || !canStop(status)) return
    setFailed(false)
    setStopping(true)
    try {
      await onStop()
    } catch {
      setFailed(true)
    } finally {
      setStopping(false)
    }
  }
  return (
    <article className="px-4 py-3 text-meta text-fg-secondary">
      <div className="flex items-center gap-2">
        <EngineIcon engine={task.engine} />
        <h4 className="min-w-0 flex-1 truncate text-ui font-medium text-fg" title={task.name}>
          {task.name}
        </h4>
        <span
          className={cn(
            'shrink-0 text-label font-medium',
            {
              waiting: 'text-warn-fg',
              queued: 'text-fg-muted',
              running: 'text-accent-fg',
              completed: 'text-success',
              failed: 'text-danger',
              timed_out: 'text-danger',
              stopped: 'text-fg-muted',
            }[status],
          )}
        >
          {statusLabel}
        </span>
      </div>
      <p className="mt-0.5 truncate text-label text-fg-muted">
        {ENGINES[task.engine].name} · {task.model}
      </p>
      <p className="mt-2 max-h-24 overflow-y-auto leading-relaxed break-words whitespace-pre-wrap select-text">
        {task.prompt}
      </p>
      {task.result && (
        <div className="mt-2 rounded-md bg-subtle px-3 py-2">
          <div className="mb-1 text-label font-medium text-fg-muted">{text('result')}</div>
          <p className="max-h-44 overflow-y-auto leading-relaxed break-words whitespace-pre-wrap select-text">
            {task.result}
          </p>
        </div>
      )}
      {task.error && <p className="mt-2 break-words whitespace-pre-wrap text-danger select-text">{task.error}</p>}
      {failed && canStop(status) && (
        <p role="alert" className="mt-2 text-danger">
          {text('stopFailed')}
        </p>
      )}
      {waiting && <p className="mt-2 text-warn-fg">{text('approval')}</p>}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1">
        {canStop(status) && (
          <Button icon={Square} variant="ghost" className="h-7 px-2 text-meta" disabled={stopping} onClick={stop}>
            {tr('session.Composer.stop')}
          </Button>
        )}
        {task.sessionId && (
          <Button
            icon={ArrowUpRight}
            variant={waiting ? 'primary' : 'outline'}
            className="h-7 px-2 text-meta"
            onClick={onOpen}
          >
            {text('open')}
          </Button>
        )}
      </div>
    </article>
  )
}
