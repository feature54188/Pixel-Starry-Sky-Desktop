import { chmod, mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINES, REMOTE_PROTOCOL } from '@pixelsky/protocol'
import type { EngineAdapter, SessionContext } from '@pixelsky/engine'
import { startHeadless } from './headless'
import { createRemoteRuntime } from './remote-runtime'
import { RpcPeer, type RpcHandler } from './rpc'
import type { TunnelPeer } from './tunnel'

let home: string
let socket: string
let stop: (() => Promise<void>) | undefined
const clients: RpcPeer[] = []

beforeEach(async () => {
  const scratch = resolve('../../scratch')
  await mkdir(scratch, { recursive: true })
  home = await mkdtemp(join(scratch, 'hs-'))
  socket = join(home, '.pixelsky-host', 'work', 'rpc.sock')
})

afterEach(async () => {
  for (const peer of clients.splice(0)) peer.close()
  await stop?.()
  stop = undefined
  await rm(home, { force: true, recursive: true, maxRetries: 3 })
})

function client(handler?: RpcHandler) {
  const stream = connect(socket)
  const peer = new RpcPeer(stream, stream, handler)
  peer.onClose = () => stream.destroy()
  clients.push(peer)
  return peer
}

describe.skipIf(process.platform === 'win32')('headless host', () => {
  it('keeps a single real runtime across disconnects and refuses a second client or host', async () => {
    const detached = vi.fn()
    let context!: SessionContext
    const send = vi.fn()
    const answer = vi.fn()
    const close = vi.fn(async () => {})
    const adapter: EngineAdapter = {
      info: async () => ({ ...ENGINES.claude, status: 'ready', version: 'fake', path: 'fake', message: null }),
      update: async () => ({ ok: true, output: '', version: null }),
      createSession: session => {
        context = session
        return { send, answer, close, interrupt: async () => {}, update: async () => {} }
      },
    }
    const create = vi.fn(async (peer: TunnelPeer, directory: string) => {
      peer.whenClosed?.(detached)
      return createRemoteRuntime(peer, directory, { adapters: { claude: adapter }, diskFree: async () => 0 })
    })
    stop = await startHeadless(home, 'work', create)
    expect((await stat(socket)).mode & 0o777).toBe(0o600)
    await expect(startHeadless(home, 'work', create)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    const first = client()
    expect(await first.call('hello')).toMatchObject({ protocol: REMOTE_PROTOCOL })
    await expect(client().call('hello', [], 1500)).rejects.toThrow(/CLOSED|EPIPE|ECONNRESET/)
    await expect(first.call('runner:state')).rejects.toThrow('HEADLESS_UNSUPPORTED')
    await expect(first.call('tunnel:listen')).rejects.toThrow('HEADLESS_UNSUPPORTED')
    const project = join(home, 'project')
    await mkdir(project)
    const added = await first.call<{ id: string }>('engine:addProject', [project])
    const session = await first.call<{ id: string }>('engine:createSession', [
      { projectId: added.id, engine: 'claude' },
    ])
    await first.call('engine:renameSession', [session.id, 'Kept'])
    await first.call('engine:send', [session.id, 'test'])
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    first.close()
    await vi.waitFor(() => expect(detached).toHaveBeenCalledOnce())
    expect(close).not.toHaveBeenCalled()
    context.emit({
      type: 'approval_request',
      request: { requestId: 'confirm', itemId: null, kind: 'tool', title: 'Confirm', alwaysScopes: [] },
    })
    const next = client()
    expect(await next.call('engine:sessions')).toMatchObject([{ record: { id: session.id, title: 'Kept' } }])
    expect(await next.call('engine:openSession', [session.id])).toMatchObject({
      snapshot: { state: 'waiting', pending: [{ requestId: 'confirm' }] },
    })
    expect(answer).not.toHaveBeenCalled()
    await next.call('engine:answer', [session.id, 'confirm', { type: 'deny' }])
    expect(answer).toHaveBeenCalledWith('confirm', { type: 'deny' })
    expect(create).toHaveBeenCalledOnce()
    expect(existsSync(join(home, '.local'))).toBe(false)
    await stop()
    expect(close).toHaveBeenCalledOnce()
    expect(existsSync(socket)).toBe(false)
  })

  it('rejects pending and offline callbacks without replay and releases the host only on stop', async () => {
    let desktop!: TunnelPeer
    const close = vi.fn(async () => {})
    stop = await startHeadless(home, 'work', async peer => {
      desktop = peer
      return { call: async () => true, close }
    })
    const started = vi.fn(() => new Promise(() => {}))
    const first = client(started)
    await first.call('hello')
    const pending = expect(desktop.call('platform:environment')).rejects.toThrow('SSH_CONNECTION_CLOSED')
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce())
    first.close()
    await pending
    expect(close).not.toHaveBeenCalled()
    await expect(desktop.call('platform:reviewTarget')).rejects.toThrow('HEADLESS_DESKTOP_OFFLINE')
    desktop.event('engine:event', 'offline')
    const callback = vi.fn(() => 'online')
    const next = client(callback)
    next.onEvent = vi.fn()
    await next.call('hello')
    desktop.event('engine:event', 'live')
    expect(await desktop.call('platform:environment')).toBe('online')
    expect(callback).toHaveBeenCalledOnce()
    expect(next.onEvent).toHaveBeenCalledExactlyOnceWith('engine:event', 'live')
    await stop()
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects traversal, symlinks and shared directories before creating a runtime', async () => {
    const factory = vi.fn(async () => ({ call: async () => true, close: async () => {} }))
    await expect(startHeadless(home, '../work', factory)).rejects.toThrow('HEADLESS_INVALID_NAME')
    const root = join(home, '.pixelsky-host')
    await mkdir(root)
    await chmod(root, 0o755)
    await expect(startHeadless(home, 'work', factory)).rejects.toThrow('HEADLESS_UNSAFE_DIRECTORY')
    await chmod(root, 0o700)
    await symlink(home, join(root, 'work'))
    await expect(startHeadless(home, 'work', factory)).rejects.toThrow('HEADLESS_UNSAFE_DIRECTORY')
    expect(factory).not.toHaveBeenCalled()
  })
})
