import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FrameType,
  Initiator,
  LINK_VERSION,
  PROLOGUE,
  RpcCore,
  SecureChannel,
  decodeFrame,
  decodeJson,
  decodeOffer,
  encodeFrame,
  encodeJson,
  fromBase64Url,
  generateKeypair,
  pairRequest,
  type Codec,
  type Keypair,
  type RpcHandler,
} from '@pixelsky/link'
import {
  type AccountQuota,
  codedError,
  ENGINES,
  IPC_CONTRACT,
  type ImageAttachment,
  type Item,
  type SearchResult,
  type SessionSummary,
} from '@pixelsky/protocol'
import { imageOf } from '../core/engine/desktop-images'
import {
  DELTA_BATCH,
  checkSettings,
  IMAGE_INLINE,
  MobileGateway,
  PAIRING_TTL,
  CHANNEL_TEXT_LIMIT,
  PHONE_TEXT_LIMIT,
  phoneAccount,
  phoneRewind,
  phoneSessions,
  phoneSettings,
  PR_REFRESH_GAP,
  sanitize,
  type DesktopSources,
  type GatewayDeps,
  type PhoneSearch,
} from './gateway'
import type { StoredDevice } from './store'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reviewFixRequest } from '../../shared/types/ai'
import { ReviewStore } from '../reviews/store'
import { prConflictRequest, type SessionPr, type SessionStatusState } from '../../shared/types/session-status'

const codec: Codec = {
  deflate: b => new Uint8Array(deflateRawSync(b)),
  inflate: (b, max) => new Uint8Array(inflateRawSync(b, { maxOutputLength: max })),
}
const wait = (ms = 0) => new Promise(r => setTimeout(r, ms))

const summary = (id: string, updatedAt: number, archivedAt: number | null = null): SessionSummary =>
  ({ record: { id, title: id, updatedAt, archivedAt }, state: 'idle' }) as unknown as SessionSummary

class Phone {
  readonly key: Keypair = generateKeypair()
  readonly results: unknown[] = []
  readonly events: unknown[] = []
  readonly handle = vi.fn<RpcHandler>()
  rpc: RpcCore | null = null
  private channel: SecureChannel | null = null
  private handshake: ((body: Uint8Array) => void) | null = null
  constructor(
    readonly id: string,
    private readonly gateway: () => MobileGateway,
  ) {}
  deliver(frame: Uint8Array): void {
    const { type, body } = decodeFrame(frame)
    if (type === FrameType.PairResult) this.results.push(decodeJson(body))
    else if (type === FrameType.Handshake2) this.handshake?.(body)
    else if (type === FrameType.Data) this.channel?.receive(body)
  }
  pair(offerText: string, name = '测试手机'): void {
    const offer = decodeOffer(offerText)
    this.gateway().receive(
      this.id,
      encodeFrame(FrameType.Pair, encodeJson(pairRequest(offer, this.key.publicKey, name))),
    )
  }
  async connect(desktop: Uint8Array): Promise<boolean> {
    const initiator = new Initiator({ local: this.key, remote: desktop, prologue: PROLOGUE })
    const done = new Promise<boolean>(resolve => {
      this.handshake = body => {
        const { result } = initiator.readMessage2(body)
        let rpc: RpcCore | null = null
        const channel = new SecureChannel(
          result,
          f => this.gateway().receive(this.id, f),
          v => rpc?.receive(v),
          () => rpc?.close(),
          codec,
        )
        rpc = new RpcCore(message => void channel.send(message), this.handle)
        rpc.onEvent = (_c, data) => this.events.push(data)
        this.channel = channel
        this.rpc = rpc
        resolve(true)
      }
      setTimeout(() => resolve(false), 50)
    })
    this.gateway().receive(this.id, encodeFrame(FrameType.Handshake1, initiator.writeMessage1()))
    return done
  }
  call(method: string, ...args: unknown[]): Promise<unknown> {
    return this.rpc!.call(method, args, 2000)
  }
}

const picture = (dataBase64: string): ImageAttachment => ({
  id: 'img',
  name: 'a.png',
  mediaType: 'image/png',
  bytes: 3,
  width: 4000,
  height: 3000,
  dataBase64,
})
/** 会话里一条带两张图的用户消息（一小一大）和一条带图的工具结果 */
const withImages = [
  { kind: 'user', id: 'u1', text: '', attachments: [picture('QUJD'), picture('A'.repeat(IMAGE_INLINE + 4))] },
  { kind: 'tool', id: 't1', images: [picture('REVG')] },
] as Item[]

function setup(extra: Partial<GatewayDeps> = {}) {
  const desktop = generateKeypair()
  const devices: StoredDevice[] = []
  const calls: [string, unknown[], string][] = []
  const phones = new Map<string, Phone>()
  const cloudCalls: string[] = []
  let now = 1_000_000
  const deps: GatewayDeps = {
    store: {
      desktopId: 'desk-1',
      keypair: () => desktop,
      device: id => devices.find(d => d.id === id),
      devices,
      addDevice: d => {
        const stored = { ...d, lastSeenAt: null }
        devices.push(stored)
        return stored
      },
      touch: () => {},
    },
    desktopName: () => '测试电脑',
    relay: () => 'ws://127.0.0.1:1',
    call: async (channel, args, owner) => {
      calls.push([channel, args, owner])
      if (channel === 'engine:sessions') return [summary('old', 1), summary('archived', 9, 5), summary('new', 3)]
      if (channel === 'engine:openSessionTail') return { snapshot: { items: [] }, seq: 1 }
      if (channel === 'engine:image') return imageOf(withImages.find(i => i.id === args[1]) ?? null, args[2] as number)
      return { ok: channel }
    },
    send: (phone, frame) => phones.get(phone)?.deliver(frame),
    codec,
    cloud: {
      pairing: async () => (cloudCalls.push('pairing'), { code: 'cloud-code', expiresAt: now + 60_000 }),
      confirm: async phone => void cloudCalls.push('confirm ' + phone),
      remove: async phone => void cloudCalls.push('remove ' + phone),
      push: async (phone, payload) =>
        void cloudCalls.push(
          `push ${phone} ${payload.kind} ${payload.count} ${payload.session ?? '-'} ${payload.badge}`,
        ),
    },
    changed: () => {},
    now: () => now,
    pushTiming: { delay: 10, gap: 0 },
    ...extra,
  }
  const gateway = new MobileGateway(deps)
  const phone = (id: string) => {
    const p = new Phone(id, () => gateway)
    phones.set(id, p)
    return p
  }
  return { gateway, desktop, devices, calls, cloudCalls, phone, tick: (ms: number) => (now += ms) }
}

/** 配对并连上的手机 */
async function paired(t: ReturnType<typeof setup>, id = 'p1') {
  const p = t.phone(id)
  p.pair((await t.gateway.startPairing()).offer)
  await t.gateway.decide(true)
  expect(await p.connect(t.desktop.publicKey)).toBe(true)
  return p
}

const gateways: MobileGateway[] = []
afterEach(() => gateways.splice(0).forEach(g => g.close()))

describe('MobileGateway pairing', () => {
  it('pairs a phone that scanned the QR code after the user confirms', async () => {
    const t = setup()
    const p = t.phone('p1')
    const offer = await t.gateway.startPairing()
    expect(decodeOffer(offer.offer)).toMatchObject({ desktop: 'desk-1', name: '测试电脑', relay: 'ws://127.0.0.1:1' })
    expect(fromBase64Url(decodeOffer(offer.offer).key)).toEqual(t.desktop.publicKey)
    p.pair(offer.offer, 'Pixel 9')
    expect(t.gateway.pairingState()).toMatchObject({ status: 'confirm', request: { name: 'Pixel 9' } })
    expect(p.results).toEqual([{ status: 'pending' }])
    // 等确认时第二部手机扫同一个码：不理
    const other = t.phone('p2')
    other.pair(offer.offer)
    expect(other.results).toEqual([])
    await t.gateway.decide(true)
    expect(p.results).toEqual([{ status: 'pending' }, { status: 'accepted' }])
    expect(t.devices).toMatchObject([{ id: 'p1', name: 'Pixel 9', access: 'act' }])
    // 二维码里带云端配对码；确认先经过云端
    expect(decodeOffer(offer.offer).code).toBe('cloud-code')
    expect(t.cloudCalls).toEqual(['pairing', 'confirm p1'])
  })

  it('ignores forged, expired and rejected requests', async () => {
    const t = setup()
    const p = t.phone('p1')
    const offer = (await t.gateway.startPairing()).offer
    const forged = decodeOffer(offer)
    forged.secret = 'AAAAAAAAAAAAAAAAAAAAAA'
    t.gateway.receive('p1', encodeFrame(FrameType.Pair, encodeJson(pairRequest(forged, p.key.publicKey, 'x'))))
    expect(t.gateway.pairingState()?.status).toBe('waiting')
    t.tick(PAIRING_TTL + 1)
    expect(t.gateway.pairingState()?.status).toBe('expired')
    p.pair(offer)
    expect(p.results).toEqual([])
    await t.gateway.startPairing()
    p.pair(t.gateway.pairingState()!.offer)
    await t.gateway.decide(false)
    expect(p.results).toEqual([{ status: 'pending' }, { status: 'rejected' }])
    expect(t.devices).toEqual([])
    expect(t.cloudCalls.at(-1)).toBe('remove p1')
  })

  it('tells an unknown phone it is not paired here (a hint, not a removal) instead of shaking hands', async () => {
    const t = setup()
    const p = t.phone('stranger')
    expect(await p.connect(t.desktop.publicKey)).toBe(false)
    expect(p.results).toEqual([{ status: 'unknown' }])
    expect(t.gateway.online('stranger')).toBe(false)
  })

  it('answers a handshake it cannot read with handshake_failed and its link version', async () => {
    const t = setup()
    const p = await paired(t)
    t.gateway.receive(p.id, encodeFrame(FrameType.Handshake1, new Uint8Array(10)))
    expect(p.results.at(-1)).toEqual({ status: 'handshake_failed', v: LINK_VERSION })
  })
})

describe('MobileGateway peer-sessions v1', () => {
  const features = { batch: true, peerSessions: 1 }
  const offline = { id: 'p1', name: '测试手机', online: false, access: 'view' }
  const session = { id: 'same', title: '本地会话', model: 'model', state: 'running', updatedAt: 1200, turnId: 'turn' }
  const page = {
    session,
    messages: [{ id: 'first', role: 'user', text: '你好', createdAt: 1100 }],
    before: 'cursor',
    seq: 1,
  }

  it('uses the encrypted RpcCore in reverse with the paired identity and independent grant', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway, devices } = fixture
    gateways.push(gateway)
    const phone = await paired(fixture)
    devices[0].access = 'view'
    phone.handle.mockImplementation((method, args) => {
      if (method === 'peer:info') return { access: 'act', id: 'other', name: '冒充' }
      if (method === 'peer:list') return [session]
      if (method === 'peer:read') return args[1] === null ? page : { ...page, before: null, messages: [] }
      return null
    })
    expect(await gateway.peerHosts()).toEqual([])
    expect(await phone.call('hello', features)).toMatchObject({ peerSessions: 1, access: 'view' })
    expect(await gateway.peerHosts()).toEqual([{ id: 'p1', name: '测试手机', online: true, access: 'act' }])
    const client = gateway.peerClient('p1')
    expect(await client.list()).toEqual([session])
    expect(await client.read('same')).toEqual(page)
    expect(await client.read('same', 'cursor')).toEqual({ ...page, before: null, messages: [] })
    phone.rpc!.event('peer:changed', { offline: true })
    phone.rpc!.event('peer:changed', { hostId: 'other', sessionId: 'same', offline: true, text: '不转发' })
    await client.send('same', '  消息  ', 'client-id')
    await client.stop('same', 'turn')
    await client.unwatch('same')
    expect(phone.handle.mock.calls).toEqual([
      ['peer:info', []],
      ['peer:list', []],
      ['peer:read', ['same', null]],
      ['peer:read', ['same', 'cursor']],
      ['peer:send', ['same', '  消息  ', 'client-id']],
      ['peer:stop', ['same', 'turn']],
      ['peer:unwatch', ['same']],
    ])
    expect(peerChanged.mock.calls).toEqual([[{ hostId: 'p1' }], [{ hostId: 'p1', sessionId: 'same' }]])
    await expect(phone.call('engine:send', 'same', 'hi')).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(fixture.calls).toEqual([])
  })

  it('never calls legacy or web peers back and exposes no peer IPC or RPC methods to phones', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const phone = await paired(fixture)
    for (const offer of [{ batch: true }, { peerSessions: true }, { peerSessions: '1' }, { peerSessions: 2 }]) {
      await phone.call('hello', offer)
      expect(await gateway.peerHosts()).toEqual([])
      expect(() => gateway.peerClient('p1')).toThrow('MOBILE_UNSUPPORTED')
    }
    phone.rpc!.event('peer:changed', { revoked: true })
    const channels = Object.entries(IPC_CONTRACT).filter(([name]) => name.startsWith('mobile:peer'))
    expect(channels).toHaveLength(8)
    for (const [name, spec] of channels) {
      expect(spec).toEqual(
        name === 'mobile:peerChanged'
          ? { kind: 'push', route: 'push', trust: 'none' }
          : { kind: 'invoke', route: 'local', trust: 'sender' },
      )
      await expect(phone.call(name, 'p1')).rejects.toThrow('MOBILE_UNSUPPORTED')
    }
    await expect(phone.call('peer:info')).rejects.toThrow('MOBILE_UNSUPPORTED')
    await expect(phone.call('peer:create')).rejects.toThrow('MOBILE_UNSUPPORTED')
    expect(phone.handle).not.toHaveBeenCalled()
    expect(peerChanged).not.toHaveBeenCalled()
    expect(fixture.calls).toEqual([])
  })

  it('creates only with act, sends no configuration and propagates phone configuration errors', async () => {
    const fixture = setup()
    const { gateway } = fixture
    gateways.push(gateway)
    const phone = await paired(fixture)
    await phone.call('hello', features)
    const client = gateway.peerClient('p1')
    phone.handle.mockReturnValueOnce({ access: 'view' })
    await expect(client.create()).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(phone.handle.mock.calls).toEqual([['peer:info', []]])
    phone.rpc!.event('peer:changed', {})
    await phone.call('away', false)
    phone.handle
      .mockReturnValueOnce({ access: 'act' })
      .mockReturnValueOnce('phone-session')
      .mockRejectedValueOnce(new Error('PEER_NOT_CONFIGURED'))
      .mockRejectedValueOnce(new Error('MOBILE_UNSUPPORTED'))
      .mockReturnValueOnce([session])
    expect(await client.create()).toBe('phone-session')
    await expect(client.create()).rejects.toThrow('PEER_NOT_CONFIGURED')
    await expect(client.create()).rejects.toThrow('MOBILE_UNSUPPORTED')
    expect(await client.list()).toEqual([session])
    expect(phone.handle.mock.calls.slice(1)).toEqual([
      ['peer:info', []],
      ['peer:create', []],
      ['peer:create', []],
      ['peer:create', []],
      ['peer:list', []],
    ])
    expect(fixture.calls).toEqual([])
  })

  it('remembers only paired, authorized hosts as read-only offline and revokes an offline removal once', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const phone = await paired(fixture)
    const legacy = await paired(fixture, 'legacy')
    const denied = await paired(fixture, 'denied')
    const unknown = await paired(fixture, 'unknown')
    phone.handle.mockReturnValue({ access: 'act' })
    denied.handle.mockReturnValue({ access: 'off' })
    unknown.handle.mockReturnValue({ access: 'invalid' })
    await phone.call('hello', features)
    await legacy.call('hello')
    await denied.call('hello', features)
    await unknown.call('hello', features)
    expect(await gateway.peerHosts()).toHaveLength(2)
    expect(legacy.handle).not.toHaveBeenCalled()
    const client = gateway.peerClient('p1')
    peerChanged.mockClear()
    gateway.phoneLeft('p1')
    gateway.phoneLeft('p1')
    expect(peerChanged).toHaveBeenCalledExactlyOnceWith({ hostId: 'p1', offline: true })
    gateway.dropAll()
    expect(await gateway.peerHosts()).toEqual([offline])
    expect(() => gateway.peerClient('p1')).toThrow('MOBILE_DISCONNECTED')
    await expect(client.create()).rejects.toThrow('MOBILE_DISCONNECTED')
    expect(phone.handle.mock.calls).toEqual([['peer:info', []]])
    peerChanged.mockClear()
    fixture.devices.splice(0, 1)
    gateway.revoke('p1')
    gateway.revoke('p1')
    expect(await gateway.peerHosts()).toEqual([])
    expect(peerChanged).toHaveBeenCalledExactlyOnceWith({ hostId: 'p1', revoked: true })
  })

  it.each(['legacy', 'off'])('invalidates offline eligibility immediately on %s reconnect', async mode => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const phone = await paired(fixture)
    phone.handle.mockReturnValue({ access: 'view' })
    await phone.call('hello', features)
    await gateway.peerHosts()
    gateway.phoneLeft('p1')
    expect(await gateway.peerHosts()).toEqual([offline])
    peerChanged.mockClear()
    phone.handle.mockClear().mockReturnValue({ access: 'off' })
    expect(await phone.connect(fixture.desktop.publicKey)).toBe(true)
    await phone.call('hello', mode === 'legacy' ? { batch: true } : features)
    await vi.waitFor(() => expect(peerChanged).toHaveBeenCalledWith({ hostId: 'p1', revoked: true }))
    expect(peerChanged.mock.calls.filter(([change]) => change.revoked)).toHaveLength(1)
    if (mode === 'legacy') {
      expect(phone.handle).not.toHaveBeenCalled()
      expect(await gateway.peerHosts()).toEqual([])
    } else {
      expect(await gateway.peerHosts()).toEqual([{ ...offline, online: true, access: 'off' }])
    }
    gateway.phoneLeft('p1')
    expect(await gateway.peerHosts()).toEqual([])
  })

  it('does not restore a revoked host on disconnect or retain offline grants after an account change', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const first = await paired(fixture)
    const second = await paired(fixture, 'second')
    for (const phone of [first, second]) {
      phone.handle.mockReturnValue({ access: 'act' })
      await phone.call('hello', features)
    }
    await gateway.peerHosts()
    first.rpc!.event('peer:changed', { revoked: true })
    await first.call('away', false)
    gateway.dropAll()
    expect(await gateway.peerHosts()).toEqual([{ ...offline, id: 'second' }])
    peerChanged.mockClear()
    fixture.devices.splice(0)
    gateway.dropAll()
    expect(peerChanged).toHaveBeenCalledExactlyOnceWith({ hostId: 'second', revoked: true })
    expect(await gateway.peerHosts()).toEqual([])
  })

  it('finishes tail reads across post-hello, directory and session events during encrypted calls', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const phone = await paired(fixture)
    let seq = 0
    phone.handle.mockImplementation(method => {
      phone.rpc!.event('peer:changed', {})
      phone.rpc!.event('peer:changed', { sessionId: 'same' })
      if (method === 'peer:info') return { access: 'view' }
      return { ...page, seq: ++seq }
    })
    await phone.call('hello', features)
    phone.rpc!.event('peer:changed', {})
    const client = gateway.peerClient('p1')
    const [hosts, tail] = await Promise.all([gateway.peerHosts(), client.read('same')])
    expect(hosts).toEqual([{ id: 'p1', name: '测试手机', online: true, access: 'view' }])
    expect(tail.seq).toBe(1)
    expect((await client.read('same')).seq).toBe(2)
    expect(phone.handle.mock.calls.map(([method]) => method)).toEqual([
      'peer:info',
      'peer:read',
      'peer:info',
      'peer:read',
    ])
    expect(peerChanged).toHaveBeenCalledTimes(10)
  })

  it('isolates equal session IDs and grants between phones and only lists local live pairings', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const first = await paired(fixture, 'first')
    const second = await paired(fixture, 'second')
    first.handle.mockImplementation(method => (method === 'peer:info' ? { access: 'view' } : page))
    second.handle.mockImplementation(method =>
      method === 'peer:info' ? { access: 'act' } : { ...page, session: { ...session, title: '另一部手机' } },
    )
    await first.call('hello', features)
    await second.call('hello', features)
    expect(await gateway.peerHosts()).toHaveLength(2)
    expect((await gateway.peerClient('first').read('same')).session.title).toBe('本地会话')
    expect((await gateway.peerClient('second').read('same')).session.title).toBe('另一部手机')
    await expect(gateway.peerClient('first').send('same', 'hi', 'id')).rejects.toThrow('MOBILE_FORBIDDEN')
    first.handle.mockReturnValue({ access: 'off' })
    peerChanged.mockClear()
    first.rpc!.event('peer:changed', {})
    first.rpc!.event('peer:changed', { hostId: 'second', revoked: true })
    await first.call('away', false)
    expect(peerChanged.mock.calls).toEqual([[{ hostId: 'first' }], [{ hostId: 'first', revoked: true }]])
    await expect(gateway.peerClient('first').list()).rejects.toThrow('MOBILE_FORBIDDEN')
    expect((await gateway.peerClient('second').read('same')).session.title).toBe('另一部手机')
    fixture.devices.splice(0, 1)
    expect(() => gateway.peerClient('first')).toThrow('MOBILE_DISCONNECTED')
    expect(await gateway.peerHosts()).toEqual([{ id: 'second', name: '测试手机', online: true, access: 'act' }])
    expect(() => gateway.peerClient('cloud-only')).toThrow('MOBILE_DISCONNECTED')
    expect(() => gateway.peerClient('')).toThrow('MOBILE_BAD_ARGUMENT')
  })

  it('omits failed info and does not reuse a connection for a replacement pairing with the same ID', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const first = await paired(fixture, 'first')
    const second = await paired(fixture, 'second')
    first.handle.mockReturnValue({ access: 'act' })
    second.handle.mockReturnValue({ access: 'bad' })
    await first.call('hello', features)
    await second.call('hello', features)
    expect(await gateway.peerHosts()).toEqual([{ id: 'first', name: '测试手机', online: true, access: 'act' }])
    const previous = gateway.peerClient('first')
    fixture.devices[0] = { ...fixture.devices[0], publicKey: fixture.devices[1].publicKey }
    peerChanged.mockClear()
    first.rpc!.event('peer:changed', { sessionId: 'same' })
    await first.call('away', false)
    expect(await gateway.peerHosts()).toEqual([])
    expect(() => gateway.peerClient('first')).toThrow('MOBILE_DISCONNECTED')
    await expect(previous.send('same', 'hi', 'id')).rejects.toThrow('MOBILE_DISCONNECTED')
    expect(first.handle.mock.calls).toEqual([['peer:info', []]])
    expect(peerChanged).toHaveBeenCalledExactlyOnceWith({ hostId: 'first', revoked: true })
  })

  it('does not publish an old host when an encrypted info reply races a disconnect', async () => {
    const fixture = setup()
    const { gateway } = fixture
    gateways.push(gateway)
    const first = await paired(fixture, 'first')
    const second = await paired(fixture, 'second')
    let resolveInfo!: (value: unknown) => void
    const delayed = new Promise(resolve => {
      resolveInfo = resolve
    })
    first.handle.mockReturnValue({ access: 'act' })
    second.handle.mockReturnValue(delayed)
    await first.call('hello', features)
    await second.call('hello', features)
    const hosts = gateway.peerHosts()
    await vi.waitFor(() => expect(gateway.peerClient('first').access).toBe('act'))
    gateway.revoke('first')
    resolveInfo({ access: 'off' })
    expect(await hosts).toEqual([{ id: 'second', name: '测试手机', online: true, access: 'off' }])
  })

  it('retires the exact previous connection once, rejects its pending read and renegotiates from scratch', async () => {
    const peerChanged = vi.fn()
    const fixture = setup({ peerChanged })
    const { gateway } = fixture
    gateways.push(gateway)
    const phone = await paired(fixture)
    phone.handle.mockImplementation(method => (method === 'peer:info' ? { access: 'act' } : new Promise(() => {})))
    await phone.call('hello', features)
    await phone.call('hello', features)
    const previous = gateway.peerClient('p1')
    const pending = expect(previous.read('same')).rejects.toThrow('LINK_CLOSED')
    await vi.waitFor(() => expect(phone.handle).toHaveBeenCalledWith('peer:read', ['same', null]))
    expect(await phone.connect(fixture.desktop.publicKey)).toBe(true)
    await pending
    expect(await gateway.peerHosts()).toEqual([])
    await expect(previous.list()).rejects.toThrow('MOBILE_DISCONNECTED')
    previous.changed({ sessionId: 'same' })
    previous.close()
    phone.handle.mockImplementation(method => (method === 'peer:info' ? { access: 'view' } : page))
    await phone.call('hello', features)
    expect(await gateway.peerClient('p1').read('same')).toEqual(page)
    previous.close('revoked')
    previous.changed({ revoked: true })
    expect(await gateway.peerHosts()).toEqual([{ ...offline, online: true }])
    phone.rpc!.event('peer:changed', { sessionId: 'same' })
    await phone.call('away', false)
    gateway.phoneLeft('p1')
    gateway.phoneLeft('p1')
    gateway.dropAll()
    expect(await gateway.peerHosts()).toEqual([offline])
    expect(peerChanged.mock.calls).toEqual([
      [{ hostId: 'p1' }],
      [{ hostId: 'p1', offline: true }],
      [{ hostId: 'p1' }],
      [{ hostId: 'p1', sessionId: 'same' }],
      [{ hostId: 'p1', offline: true }],
    ])
  })
})

describe('MobileGateway calls', () => {
  it('serves allowed calls over the encrypted channel', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    expect(t.gateway.online('p1')).toBe(true)
    expect(await p.call('hello')).toEqual({
      version: 1,
      name: '测试电脑',
      access: 'act',
      tools: true,
      queueMoveBefore: true,
      peerSessions: 1,
    })
    const sessions = (await p.call('engine:sessions')) as SessionSummary[]
    expect(sessions.map(s => s.record.id)).toEqual(['new', 'old'])
    await p.call('engine:createSession', { projectId: 'proj', engine: 'codex', platform: {}, provider: {}, fast: true })
    await p.call('engine:send', 's1', { text: 'hi', clientMessageId: 'c1', settings: { model: 'x' } })
    expect(t.calls.slice(-2)).toEqual([
      ['engine:createSession', [{ projectId: 'proj', engine: 'codex', fast: true }], 'mobile:p1'],
      ['engine:send', ['s1', { text: 'hi', clientMessageId: 'c1' }], 'mobile:p1'],
    ])
    await expect(p.call('engine:deleteSession', 's1')).rejects.toThrow('MOBILE_UNSUPPORTED')
    await expect(p.call('engine:updateSession', 's1', { permissionMode: 'full' })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    await expect(p.call('projectTools:gitDiscard', { projectId: 'proj' }, 'all')).rejects.toThrow('MOBILE_UNSUPPORTED')
  })

  it('git image diffs: both sides shrunk to half a frame each; unavailable sides pass through (§15.17)', async () => {
    const big = 'data:image/png;base64,' + 'B'.repeat(IMAGE_INLINE)
    const t = setup({
      call: async channel =>
        channel === 'projectTools:gitDiff'
          ? {
              path: 'logo.png',
              original: null,
              modified: null,
              binary: true,
              tooLarge: false,
              images: {
                original: { dataUrl: 'data:image/png;base64,AAAA', bytes: 3 },
                modified: { dataUrl: big, bytes: 9 },
              },
            }
          : null,
      shrinkImage: image => ({ ...image, mediaType: 'image/jpeg', dataBase64: 'SMALL' }),
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    expect(
      await p.call('projectTools:gitDiff', { projectId: 'proj' }, { path: 'logo.png', area: 'unstaged' }),
    ).toMatchObject({
      binary: true,
      images: {
        original: { dataUrl: 'data:image/png;base64,AAAA', bytes: 3 },
        modified: { dataUrl: 'data:image/jpeg;base64,SMALL', bytes: 9 },
      },
    })
  })

  it('fileImage: markdown image paths inside the session workspace only, shrunk to a frame (§15.17)', async () => {
    const calls: [string, unknown[]][] = []
    const t = setup({
      call: async (channel, args) => {
        calls.push([channel, args])
        if (channel === 'files:target') return { ref: args[0], name: 'app', path: '/home/me/app' }
        if (channel === 'files:read')
          return args[1] === 'out/shot.png'
            ? { kind: 'image', path: 'out/shot.png', dataUrl: 'data:image/png;base64,QUJD', bytes: 3 }
            : { kind: 'text', path: String(args[1]), content: 'x', version: 'v', bytes: 1, bom: false, newline: 'lf' }
        return null
      },
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    expect(await p.call('fileImage', 's1', './out/shot.png')).toMatchObject({
      name: 'shot.png',
      mediaType: 'image/png',
      dataBase64: 'QUJD',
    })
    expect(await p.call('fileImage', 's1', '/home/me/app/out/shot.png')).toMatchObject({ dataBase64: 'QUJD' })
    // 项目外、::0、不是图片：不读或报不在
    await expect(p.call('fileImage', 's1', '/etc/passwd')).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('fileImage', 's1', '::0/etc/passwd')).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('fileImage', 's1', 'README.md')).rejects.toThrow('MOBILE_NOT_FOUND')
    expect(calls.filter(c => c[0] === 'files:read').map(c => c[1])).toEqual([
      [{ sessionId: 's1' }, 'out/shot.png'],
      [{ sessionId: 's1' }, 'out/shot.png'],
      [{ sessionId: 's1' }, 'README.md'],
    ])
  })

  it('fileImage: svg as text, missing vs offline told apart (§16.3)', async () => {
    let offline = false
    const t = setup({
      call: async (channel, args) => {
        if (channel === 'files:target') {
          if (offline) throw new Error('机器「box」连不上')
          return { ref: args[0], name: 'app', path: '/home/me/app' }
        }
        if (channel === 'files:read') {
          if (args[1] === 'gone.png') throw new Error('PIXELSKY_ERR:{"code":"files.notFound"}')
          if (args[1] === 'flaky.png') throw new Error('SSH 连接断开')
          const content = args[1] === 'logo.svg' ? '<svg xmlns="http://www.w3.org/2000/svg"></svg>' : 'not svg'
          return {
            kind: 'text',
            path: String(args[1]),
            content,
            version: 'v',
            bytes: content.length,
            bom: false,
            newline: 'lf',
          }
        }
        return null
      },
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    const svg = (await p.call('fileImage', 's1', './logo.svg')) as { mediaType: string; dataBase64: string }
    expect(svg.mediaType).toBe('image/svg+xml')
    expect(Buffer.from(svg.dataBase64, 'base64').toString()).toContain('<svg')
    // 叫 .svg 但不是 SVG：照旧不给
    await expect(p.call('fileImage', 's1', './fake.svg')).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('fileImage', 's1', './gone.png')).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('fileImage', 's1', './flaky.png')).rejects.toThrow('MOBILE_OFFLINE')
    offline = true
    await expect(p.call('fileImage', 's1', './logo.svg')).rejects.toThrow('MOBILE_OFFLINE')
  })

  it('queueImage: a queued message image from the host snapshot (§16.3)', async () => {
    const t = setup({
      call: async channel =>
        channel === 'engine:openSession'
          ? {
              queue: [
                {
                  id: 'q1',
                  text: 'look',
                  attachments: [
                    {
                      id: 'a',
                      name: 'a.png',
                      mediaType: 'image/png',
                      bytes: 3,
                      width: 1,
                      height: 1,
                      dataBase64: 'QUJD',
                    },
                  ],
                },
              ],
            }
          : null,
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    expect(await p.call('queueImage', 's1', 'q1', 0)).toMatchObject({ dataBase64: 'QUJD' })
    await expect(p.call('queueImage', 's1', 'q1', 1)).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('queueImage', 's1', 'nope', 0)).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('queueImage', 's1', 'q1', -1)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
  })

  it('serves the tools with rebuilt arguments and phone-sized results', async () => {
    const calls: [string, unknown[], string][] = []
    const long = Array.from({ length: 40_000 }, (_, i) => `${i} ${'x'.repeat(20)}`).join('\n')
    const t = setup({
      call: async (channel, args, owner) => {
        calls.push([channel, args, owner])
        if (channel === 'projectTools:gitDiff')
          return { path: 'a.ts', original: 'a\nb\nc\n', modified: 'a\nB\nc\n', binary: false, tooLarge: false }
        if (channel === 'files:read')
          return args[1] === 'big.txt'
            ? {
                kind: 'text',
                path: 'big.txt',
                content: long,
                version: 'v',
                bytes: long.length,
                bom: false,
                newline: 'lf',
              }
            : {
                kind: 'image',
                path: 'p.png',
                dataUrl: 'data:image/png;base64,' + 'A'.repeat(IMAGE_INLINE + 10),
                bytes: 1,
              }
        if (channel === 'engine:artifacts')
          return { requestId: 1, turns: Array.from({ length: 120 }, () => ({})), delivered: [], truncated: false }
        return { ok: channel }
      },
      shrinkImage: image => ({ ...image, mediaType: 'image/jpeg', dataBase64: 'SMALL' }),
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    const ref = { projectId: 'proj', extra: 'x' }
    expect(await p.call('projectTools:gitDiff', ref, { path: 'a.ts', area: 'unstaged', to: 'HEAD' })).toEqual({
      path: 'a.ts',
      binary: false,
      tooLarge: false,
      diff: '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c',
      added: 1,
      removed: 1,
      cut: false,
    })
    const big = (await p.call('files:read', ref, 'big.txt')) as { content: string; cut?: boolean; readonly?: boolean }
    expect(big).toMatchObject({ cut: true, readonly: true })
    expect(big.content.length).toBeLessThanOrEqual(PHONE_TEXT_LIMIT)
    expect(big.content.endsWith('\n')).toBe(true)
    expect(await p.call('files:read', { sessionId: 's1' }, 'p.png')).toMatchObject({
      kind: 'image',
      dataUrl: 'data:image/jpeg;base64,SMALL',
    })
    const artifacts = (await p.call('engine:artifacts', { projectId: 'proj', days: 99, workspace: 'C:/' })) as {
      turns: unknown[]
      truncated: boolean
    }
    expect(artifacts.turns).toHaveLength(100)
    expect(artifacts.truncated).toBe(true)
    await p.call('projectTools:gitCommit', ref, { message: '修复', all: true, push: true, amend: true })
    await p.call('projectTools:gitPush', ref, { publish: true, force: true })
    await p.call('projectTools:gitStage', ref, ['a.ts'])
    await p.call('projectTools:createTask', 'proj', { title: '写测试', status: 'pending', order: 5, projectId: 'x' })
    await p.call('projectTools:updateTask', 't1', { status: 'completed', pinnedAt: 1 })
    expect(calls.map(c => [c[0], c[1]])).toEqual([
      ['projectTools:gitDiff', [{ projectId: 'proj' }, { path: 'a.ts', area: 'unstaged' }]],
      ['files:read', [{ projectId: 'proj' }, 'big.txt']],
      ['files:read', [{ sessionId: 's1' }, 'p.png']],
      ['engine:artifacts', [{ projectId: 'proj', days: 30, requestId: 1 }]],
      ['projectTools:gitCommit', [{ projectId: 'proj' }, { message: '修复', all: true, push: true }]],
      ['projectTools:gitPush', [{ projectId: 'proj' }, { publish: true }]],
      ['projectTools:gitStage', [{ projectId: 'proj' }, ['a.ts']]],
      ['projectTools:createTask', ['proj', { title: '写测试', status: 'pending' }]],
      ['projectTools:updateTask', ['t1', { status: 'completed' }]],
    ])
    expect(calls.every(c => c[2] === 'mobile:p1')).toBe(true)
    // 只能看的手机：能看，不能写
    t.devices[0].access = 'view'
    expect(await p.call('projectTools:gitStatus', ref)).toEqual({ ok: 'projectTools:gitStatus' })
    await expect(p.call('projectTools:gitCommit', ref, { message: 'x' })).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('projectTools:createTask', 'proj', { title: 'x' })).rejects.toThrow('MOBILE_FORBIDDEN')
    // 压缩上下文（mobile-app.md §18）也要「可以操作」
    await expect(p.call('engine:compact', 's1')).rejects.toThrow('MOBILE_FORBIDDEN')
    // 参数不对的不发给电脑
    await expect(p.call('projectTools:gitDiff', ref, { path: 'a', area: 'commit' })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    await expect(p.call('files:list', {}, '')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    // 项目外的完整路径（::0/）：不能读、不能列
    await expect(p.call('files:read', ref, '::0/C:/Users/me/.ssh/id_rsa')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(p.call('files:list', ref, '::0\\C:\\')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(p.call('files:list', ref, '::0')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(calls).toHaveLength(10)
  })

  it('lists folders and adds projects on this computer for phones that can act', async () => {
    const listed: (string | null)[] = []
    const t = setup({
      local: {
        defaultEngine: () => 'claude',
        search: async () => ({ requestId: 1, results: [], truncated: false, partial: false, sessionCount: 0 }),
        directories: async path => (
          listed.push(path),
          { path: path ?? 'C:/Users/me', parent: null, directories: ['code'] }
        ),
        addProject: path => ({ id: 'proj-2', name: 'code', path, addedAt: 1 }),
      },
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    expect(await p.call('directories')).toMatchObject({ path: 'C:/Users/me', directories: ['code'] })
    expect(await p.call('directories', 'C:/Users/me/code')).toMatchObject({ path: 'C:/Users/me/code' })
    expect(listed).toEqual([null, 'C:/Users/me/code'])
    expect(await p.call('addProject', 'C:/Users/me/code')).toMatchObject({ id: 'proj-2' })
    t.devices[0].access = 'view'
    await expect(p.call('directories')).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('addProject', 'C:/x')).rejects.toThrow('MOBILE_FORBIDDEN')
  })

  it('answers its own calls: default engine, content search (newest cancels the last), images', async () => {
    const searched: [string, string | null][] = []
    const signals: AbortSignal[] = []
    const t = setup({
      local: {
        defaultEngine: () => 'codex',
        search: async (text, projectId, signal) => {
          searched.push([text, projectId])
          signals.push(signal)
          if (text === '慢') await wait(30)
          const results = Array.from({ length: 40 }, (_, i) => ({ id: 'r' + i }) as SearchResult)
          return { requestId: 1, results, truncated: false, partial: false, sessionCount: 3 }
        },
      },
      // 1600 以下才缩到放得下一帧
      shrinkImage: (image, edge) => ({
        ...image,
        mediaType: 'image/jpeg',
        dataBase64: edge <= 1600 ? 'R0hJ' : image.dataBase64,
      }),
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    expect(await p.call('defaults')).toEqual({ engine: 'codex' })
    const slow = p.call('search', '慢')
    const found = (await p.call('search', '  登录页  ', 'proj-1')) as PhoneSearch
    await slow
    expect(searched).toEqual([
      ['慢', null],
      ['登录页', 'proj-1'],
    ])
    expect(signals[0].aborted).toBe(true)
    expect(found.results).toHaveLength(30)
    expect(found.truncated).toBe(true)
    expect(await p.call('search', '   ')).toEqual({ results: [], truncated: false })
    expect(await p.call('image', 's1', 'u1', 0)).toMatchObject({ mediaType: 'image/png', dataBase64: 'QUJD' })
    expect(await p.call('image', 's1', 'u1', 1)).toMatchObject({ mediaType: 'image/jpeg', dataBase64: 'R0hJ' })
    expect(await p.call('image', 's1', 't1', 0)).toMatchObject({ dataBase64: 'REVG' })
    // 只取那一张，不再整份 openSession
    expect(t.calls.at(-1)).toEqual(['engine:image', ['s1', 't1', 0], 'mobile:p1'])
    expect(t.calls.some(([channel]) => channel === 'engine:openSession')).toBe(false)
    await expect(p.call('image', 's1', 'u1', 2)).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('image', 's1', 'u1', -1)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
  })

  const acct = { name: 'Ann', balance: 3.5, currency: 'USD', plan: null, updatedAt: 7, rateLimits: [] }
  it('account: slim object, unsupported without local.account, allowed for a view-only phone', async () => {
    const t = setup({ local: { defaultEngine: () => 'codex', search: async () => ({}) as never, account: () => acct } })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    expect(await p.call('account')).toEqual(acct)
    const none = setup({ local: { defaultEngine: () => 'codex', search: async () => ({}) as never } })
    gateways.push(none.gateway)
    await expect((await paired(none)).call('account')).rejects.toThrow('MOBILE_UNSUPPORTED')
    const out = setup({
      local: { defaultEngine: () => 'codex', search: async () => ({}) as never, account: async () => null },
    })
    gateways.push(out.gateway)
    expect(await (await paired(out)).call('account')).toBeNull()
  })

  // 反馈（docs/mobile-app.md §8.5）：看要「只看」，提交 / 补充 / 关闭要「可操作」；长日志截短、大图缩小；未读变化只说数
  it('feedback: view-only phones read, only act phones write; big logs cut, big images shrunk', async () => {
    const calls: unknown[][] = []
    const detail = { thread: { id: 't1' }, messages: [] } as never
    const feedback = {
      state: () =>
        ({
          status: 'ready',
          signedIn: true,
          unreadCount: 1,
          threads: [],
          nextBefore: null,
          error: null,
          checkedAt: 1,
        }) as never,
      list: async (before: unknown) => (calls.push(['list', before]), { threads: [], nextBefore: null }) as never,
      get: async (id: unknown) => (calls.push(['get', id]), detail),
      attachment: async (_t: unknown, id: unknown) =>
        (id === 1
          ? { kind: 'log', text: 'x'.repeat(PHONE_TEXT_LIMIT + 10) }
          : { kind: 'image', mediaType: 'image/png', data: 'y'.repeat(IMAGE_INLINE + 1) }) as never,
      preview: async (w: unknown) => (calls.push(['preview', w]), { diagnosticsText: 'd', logs: null }),
      create: async (input: unknown) => (calls.push(['create', input]), detail),
      reply: async (id: unknown, input: unknown) => (calls.push(['reply', id, input]), detail),
      close: async (id: unknown) => (calls.push(['close', id]), detail),
      markAllRead: async () => void calls.push(['markAllRead']),
    }
    const t = setup({
      local: { defaultEngine: () => 'codex', search: async () => ({}) as never, feedback: () => feedback },
      shrinkImage: image => ({ ...image, dataBase64: 'small' }),
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    expect(await p.call('feedback:state')).toMatchObject({ signedIn: true, unreadCount: 1 })
    expect(JSON.stringify(await p.call('feedback:state'))).not.toContain('@')
    await p.call('feedback:list', null)
    await p.call('feedback:get', 't1')
    await p.call('feedback:markAllRead')
    await p.call('feedback:preview', { since: 1 })
    await expect(p.call('feedback:create', { type: 'bug' })).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('feedback:reply', 't1', { body: 'x' })).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('feedback:close', 't1')).rejects.toThrow('MOBILE_FORBIDDEN')
    const log = (await p.call('feedback:attachment', 't1', 1)) as { text: string; cut?: boolean }
    expect(log.text.length).toBe(PHONE_TEXT_LIMIT)
    expect(log.cut).toBe(true)
    expect(await p.call('feedback:attachment', 't1', 2)).toEqual({
      kind: 'image',
      mediaType: 'image/png',
      data: 'small',
    })
    t.devices[0].access = 'act'
    await p.call('feedback:create', { type: 'bug' })
    await p.call('feedback:reply', 't1', { body: 'x' })
    await p.call('feedback:close', 't1')
    expect(calls.map(c => c[0])).toEqual(['list', 'get', 'markAllRead', 'preview', 'create', 'reply', 'close'])
    expect(calls[4]).toEqual(['create', { type: 'bug' }])
    // 未读变化：只发未读数，不带反馈内容和邮箱
    t.gateway.hostEvent('feedback:changed', [
      { state: { email: 'a@b.c', unreadCount: 2, threads: [{ title: 'secret' }] } },
    ])
    await wait(20)
    expect(p.events.at(-1)).toEqual({ kind: 'feedback', unread: 2 })
    // 电脑上反馈模块还没起来：说不支持
    const none = setup({
      local: { defaultEngine: () => 'codex', search: async () => ({}) as never, feedback: () => null },
    })
    gateways.push(none.gateway)
    await expect((await paired(none)).call('feedback:state')).rejects.toThrow('MOBILE_UNSUPPORTED')
  })

  it('checkout: view phones see the store and orders; only act phones order / cancel; coded errors become phone codes', async () => {
    const order = {
      orderId: 9,
      kind: 'balance',
      status: 'pending',
      method: 'alipay',
      methodLabel: '支付宝',
      payAmount: 72,
      payCurrency: 'CNY',
      feeRate: 0,
      credited: 10,
      bonus: 0,
      plan: null,
      qrContent: 'https://pay.example.com/cashier?o=1',
      qrSource: 'provider',
      payUrl: null,
      createdAt: 'x',
      expiresAt: 'y',
      paidAt: null,
      completedAt: null,
      serverTime: 'z',
      reused: false,
    } as const
    const log: unknown[] = []
    const checkout = {
      store: async () =>
        ({
          enabled: true,
          currency: 'CNY',
          plans: [],
          recharge: {},
          methods: [],
          helpText: '',
          purchaseUrl: '/buy',
          redeemUrl: '/r',
        }) as never,
      create: async (input: unknown) => {
        log.push(input)
        if ((input as { amount?: number }).amount === 1)
          throw codedError('checkout.AMOUNT_OUT_OF_RANGE', { min: 5, max: 500 })
        if ((input as { amount?: number }).amount === 2) throw codedError('checkout.PANEL_REAUTH_REQUIRED')
        return order as never
      },
      get: async () => order as never,
      verify: async () => order as never,
      cancel: async () => ({ ...order, status: 'cancelled', qrContent: null }) as never,
      pending: async () => [order] as never,
      panelVerify: async () => void log.push('verify'),
    }
    const t = setup({ local: { defaultEngine: () => 'codex', search: async () => ({}) as never, checkout } })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    const store = (await p.call('store')) as Record<string, unknown>
    expect(store.purchaseUrl).toBeUndefined()
    expect(store.redeemUrl).toBeUndefined()
    const got = (await p.call('checkoutGet', 9)) as Record<string, unknown>
    expect(got).toMatchObject({ orderId: 9, qrContent: order.qrContent, payAmount: 72 })
    expect(got.qrSource).toBeUndefined()
    expect(((await p.call('checkoutPending')) as unknown[]).length).toBe(1)
    await expect(p.call('checkoutCreate', { amount: 10 })).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('checkoutCancel', 9)).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('panelVerify')).rejects.toThrow('MOBILE_FORBIDDEN')
    t.devices[0].access = 'act'
    expect(await p.call('checkoutCreate', { amount: 10 })).toMatchObject({ orderId: 9 })
    await expect(p.call('checkoutCreate', { amount: 1 })).rejects.toThrow('MOBILE_CHECKOUT_AMOUNT_OUT_OF_RANGE:5:500')
    await expect(p.call('checkoutCreate', { amount: 2 })).rejects.toThrow('MOBILE_CHECKOUT_PANEL_REAUTH_REQUIRED')
    expect(await p.call('checkoutCancel', 9)).toMatchObject({ status: 'cancelled' })
    await p.call('panelVerify')
    expect(log.at(-1)).toBe('verify')

    const none = setup({ local: { defaultEngine: () => 'codex', search: async () => ({}) as never } })
    gateways.push(none.gateway)
    await expect((await paired(none)).call('store')).rejects.toThrow('MOBILE_UNSUPPORTED')
  })

  it('reviews: view phones read; act phones ignore and send to fix with desktop-built text; changes pushed to watchers', async () => {
    const file = join(tmpdir(), 'gw-reviews-' + process.pid + '.json')
    const store = new ReviewStore(file)
    const item = (id: string, status = 'open') =>
      ({ id, status, severity: 'high', file: 'a.ts', line: 3, title: 'bug ' + id, detail: '' }) as never
    store.set('s1', 't1', {
      at: 1,
      model: 'm',
      files: 1,
      items: [item('a'), item('b'), item('c', 'ignored')],
      fix: null,
      rechecked: false,
    })
    const t = setup({
      local: { defaultEngine: () => 'codex', search: async () => ({}) as never, reviews: () => store },
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    expect(Object.keys((await p.call('reviews', 's1')) as object)).toEqual(['t1'])
    expect(await p.call('reviews', 'other')).toEqual({})
    await expect(p.call('reviewItem', 's1', 't1', 'a', 'ignored')).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('reviewFix', 's1', 't1', null)).rejects.toThrow('MOBILE_FORBIDDEN')
    t.devices[0].access = 'act'
    await p.call('reviewItem', 's1', 't1', 'a', 'ignored')
    await expect(p.call('reviewItem', 's1', 't1', 'a', 'fixed')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(p.call('reviewItem', 's1', 't1', 'zz', 'open')).rejects.toThrow('MOBILE_NOT_FOUND')
    // 全部修复：没处理的那些（a 刚忽略、c 早忽略了，只剩 b）
    await p.call('reviewFix', 's1', 't1', null)
    const sent = t.calls.find(c => c[0] === 'engine:send')!
    expect((sent[1][1] as { text: string }).text).toBe(reviewFixRequest([item('b')]))
    const r = store.session('s1').t1
    expect(r.items.map(i => i.status)).toEqual(['ignored', 'sent', 'ignored'])
    expect(r.fix?.ids).toEqual(['b'])
    await expect(p.call('reviewFix', 's1', 't1', ['c'])).rejects.toThrow('MOBILE_NOT_FOUND')

    // 推给开着这个会话的手机
    await p.call('engine:openSessionTail', 's1')
    t.gateway.hostEvent('reviews:changed', [{ sessionId: 's1', turns: store.session('s1') }])
    t.gateway.hostEvent('reviews:changed', [{ sessionId: 's2', turns: {} }])
    await wait(20)
    expect(p.events.at(-1)).toMatchObject({ kind: 'reviews', sessionId: 's1' })
    await store.flush()
    await rm(file, { force: true })
  })

  it('channels: local and team, read-only for view phones; text cut, thread / flow hidden; new messages pushed to the open channel', async () => {
    const msg = (id: string, extra: object = {}) =>
      ({ id, channelId: 'c1', at: 1, kind: 'message', authorId: 'me', text: 'hi', format: 'plain', ...extra }) as never
    const messages = [
      msg('m1', {
        text: 'x'.repeat(CHANNEL_TEXT_LIMIT + 50),
        attached: { images: [{ name: 'a' }], files: [{ name: 'f.txt' }] },
      }),
      msg('m2', { threadId: 'm1' }),
      ...['roleChanged', 'memberRenamed', 'cloneAdded', 'cloneRemoved', 'guideUpdated'].map(event =>
        msg(event, { kind: 'event', event, actorId: 'a1', targetId: 'deleted', value: '开发 2' }),
      ),
      {
        id: 't1',
        channelId: 'c1',
        at: 2,
        kind: 'task',
        authorId: 'me',
        assigneeId: 'a1',
        title: '拆分登录页',
        status: 'done',
        sessionId: 's9',
      },
    ] as never[]
    const channels = {
      state: () =>
        ({
          self: { id: 'me' },
          channels: [
            {
              id: 'c1',
              name: '前端',
              topic: null,
              scope: 'local',
              memberIds: ['me', 'a1'],
              unread: 2,
              createdAt: 1,
              roster: [
                {
                  id: 'dev',
                  config: { name: '开发', engine: 'codex', settings: { model: 'fixed' }, instructions: '定位' },
                },
              ],
              roles: { a1: '修复' },
              lead: 'a1',
            },
            { id: 'team1', name: '团队', topic: null, scope: 'team', memberIds: [], unread: 0, createdAt: 1 },
            // 团队频道的「我的协作」（docs/ui/channels-unify.md §7.2）：挂着的团队频道还在的不单独列，不在了的照常列
            {
              id: 'side1',
              name: '团队',
              topic: null,
              scope: 'local',
              sideOf: 'team1',
              memberIds: [],
              unread: 0,
              createdAt: 1,
            },
            {
              id: 'side2',
              name: '旧的',
              topic: null,
              scope: 'local',
              sideOf: 'gone',
              memberIds: [],
              unread: 0,
              createdAt: 1,
            },
          ],
          members: [
            { id: 'me', kind: 'human', name: '我', you: true },
            {
              id: 'a1',
              kind: 'agent',
              name: 'Codex',
              engine: 'codex',
              status: 'idle',
              avatar: { style: 'letter', color: '#2d6151', text: 'C' },
              config: { secret: 1, cloneOf: 'dev' },
            },
          ],
        }) as never,
      page: (id: string) => {
        if (id !== 'c1') throw new Error('频道不存在')
        return { messages, more: false }
      },
      attachments: () => ({ images: [picture('big'.repeat(IMAGE_INLINE))], files: [] }) as never,
    }
    const flow = {
      title: '分工',
      status: 'draft',
      rev: 2,
      questions: [{ q: '范围？', options: ['桌面'] }],
      steps: [
        { id: 'step', title: '实施', status: 'asking', deps: [], memberId: 'a1', question: { text: '颜色？', at: 3 } },
      ],
    }
    const plan = msg('plan', { flow })
    const post = vi.fn(async (_id: string, input: { text: string }) => ({ message: msg('posted', input) }))
    const flowAction = vi.fn(async () => ({ messageId: 'plan' }))
    const interactive = {
      ...channels,
      post,
      flowAction,
      discussionPage: (_id: string, thread: string | null) =>
        thread
          ? { root: thread === 'plan' ? plan : messages[0], messages: [messages[1]], more: false }
          : { messages: [...messages.filter(m => m !== messages[1]), plan], more: false },
    }
    const t = setup({
      local: { defaultEngine: () => 'codex', search: async () => ({}) as never, channels: () => interactive },
      shrinkImage: image => ({ ...image, dataBase64: 'small' }),
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    const list = (await p.call('channels')) as { channels: { id: string; last: unknown }[]; members: object[] }
    // 团队频道也列出来（§16.2）；这里它的一页取不到（离线），最后一条就不写
    expect(list.channels.map(c => c.id)).toEqual(['c1', 'team1', 'side2'])
    await expect(p.call('channelMessages', 'side1')).rejects.toThrow('MOBILE_NOT_FOUND')
    expect(list.channels[0].last).toEqual({ authorId: 'me', text: '拆分登录页' })
    expect(list.channels[0]).toMatchObject({
      roster: [{ name: '开发', clones: [{ id: 'a1', name: 'Codex', role: '修复', lead: true }] }],
    })
    expect(list.channels[1]).toMatchObject({ scope: 'team', last: null })
    expect(list.members[1]).toEqual({
      id: 'a1',
      kind: 'agent',
      name: 'Codex',
      engine: 'codex',
      status: 'idle',
      color: '#2d6151',
      text: 'C',
    })
    const page = (await p.call('channelMessages', 'c1')) as { messages: Record<string, unknown>[] }
    expect(page.messages.map(m => m.id)).toEqual([
      'm1',
      'roleChanged',
      'memberRenamed',
      'cloneAdded',
      'cloneRemoved',
      'guideUpdated',
      't1',
    ])
    for (const entry of page.messages.slice(1, 6))
      expect(entry).toMatchObject({
        kind: 'event',
        event: entry.id,
        actorId: 'a1',
        targetId: 'deleted',
        value: '开发 2',
      })
    expect((page.messages[0].text as string).length).toBe(CHANNEL_TEXT_LIMIT + 1)
    expect(page.messages[0]).toMatchObject({ images: 1, files: ['f.txt'] })
    expect(page.messages.at(-1)).toMatchObject({ kind: 'task', status: 'done', sessionId: 's9' })
    await expect(p.call('channelMessages', 'nope')).rejects.toThrow('MOBILE_NOT_FOUND')
    expect(await p.call('channelImage', 'c1', 'm1', 0)).toMatchObject({ dataBase64: 'small' })

    const actions = (op: string, ...args: unknown[]) => p.call('channelFlow', 'c1', 'plan', op, ...args)
    await expect(p.call('channelPost', 'c1', '@开发 开始', 'same-id', 'm1')).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(actions('start', 2)).rejects.toThrow('MOBILE_FORBIDDEN')
    const chat = (await p.call('channelMessages', 'c1', null, null, true)) as { messages: object[] }
    expect(chat.messages.at(-1)).toMatchObject({
      flow: { title: '分工', steps: [{ memberId: 'a1', question: { at: 3 } }] },
    })
    expect(await p.call('channelMessages', 'c1', null, null, true, 'm1')).toMatchObject({
      root: { id: 'm1' },
      messages: [{ id: 'm2', threadId: 'm1' }],
    })
    t.devices[0].access = 'act'
    await p.call('channelPost', 'c1', '@开发 开始', 'same-id', 'm1')
    expect(post).toHaveBeenLastCalledWith('c1', { text: '@开发 开始', clientId: 'same-id', threadId: 'm1' })
    await p.call('channelPost', 'team1', '回复', 'id-2', 'task1')
    expect(post).toHaveBeenLastCalledWith('team1', { text: '回复', clientId: 'id-2', replyToId: 'task1' })
    await actions('answers', ['桌面'], ['范围？'])
    expect(flowAction).toHaveBeenLastCalledWith('c1', { type: 'answers', messageId: 'plan', answers: ['桌面'] })
    await actions('answer', 'step', '蓝色', 3)
    await actions('start', 2)
    expect(flowAction).toHaveBeenCalledTimes(3)
    await expect(actions('answer', 'step', '蓝色', 2)).rejects.toThrow('已更新')
    await expect(actions('answers', ['桌面'], ['过期的问题'])).rejects.toThrow('已更新')
    await expect(actions('start', 1)).rejects.toThrow('已更新')
    await expect(actions('stop')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(flowAction).toHaveBeenCalledTimes(3)
    // 新消息只推给开着这个频道的手机；关了就不推
    t.gateway.hostEvent('channels:message', [{ channelId: 'c1', message: msg('m3') }])
    await wait(20)
    expect(p.events.at(-1)).toMatchObject({ kind: 'channelMessage', channelId: 'c1', message: { id: 'm3' } })
    await p.call('channelUnwatch', 'c1')
    const before = p.events.length
    t.gateway.hostEvent('channels:message', [{ channelId: 'c1', message: msg('m4') }])
    t.gateway.hostEvent('channels:changed', [{}])
    t.gateway.hostEvent('channels:changed', [{}])
    await wait(600)
    expect(p.events.slice(before)).toEqual([{ kind: 'channels' }])

    const none = setup({
      local: { defaultEngine: () => 'codex', search: async () => ({}) as never, channels: () => null },
    })
    gateways.push(none.gateway)
    await expect((await paired(none)).call('channels')).rejects.toThrow('MOBILE_UNSUPPORTED')
  })

  it('team: inbox, inbox patch and approve go through the desktop; act needed to change (§16.2)', async () => {
    const calls: unknown[][] = []
    const card = (extra: object) =>
      ({
        id: 'k1',
        channelId: 'tc',
        at: 3,
        kind: 'task',
        authorId: 'u2',
        assigneeId: 'ta_1',
        title: '修登录',
        ...extra,
      }) as never
    let cards = [
      card({ status: 'approval', ownerId: 'u1' }),
      card({ id: 'k2', status: 'failed', ownerId: 'u9', reason: 'machine_offline', runs: [{}, {}] }),
    ]
    const channels = {
      state: () =>
        ({
          self: { id: 'me' },
          channels: [
            {
              id: 'tc',
              name: '后端',
              topic: null,
              scope: 'team',
              teamId: 'T1',
              memberIds: ['u1', 'u2'],
              unread: 0,
              createdAt: 1,
            },
          ],
          members: [
            { id: 'me', kind: 'human', name: '我', you: true },
            { id: 'u1', kind: 'human', name: '我（团队）', you: true },
          ],
          teams: [{ id: 'T1', name: '星空组' }],
          inboxSupported: true,
          inbox: [
            {
              teamId: 'T1',
              key: 'k1',
              channelId: 'tc',
              kind: 'approval',
              actor: 'u2',
              text: '修登录',
              count: 1,
              at: 5,
              read: false,
              archived: false,
              snoozeUntil: null,
              muted: false,
            },
          ],
        }) as never,
      page: async () => ({ messages: cards, more: false }),
      attachments: () => ({ images: [], files: [] }) as never,
      patchInbox: async (...a: unknown[]) => void calls.push(['patch', ...a]),
      approveTask: async (...a: unknown[]) => void calls.push(['approve', ...a]),
    }
    const t = setup({
      local: { defaultEngine: () => 'codex', search: async () => ({}) as never, channels: () => channels },
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    const list = (await p.call('channels')) as { channels: Record<string, unknown>[]; teams: unknown[] }
    expect(list.channels[0]).toMatchObject({ id: 'tc', scope: 'team', teamId: 'T1', last: { text: '修登录' } })
    expect(list.teams).toEqual([{ id: 'T1', name: '星空组' }])
    const page = (await p.call('channelMessages', 'tc')) as { messages: Record<string, unknown>[]; selfId: string }
    // 这个频道里的「我」是团队成员 id；只有我是主人的那张能点同意
    expect(page.selfId).toBe('u1')
    expect(page.messages[0]).toMatchObject({ status: 'approval', canApprove: true })
    expect(page.messages[1]).toMatchObject({ canApprove: false, reason: 'machine_offline', runs: 2 })
    expect(await p.call('teamInbox')).toEqual({
      supported: true,
      items: [
        {
          teamId: 'T1',
          key: 'k1',
          channelId: 'tc',
          kind: 'approval',
          actor: 'u2',
          text: '修登录',
          count: 1,
          at: 5,
          read: false,
          snoozeUntil: null,
          muted: false,
        },
      ],
    })
    await p.call('teamInboxPatch', 'T1', 'k1', { read: true, secret: 1 })
    await p.call('teamApprove', 'k1', true)
    expect(calls).toEqual([
      ['patch', 'T1', 'k1', { read: true }],
      ['approve', 'k1', true],
    ])
    await expect(p.call('teamInboxPatch', 'T1', 'k1', {})).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(p.call('teamInboxPatch', 'T1', 'k1', { read: 'yes' })).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(p.call('teamApprove', 'k1', 'yes')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    // 只看的手机：能看收件箱，不能改、不能同意
    t.devices[0].access = 'view'
    expect(((await p.call('teamInbox')) as { items: unknown[] }).items).toHaveLength(1)
    await expect(p.call('teamApprove', 'k1', true)).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('teamInboxPatch', 'T1', 'k1', { read: true })).rejects.toThrow('MOBILE_FORBIDDEN')
    cards = []
  })

  it('PRs: only the session own PRs; fix text built on the desktop; act needed to fix / merge; changes pushed to watchers', async () => {
    const pr = {
      repo: 'o/r',
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      title: 'Fix login',
      state: 'open',
      ci: 'fail',
      ciFailed: 1,
      conflict: true,
      additions: 3,
      deletions: 1,
      head: 'fix',
      base: 'main',
      closedAt: null,
      checks: Array.from({ length: 25 }, (_, i) => ({ name: 'c' + i, state: i ? 'pass' : 'fail', url: 'u' + i })),
    } as const
    const log: unknown[][] = []
    let state = { missingFolders: {}, prs: { s1: [pr] }, mentioned: {}, gh: 'ready' } as never as SessionStatusState
    const prs = {
      state: () => state,
      refresh: async (id: string) => void log.push(['refresh', id]),
      mergeOptions: async (url: string) =>
        (log.push(['options', url]), { methods: ['squash'], deleteBranch: true }) as never,
      merge: async (...a: unknown[]) => void log.push(['merge', ...a]),
    }
    const t = setup({ local: { defaultEngine: () => 'codex', search: async () => ({}) as never, prs: () => prs } })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    const list = (await p.call('prs', 's1')) as SessionPr[]
    expect(list[0].checks).toHaveLength(20)
    expect(await p.call('prs', 'other')).toEqual([])
    await p.call('prRefresh', 's1')
    await p.call('prRefresh', 's1')
    expect(log).toEqual([['refresh', 's1']])
    t.tick(PR_REFRESH_GAP)
    await p.call('prRefresh', 's1')
    expect(log).toHaveLength(2)
    expect(await p.call('prMergeOptions', 's1', pr.url)).toEqual({ methods: ['squash'], deleteBranch: true })
    await expect(p.call('prMergeOptions', 's1', 'https://github.com/o/r/pull/8')).rejects.toThrow('MOBILE_NOT_FOUND')
    await expect(p.call('prFix', 's1', pr.url, 'checks')).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('prMerge', 's1', pr.url, 'squash', true)).rejects.toThrow('MOBILE_FORBIDDEN')
    t.devices[0].access = 'act'
    await p.call('prFix', 's1', pr.url, 'conflict')
    const sent = t.calls.find(c => c[0] === 'engine:send')!
    expect(sent[1][0]).toBe('s1')
    expect((sent[1][1] as { text: string }).text).toBe(prConflictRequest(pr))
    expect(sent[2]).toBe('mobile:p1')
    await expect(p.call('prFix', 's1', pr.url, 'other')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(p.call('prMerge', 's1', pr.url, 'fast', true)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await p.call('prMerge', 's1', pr.url, 'squash', true)
    expect(log.at(-1)).toEqual(['merge', 's1', pr.url, 'squash', true])

    // 变了的才推，只推开着的会话
    await p.call('engine:openSessionTail', 's1')
    const before = p.events.length
    t.gateway.hostEvent('sessionStatus:changed', [state])
    await wait(600)
    expect(p.events.length).toBe(before)
    state = { ...state, prs: { s1: [{ ...pr, state: 'merged' }], s2: [pr] } } as never
    t.gateway.hostEvent('sessionStatus:changed', [state])
    await wait(600)
    expect(p.events.slice(before)).toMatchObject([{ kind: 'prs', sessionId: 's1', prs: [{ state: 'merged' }] }])

    const none = setup({ local: { defaultEngine: () => 'codex', search: async () => ({}) as never, prs: () => null } })
    gateways.push(none.gateway)
    await expect((await paired(none)).call('prs', 's1')).rejects.toThrow('MOBILE_UNSUPPORTED')
  })

  // 订阅额度（docs/mobile-app.md §17）：只认三种账号，view 能读；不带邮箱、点数、重置卡
  it('quota: view-only phones read a slim snapshot; unknown provider refused', async () => {
    const asked: string[] = []
    const quota = {
      provider: 'claude',
      status: 'ok',
      plan: 'max',
      account: 'a@b.c',
      windows: [{ id: 'five_hour', durationMins: 300, usedPercent: 62, resetsAt: 9 }],
      extras: {
        models: [{ name: 'Opus', durationMins: 10080, usedPercent: 40, resetsAt: null, rejected: true }],
        credits: { hasCredits: true, unlimited: false, balance: 5 },
      },
      blocked: null,
      observedAt: 3,
      fetchedAt: 3,
      source: 'usage',
    } as unknown as AccountQuota
    const t = setup({
      local: {
        defaultEngine: () => 'codex',
        search: async () => ({}) as never,
        quota: async provider => (asked.push(provider), quota),
      },
    })
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    const got = (await p.call('quota', 'claude')) as Record<string, unknown>
    expect(asked).toEqual(['claude'])
    expect(got).toEqual({
      provider: 'claude',
      status: 'ok',
      plan: 'max',
      windows: [{ id: 'five_hour', durationMins: 300, usedPercent: 62, resetsAt: 9, rejected: false }],
      models: [{ name: 'Opus', durationMins: 10080, usedPercent: 40, resetsAt: null, rejected: true }],
      blocked: null,
      observedAt: 3,
    })
    expect(JSON.stringify(got)).not.toContain('a@b.c')
    await expect(p.call('quota', 'platform')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    const none = setup({ local: { defaultEngine: () => 'codex', search: async () => ({}) as never } })
    gateways.push(none.gateway)
    await expect((await paired(none)).call('quota', 'claude')).rejects.toThrow('MOBILE_UNSUPPORTED')
  })

  it('phoneAccount keeps name, balance, currency, plan name, updatedAt and the platform quota windows', () => {
    const info = {
      email: 'a@b.c',
      name: 'Ann',
      balance: 3.5,
      currency: 'USD',
      group: { name: 'g', billingSource: 'balance_only' },
      plan: { name: 'Pro', expiresAt: null, daily: null, weekly: null, monthly: null },
      rateLimits: [{ window: '5h', used: 1, limit: 2 }],
      updatedAt: 7,
    }
    expect(phoneAccount(info)).toEqual({
      name: 'Ann',
      balance: 3.5,
      currency: 'USD',
      plan: 'Pro',
      updatedAt: 7,
      rateLimits: [{ window: '5h', used: 1, limit: 2 }],
    })
    expect(phoneAccount({ ...info, plan: null })?.plan).toBeNull()
    expect(phoneAccount(null)).toBeNull()
  })

  it('without local queries or a shrinker: no default engine, no content search, big images refused', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    expect(await p.call('defaults')).toEqual({ engine: null })
    await expect(p.call('search', '登录页')).rejects.toThrow('MOBILE_UNSUPPORTED')
    await expect(p.call('image', 's1', 'u1', 1)).rejects.toThrow('MOBILE_TOO_LARGE')
  })

  it('forwards phone answers and MCP form content to the host with the request ID', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    const answers = { type: 'answer', answers: { environment: '开发', name: '小程序' } }
    const form = { type: 'form', content: { project: '移动端', count: 2 } }
    await p.call('engine:answer', 's1', 'ask', answers)
    await p.call('engine:answer', 's1', 'form', form)
    expect(t.calls.slice(-2)).toEqual([
      ['engine:answer', ['s1', 'ask', answers, 'mobile'], 'mobile:p1'],
      ['engine:answer', ['s1', 'form', form, 'mobile'], 'mobile:p1'],
    ])
    t.devices[0].access = 'view'
    await expect(p.call('engine:answer', 's1', 'ask', answers)).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('engine:answer', 's1', 'form', form)).rejects.toThrow('MOBILE_FORBIDDEN')
  })

  it('lets a view-only phone read but not act, and cuts off a revoked phone', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices[0].access = 'view'
    await expect(p.call('engine:send', 's1', 'hi')).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('engine:answer', 's1', 'r1', { kind: 'allow' })).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(await p.call('engine:openSessionTail', 's1')).toEqual({ snapshot: { items: [] }, seq: 1 })
    t.devices.splice(0)
    await expect(p.call('engine:sessions')).rejects.toThrow('MOBILE_REVOKED')
    await wait()
    expect(t.gateway.online('p1')).toBe(false)
  })

  it('pushes events only for watched sessions, throttles the session list and passes on tool changes', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    await p.call('engine:openSessionTail', 's1')
    const event = (sessionId: string, text: string) => ({
      kind: 'session',
      sessionId,
      seq: 2,
      event: { kind: 'item_delta', itemId: 'a', delta: text },
    })
    t.gateway.hostEvent('engine:event', [event('s1', 'x'.repeat(10_000))])
    t.gateway.hostEvent('engine:event', [event('s2', 'not watched')])
    t.gateway.hostEvent('machines:changed', [{}])
    for (let i = 0; i < 5; i++)
      t.gateway.hostEvent('engine:event', [{ kind: 'sessions', sessions: [summary('a', i), summary('b', 9, 1)] }])
    await wait(20)
    expect(p.events).toHaveLength(1)
    expect(JSON.stringify(p.events[0]).length).toBeLessThan(5000)
    await wait(550)
    expect(p.events).toHaveLength(2)
    expect(p.events[1]).toMatchObject({ kind: 'sessions', sessions: [{ record: { id: 'a', updatedAt: 4 } }] })
    await p.call('unwatch', 's1')
    t.gateway.hostEvent('engine:event', [event('s1', 'y')])
    await wait(20)
    expect(p.events).toHaveLength(2)
    // 任务、Git 变了：只说一声，手机上开着的工具页重新取
    t.gateway.hostEvent('projectTools:changed', [])
    await wait(20)
    expect(p.events).toHaveLength(3)
    expect(p.events[2]).toEqual({ kind: 'tools' })
  })

  it('packs streaming deltas into one frame for phones that can unpack them, keeping order', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    await p.call('hello', { batch: true })
    await p.call('engine:openSessionTail', 's1')
    let seq = 1
    const session = (event: unknown) => ({ kind: 'session', sessionId: 's1', seq: ++seq, event })
    const delta = (text: string) => session({ type: 'item_delta', itemId: 'a', field: 'text', delta: text })
    for (let i = 0; i < 30; i++) t.gateway.hostEvent('engine:event', [delta('x')])
    await wait(20)
    expect(p.events).toHaveLength(0)
    await wait(DELTA_BATCH + 20)
    expect(p.events).toHaveLength(1)
    expect(p.events[0]).toMatchObject({ kind: 'batch' })
    const first = (p.events[0] as { events: { seq: number }[] }).events
    expect(first.map(e => e.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i + 2))
    // 审批到了：先发攒着的增量（只有一条时照旧一条一帧），再单独发它
    t.gateway.hostEvent('engine:event', [delta('y')])
    t.gateway.hostEvent('engine:event', [session({ type: 'approval_resolved', requestId: 'r1' })])
    await wait(0)
    expect(p.events.slice(1)).toMatchObject([
      { kind: 'session', seq: 32 },
      { kind: 'session', seq: 33 },
    ])
  })

  it('pushes reminders to phones that are offline or in the background, not to one looking at the page', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    const sessions = (state: string, lastOutcome: string | null = null) =>
      t.gateway.hostEvent('engine:event', [
        {
          kind: 'sessions',
          sessions: [{ record: { id: 's1', title: 's1', updatedAt: 1, archivedAt: null, lastOutcome }, state }],
        },
      ])
    const pushes = () => t.cloudCalls.filter(c => c.startsWith('push'))
    sessions('running')
    sessions('waiting')
    await wait(30)
    expect(pushes()).toEqual([])
    // 页面切到后台：照样推
    await p.call('away', true)
    sessions('running')
    sessions('idle', 'completed')
    await wait(30)
    expect(pushes()).toEqual(['push p1 completed 1 s1 0'])
    // 回到前台：攒着的不推
    sessions('running')
    sessions('idle', 'failed')
    await p.call('away', false)
    await wait(30)
    expect(pushes()).toEqual(['push p1 completed 1 s1 0'])
    // 断开了：推，几种同时有时取最要紧的
    t.gateway.phoneLeft('p1')
    sessions('running')
    sessions('idle', 'completed')
    sessions('waiting')
    await wait(30)
    expect(pushes()).toEqual(['push p1 completed 1 s1 0', 'push p1 waiting 1 s1 1'])
  })

  it('names the session in a push that concerns only one, and carries the number of sessions waiting on this computer as the badge', async () => {
    const t = setup()
    gateways.push(t.gateway)
    await paired(t)
    const row = (id: string, state: string, lastOutcome: string | null = null, archivedAt: number | null = null) => ({
      record: { id, title: id, updatedAt: 1, archivedAt, lastOutcome },
      state,
    })
    const list = (...rows: ReturnType<typeof row>[]) =>
      t.gateway.hostEvent('engine:event', [{ kind: 'sessions', sessions: rows }])
    const pushes = () => t.cloudCalls.filter(c => c.startsWith('push'))
    // 别的会话本来就在等（含一个归档的）：不算新提醒，但算角标
    list(row('a', 'running'), row('b', 'waiting'), row('c', 'running'), row('z', 'waiting', null, 5))
    t.tick(46_000)
    list(
      row('a', 'idle', 'completed'),
      row('b', 'waiting'),
      row('c', 'idle', 'completed'),
      row('z', 'waiting', null, 5),
    )
    await wait(30)
    // 两个完成：不带会话；角标是 b 一个
    expect(pushes()).toEqual(['push p1 completed 2 - 1'])
    list(row('a', 'running'), row('b', 'waiting'), row('c', 'idle'), row('z', 'waiting', null, 5))
    list(row('a', 'waiting'), row('b', 'waiting'), row('c', 'idle'), row('z', 'waiting', null, 5))
    await wait(30)
    expect(pushes().at(-1)).toBe('push p1 waiting 1 a 2')
  })

  it('treats a phone it has not heard from for a while as not looking, and drops queued pushes when it reconnects', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    const sessions = (state: string) =>
      t.gateway.hostEvent('engine:event', [
        { kind: 'sessions', sessions: [{ record: { id: 's1', title: 's1', updatedAt: 1, archivedAt: null }, state }] },
      ])
    const pushes = () => t.cloudCalls.filter(c => c.startsWith('push'))
    sessions('running')
    t.tick(46_000)
    sessions('waiting')
    await wait(30)
    expect(pushes()).toEqual(['push p1 waiting 1 s1 1'])
    // 断开时排上的，还没到点手机就从前台连回来了：不推
    t.gateway.phoneLeft('p1')
    sessions('running')
    sessions('waiting')
    expect(await p.connect(t.desktop.publicKey)).toBe(true)
    await p.call('hello', { batch: true })
    await wait(30)
    expect(pushes()).toEqual(['push p1 waiting 1 s1 1'])
  })

  it('tells a removed phone before disconnecting it', async () => {
    const t = setup()
    gateways.push(t.gateway)
    const p = await paired(t)
    t.devices.splice(0)
    t.gateway.revoke('p1')
    expect(p.results.at(-1)).toEqual({ status: 'rejected' })
    expect(t.gateway.online('p1')).toBe(false)
  })

  it('drops the phone when a frame does not decrypt', async () => {
    const t = setup()
    gateways.push(t.gateway)
    await paired(t)
    t.gateway.receive('p1', encodeFrame(FrameType.Data, new Uint8Array(64)))
    await wait()
    expect(t.gateway.online('p1')).toBe(false)
  })
})

// 手机改模式 / 模型 / 强度、重命名、置顶、归档（docs/mobile-remote.md §21.5、§21.7）
describe('MobileGateway session settings', () => {
  const record = (id: string, engine: string, permissionMode = 'ask', nextEngine: string | null = null) => ({
    record: { id, title: id, updatedAt: 1, archivedAt: null, engine, permissionMode, nextEngine },
    state: 'idle',
  })
  // 电脑上配好的来源（docs/mobile-app.md §14.4）
  const desktopSources = (account: string | null = 'me@x.com'): DesktopSources => ({
    account,
    platform: [
      { id: '34', name: '便宜线路', rate: 0.6, models: ['opus', 'gpt-6'] },
      { id: '35', name: '贵线路', rate: 1.5, models: ['opus'] },
    ],
    platformError: null,
    providers: [
      { id: 'p1', name: '中转', models: ['m1', 'm2'] },
      { id: 'p2', name: '没列模型', models: [] },
    ],
  })
  function settingsSetup(
    sources: DesktopSources | null = desktopSources(),
    sessionChoice?: import('../../shared/types/mobile').MobileSessionChoice,
    onSessions?: () => void,
  ) {
    const calls: [string, unknown[]][] = []
    const t = setup({
      call: async (channel, args) => {
        calls.push([channel, args])
        if (channel === 'engine:sessions') {
          onSessions?.()
          return [
            record('cc', 'claude'),
            record('cx', 'codex'),
            {
              record: {
                ...record('child', 'claude').record,
                delegationParentId: 'cx',
                delegationPermission: 'custom',
              },
              state: 'idle',
            },
            { record: { ...record('astra', 'codex').record, model: 'gpt-6.3-astra' }, state: 'idle' },
            { record: { ...record('away', 'codex', 'ask', 'pixel').record, model: 'gpt-6.3-astra' }, state: 'running' },
            record('open', 'claude', 'full'),
            // 运行中选了像素星空、还没生效
            record('next', 'claude', 'ask', 'pixel'),
            // 用自定义接口
            { ...record('api', 'claude'), record: { ...record('api', 'claude').record, provider: { id: 'p1' } } },
            // 用平台线路
            {
              ...record('plat', 'claude'),
              record: {
                ...record('plat', 'claude').record,
                platform: { groupId: '34', account: 'me@x.com' },
                model: 'gpt-6',
              },
            },
            // 平台线路上用的是 Claude 自己的型号
            {
              ...record('platc', 'claude'),
              record: {
                ...record('platc', 'claude').record,
                platform: { groupId: '34', account: 'me@x.com' },
                model: 'claude-opus-4-7',
              },
            },
          ]
        }
        if (channel === 'engine:catalog')
          return { models: [{ id: 'opus' }, { id: 'sonnet' }], outputStyles: [], currentOutputStyle: null }
        return { ok: channel }
      },
      local: {
        defaultEngine: () => 'codex',
        search: async () => ({}) as never,
        ...(sessionChoice ? { sessionChoice: () => sessionChoice } : {}),
        ...(sources ? { sources: async () => sources } : {}),
      },
    })
    gateways.push(t.gateway)
    return { t, calls, mutations: () => calls.filter(c => !['engine:sessions', 'engine:catalog'].includes(c[0])) }
  }

  it('passes only the permission mode, model, effort, thinking summaries and fast mode of an update, and marks it as from the phone', async () => {
    const { t, calls, mutations } = settingsSetup()
    const p = await paired(t)
    await p.call('engine:updateSession', 'cc', {
      permissionMode: 'edits',
      model: 'opus',
      effort: 'high',
      thinkingSummaries: true,
      engine: 'codex',
      platform: { groupId: 'g', account: 'a' },
      provider: { id: 'x' },
      fast: true,
      ultracode: true,
      title: '改名',
    })
    expect(mutations()).toEqual([
      [
        'engine:updateSession',
        [
          'cc',
          { permissionMode: 'edits', model: 'opus', effort: 'high', thinkingSummaries: true, fast: true },
          'mobile',
        ],
      ],
    ])
    // 模型对着这个会话的引擎查目录
    expect(calls.filter(c => c[0] === 'engine:catalog')).toEqual([['engine:catalog', ['claude']]])
    // null 是「用引擎默认的」，不用查目录
    await p.call('engine:updateSession', 'cc', { model: null, effort: null })
    expect(mutations().at(-1)).toEqual(['engine:updateSession', ['cc', { model: null, effort: null }, 'mobile']])
  })

  it('rejects full, unknown modes, bad values, unsupported options, models outside the catalog and empty updates', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    const bad = (id: string, patch: unknown) =>
      expect(p.call('engine:updateSession', id, patch)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await bad('cc', { permissionMode: 'full' })
    await bad('cc', { permissionMode: 'full', model: 'opus' })
    await bad('cc', { permissionMode: 'bypass' })
    await bad('cc', { permissionMode: null })
    await bad('cc', { effort: 'ultra' }) // Claude 没有 ultra
    await bad('cc', { effort: 'turbo' })
    await bad('cc', { thinkingSummaries: 'yes' })
    await bad('cc', { model: 'gpt-x' })
    await bad('cc', { model: '' })
    await bad('cc', { model: 5 })
    await bad('cc', { fast: 'yes' })
    await bad('cc', { engine: 'codex', platform: null, ultracode: true })
    await bad('cc', undefined)
    await bad('', { model: 'opus' })
    await expect(p.call('engine:updateSession', 'nope', { model: 'opus' })).rejects.toThrow('MOBILE_NOT_FOUND')
    expect(mutations()).toEqual([])
    // Codex 能选 ultra
    await p.call('engine:updateSession', 'cx', { effort: 'ultra', permissionMode: 'plan' })
    expect(mutations()).toHaveLength(1)
    // 选了下一个引擎还没生效：按下一个引擎的能力核对（像素星空没有思考摘要）
    await bad('next', { thinkingSummaries: true })
    // 自定义接口的会话：模型只能换成那个接口列着的（引擎目录对不上，docs/mobile-app.md §14.4），别的照常
    await bad('api', { model: 'opus' })
    await bad('api', { model: null })
    expect(mutations()).toHaveLength(1)
    await p.call('engine:updateSession', 'api', { permissionMode: 'plan' })
    expect(mutations()).toHaveLength(2)
    // Pixel 支持速度设置，具体模型 / 通道由适配器核对。
    await p.call('engine:updateSession', 'next', { fast: true })
    expect(mutations().at(-1)).toEqual(['engine:updateSession', ['next', { fast: true }, 'mobile']])
  })

  it('sources 只为新会话和输入框返回当前 Codex 线路与接口的 Astra 档位，不带账号和其它模型', async () => {
    const sources = desktopSources()
    const astra = 'gpt-6.3-astra'
    const prefixed = `openai/${astra}`
    sources.platform![0].models.push(astra, `${astra}-mini`)
    sources.providers[0].models.push(prefixed, astra, `/${astra}`)
    sources.modelEfforts = { hidden: ['persistent'] }
    const phone = await paired(settingsSetup(sources).t)
    const efforts = [...ENGINES.codex.caps.efforts, 'persistent']
    for (const mode of ['composer', 'newSession']) {
      const response = (await phone.call('sources', 'codex', mode)) as Record<string, unknown>
      expect(response.modelEfforts).toEqual({ [astra]: efforts, [prefixed]: efforts })
      expect(response).not.toHaveProperty('account')
      expect(response).toMatchObject({ platform: sources.platform, providers: sources.providers })
    }
    expect(await phone.call('sources', 'codex')).not.toHaveProperty('modelEfforts')
    expect(await phone.call('sources', 'pixel', 'composer')).not.toHaveProperty('modelEfforts')
    const withoutAstra = await paired(settingsSetup().t)
    expect(await withoutAstra.call('sources', 'codex', 'newSession')).not.toHaveProperty('modelEfforts')
  })

  it('已有 Astra 只改强度即可；换来源按新模型和下一轮引擎核对 persistent', async () => {
    const sources = desktopSources()
    const model = 'openai/gpt-6.3-astra'
    sources.providers[0].models.unshift(model)
    const { t: gateway, mutations } = settingsSetup(sources)
    const phone = await paired(gateway)
    const effort = 'persistent'
    await phone.call('engine:updateSession', 'astra', { effort })
    expect(mutations().at(-1)).toEqual(['engine:updateSession', ['astra', { effort }, 'mobile']])
    const source = { kind: 'provider', id: 'p1' }
    await phone.call('engine:updateSession', 'cx', { source, effort })
    expect(mutations().at(-1)?.[1][1]).toMatchObject({ provider: { id: 'p1' }, model, effort })
    await phone.call('engine:updateSession', 'cc', { source, model, effort, engine: 'codex' }, 'modelChoice')
    expect(mutations().at(-1)?.[1][1]).toMatchObject({ engine: 'codex', model, effort })
    const reject = (session: string, patch: Record<string, unknown>) =>
      expect(phone.call('engine:updateSession', session, { ...patch, effort })).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await reject('away', {})
    await reject('astra', { model: 'opus' })
    await reject('astra', { model: null })
    await reject('astra', { source: { kind: 'platform', groupId: '34' } })
    await reject('cc', { source, model })
    expect(mutations()).toHaveLength(3)
  })

  it('自有 Astra 按最终型号核对目录：只改强度和显式传模型一致，每次请求只读一次', async () => {
    const model = 'gpt-6.3-astra'
    const efforts = ['ultra']
    const catalog = vi.fn(() => ({
      authType: 'chatgpt',
      currentModel: 'gpt-5.5',
      models: [{ id: model, efforts, ultrafast: true }],
    }))
    const writes: unknown[] = []
    const gateway = setup({
      call: async (channel, args) => {
        if (channel === 'engine:catalog') return catalog()
        if (channel === 'engine:sessions')
          return [
            { record: { id: 'own', engine: 'codex', model } },
            { record: { id: 'proxy', engine: 'codex', model, provider: { id: 'p1' } } },
          ]
        writes.push(args)
        return {}
      },
      local: {
        defaultEngine: () => 'codex',
        search: async () => ({}) as never,
        sessionChoice: () => ({ kind: 'self', model }),
        sources: async () => desktopSources(),
      },
    })
    gateways.push(gateway.gateway)
    const phone = await paired(gateway)
    const effort = 'persistent'
    const update = (id: string, patch: Record<string, unknown>) => phone.call('engine:updateSession', id, patch)
    for (const request of [
      () => update('own', { effort }),
      () => update('own', { model, effort }),
      () => update('proxy', { source: { kind: 'self' }, effort }),
      () => phone.call('engine:createSession', { projectId: 'proj', effort }),
    ]) {
      catalog.mockClear()
      await expect(request()).rejects.toThrow('MOBILE_BAD_ARGUMENT')
      expect(catalog).toHaveBeenCalledTimes(1)
    }
    expect(writes).toHaveLength(0)
    catalog.mockClear()
    await update('own', { effort: 'ultra' })
    await update('proxy', { effort })
    expect(catalog).not.toHaveBeenCalled()
    efforts.push(effort)
    await update('own', { effort })
    expect(catalog).toHaveBeenCalledTimes(1)
    catalog.mockClear()
    await update('own', { model, effort, fast: true, ultrafast: true })
    expect(catalog).toHaveBeenCalledTimes(1)
    expect(writes).toHaveLength(4)
  })

  it('新会话的合成目录和最终选定的来源都按模型提供 persistent', async () => {
    const sources = desktopSources()
    const model = 'proxy/openai/gpt-6.3-astra'
    sources.providers[0].models = [model, 'gpt-6']
    sources.platform![0].models = [model, 'gpt-6']
    const { t: gateway, calls, mutations } = settingsSetup(sources, { kind: 'provider', id: 'p1', model })
    const phone = await paired(gateway)
    expect(await phone.call('engine:catalog', 'codex', 'newSession')).toMatchObject({
      models: [
        { id: model, efforts: [...ENGINES.codex.caps.efforts, 'persistent'] },
        { id: 'gpt-6', efforts: ENGINES.codex.caps.efforts },
      ],
    })
    const create = (patch: Record<string, unknown>) =>
      phone.call('engine:createSession', { projectId: 'proj', effort: 'persistent', ...patch })
    await create({})
    expect(mutations().at(-1)?.[1][0]).toMatchObject({ model, effort: 'persistent', provider: { id: 'p1' } })
    const source = { kind: 'platform', groupId: '34' }
    await create({ source })
    expect(mutations().at(-1)?.[1][0]).toMatchObject({ model, effort: 'persistent', platform: { groupId: '34' } })
    await expect(create({ model: 'gpt-6' })).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(create({ source, model: 'gpt-6' })).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(create({ source, model, engine: 'claude' })).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(mutations()).toHaveLength(2)
    expect(calls.some(([channel]) => channel === 'engine:catalog')).toBe(false)
    expect(ENGINES.codex.caps.efforts).not.toContain('persistent')
  })

  it('用电脑的实际默认型号核对 persistent，不能在 effortDefaults 伪造型号', async () => {
    const model = 'gpt-6.3-astra'
    const defaults = { model: null as string | null, effort: 'high' }
    const reported = ['persistent']
    const writes: unknown[] = []
    const gateway = setup({
      call: async (channel, args) => {
        if (channel === 'engine:config') return { codex: { defaults } }
        if (channel === 'engine:catalog') return { currentModel: model, models: [{ id: model, efforts: reported }] }
        writes.push([channel, args])
        if (channel === 'engine:setConfig') Object.assign(defaults, (args[1] as { defaults: object }).defaults)
        return {}
      },
    })
    gateways.push(gateway.gateway)
    const phone = await paired(gateway)
    const effort = 'persistent'
    const create = () => phone.call('engine:createSession', { projectId: 'proj', engine: 'codex', effort })
    const explicit = () => phone.call('engine:createSession', { projectId: 'proj', engine: 'codex', model, effort })
    await create()
    await explicit()
    expect(await phone.call('effortDefaults', 'codex', { effort })).toMatchObject({ effort })
    reported.length = 0
    await expect(create()).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(explicit()).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    defaults.model = 'gpt-6'
    await expect(phone.call('effortDefaults', 'codex', { model, effort })).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(writes).toHaveLength(3)
  })

  it('给手机电脑上配好的来源，不带平台账号；旧电脑没有这个方法', async () => {
    const p = await paired(settingsSetup().t)
    const list = (await p.call('sources', 'claude')) as Record<string, unknown>
    expect(list).not.toHaveProperty('account')
    expect(list.platform).toEqual(desktopSources().platform)
    expect(list.providers).toEqual(desktopSources().providers)
    await expect(p.call('sources', 'nope')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    const old = await paired(settingsSetup(null).t)
    await expect(old.call('sources', 'claude')).rejects.toThrow('MOBILE_UNSUPPORTED')
    await expect(old.call('engine:updateSession', 'cc', { source: { kind: 'self' } })).rejects.toThrow(
      'MOBILE_UNSUPPORTED',
    )
  })

  it('换来源：核对后换成记录里的平台 / 接口和模型，带上给电脑记录的说法', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    // 自己的账号 → 平台：会话没有模型，用那条线路的第一个；平台账号是电脑上登录的
    await p.call('engine:updateSession', 'cc', { source: { kind: 'platform', groupId: '35' } })
    expect(mutations().at(-1)).toEqual([
      'engine:updateSession',
      [
        'cc',
        { platform: { groupId: '35', account: 'me@x.com' }, provider: null, model: 'opus' },
        'mobile',
        '平台 · 贵线路',
      ],
    ])
    // 平台 → 自定义接口：原来的模型接口里没有，用接口的第一个
    await p.call('engine:updateSession', 'plat', { source: { kind: 'provider', id: 'p1' } })
    expect(mutations().at(-1)).toEqual([
      'engine:updateSession',
      ['plat', { platform: null, provider: { id: 'p1' }, model: 'm1' }, 'mobile', '自定义接口 · 中转'],
    ])
    // 换来源同时指定模型
    await p.call('engine:updateSession', 'api', { source: { kind: 'platform', groupId: '34' }, model: 'gpt-6' })
    expect(mutations().at(-1)?.[1]).toEqual([
      'api',
      { platform: { groupId: '34', account: 'me@x.com' }, provider: null, model: 'gpt-6' },
      'mobile',
      '平台 · 便宜线路',
    ])
    // 平台 → 自己的账号：原来的模型引擎目录里没有，用引擎默认
    await p.call('engine:updateSession', 'plat', { source: { kind: 'self' } })
    expect(mutations().at(-1)?.[1]).toEqual([
      'plat',
      { platform: null, provider: null, model: null },
      'mobile',
      '自己的账号',
    ])
    // 原来的是引擎自己的型号（claude-…）：和电脑上一样留着
    await p.call('engine:updateSession', 'platc', { source: { kind: 'self' } })
    expect(mutations().at(-1)?.[1]).toEqual([
      'platc',
      { platform: null, provider: null, model: 'claude-opus-4-7' },
      'mobile',
      '自己的账号',
    ])
    // 接口没列模型：原来的模型照用
    await p.call('engine:updateSession', 'plat', { source: { kind: 'provider', id: 'p2' } })
    expect(mutations().at(-1)?.[1]).toEqual([
      'plat',
      { platform: null, provider: { id: 'p2' }, model: 'gpt-6' },
      'mobile',
      '自定义接口 · 没列模型',
    ])
  })

  it('平台 / 接口的会话换模型：对着那条线路 / 接口的模型核对，不是引擎目录', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    await p.call('engine:updateSession', 'plat', { model: 'opus', effort: 'high' })
    expect(mutations().at(-1)).toEqual(['engine:updateSession', ['plat', { model: 'opus', effort: 'high' }, 'mobile']])
    await p.call('engine:updateSession', 'api', { model: 'm2' })
    expect(mutations().at(-1)).toEqual(['engine:updateSession', ['api', { model: 'm2' }, 'mobile']])
    const before = mutations().length
    const bad = (id: string, patch: unknown) =>
      expect(p.call('engine:updateSession', id, patch)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await bad('plat', { model: 'sonnet' }) // 引擎目录里有，线路上没有
    await bad('plat', { model: null })
    await bad('api', { model: null })
    expect(mutations()).toHaveLength(before)
  })

  it('拒绝不在列表里的来源、线路、接口和模型，电脑没登录平台时不能换到平台', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    const bad = (id: string, patch: unknown) =>
      expect(p.call('engine:updateSession', id, patch)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await bad('cc', { source: { kind: 'platform', groupId: '99' } })
    await bad('cc', { source: { kind: 'provider', id: 'gone' } })
    await bad('cc', { source: { kind: 'provider', id: 'p1', baseUrl: 'https://evil' }, model: 'opus' })
    await bad('cc', { source: { kind: 'platform', groupId: '34' }, model: 'm1' })
    await bad('cc', { source: { kind: 'mine' } })
    await bad('cc', { source: 'self' })
    await expect(
      p.call('engine:createSession', { projectId: 'proj', source: { kind: 'provider', id: 'gone' } }),
    ).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(mutations()).toEqual([])
    const signedOut = await paired(settingsSetup(desktopSources(null)).t)
    await expect(
      signedOut.call('engine:updateSession', 'cc', { source: { kind: 'platform', groupId: '34' } }),
    ).rejects.toThrow('MOBILE_BAD_ARGUMENT')
  })

  it('新会话可单独选来源和模型，不修改桌面默认，并拒绝跨来源的模型', async () => {
    const { t, mutations } = settingsSetup(desktopSources(), { kind: 'self', model: 'opus' })
    const phone = await paired(t)
    expect(await phone.call('sources', 'codex', 'newSession')).toMatchObject({ canPickSource: true })
    const create = (settings: Record<string, unknown>) =>
      phone.call('engine:createSession', { projectId: 'proj', ...settings })
    await create({ source: { kind: 'provider', id: 'p1' }, model: 'm2', thinkingSummaries: true })
    expect(mutations().at(-1)?.[1]).toEqual([
      {
        projectId: 'proj',
        engine: 'codex',
        provider: { id: 'p1' },
        platform: null,
        model: 'm2',
        thinkingSummaries: true,
      },
    ])
    await create({ source: { kind: 'provider', id: 'p2' } })
    expect(mutations().at(-1)?.[1][0]).toMatchObject({ provider: { id: 'p2' }, model: null })
    await create({ source: { kind: 'platform', groupId: '34' }, model: 'gpt-6' })
    expect(mutations().at(-1)?.[1][0]).toMatchObject({ platform: { groupId: '34' }, model: 'gpt-6' })
    await expect(create({ source: { kind: 'platform', groupId: '34' }, model: 'm2' })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    await create({})
    expect(mutations().at(-1)?.[1][0]).toMatchObject({ provider: null, platform: null, model: 'opus' })
  })

  it('lets a session that is full on the desktop only come down, never go back up', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    await expect(p.call('engine:updateSession', 'open', { permissionMode: 'full' })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    await p.call('engine:updateSession', 'open', { permissionMode: 'edits' })
    // 只改模型不动权限：照常
    await p.call('engine:updateSession', 'open', { model: 'sonnet' })
    expect(mutations().map(c => (c[1][1] as { permissionMode?: string }).permissionMode)).toEqual(['edits', undefined])
  })

  it('advertises delegation follow separately from the device permission grant', async () => {
    const { t } = settingsSetup()
    const phone = await paired(t)
    const device = t.devices.find(d => d.id === 'p1')!
    expect(await phone.call('sources', 'codex', 'composer')).toMatchObject({
      supportsDelegationFollow: true,
      desktopPermissions: false,
    })
    device.desktopPermissions = true
    expect(await phone.call('sources', 'codex', 'composer')).toMatchObject({
      supportsDelegationFollow: true,
      desktopPermissions: true,
    })
    device.access = 'view'
    expect(await phone.call('sources', 'codex', 'composer')).toMatchObject({
      supportsDelegationFollow: true,
      desktopPermissions: false,
    })
  })

  it('restores delegation follow only for an authorized acting device and forwards a single setting', async () => {
    const { t, mutations } = settingsSetup()
    const phone = await paired(t)
    const device = t.devices.find(d => d.id === 'p1')!
    const follow = { delegationPermission: 'inherit' }
    await expect(phone.call('engine:updateSession', 'child', follow)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(mutations()).toEqual([])

    device.desktopPermissions = true
    await phone.call('engine:updateSession', 'child', follow)
    expect(mutations()).toEqual([['engine:updateSession', ['child', { delegationPermission: 'inherit' }, 'mobile']]])

    device.desktopPermissions = false
    await expect(phone.call('engine:updateSession', 'child', follow)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    device.desktopPermissions = true
    device.access = 'view'
    await expect(phone.call('engine:updateSession', 'child', follow)).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(mutations()).toHaveLength(1)
  })

  it('rejects delegation follow on creation, ordinary sessions and mixed or forged updates', async () => {
    const { t, mutations } = settingsSetup()
    const phone = await paired(t)
    const device = t.devices.find(d => d.id === 'p1')!
    device.desktopPermissions = true
    const follow = { delegationPermission: 'inherit' }
    await expect(phone.call('engine:createSession', { projectId: 'proj', ...follow })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    await expect(phone.call('engine:updateSession', 'cx', follow)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(phone.call('engine:updateSession', 'child', follow, 'modelChoice')).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    for (const patch of [
      { delegationPermission: 'custom' },
      { delegationPermission: null },
      { ...follow, permissionMode: 'ask' },
      { ...follow, permissionMode: 'full' },
      { ...follow, planReturn: 'edits' },
      { ...follow, model: 'opus' },
      { ...follow, source: { kind: 'self' } },
      { ...follow, delegationParentId: 'cc' },
      { ...follow, unknownSetting: true },
    ])
      await expect(phone.call('engine:updateSession', 'child', patch)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(mutations()).toEqual([])
  })

  it('rechecks the desktop grant and act access after looking up the child session', async () => {
    let revoke: (() => void) | undefined
    const { t, mutations } = settingsSetup(undefined, undefined, () => revoke?.())
    const phone = await paired(t)
    const device = t.devices.find(d => d.id === 'p1')!
    const follow = { delegationPermission: 'inherit' }
    device.desktopPermissions = true
    revoke = () => {
      device.desktopPermissions = false
    }
    await expect(phone.call('engine:updateSession', 'child', follow)).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(device.desktopPermissions).toBe(false)
    expect(mutations()).toEqual([])

    device.desktopPermissions = true
    revoke = () => {
      device.access = 'view'
    }
    await expect(phone.call('engine:updateSession', 'child', follow)).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(device.access).toBe('view')
    expect(mutations()).toEqual([])
  })

  it('only accepts desktop-granted permissions for the paired device and honors revocation', async () => {
    const { t, mutations } = settingsSetup()
    const phone = await paired(t)
    const device = t.devices.find(d => d.id === 'p1')!
    const settings = { permissionMode: 'plan', planReturn: 'full' }
    await expect(phone.call('engine:updateSession', 'cx', settings, 'modelChoice')).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    device.desktopPermissions = true
    await phone.call('engine:updateSession', 'cx', settings)
    await phone.call('engine:createSession', { projectId: 'proj', engine: 'codex', permissionMode: 'auto' })
    expect(mutations().at(-1)?.[1][0]).toMatchObject({ permissionMode: 'auto' })
    expect(await phone.call('sources', 'codex', 'composer')).toMatchObject({ desktopPermissions: true })
    device.desktopPermissions = false
    await expect(phone.call('engine:updateSession', 'cx', settings)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    device.access = 'view'
    await expect(phone.call('projectTools:setSessionChecks', 'cx', true)).rejects.toThrow('MOBILE_FORBIDDEN')
  })

  it('checks the model against the selected destination engine and route, and sends session check settings to the host', async () => {
    const { t, mutations } = settingsSetup()
    const phone = await paired(t)
    expect(await phone.call('modelChoices', 'codex', 'platform')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'codex', model: 'gpt-6', source: { kind: 'platform', groupId: '34' } }),
      ]),
    )
    await phone.call(
      'engine:updateSession',
      'cc',
      { engine: 'codex', model: 'gpt-6', source: { kind: 'platform', groupId: '34' } },
      'modelChoice',
    )
    expect(mutations().at(-1)?.[1][1]).toMatchObject({
      engine: 'codex',
      model: 'gpt-6',
      platform: { groupId: '34', account: 'me@x.com' },
    })
    expect(
      await phone.call('speedOption', 'codex', { kind: 'platform', groupId: '34' }, 'gpt-6.2-astra'),
    ).toMatchObject({ allowed: true })
    expect(await phone.call('speedOption', 'codex', { kind: 'provider', id: 'p1' }, 'gpt-6.2-astra')).toMatchObject({
      allowed: false,
    })
    await phone.call('projectTools:setSessionChecks', 'cc', true)
    expect(mutations().at(-1)).toEqual(['projectTools:setSessionChecks', [{ sessionId: 'cc' }, true]])
  })

  it('refuses setting changes from a view-only phone', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    t.devices[0].access = 'view'
    await expect(p.call('engine:updateSession', 'cc', { permissionMode: 'edits' })).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('engine:renameSession', 'cc', 'x')).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('engine:setSessionPinned', 'cc', true)).rejects.toThrow('MOBILE_FORBIDDEN')
    await expect(p.call('engine:archiveSession', 'cc', true)).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(mutations()).toEqual([])
    // 看得到模型目录
    expect(await p.call('engine:catalog', 'claude')).toMatchObject({ models: [{ id: 'opus' }, { id: 'sonnet' }] })
  })

  it('builds a new session from the same whitelist, pinning the engine it checked against', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    await p.call('engine:createSession', {
      projectId: 'proj',
      engine: 'claude',
      permissionMode: 'plan',
      model: 'opus',
      effort: 'low',
      thinkingSummaries: false,
      platform: {},
      fast: true,
    })
    // 没指定引擎：用电脑上的默认引擎（这里是 codex），写进参数里
    await p.call('engine:createSession', { projectId: 'proj', permissionMode: 'edits', effort: 'ultra' })
    expect(mutations()).toEqual([
      [
        'engine:createSession',
        [
          {
            projectId: 'proj',
            engine: 'claude',
            permissionMode: 'plan',
            model: 'opus',
            effort: 'low',
            thinkingSummaries: false,
            fast: true,
          },
        ],
      ],
      ['engine:createSession', [{ projectId: 'proj', permissionMode: 'edits', effort: 'ultra', engine: 'codex' }]],
    ])
    await expect(p.call('engine:createSession', { projectId: 'proj', permissionMode: 'full' })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    await expect(p.call('engine:createSession', { projectId: 'proj', engine: 'claude', model: 'x' })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    await expect(
      p.call('engine:createSession', { projectId: 'proj', engine: 'claude', effort: 'ultra' }),
    ).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(mutations()).toHaveLength(2)
  })

  it('uses the desktop Codex provider for both model choices and creation without requesting a signed-in engine catalog', async () => {
    const { t, calls, mutations } = settingsSetup(desktopSources(), { kind: 'provider', id: 'p1', model: 'm2' })
    const phone = await paired(t)
    expect(await phone.call('engine:catalog', 'codex', 'newSession')).toMatchObject({
      currentModel: 'm2',
      models: [
        { id: 'm1', isDefault: false },
        { id: 'm2', isDefault: true },
      ],
    })
    await phone.call('engine:createSession', { projectId: 'proj', provider: { id: 'injected' } })
    expect(mutations().at(-1)?.[1]).toEqual([
      { projectId: 'proj', engine: 'codex', model: 'm2', provider: { id: 'p1' }, platform: null },
    ])
    await phone.call('engine:createSession', { projectId: 'proj', model: 'm1', effort: 'high' })
    expect(mutations().at(-1)?.[1][0]).toMatchObject({ model: 'm1', provider: { id: 'p1' }, effort: 'high' })
    await expect(phone.call('engine:createSession', { projectId: 'proj', model: 'opus' })).rejects.toThrow(
      'MOBILE_BAD_ARGUMENT',
    )
    expect(calls.some(([channel]) => channel === 'engine:catalog')).toBe(false)
  })

  it('creates on the desktop platform line using its current account and never falls back to self on a route error', async () => {
    const sources = desktopSources()
    const { t, mutations } = settingsSetup(sources, { kind: 'platform', groupId: '34', model: 'gpt-6' })
    const phone = await paired(t)
    await phone.call('engine:createSession', { projectId: 'proj' })
    expect(mutations().at(-1)?.[1][0]).toMatchObject({
      platform: { groupId: '34', account: sources.account },
      provider: null,
      model: 'gpt-6',
    })
    sources.platform = null
    sources.platformError = '平台线路读取失败'
    await expect(phone.call('engine:createSession', { projectId: 'proj' })).rejects.toThrow(sources.platformError)
    expect(mutations()).toHaveLength(1)
  })

  it('手机能新建 oh-my-pi 的会话、读它的模型目录；权限照手机的规矩，没有完全放行', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    await p.call('engine:createSession', {
      projectId: 'proj',
      engine: 'omp',
      permissionMode: 'plan',
      planReturn: 'edits',
      effort: 'max',
      thinkingSummaries: false,
      fast: true,
    })
    expect(mutations()).toEqual([
      [
        'engine:createSession',
        [
          {
            projectId: 'proj',
            engine: 'omp',
            permissionMode: 'plan',
            planReturn: 'edits',
            effort: 'max',
            thinkingSummaries: false,
            fast: true,
          },
        ],
      ],
    ])
    expect(sanitize('engine:catalog', ['omp'])).toEqual(['omp'])
    for (const bad of [{ permissionMode: 'full' }, { effort: 'ultra' }, { model: 'x' }])
      await expect(p.call('engine:createSession', { projectId: 'proj', engine: 'omp', ...bad })).rejects.toThrow(
        'MOBILE_BAD_ARGUMENT',
      )
    expect(mutations()).toHaveLength(1)
  })

  it('checks rename, pin and archive arguments', async () => {
    const { t, mutations } = settingsSetup()
    const p = await paired(t)
    await p.call('engine:renameSession', 'cc', '  新名字  ')
    await p.call('engine:setSessionPinned', 'cc', true)
    await p.call('engine:archiveSession', 'cc', true)
    await p.call('engine:archiveSession', 'cc', true, true)
    expect(mutations()).toEqual([
      ['engine:renameSession', ['cc', '新名字']],
      ['engine:setSessionPinned', ['cc', true]],
      ['engine:archiveSession', ['cc', true, false]],
      ['engine:archiveSession', ['cc', true, true]],
    ])
    const bad = (method: string, ...args: unknown[]) =>
      expect(p.call(method, ...args)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await bad('engine:renameSession', 'cc', '   ')
    await bad('engine:renameSession', 'cc', 'a\nb')
    await bad('engine:renameSession', 'cc', 'x'.repeat(201))
    await bad('engine:renameSession', 'cc', 5)
    await bad('engine:renameSession', '', 'x')
    await bad('engine:setSessionPinned', 'cc', 'true')
    await bad('engine:setSessionPinned', 'cc')
    await bad('engine:archiveSession', 'cc', 1)
    await bad('engine:archiveSession', 'cc', true, 'yes')
    await bad('engine:archiveSession', 'cc', true, null)
    await p.call('engine:renameSession', 'cc', 'x'.repeat(200))
    expect(mutations()).toHaveLength(5)
  })

  it('only serves the model catalog of a real engine, without a refresh flag', async () => {
    const { t, calls } = settingsSetup()
    const p = await paired(t)
    await p.call('engine:catalog', 'codex', true)
    await expect(p.call('engine:catalog', 'nope')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(p.call('engine:catalog')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(calls.filter(c => c[0] === 'engine:catalog')).toEqual([['engine:catalog', ['codex']]])
  })

  it('checks the engine capability table: permission modes, efforts, thinking summaries, fast mode', () => {
    const codex = ENGINES.codex.caps
    expect(() => checkSettings(codex, { permissionMode: 'plan', effort: 'ultra' })).not.toThrow()
    // 引擎没有计划模式（旧版 Codex 的情形）：不让选
    const noPlan = { ...codex, permissionModes: codex.permissionModes.filter(m => m !== 'plan') }
    expect(() => checkSettings(noPlan, { permissionMode: 'plan' })).toThrow('MOBILE_BAD_ARGUMENT')
    expect(() => checkSettings(noPlan, { permissionMode: 'edits' })).not.toThrow()
    expect(() => checkSettings(ENGINES.pixel.caps, { thinkingSummaries: true })).toThrow('MOBILE_BAD_ARGUMENT')
    expect(() => checkSettings(ENGINES.claude.caps, { effort: 'ultra' })).toThrow('MOBILE_BAD_ARGUMENT')
    expect(() => checkSettings(ENGINES.pixel.caps, { fast: true })).not.toThrow()
    expect(() => checkSettings({ ...ENGINES.pixel.caps, fast: false }, { fast: true })).toThrow('MOBILE_BAD_ARGUMENT')
    expect(() => checkSettings(codex, { fast: true })).not.toThrow()
    expect(phoneSettings({ permissionMode: 'ask', fast: true, ultracode: true, engine: 'codex' })).toEqual({
      permissionMode: 'ask',
      fast: true,
    })
  })

  it('「先出计划」开关：批准后回到的档只能是手机能开的，引擎要认这一档', () => {
    expect(phoneSettings({ permissionMode: 'plan', planReturn: 'edits' })).toEqual({
      permissionMode: 'plan',
      planReturn: 'edits',
    })
    expect(phoneSettings({ planReturn: 'ask' })).toEqual({ planReturn: 'ask' })
    for (const bad of ['full', 'auto', 'plan', 1])
      expect(() => phoneSettings({ planReturn: bad })).toThrow('MOBILE_BAD_ARGUMENT')
    expect(sanitize('engine:updateSession', ['s', { planReturn: 'edits' }])[1]).toEqual({ planReturn: 'edits' })
    expect(() => checkSettings(ENGINES.claude.caps, { planReturn: 'edits' })).not.toThrow()
    const noEdits = {
      ...ENGINES.claude.caps,
      permissionModes: ['ask', 'plan'] as typeof ENGINES.claude.caps.permissionModes,
    }
    expect(() => checkSettings(noEdits, { planReturn: 'edits' })).toThrow('MOBILE_BAD_ARGUMENT')
  })
})

describe('helpers', () => {
  it('keeps only recent, unarchived sessions for the phone', () => {
    const list = Array.from({ length: 250 }, (_, i) => summary(String(i), i, i % 2 ? 1 : null))
    list[248] = { ...list[248], pending: { requestId: 'r1' } as never, pendingIds: ['r1'] }
    const out = phoneSessions(list)
    expect(out).toHaveLength(125)
    expect(out[0].record.id).toBe('248')
    expect(out[0]).not.toHaveProperty('pending')
    expect(out[0].pendingIds).toEqual(['r1'])
  })
  it('rejects bad arguments before they reach the engine', () => {
    expect(() => sanitize('engine:createSession', [{}])).toThrow('MOBILE_BAD_ARGUMENT')
    expect(() => sanitize('engine:send', ['s', { text: 'x' }])).toThrow('MOBILE_BAD_ARGUMENT')
    expect(sanitize('engine:interrupt', ['s'])).toEqual(['s'])
    expect(sanitize('engine:compact', ['s', 'extra'])).toEqual(['s'])
    // 调序：新形态 { before } 和旧手机的数字下标都原样放行（校验在电脑上的 engine:moveQueued）
    expect(sanitize('engine:moveQueued', ['s', 'q1', { before: 'q2' }])).toEqual(['s', 'q1', { before: 'q2' }])
    expect(sanitize('engine:moveQueued', ['s', 'q1', { before: null }])).toEqual(['s', 'q1', { before: null }])
    expect(sanitize('engine:moveQueued', ['s', 'q1', 2])).toEqual(['s', 'q1', 2])
    // 审批：手机不能借「允许并完全放行」把会话切成 full，别的答复原样放行
    expect(() => sanitize('engine:answer', ['s', 'r1', { type: 'allow_all' }])).toThrow('MOBILE_FORBIDDEN')
    expect(sanitize('engine:answer', ['s', 'r1', { type: 'allow' }])).toEqual(['s', 'r1', { type: 'allow' }, 'mobile'])
  })
  it('回退：手机只能回退对话，传了还原文件、指定文件也一律去掉（docs/mobile-app.md §14.3）', () => {
    expect(sanitize('engine:rewind', ['s', 'u1', { conversation: true, code: true, paths: ['a.txt'] }])).toEqual([
      's',
      'u1',
      { conversation: true, code: false },
    ])
    expect(sanitize('engine:rewind', ['s', 'u1'])).toEqual(['s', 'u1', { conversation: true, code: false }])
    expect(() => sanitize('engine:rewind', ['s', 7])).toThrow()
    // 旁聊：问题和历史只留文字，历史最多 20 轮
    const history = Array.from({ length: 25 }, (_, i) => ({ question: 'q' + i, answer: 'a' + i, extra: 1 }))
    const side = sanitize('engine:sideQuestion', ['s', '懒加载怎么写', history])
    expect(side[1]).toBe('懒加载怎么写')
    expect(side[2]).toHaveLength(20)
    expect((side[2] as unknown[])[0]).toEqual({ question: 'q5', answer: 'a5' })
    expect(sanitize('engine:sideQuestion', ['s', 'q'])[2]).toEqual([])
    expect(() => sanitize('engine:sideQuestion', ['s', ''])).toThrow('MOBILE_BAD_ARGUMENT')
    expect(() => sanitize('engine:sideQuestion', ['s', 'q', [{ question: 1 }]])).toThrow('MOBILE_BAD_ARGUMENT')
    expect(sanitize('engine:cancelSideQuestion', ['s', 'x'])).toEqual(['s'])
    expect(sanitize('engine:undoRewind', ['s', 'extra'])).toEqual(['s'])
  })
  it('回退的结果：手机发图上限内的图片带回，超了整组不带，文件附件不带，都算进 dropped', () => {
    const image = (bytes: number): ImageAttachment => ({
      id: String(bytes),
      name: 'a.png',
      mediaType: 'image/png',
      bytes,
      width: 1,
      height: 1,
      dataBase64: 'x',
    })
    expect(phoneRewind({ text: 'hi', undoable: true, attachments: [image(1000)] })).toEqual({
      text: 'hi',
      attachments: [image(1000)],
      dropped: 0,
      undoable: true,
    })
    expect(phoneRewind({ text: 'hi', attachments: [image(400_000), image(400_000)] })).toEqual({
      text: 'hi',
      dropped: 2,
      undoable: false,
    })
    const file = { id: 'f', name: 'a.pdf' } as never
    expect(phoneRewind({ text: '', files: [file], undoable: true }).dropped).toBe(1)
  })
})

// 「允许」结果帧只发一次，手机当时不在线就收不到（审查报告 2026-10-14）：手机重连后会重发配对请求，
// 已经记下这部手机（公钥一致）时直接回「已允许」
describe('MobileGateway pairing result after reconnect', () => {
  it('re-sent pair request from an accepted phone gets accepted again, even after the pairing is gone', async () => {
    const t = setup()
    const p = t.phone('p1')
    const offer = (await t.gateway.startPairing()).offer
    p.pair(offer)
    await t.gateway.decide(true)
    p.results.length = 0
    // 手机没收到 accepted，重连后重发
    p.pair(offer)
    expect(p.results).toEqual([{ status: 'accepted' }])
    // 电脑重启 / 配对面板关了（没有进行中的配对）也一样
    t.gateway.cancelPairing()
    p.pair(offer)
    expect(p.results).toEqual([{ status: 'accepted' }, { status: 'accepted' }])
  })
  it('a different key under the same phone id is not told anything', async () => {
    const t = setup()
    const p = t.phone('p1')
    const offer = (await t.gateway.startPairing()).offer
    p.pair(offer)
    await t.gateway.decide(true)
    t.gateway.cancelPairing()
    const impostor = t.phone('p1')
    impostor.pair(offer)
    expect(impostor.results).toEqual([])
  })
})
