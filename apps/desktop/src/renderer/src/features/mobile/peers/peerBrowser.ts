import type { MobileBridge } from '../../../../../preload/mobile'
import type { PeerChange, PeerHost, PeerPage, PeerSession } from '../../../../../shared/types/peer-sessions'

const methods = ['peerHosts', 'peerList', 'peerRead', 'peerSend', 'peerStop', 'peerUnwatch', 'onPeerChange'] as const
export type PeerBridge = Pick<MobileBridge, (typeof methods)[number]> & Partial<Pick<MobileBridge, 'peerCreate'>>

export function supportsPeers(bridge?: Partial<PeerBridge>): bridge is PeerBridge {
  return !!bridge && methods.every(method => typeof bridge[method] === 'function')
}

interface Conversation {
  sessionId: string | null
  page: PeerPage | null
  cached: boolean
  readFailed: boolean
  loadingOlder: boolean
  olderFailed: boolean
  pending: 'send' | 'stop' | null
  actionError: 'peer.sendFailed' | 'peer.stopFailed' | 'peer.tooLong' | null
}

const closed: Conversation = {
  sessionId: null,
  page: null,
  cached: false,
  readFailed: false,
  loadingOlder: false,
  olderFailed: false,
  pending: null,
  actionError: null,
}

export interface PeerState extends Conversation {
  hosts: PeerHost[] | null
  host: PeerHost | null
  sessions: PeerSession[] | null
  notice: 'peer.revoked' | 'peer.hostsFailed' | 'peer.listFailed' | null
  creating: { id?: string } | null
  createError: 'peer.needsModel' | 'peer.createFailed' | 'peer.createdMissing' | null
}

const noCreation = { creating: null, createError: null }
const initial: PeerState = { ...closed, ...noCreation, hosts: null, host: null, sessions: null, notice: null }

export function canAct(state: PeerState): boolean {
  return (
    !!state.host?.online &&
    state.host.access === 'act' &&
    !!state.page &&
    !state.cached &&
    !state.notice &&
    !state.readFailed
  )
}

function offline(host: PeerHost): PeerHost {
  return { ...host, online: false, access: 'view' }
}

const MAX_MESSAGE_BYTES = 64 * 1024
const encoder = new TextEncoder()

export function messageTooLong(text: string): boolean {
  return text.length > MAX_MESSAGE_BYTES || encoder.encode(text).byteLength > MAX_MESSAGE_BYTES
}

function mergeTail(current: PeerPage, incoming: PeerPage): PeerPage | null {
  const firstId = incoming.messages[0]?.id
  const overlap = current.messages.findIndex(message => message.id === firstId)
  if (overlap < 0) return null
  return {
    ...incoming,
    before: current.before,
    messages: [...current.messages.slice(0, overlap), ...incoming.messages],
  }
}

function prependPage(head: PeerPage, tail: PeerPage): PeerPage {
  const messages = new Map(head.messages.map(message => [message.id, message]))
  for (const message of tail.messages) messages.set(message.id, message)
  return { ...tail, before: head.before, messages: [...messages.values()] }
}

interface Watch {
  hostId: string
  sessionId: string
  reading: boolean
  queued: boolean
  olderRequest?: symbol
}

export function createPeerBrowser(bridge: PeerBridge) {
  let state = initial
  let pendingHosts: { revoked: Set<string>; offline: Set<string> } | null = null
  let listRequest = 0
  let watch: Watch | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let listChanged = false
  let tailChanged = false
  const listeners = new Set<() => void>()

  function update(patch: Partial<PeerState>) {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  function unwatch() {
    tailChanged = false
    if (!watch) return
    const { hostId, sessionId } = watch
    watch = null
    void bridge.peerUnwatch(hostId, sessionId).catch(() => undefined)
  }

  function selectSession(sessionId: string | null) {
    if (sessionId === state.sessionId) return
    const { host, sessions } = state
    if (sessionId && (!host?.online || host.access === 'off' || !sessions?.some(row => row.id === sessionId))) return
    unwatch()
    update({ ...closed, ...noCreation, sessionId })
    if (host && sessionId) startWatch(host.id, sessionId)
  }

  function startWatch(hostId: string, sessionId: string) {
    watch = { hostId, sessionId, reading: false, queued: false }
    void readTail(watch)
  }

  async function readTail(target: Watch) {
    if (target.reading) {
      target.queued = true
      return
    }
    target.reading = true
    try {
      const page = await bridge.peerRead(target.hostId, target.sessionId)
      if (target !== watch) return
      const olderSequence = state.page && page.seq < state.page.seq
      if (olderSequence && !state.cached) return
      const merged = state.page && !olderSequence ? mergeTail(state.page, page) : null
      if (!merged) target.olderRequest = undefined
      update({
        page: merged ?? page,
        ...(!merged ? { loadingOlder: false, olderFailed: false } : {}),
        cached: false,
        readFailed: false,
        sessions: state.sessions?.map(row => (row.id === target.sessionId ? page.session : row)) ?? null,
      })
    } catch {
      if (target === watch) update({ readFailed: true })
    } finally {
      target.reading = false
      if (target === watch && target.queued) {
        target.queued = false
        schedule('tail')
      }
    }
  }

  async function loadOlder() {
    const target = watch
    const before = state.page?.before
    if (!target || !before || state.cached || state.loadingOlder) return
    const request = Symbol()
    target.olderRequest = request
    update({ loadingOlder: true, olderFailed: false })
    try {
      const page = await bridge.peerRead(target.hostId, target.sessionId, before)
      if (target !== watch || target.olderRequest !== request || !state.page) return
      update({ page: prependPage(page, state.page), loadingOlder: false })
    } catch {
      if (target === watch && target.olderRequest === request) update({ olderFailed: true, loadingOlder: false })
    }
  }

  async function createSession() {
    const { host } = state
    if (!host?.online || host.access !== 'act' || !bridge.peerCreate || state.creating || state.cached) return
    const request = {}
    update({ creating: request, createError: null })
    try {
      const id = await bridge.peerCreate(host.id)
      if (state.creating !== request) return
      update({ creating: { id } })
      await loadList()
    } catch (error) {
      if (state.creating !== request) return
      const missingModel = String(error).includes('PEER_NOT_CONFIGURED')
      update({ creating: null, createError: missingModel ? 'peer.needsModel' : 'peer.createFailed' })
    }
  }

  async function loadList() {
    const host = state.host
    if (!host?.online || host.access === 'off') return
    const request = ++listRequest
    try {
      const sessions = await bridge.peerList(host.id)
      if (request !== listRequest) return
      const created = state.creating?.id
      update({ sessions, notice: null })
      if (created && sessions.some(row => row.id === created)) {
        selectSession(created)
        return
      }
      const selected = state.sessionId
      if (selected && !sessions.some(row => row.id === selected)) selectSession(null)
      else if (selected && !watch) startWatch(host.id, selected)
      if (created) update({ creating: null, createError: 'peer.createdMissing' })
    } catch {
      if (request !== listRequest) return
      if (state.creating?.id) update({ creating: null, createError: 'peer.createdMissing' })
      update({ notice: 'peer.listFailed' })
    }
  }

  function switchHost(host: PeerHost | null, hosts = state.hosts, notice: PeerState['notice'] = null) {
    const reset = host?.id !== state.host?.id || !host?.online || host.access === 'off'
    if (reset) {
      listRequest++
      listChanged = false
      unwatch()
    }
    if (host && !host.online) {
      const page = host.access !== 'off' && host.id === state.host?.id ? state.page : null
      update({
        ...initial,
        hosts,
        host: offline(host),
        notice,
        page,
        cached: !!page,
        sessionId: page?.session.id ?? null,
      })
      return
    }
    update({
      ...(reset ? { ...closed, sessions: null } : {}),
      ...(reset || host?.access !== 'act' ? noCreation : {}),
      hosts,
      host,
      notice,
    })
    void loadList()
    if (watch) schedule('tail')
  }

  async function refresh() {
    const request = { revoked: new Set<string>(), offline: new Set<string>() }
    pendingHosts = request
    try {
      const result = await bridge.peerHosts()
      if (request !== pendingHosts) return
      const hosts = result
        .filter(row => !request.revoked.has(row.id))
        .map(row => (request.offline.has(row.id) ? offline(row) : row))
      const host = state.host
        ? hosts.find(row => row.id === state.host?.id)
        : (hosts.find(row => row.online && row.access !== 'off') ?? hosts[0])
      switchHost(host ?? null, hosts, state.host && !host ? 'peer.revoked' : null)
    } catch {
      if (request !== pendingHosts) return
      const host = state.host && state.page ? offline(state.host) : null
      switchHost(host, host ? [host] : [], 'peer.hostsFailed')
    } finally {
      if (request === pendingHosts) pendingHosts = null
    }
  }

  function schedule(kind: 'list' | 'tail') {
    if (kind === 'list') listChanged = true
    else tailChanged = true
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      if (listChanged) void loadList()
      if (tailChanged && watch) void readTail(watch)
      listChanged = tailChanged = false
    }, 250)
  }

  function changed(change: PeerChange) {
    if (change.revoked) {
      pendingHosts?.revoked.add(change.hostId)
      const hosts = state.hosts?.filter(row => row.id !== change.hostId) ?? []
      if (state.host?.id === change.hostId) {
        pendingHosts = null
        switchHost(null, hosts, 'peer.revoked')
      } else if (state.hosts) update({ hosts })
    } else if (change.offline) {
      pendingHosts?.offline.add(change.hostId)
      const hosts = state.hosts?.map(row => (row.id === change.hostId ? offline(row) : row)) ?? null
      if (state.host?.id === change.hostId) {
        pendingHosts = null
        switchHost(offline(state.host), hosts)
      } else if (hosts) update({ hosts })
    } else if (!change.sessionId) {
      void refresh()
    } else if (state.host?.online && state.host.id === change.hostId) {
      schedule(change.sessionId === watch?.sessionId ? 'tail' : 'list')
    }
  }

  async function act(action: 'send' | 'stop', text = '') {
    const target = watch
    const session = state.page?.session
    if (!target || !session || !canAct(state) || state.pending) return false
    if (action === 'send') {
      if (messageTooLong(text)) {
        update({ actionError: 'peer.tooLong' })
        return false
      }
      if (session.state === 'running' || !text.trim()) return false
    }
    const turnId = session.state === 'running' ? session.turnId : null
    if (action === 'stop' && !turnId) return false
    update({ pending: action, actionError: null })
    try {
      if (action === 'send') await bridge.peerSend(target.hostId, target.sessionId, text, crypto.randomUUID())
      else if (turnId) await bridge.peerStop(target.hostId, target.sessionId, turnId)
      if (target !== watch) return false
      update({ pending: null })
      schedule('tail')
      return true
    } catch {
      if (target === watch)
        update({ pending: null, actionError: action === 'send' ? 'peer.sendFailed' : 'peer.stopFailed' })
      return false
    }
  }

  return {
    snapshot: () => state,
    supportsCreate: typeof bridge.peerCreate === 'function',
    createSession,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    connect() {
      const unsubscribe = bridge.onPeerChange(changed)
      void refresh()
      return () => {
        unsubscribe()
        pendingHosts = null
        listRequest++
        clearTimeout(timer)
        timer = undefined
        listChanged = false
        unwatch()
        state = initial
      }
    },
    selectHost(id: string) {
      const host = state.hosts?.find(row => row.id === id)
      if (host && host.id !== state.host?.id) switchHost(host)
    },
    refresh,
    selectSession,
    loadOlder,
    act,
  }
}

export type PeerBrowser = ReturnType<typeof createPeerBrowser>
