// 真实宿主派发与结束，适配器只记录轮次，不启动任何引擎或发出请求。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { EngineAdapter, SessionContext } from '../src/adapter'
import { EngineHost } from '../src/host'
import { ENGINES } from '../src/registry'

describe('EngineHost.quotaTurnId', () => {
  it.each([
    { name: 'self', route: {} },
    { name: 'platform', route: { platform: { account: 'fake@example.com', groupId: '7' } } },
    { name: 'custom', route: { provider: { id: 'mock' } } },
  ])('$name 仅绑定活动轮次，准备、结束、停止期间不回落到会话记录', async ({ name, route }) => {
    const root = mkdtempSync(join(tmpdir(), 'quota-turn-'))
    const turns: string[] = []
    const preparing: (string | null)[] = []
    const quota = vi.fn(async () => ({ kind: 'no-request' as const }))
    let id: string
    let session!: SessionContext
    let stopping: string | null | undefined
    const adapter: EngineAdapter = {
      info: async () => ({
        ...ENGINES.claude,
        status: 'ready',
        auth: { kind: 'login' },
        path: 'fake',
        version: 'test',
        message: null,
      }),
      createSession(ctx) {
        session = ctx
        return {
          send: (_text, turnId) => {
            turns.push(turnId)
          },
          accountQuota: quota,
          async interrupt() {
            stopping = host.quotaTurnId(id)
            ctx.emit({ type: 'turn_completed', turnId: turns.at(-1)!, outcome: 'interrupted', error: null })
          },
          async update() {},
          answer() {},
          async close() {},
        }
      },
    }
    const host = new EngineHost({
      adapters: { claude: adapter },
      dataDir: join(root, 'engine'),
      checkpoints: false,
      emit: () => undefined,
      extensions(record) {
        preparing.push(host.quotaTurnId(record.id))
        return { key: 'quota', pluginDirs: [], pathDirs: [] }
      },
    })
    try {
      const { id: projectId } = host.addProject(root)
      const record = host.createSession({ projectId, engine: 'claude', ...route })
      id = record.id
      expect(host.quotaTurnId('missing')).toBeNull()
      expect(host.quotaTurnId(id)).toBeNull()
      expect(await host.readSessionQuota(id)).toBeNull()
      await host.send(id, 'first')
      await vi.waitFor(() => expect(turns).toHaveLength(1))
      expect(preparing).toEqual([null])
      expect(host.quotaTurnId(id)).toBe(turns[0])
      session.emit({ type: 'status', state: 'waiting' })
      expect(host.quotaTurnId(id)).toBe(turns[0])
      if (name === 'self') expect(await host.readSessionQuota(id)).toMatchObject({ status: 'empty' })
      else expect(await host.readSessionQuota(id)).toBeNull()
      session.emit({ type: 'turn_completed', turnId: turns[0], outcome: 'completed', error: null })
      expect(host.executionRecord(id)?.id).toBe(id)
      expect(host.quotaTurnId(id)).toBeNull()
      expect(await host.readSessionQuota(id)).toBeNull()
      const first = session
      await host.send(id, 'second')
      await vi.waitFor(() => expect(turns).toHaveLength(2))
      expect(session).toBe(first)
      expect(preparing).toEqual([null, null])
      expect(turns[1]).not.toBe(turns[0])
      expect(host.quotaTurnId(id)).toBe(turns[1])
      await host.interrupt(id)
      expect(stopping).toBeNull()
      expect(host.quotaTurnId(id)).toBeNull()
      expect(quota).toHaveBeenCalledTimes(name === 'self' ? 1 : 0)
    } finally {
      await host.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
