import { RpcCore, type RpcHandler } from '@pixelsky/link'
import { describe, expect, it, vi } from 'vitest'
import { PeerSessionClient } from './peer-sessions'

const session = { id: 'local', title: '手机', model: 'model', state: 'idle', updatedAt: 100, turnId: null }
const message = { id: 'msg', role: 'assistant', text: '回答', createdAt: 99 }
const page = { session, messages: [message], before: null, seq: 0 }

function setup() {
  const handle = vi.fn<RpcHandler>().mockReturnValue({ access: 'act' })
  const desktop: RpcCore = new RpcCore(output => phone.receive(output))
  const phone: RpcCore = new RpcCore(output => desktop.receive(output), handle)
  const notify = vi.fn()
  const client = new PeerSessionClient('paired', desktop, () => true, notify)
  return { client, handle, notify }
}

describe('PeerSessionClient', () => {
  it('cancels an obsolete tail during access refresh without cancelling another session or history', async () => {
    const { client, handle } = setup()
    await client.info()
    let authorize!: (access: { access: string }) => void
    const delayed = new Promise(resolve => {
      authorize = resolve
    })
    handle.mockClear().mockImplementation((method, args) => {
      if (method === 'peer:info') return delayed
      if (method === 'peer:read') return { ...page, session: { ...session, id: args[0] } }
      return null
    })
    const refresh = client.info()
    const stale = expect(client.read('local')).rejects.toThrow('MOBILE_UNWATCHED')
    const other = client.read('other')
    const history = client.read('local', 'cursor')
    await client.unwatch('local')
    authorize({ access: 'view' })
    await Promise.all([refresh, stale, other, history])
    expect(handle.mock.calls).toEqual([
      ['peer:info', []],
      ['peer:unwatch', ['local']],
      ['peer:read', ['other', null]],
      ['peer:read', ['local', 'cursor']],
    ])
  })

  it('only subscribes the new selection when reselecting during the same delayed permission check', async () => {
    const { client, handle } = setup()
    handle.mockImplementation(method => {
      if (method === 'peer:info') return { access: 'view' }
      return method === 'peer:read' ? page : null
    })
    const stale = expect(client.read('local')).rejects.toThrow('MOBILE_UNWATCHED')
    const cleanup = client.unwatch('local')
    const current = client.read('local')
    await Promise.all([stale, cleanup])
    expect(await current).toEqual(page)
    expect(handle.mock.calls).toEqual([
      ['peer:info', []],
      ['peer:unwatch', ['local']],
      ['peer:read', ['local', null]],
    ])
  })

  it('orders cleanup after a dispatched tail without stalling other sessions', async () => {
    const { client, handle } = setup()
    await client.info()
    let finish!: (value: unknown) => void
    const delayed = new Promise(resolve => {
      finish = resolve
    })
    handle.mockClear().mockImplementation((method, args) => {
      if (method === 'peer:unwatch') return null
      if (args[0] === 'local') return delayed
      return { ...page, session: { ...session, id: args[0] } }
    })
    const reading = client.read('local')
    const cleanup = client.unwatch('local')
    expect((await client.read('other')).session.id).toBe('other')
    expect(handle).not.toHaveBeenCalledWith('peer:unwatch', ['local'])
    finish(page)
    await Promise.all([reading, cleanup])
    expect(handle.mock.calls.at(-1)).toEqual(['peer:unwatch', ['local']])
  })

  it('discards queued cleanup on revocation without delaying or unsubscribing a newly authorized read', async () => {
    const { client, handle } = setup()
    await client.info()
    let finish!: (value: unknown) => void
    const delayed = new Promise(resolve => {
      finish = resolve
    })
    handle.mockClear().mockReturnValueOnce(delayed).mockReturnValueOnce({ access: 'view' }).mockReturnValueOnce(page)
    const oldRead = expect(client.read('local')).rejects.toThrow('MOBILE_REVOKED')
    const oldCleanup = expect(client.unwatch('local')).rejects.toThrow('MOBILE_REVOKED')
    client.changed({ revoked: true })
    expect(await client.read('local')).toEqual(page)
    finish(page)
    await Promise.all([oldRead, oldCleanup])
    expect(handle.mock.calls).toEqual([
      ['peer:read', ['local', null]],
      ['peer:info', []],
      ['peer:read', ['local', null]],
    ])
  })

  it('continues with cleanup and re-selection after a failed subscription', async () => {
    const { client, handle } = setup()
    await client.info()
    handle
      .mockClear()
      .mockRejectedValueOnce(new Error('PEER_FAILED'))
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(page)
    const failed = expect(client.read('local')).rejects.toThrow('PEER_FAILED')
    const cleanup = client.unwatch('local')
    const current = client.read('local')
    await Promise.all([failed, cleanup])
    expect(await current).toEqual(page)
    expect(handle.mock.calls).toEqual([
      ['peer:read', ['local', null]],
      ['peer:unwatch', ['local']],
      ['peer:read', ['local', null]],
    ])
  })

  it('rejects UTF-8 text above 64 KiB before any RPC, including the 21846-character CJK case', async () => {
    const { client, handle } = setup()
    for (const text of ['界'.repeat(21846), 'a'.repeat(65537), '🌠'.repeat(16384) + 'a']) {
      await expect(client.send('local', text, 'id')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    }
    expect(handle).not.toHaveBeenCalled()
  })

  it('preserves exactly 64 KiB of UTF-8 text in both directions and rejects oversize replies', async () => {
    const { client, handle } = setup()
    await client.info()
    for (const text of ['界'.repeat(21845) + 'a', 'a'.repeat(65536), '🌠'.repeat(16384)]) {
      handle.mockReturnValueOnce(null)
      await client.send('local', text, 'id')
      expect(handle).toHaveBeenLastCalledWith('peer:send', ['local', text, 'id'])
      handle.mockReturnValueOnce({ ...page, messages: [{ ...message, text }] })
      expect((await client.read('local')).messages[0].text).toBe(text)
      handle.mockReturnValueOnce({ ...page, messages: [{ ...message, text: text + 'a' }] })
      await expect(client.read('local')).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    }
  })

  it('accepts only bounded nonblank session IDs from create and never sends model configuration', async () => {
    const { client, handle } = setup()
    await client.info()
    for (const invalid of [null, undefined, '', '   ', 'x'.repeat(201), 1, { id: 'local' }, ['local']]) {
      handle.mockReturnValueOnce(invalid)
      await expect(client.create()).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    }
    handle.mockReturnValueOnce('x'.repeat(200))
    expect(await client.create()).toBe('x'.repeat(200))
    for (const call of handle.mock.calls.slice(1)) expect(call).toEqual(['peer:create', []])
  })

  it('blocks creation after an off grant or an in-flight revocation', async () => {
    const { client, handle } = setup()
    handle.mockReturnValueOnce({ access: 'off' })
    await expect(client.create()).rejects.toThrow('MOBILE_FORBIDDEN')
    await client.info()
    handle.mockReturnValueOnce('created')
    const pending = client.create()
    client.changed({ revoked: true })
    await expect(pending).rejects.toThrow('MOBILE_REVOKED')
    expect(handle.mock.calls).toEqual([
      ['peer:info', []],
      ['peer:info', []],
      ['peer:create', []],
    ])
  })

  it('projects only v1 fields and preserves an empty tail and equal timestamps', async () => {
    const { client, handle } = setup()
    await client.info()
    handle.mockReturnValueOnce([{ ...session, hostId: 'spoof', ignored: {} }])
    expect(await client.list()).toEqual([session])
    handle.mockReturnValueOnce({ ...page, messages: [] })
    expect(await client.read('local')).toEqual({ ...page, messages: [] })
    const next = { ...message, id: 'next', text: '' }
    handle.mockReturnValueOnce({ ...page, messages: [{ ...message, ignored: 1 }, next], hostId: 'spoof' })
    expect(await client.read('local')).toEqual({ ...page, messages: [message, next] })
  })

  it('validates every argument before any RPC, including cleanup and action IDs', async () => {
    const { client, handle } = setup()
    await expect(client.read('')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(client.read('local', '  ')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(client.read('local', {} as string)).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(client.send('local', '\n', 'id')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(client.send('local', 'hi', '')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(client.send('local', 'x'.repeat(100_001), 'id')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(client.stop('local', ' ')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    await expect(client.unwatch('')).rejects.toThrow('MOBILE_BAD_ARGUMENT')
    expect(handle).not.toHaveBeenCalled()
  })

  it('rejects malformed permissions, lists and non-null action acknowledgements', async () => {
    const { client, handle } = setup()
    for (const invalid of [null, 'view', {}, { access: 'full' }]) {
      handle.mockReturnValueOnce(invalid)
      await expect(client.info()).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    }
    await client.info()
    for (const invalid of [
      null,
      {},
      [session, session],
      [{ ...session, id: '' }],
      [{ ...session, title: 0 }],
      [{ ...session, model: null }],
      [{ ...session, state: 'done' }],
      [{ ...session, updatedAt: -1 }],
      [{ ...session, turnId: 2 }],
    ]) {
      handle.mockReturnValueOnce(invalid)
      await expect(client.list()).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    }
    handle.mockReturnValue({ ok: true })
    await expect(client.send('local', 'text', 'id')).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    await expect(client.stop('local', 'turn')).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    await expect(client.unwatch('local')).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
  })

  it('rejects foreign sessions, bad cursors, invalid seq, malformed, duplicate and unsorted messages', async () => {
    const { client, handle } = setup()
    await client.info()
    for (const invalid of [
      null,
      { ...page, session: { ...session, id: 'other' } },
      { ...page, before: 5 },
      { ...page, seq: -1 },
      { ...page, seq: 1.5 },
      { ...page, seq: Number.MAX_SAFE_INTEGER + 1 },
      { ...page, messages: {} },
      { ...page, messages: [null] },
      { ...page, messages: [{ ...message, role: 'system' }] },
      { ...page, messages: [{ ...message, text: {} }] },
      { ...page, messages: [{ ...message, createdAt: -10 }] },
      { ...page, messages: [message, message] },
      { ...page, messages: [message, { ...message, id: 'earlier', createdAt: 1 }] },
    ]) {
      handle.mockReturnValueOnce(invalid)
      await expect(client.read('local')).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    }
  })

  it('ignores invalid events, invalidates pending reads on revocation and rechecks grants', async () => {
    const { client, handle, notify } = setup()
    await client.info()
    for (const data of [null, 1, [], { hostId: 'other' }, { sessionId: '' }, { sessionId: 1 }, { revoked: 1 }])
      client.changed(data)
    expect(notify).not.toHaveBeenCalled()
    handle.mockReturnValueOnce(page)
    const pending = client.read('local')
    client.changed({ sessionId: 'local', revoked: true })
    expect(notify).toHaveBeenCalledExactlyOnceWith({ hostId: 'paired', sessionId: 'local', revoked: true })
    await expect(pending).rejects.toThrow('MOBILE_REVOKED')
    handle.mockReturnValueOnce({ access: 'view' })
    await expect(client.stop('local', 'turn')).rejects.toThrow('MOBILE_FORBIDDEN')
    client.changed({})
    handle.mockReturnValueOnce({ access: 'off' })
    await expect(client.read('local')).rejects.toThrow('MOBILE_FORBIDDEN')
    expect(handle.mock.calls.map(([method]) => method)).toEqual(['peer:info', 'peer:read', 'peer:info', 'peer:info'])
  })

  it('does not promote late info to a grant, dispatch the action or notify twice after close', async () => {
    const { client, handle, notify } = setup()
    const pending = client.send('local', 'hi', 'client-id')
    client.close()
    client.close()
    client.changed({})
    await expect(pending).rejects.toThrow('MOBILE_DISCONNECTED')
    expect(handle.mock.calls).toEqual([['peer:info', []]])
    expect(client.access).toBeNull()
    expect(notify).toHaveBeenCalledExactlyOnceWith({ hostId: 'paired', offline: true })
  })

  it('shares in-flight permission checks but never reuses invalidated or malformed grants', async () => {
    const { client, handle } = setup()
    const requests = Promise.allSettled([client.info(), client.send('local', 'hi', 'id')])
    client.changed({ revoked: true })
    expect((await requests).map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(handle.mock.calls).toEqual([['peer:info', []]])
    await client.info()
    handle.mockReturnValue({})
    await expect(client.info()).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    await expect(client.stop('local', 'turn')).rejects.toThrow('MOBILE_BAD_PEER_RESPONSE')
    expect(handle.mock.calls.every(([method]) => method === 'peer:info')).toBe(true)
  })

  it('keeps a successful action acknowledgement across a directory update and refreshes access next time', async () => {
    const { client, handle } = setup()
    await client.info()
    handle.mockReturnValueOnce(null)
    const pending = client.send('local', 'hi', 'id')
    client.changed({})
    await expect(pending).resolves.toBeUndefined()
    handle.mockReturnValueOnce({ access: 'view' })
    await expect(client.send('local', 'again', 'id-2')).rejects.toThrow('MOBILE_FORBIDDEN')
  })

  it('retries a failed or off grant without requiring a reconnect or another change event', async () => {
    const { client, handle } = setup()
    handle.mockRejectedValueOnce(new Error('not ready')).mockReturnValueOnce({ access: 'off' })
    await expect(client.list()).rejects.toThrow('not ready')
    await expect(client.list()).rejects.toThrow('MOBILE_FORBIDDEN')
    handle.mockReturnValueOnce({ access: 'view' }).mockReturnValueOnce([session])
    expect(await client.list()).toEqual([session])
    expect(handle.mock.calls.map(([method]) => method)).toEqual(['peer:info', 'peer:info', 'peer:info', 'peer:list'])
  })

  it('rejects a late page if access actually turned off before it arrived', async () => {
    const { client, handle } = setup()
    await client.info()
    let deliver!: (value: unknown) => void
    const reply = new Promise(resolve => {
      deliver = resolve
    })
    handle.mockReturnValueOnce(reply).mockReturnValueOnce({ access: 'off' })
    const pending = client.read('local')
    client.changed({})
    expect(await client.info()).toBe('off')
    deliver(page)
    await expect(pending).rejects.toThrow('MOBILE_REVOKED')
  })
})
