import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ArrowLeft, MessagesSquare, Plus, RefreshCw, Settings2, Smartphone } from 'lucide-react'
import { showWorkbench } from '@/features/layout/page'
import { useSettings } from '@/features/settings/SettingsProvider'
import { useI18n } from '@/i18n/I18nProvider'
import { tr } from '@/i18n/core'
import { Button, IconButton, Select, cn } from '@/ui'
import { ConfirmDialog } from '@/ui/ConfirmDialog'
import type { MobileState } from '../../../../../shared/types/mobile'
import type { PeerHost } from '../../../../../shared/types/peer-sessions'
import { createPeerBrowser, supportsPeers, type PeerBridge, type PeerBrowser, type PeerState } from './peerBrowser'
import { PeerConversation } from './PeerConversation'

function accessLabel(host: PeerHost) {
  return tr(host.online ? `peer.${host.access}` : 'peer.offline')
}

function distinctLabels<Row extends { id: string }>(rows: Row[], nameOf: (row: Row) => string) {
  const groups = new Map<string, string[]>()
  for (const row of rows) {
    const name = nameOf(row)
    const ids = groups.get(name)
    if (ids) ids.push(row.id)
    else groups.set(name, [row.id])
  }
  const labels = new Map<string, string>()
  for (const [name, ids] of groups) {
    ids.sort().forEach((id, index) => labels.set(id, ids.length > 1 ? `${name} · ${index + 1}` : name))
  }
  return labels
}

function hostOptions(hosts: PeerHost[]) {
  const names = distinctLabels(hosts, host => host.name.trim() || tr('mobile.title'))
  return hosts.map(host => ({ value: host.id, label: names.get(host.id)!, hint: accessLabel(host) }))
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="m-auto flex max-w-md flex-col items-center gap-3 p-6 text-center text-list text-fg-muted"
    >
      <MessagesSquare className="text-fg-faint" size={28} strokeWidth={1.5} />
      {children}
    </div>
  )
}

function NoPhones() {
  const [hint, setHint] = useState<'peer.noHosts' | 'peer.oldPhone' | 'peer.offlineHint'>('peer.noHosts')
  useEffect(() => {
    const mobile = window.pixelsky?.mobile
    if (!mobile?.state) return
    let current = true
    const show = ({ devices }: MobileState) => {
      setHint(
        !devices.length ? 'peer.noHosts' : devices.some(phone => phone.online) ? 'peer.oldPhone' : 'peer.offlineHint',
      )
    }
    void mobile
      .state()
      .then(result => current && show(result))
      .catch(() => undefined)
    const off = mobile.onChange?.(result => {
      current = false
      show(result)
    })
    return () => {
      current = false
      off?.()
    }
  }, [])
  return <Empty>{tr(hint)}</Empty>
}

function Directory({ state, browser }: { state: PeerState; browser: PeerBrowser }) {
  const { locale } = useI18n()
  const dates = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const { sessionId, page } = state
  const sessions = state.cached && page ? [page.session] : state.sessions
  if (!state.hosts) return <Empty>{tr('peer.loading')}</Empty>
  if (!state.host) {
    if (state.notice) return <Empty>{tr(state.notice)}</Empty>
    return state.hosts.length ? <Empty>{tr('peer.chooseHost')}</Empty> : <NoPhones />
  }
  if (!state.host.online && !state.cached) return <Empty>{tr('peer.offlineHint')}</Empty>
  if (state.host.access === 'off') return <Empty>{tr('peer.offHint')}</Empty>
  if (!sessions?.length) return <Empty>{tr(state.notice ?? (sessions ? 'peer.empty' : 'peer.loading'))}</Empty>
  const selected = page?.session ?? sessions.find(row => row.id === sessionId)
  const titles = distinctLabels(sessions, row => row.title.trim() || tr('peer.untitled'))
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <nav
        aria-label={tr('peer.sessions')}
        className={cn(
          'flex w-60 shrink-0 flex-col border-r border-line bg-surface @max-[640px]:w-full',
          state.cached && 'hidden',
          selected && '@max-[640px]:hidden',
        )}
      >
        <h2 className="flex h-11 shrink-0 items-center gap-2 px-4 text-label font-medium text-fg-muted">
          {tr('peer.sessions')}
          <span className="text-fg-faint tabular-nums">{sessions.length}</span>
        </h2>
        <div className="sidebar-scroll min-h-0 overflow-y-auto px-2 pb-2">
          {sessions.map(row => (
            <button
              key={row.id}
              type="button"
              title={titles.get(row.id)}
              className={cn(
                'mb-1 flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left',
                row.id === sessionId ? 'bg-selected text-fg' : 'text-fg-secondary hover:bg-hover',
              )}
              aria-current={row.id === sessionId ? 'true' : undefined}
              onClick={() => browser.selectSession(row.id)}
            >
              <span className="w-full truncate text-list font-medium">{titles.get(row.id)}</span>
              <span className="flex w-full items-center gap-2 text-meta text-fg-muted">
                <span className="min-w-0 flex-1 truncate">{row.model}</span>
                {row.state === 'idle' ? (
                  <span className="shrink-0 tabular-nums">{dates.format(row.updatedAt)}</span>
                ) : (
                  <span className={row.state === 'running' ? 'text-active' : 'text-danger'}>
                    {tr(`peer.${row.state}`)}
                  </span>
                )}
              </span>
            </button>
          ))}
        </div>
      </nav>
      <div className={cn('flex min-w-0 flex-1 flex-col', !selected && '@max-[640px]:hidden')}>
        {selected ? (
          <PeerConversation
            key={selected.id}
            session={selected}
            title={titles.get(selected.id)!}
            state={state}
            browser={browser}
          />
        ) : (
          <Empty>{tr('peer.chooseSession')}</Empty>
        )}
      </div>
    </div>
  )
}

function CreateSession({ name, busy, browser }: { name: string; busy: boolean; browser: PeerBrowser }) {
  useI18n()
  const [confirm, setConfirm] = useState(false)
  const hint = tr('peer.createHint', { name })
  return (
    <>
      <Button icon={Plus} title={hint} disabled={busy} onClick={() => setConfirm(true)}>
        {tr(busy ? 'peer.creating' : 'peer.create')}
      </Button>
      {confirm && (
        <ConfirmDialog
          title={tr('peer.create')}
          description={hint}
          confirmLabel={tr('peer.create')}
          cancelLabel={tr('mobile.pairCancel')}
          busy={busy}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false)
            void browser.createSession()
          }}
        />
      )}
    </>
  )
}

export function PeerPanel({ browser, onPair }: { browser: PeerBrowser; onPair: () => void }) {
  useI18n()
  const state = useSyncExternalStore(browser.subscribe, browser.snapshot, browser.snapshot)
  const { hosts, host } = state
  const options = hostOptions(hosts ?? [])
  useEffect(() => browser.connect(), [browser])
  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <Button variant="ghost" icon={ArrowLeft} onClick={showWorkbench}>
          {tr('peer.local')}
        </Button>
        {!!hosts?.length && (
          <Select
            label={tr('peer.chooseHost')}
            placeholder={tr('peer.chooseHost')}
            icon={<Smartphone size={15} strokeWidth={1.5} className="shrink-0 text-fg-muted" />}
            options={options}
            value={host?.id ?? ''}
            onChange={browser.selectHost}
            className="@max-[640px]:w-40"
          />
        )}
        {host && (
          <span className={cn('text-meta', host.online && host.access !== 'off' ? 'text-success' : 'text-fg-muted')}>
            {state.cached && host.online ? tr('peer.view') : accessLabel(host)}
          </span>
        )}
        <span className="flex-1" />
        {host?.online && host.access === 'act' && !state.cached && browser.supportsCreate && (
          <CreateSession
            key={host.id}
            browser={browser}
            busy={!!state.creating}
            name={options.find(option => option.value === host.id)?.label ?? host.name}
          />
        )}
        <IconButton icon={RefreshCw} label={tr('peer.refresh')} onClick={browser.refresh} />
        <Button icon={Settings2} onClick={onPair}>
          {tr('peer.pair')}
        </Button>
      </header>
      {state.createError && (
        <p role="alert" className="px-4 py-2 text-list text-danger">
          {tr(state.createError)}
        </p>
      )}
      {state.notice && (state.cached || !!state.sessions?.length) && (
        <p role="alert" className="px-4 py-2 text-list text-danger">
          {tr(state.notice)}
        </p>
      )}
      <Directory state={state} browser={browser} />
    </>
  )
}

function ConnectedPeers({ bridge }: { bridge: PeerBridge }) {
  const settings = useSettings()
  const [browser] = useState(() => createPeerBrowser(bridge))
  return <PeerPanel browser={browser} onPair={() => settings.openSettings('mobile')} />
}

export function PeerSessionsPage() {
  useI18n()
  const bridge = typeof window !== 'undefined' && !window.pixelsky?.demo ? window.pixelsky?.mobile : undefined
  return (
    <section aria-label={tr('peer.title')} className="@container absolute inset-0 flex min-w-0 flex-col bg-app text-fg">
      {supportsPeers(bridge) ? (
        <ConnectedPeers bridge={bridge} />
      ) : (
        <Empty>
          {tr('peer.unsupported')}
          <Button icon={ArrowLeft} onClick={showWorkbench}>
            {tr('peer.local')}
          </Button>
        </Empty>
      )}
    </section>
  )
}
