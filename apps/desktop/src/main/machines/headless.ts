import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { RpcPeer } from './rpc'
import type { TunnelPeer } from './tunnel'

type Runtime = { call(method: string, args: unknown[]): Promise<unknown>; close(): Promise<void> }
type Factory = (peer: TunnelPeer & { readonly generation: number }, directory: string) => Promise<Runtime>

function location(home: string, name: string, create: boolean) {
  if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(name)) throw new Error('HEADLESS_INVALID_NAME')
  const uid = process.getuid?.()
  const parent = lstatSync(home)
  if (realpathSync(home) !== home || !parent.isDirectory() || parent.uid !== uid || parent.mode & 0o022)
    throw new Error('HEADLESS_UNSAFE_HOME')
  const root = join(home, '.pixelsky-host')
  const directory = join(root, name)
  const socket = join(directory, 'rpc.sock')
  if (Buffer.byteLength(socket) > 103) throw new Error('HEADLESS_PATH_TOO_LONG')
  for (const path of [root, directory]) {
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
    const info = lstatSync(path)
    if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077) throw new Error('HEADLESS_UNSAFE_DIRECTORY')
  }
  return { directory, socket }
}

export async function startHeadless(home: string, name: string, factory: Factory) {
  const { directory, socket } = location(home, name, true)
  let active: RpcPeer | null = null
  let closing = false
  let generation = 0
  const listeners: (() => void)[] = []
  const desktop: Parameters<Factory>[0] = {
    get generation() {
      return generation
    },
    call: (method, args, timeout) =>
      active ? active.call(method, args, timeout) : Promise.reject(new Error('HEADLESS_DESKTOP_OFFLINE')),
    event: (channel, data) => active?.event(channel, data),
    handle: () => {},
    whenClosed: listener => listeners.push(listener),
  }
  const server = createServer((client: Socket) => {
    if (closing || active) {
      client.destroy()
      return
    }
    const peer = new RpcPeer(client, client, async (method, args) => {
      if (method.startsWith('runner:') || method.startsWith('tunnel:')) throw new Error('HEADLESS_UNSUPPORTED')
      const service = await runtime
      if (active !== peer) throw new Error('HEADLESS_DESKTOP_OFFLINE')
      return service.call(method, args)
    })
    active = peer
    peer.onClose = () => {
      active = null
      generation++
      client.destroy()
      for (const listener of listeners) listener()
    }
    client.once('close', () => peer.close())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  const runtime = Promise.resolve().then(() => {
    chmodSync(socket, 0o600)
    return factory(desktop, directory)
  })
  try {
    const service = await runtime
    return async () => {
      if (closing) return
      closing = true
      active?.close()
      try {
        await service.close()
      } finally {
        server.close()
      }
    }
  } catch (error) {
    server.close()
    throw error
  }
}

export function attachHeadless(home: string, name: string): void {
  const { socket } = location(home, name, false)
  const info = lstatSync(socket)
  if (!info.isSocket() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error('HEADLESS_UNSAFE_SOCKET')
  const client = connect(socket)
  const stop = () => client.destroy()
  client.once('error', () => {
    process.exitCode = 1
  })
  client.once('close', () => {
    process.stdin.unpipe(client)
    process.stdin.pause()
  })
  process.stdin.once('error', stop)
  process.stdout.once('error', stop)
  process.stdin.pipe(client).pipe(process.stdout)
}
