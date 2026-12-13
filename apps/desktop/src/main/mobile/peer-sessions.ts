import type { RpcCore } from '@pixelsky/link'
import type { PeerChange, PeerHost, PeerMessage, PeerPage, PeerSession } from '../../shared/types/peer-sessions'

const MESSAGE_BYTES = 64 * 1024

interface WatchQueue {
  generation: number
  pending: number
  tail?: Promise<unknown>
}

type Access = PeerHost['access']
type Requests = {
  'peer:create': []
  'peer:list': []
  'peer:read': [string, string | null]
  'peer:send': [string, string, string]
  'peer:stop': [string, string]
  'peer:unwatch': [string]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isId = (value: unknown, limit = 200): value is string =>
  typeof value === 'string' && value.length <= limit && value.trim().length > 0

const isMessageText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MESSAGE_BYTES && Buffer.byteLength(value, 'utf8') <= MESSAGE_BYTES

function argument(value: unknown, limit = 200): string {
  if (!isId(value, limit)) throw new Error('MOBILE_BAD_ARGUMENT')
  return value
}

function invalid(): never {
  throw new Error('MOBILE_BAD_PEER_RESPONSE')
}

function session(value: unknown): PeerSession {
  if (!isRecord(value)) return invalid()
  const { id, title, model, state, updatedAt, turnId } = value
  if (
    !isId(id) ||
    typeof title !== 'string' ||
    typeof model !== 'string' ||
    (state !== 'idle' && state !== 'running' && state !== 'error') ||
    !isCount(updatedAt) ||
    (turnId !== null && !isId(turnId))
  )
    return invalid()
  return { id, title, model, state, updatedAt, turnId }
}

function message(value: unknown): PeerMessage {
  if (!isRecord(value)) return invalid()
  const { id, role, text, createdAt } = value
  if (!isId(id) || (role !== 'user' && role !== 'assistant') || !isMessageText(text) || !isCount(createdAt))
    return invalid()
  return { id, role, text, createdAt }
}

function rows<Row extends { id: string }>(value: unknown, parse: (item: unknown) => Row): Row[] {
  if (!Array.isArray(value)) return invalid()
  const ids = new Set<string>()
  const result: Row[] = []
  for (const item of value) {
    const row = parse(item)
    if (ids.has(row.id)) return invalid()
    ids.add(row.id)
    result.push(row)
  }
  return result
}

function page(value: unknown, sessionId: string): PeerPage {
  if (!isRecord(value)) return invalid()
  const { before, seq } = value
  const current = session(value.session)
  if (current.id !== sessionId || !isCount(seq)) return invalid()
  if (before !== null && !isId(before, 4096)) return invalid()
  const messages = rows(value.messages, message)
  if (messages.some((item, index) => index > 0 && item.createdAt < messages[index - 1].createdAt)) return invalid()
  return { session: current, messages, before, seq }
}

export class PeerSessionClient {
  private closed = false
  private revision = 0
  private grant: Access | null = null
  private checking: Promise<Access> | null = null
  private refresh = false
  private readonly watches = new Map<string, WatchQueue>()

  constructor(
    private readonly hostId: string,
    private readonly rpc: Pick<RpcCore, 'call'>,
    private readonly paired: () => boolean,
    private readonly notify: (change: PeerChange) => void,
    private readonly onAccess?: (access: Access) => void,
  ) {}

  get access(): Access | null {
    return this.paired() ? this.grant : null
  }

  changed(data: unknown): void {
    if (this.closed || !this.paired() || !isRecord(data)) return
    const { sessionId, revoked } = data
    if (sessionId !== undefined && !isId(sessionId)) return
    if (revoked !== undefined && typeof revoked !== 'boolean') return
    if (sessionId === undefined && revoked === undefined && Object.keys(data).length) return
    if (revoked) {
      this.grant = null
      this.checking = null
      this.revision++
      this.watches.clear()
    } else if (sessionId === undefined) this.refresh = true
    const change: PeerChange = { hostId: this.hostId }
    if (sessionId !== undefined) change.sessionId = sessionId
    if (revoked !== undefined) change.revoked = revoked
    this.notify(change)
  }

  close(reason: 'offline' | 'revoked' = 'offline'): void {
    if (this.closed) return
    this.closed = true
    this.grant = null
    this.checking = null
    this.watches.clear()
    this.notify({ hostId: this.hostId, [reason]: true })
  }

  private check(revision: number): void {
    if (this.closed || !this.paired()) throw new Error('MOBILE_DISCONNECTED')
    if (this.revision !== revision) throw new Error('MOBILE_REVOKED')
  }

  async info(): Promise<Access> {
    const revision = this.revision
    this.check(revision)
    if (this.checking) return this.checking
    this.refresh = false
    const pending = this.rpc.call('peer:info', [], 5000).then((result): Access => {
      this.check(revision)
      if (!isRecord(result) || (result.access !== 'off' && result.access !== 'view' && result.access !== 'act'))
        return invalid()
      if (result.access === 'off' && this.grant && this.grant !== 'off') {
        this.revision++
        this.watches.clear()
      }
      this.grant = result.access
      this.onAccess?.(result.access)
      return result.access
    })
    this.checking = pending
    try {
      return await pending
    } catch (error) {
      if (this.checking === pending) this.grant = null
      throw error
    } finally {
      if (this.checking === pending) this.checking = null
    }
  }

  private async request<Method extends keyof Requests>(
    method: Method,
    args: Requests[Method],
    watch?: WatchQueue,
  ): Promise<unknown> {
    const revision = this.revision
    const generation = watch?.generation
    this.check(revision)
    if (method !== 'peer:unwatch' && (this.checking || this.refresh || !this.grant || this.grant === 'off'))
      await this.info()
    const dispatch = () => {
      if (method !== 'peer:unwatch' && this.grant === 'off') throw new Error('MOBILE_FORBIDDEN')
      this.check(revision)
      if (watch && method === 'peer:read' && watch.generation !== generation) throw new Error('MOBILE_UNWATCHED')
      if (method !== 'peer:unwatch') {
        const action = method !== 'peer:list' && method !== 'peer:read'
        if (!this.grant || (action && this.grant !== 'act')) throw new Error('MOBILE_FORBIDDEN')
      }
      return this.rpc.call(method, args, 30_000)
    }
    const pending = watch?.tail ? watch.tail.then(dispatch, dispatch) : dispatch()
    if (watch) watch.tail = pending
    const result = await pending
    this.check(revision)
    if ((method === 'peer:send' || method === 'peer:stop' || method === 'peer:unwatch') && result !== null)
      return invalid()
    return result
  }

  private async subscription(sessionId: string, subscribe: boolean): Promise<unknown> {
    const watch = this.watches.get(sessionId) ?? { pending: 0, generation: 0 }
    this.watches.set(sessionId, watch)
    watch.pending++
    if (!subscribe) watch.generation++
    try {
      if (subscribe) return await this.request('peer:read', [sessionId, null], watch)
      return await this.request('peer:unwatch', [sessionId], watch)
    } finally {
      if (--watch.pending === 0 && this.watches.get(sessionId) === watch) this.watches.delete(sessionId)
    }
  }

  async create(): Promise<string> {
    const id = await this.request('peer:create', [])
    return isId(id) ? id : invalid()
  }

  async list(): Promise<PeerSession[]> {
    return rows(await this.request('peer:list', []), session)
  }

  async read(sessionId: string, before?: string): Promise<PeerPage> {
    const id = argument(sessionId)
    const result =
      before === undefined
        ? await this.subscription(id, true)
        : await this.request('peer:read', [id, argument(before, 4096)])
    return page(result, id)
  }

  async send(sessionId: string, text: string, clientMessageId: string): Promise<void> {
    if (!isMessageText(text) || !text.trim()) throw new Error('MOBILE_BAD_ARGUMENT')
    await this.request('peer:send', [argument(sessionId), text, argument(clientMessageId)])
  }

  async stop(sessionId: string, turnId: string): Promise<void> {
    await this.request('peer:stop', [argument(sessionId), argument(turnId)])
  }

  async unwatch(sessionId: string): Promise<void> {
    await this.subscription(argument(sessionId), false)
  }
}
