import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp, Eye, Square } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { tr } from '@/i18n/core'
import { Button, IconButton, Spinner, cn } from '@/ui'
import type { PeerMessage, PeerPage, PeerSession } from '../../../../../shared/types/peer-sessions'
import { canAct, messageTooLong, type PeerBrowser, type PeerState } from './peerBrowser'

interface Props {
  state: PeerState
  browser: PeerBrowser
}

const Message = memo(function Message({ message }: { message: PeerMessage }) {
  const { locale } = useI18n()
  const user = message.role === 'user'
  const date = new Date(message.createdAt)
  return (
    <article data-peer-message className={cn('flex flex-col gap-1.5', user && 'items-end')}>
      <header className="flex items-center gap-2 text-meta text-fg-muted">
        {tr(`peer.${message.role}`)}
        <time title={date.toLocaleString(locale)} className="tabular-nums text-fg-faint">
          {date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
        </time>
      </header>
      <p
        dir="auto"
        className={cn(
          'text-list leading-relaxed whitespace-pre-wrap text-fg-body [overflow-wrap:anywhere]',
          user && 'max-w-[90%] rounded-xl bg-subtle px-3 py-2 text-fg',
        )}
      >
        {message.text}
      </p>
    </article>
  )
})

function Timeline({ state, browser, page }: Props & { page: PeerPage }) {
  useI18n()
  const scroller = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const anchor = useRef<{ row: HTMLElement; top: number } | null>(null)
  const last = useRef<PeerMessage | undefined>(undefined)
  const [jump, setJump] = useState<'peer.latest' | 'peer.newOutput' | null>(null)

  useLayoutEffect(() => {
    const list = scroller.current
    if (!list) return
    const first = list.querySelector<HTMLElement>('[data-peer-message]')
    const tail = page.messages.at(-1)
    const previous = anchor.current
    if (previous && first !== previous.row && list.contains(previous.row)) {
      list.scrollTop += previous.row.offsetTop - previous.top
    } else if (following.current) {
      list.scrollTop = list.scrollHeight
    } else if (tail?.id !== last.current?.id || tail?.text !== last.current?.text) {
      setJump('peer.newOutput')
    }
    anchor.current = first && { row: first, top: first.offsetTop }
    last.current = tail
  }, [page])

  return (
    <div className="relative flex min-h-0 flex-1">
      <div
        ref={scroller}
        className="conversation-scroller selectable relative min-w-0 flex-1 overflow-y-auto [overflow-anchor:none]"
        onScroll={event => {
          const list = event.currentTarget
          following.current = list.scrollHeight - list.scrollTop - list.clientHeight <= 2
          setJump(current => (following.current ? null : (current ?? 'peer.latest')))
        }}
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-5 px-6 py-5">
          {!state.cached && page.before && (
            <Button variant="ghost" className="self-center" disabled={state.loadingOlder} onClick={browser.loadOlder}>
              {tr(state.loadingOlder ? 'peer.loading' : 'peer.older')}
            </Button>
          )}
          {state.olderFailed && (
            <p role="alert" className="text-center text-meta text-danger">
              {tr('peer.olderFailed')}
            </p>
          )}
          {!page.messages.length && <p className="text-center text-list text-fg-muted">{tr('peer.noMessages')}</p>}
          {page.messages.map(message => (
            <Message key={message.id} message={message} />
          ))}
        </div>
      </div>
      {jump && (
        <Button
          pill
          icon={ArrowDown}
          className="absolute bottom-3 left-1/2 -translate-x-1/2"
          onClick={() => {
            following.current = true
            setJump(null)
            if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
          }}
        >
          {tr(jump)}
        </Button>
      )}
    </div>
  )
}

function Composer({ state, browser }: Props) {
  useI18n()
  const [draft, setDraft] = useState('')
  const running = state.page?.session.state === 'running'
  const tooLong = useMemo(() => messageTooLong(draft), [draft])
  const readOnly = !canAct(state) || state.pending === 'send'
  const disabled = readOnly || running || !!state.pending || tooLong || !draft.trim()
  const submit = async () => {
    if (!disabled && (await browser.act('send', draft))) setDraft('')
  }
  return (
    <div className="mx-auto w-full max-w-3xl shrink-0 px-5 pt-2 pb-4">
      {tooLong ? (
        <p role="alert" className="mb-2 text-meta text-danger">
          {tr('peer.tooLong')}
        </p>
      ) : (
        running && (
          <p role="status" className="mb-2 text-meta text-fg-muted">
            {tr('peer.busy')}
          </p>
        )
      )}
      <div className="flex items-end gap-2 rounded-xl border border-line-composer bg-surface px-3 py-2 focus-within:border-line-composer-focus">
        <textarea
          aria-label={tr('peer.input')}
          placeholder={tr('peer.input')}
          className="min-w-0 flex-1 resize-none bg-transparent text-list text-fg outline-none placeholder:text-fg-faint"
          rows={2}
          value={draft}
          readOnly={readOnly}
          aria-invalid={tooLong || undefined}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <Button variant="primary" icon={ArrowUp} disabled={disabled} onClick={submit}>
          {tr('peer.send')}
        </Button>
      </div>
    </div>
  )
}

export function PeerConversation({ session, title, state, browser }: Props & { session: PeerSession; title: string }) {
  const { locale } = useI18n()
  const running = !state.cached && session.state === 'running'
  const readOnly = state.cached || state.host?.access !== 'act'
  return (
    <>
      <header className="flex min-h-12 shrink-0 items-center gap-2 border-b border-line-subtle px-4 py-2">
        {!state.cached && (
          <IconButton
            className="@min-[641px]:hidden"
            icon={ArrowLeft}
            label={tr('peer.sessions')}
            onClick={() => browser.selectSession(null)}
          />
        )}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-ui font-medium">{title}</h2>
          <p className="truncate text-meta text-fg-muted">{session.model}</p>
        </div>
        {running && <Spinner />}
        {!state.cached && (
          <span className={cn('text-meta', session.state === 'error' ? 'text-danger' : 'text-fg-muted')}>
            {tr(`peer.${session.state}`)}
          </span>
        )}
        {running && !readOnly && (
          <Button
            icon={Square}
            disabled={!session.turnId || !canAct(state) || !!state.pending}
            onClick={() => browser.act('stop')}
          >
            {tr('peer.stop')}
          </Button>
        )}
      </header>
      {state.readFailed && (
        <p role="alert" className="px-4 py-2 text-list text-danger">
          {tr('peer.readFailed')}
        </p>
      )}
      {state.page ? (
        <Timeline state={state} browser={browser} page={state.page} />
      ) : (
        !state.readFailed && (
          <p role="status" className="m-auto text-list text-fg-muted">
            {tr('peer.loading')}
          </p>
        )
      )}
      {state.actionError && (
        <p role="alert" className="px-5 text-meta text-danger">
          {tr(state.actionError)}
        </p>
      )}
      {readOnly ? (
        <p className="mt-auto flex items-center justify-center gap-2 border-t border-line-subtle p-4 text-meta text-fg-muted">
          <Eye size={15} strokeWidth={1.5} />
          {state.cached
            ? tr(state.host?.online ? 'peer.cached' : 'peer.offlineCache', {
                time: new Date(session.updatedAt).toLocaleString(locale),
              })
            : tr('peer.readOnly')}
        </p>
      ) : (
        state.page && <Composer state={state} browser={browser} />
      )}
    </>
  )
}
