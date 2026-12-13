import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineId, SessionRecord } from '@pixelsky/protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AppContext } from '../app/context'
import { AUDIO_SERVER_NAME } from '../engine/audio-mcp'
import { DELEGATION_SERVER_NAME } from '../engine/delegation-mcp'
import { HISTORY_SERVER_NAME } from '../engine/history-mcp'
import type { LocalMcpEntry } from '../engine/local-mcp'
import { Extensions } from './ipc'
import { ExtensionService } from './service'

vi.mock('electron', () => ({}))
vi.mock('../ipc/guard', () => ({}))
vi.mock('../workspace/resolve', () => ({}))

const model = 'gpt-6.3-astra'
const audio = { url: 'http://127.0.0.1:40101/mcp', token: 'test-audio' }
const delegation = { url: 'http://127.0.0.1:40102/mcp', token: 'test-delegation' }
const history = { url: 'http://127.0.0.1:40103/mcp', token: 'test-history' }
const audioKey = `mcp_servers.${AUDIO_SERVER_NAME}`
const delegationKey = `mcp_servers.${DELEGATION_SERVER_NAME}`

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'audio-launch-'))
  const cipher = { available: () => false, encrypt: String, decrypt: String }
  const service = new ExtensionService(join(cwd, 'extensions'), cipher, () => ({}))
  const entry = vi.fn<(record: SessionRecord) => Promise<LocalMcpEntry | null>>(async () => audio)
  const forSession = vi.fn<() => Promise<{ isolated?: boolean; tools?: object } | null>>(async () => null)
  const ctx = { channelTools: { forSession } } as unknown as AppContext
  const extensions = new Extensions(
    ctx,
    { entry: async () => history, close: vi.fn() },
    null,
    { entry: async () => delegation, close: vi.fn() },
    { entry, close: vi.fn() },
  )
  vi.spyOn(extensions, 'get').mockReturnValue(service)
  onTestFinished(() => {
    service.close()
    rmSync(cwd, { recursive: true, force: true })
  })
  const prepare = (fields: Partial<SessionRecord> = {}) =>
    extensions.prepare({ id: 'session', projectId: 'project', engine: 'codex', model, cwd, ...fields } as SessionRecord)
  return { entry, prepare, forSession }
}

describe('Codex 音频工具启动配置', () => {
  it.each([
    { name: 'self', fields: {} },
    { name: 'custom', fields: { provider: { id: 'custom' }, model: `vendor/${model}` } },
    { name: 'platform', fields: { platform: { account: 'test', groupId: '1' } } },
    { name: 'default', fields: { model: null } },
  ])('$name：由音频服务确认型号，通过环境变量授权，不影响调度和原有免审列表', async ({ fields }) => {
    const { entry, prepare } = fixture()
    const launch = await prepare(fields)
    expect(entry).toHaveBeenCalledTimes(1)
    expect(launch.codexConfig?.[delegationKey]).toMatchObject({ url: delegation.url })
    const config = launch.codexConfig?.[audioKey] as { url: string; env_http_headers: { Authorization: string } }
    expect(config.url).toBe(audio.url)
    expect(launch.env?.[config.env_http_headers.Authorization]).toBe(`Bearer ${audio.token}`)
    expect(JSON.stringify(launch.codexConfig)).not.toContain(audio.token)
    expect(launch.key).not.toContain(audio.token)
    expect(launch.key).toContain(AUDIO_SERVER_NAME)
    expect(launch.allowTools).toEqual([`mcp__${HISTORY_SERVER_NAME}`])
  })

  it('模型切换、默认目录无目标或启动失败时不留下旧入口，恢复后重新挂载', async () => {
    const { entry, prepare } = fixture()
    const original = await prepare()
    const other = await prepare({ model: 'gpt-6.2-astra' })
    expect(other.key).not.toBe(original.key)
    expect(other.codexConfig?.[audioKey]).toBeUndefined()
    expect(entry).toHaveBeenCalledTimes(1)
    entry.mockResolvedValueOnce(null)
    expect((await prepare({ model: null })).key).toBe(other.key)
    entry.mockRejectedValueOnce(new Error('音频暂不可用'))
    const failed = await prepare()
    expect(failed.key).toBe(other.key)
    expect(failed.codexConfig?.[delegationKey]).toMatchObject({ url: delegation.url })
    expect((await prepare()).key).toBe(original.key)
  })

  it('本机调度子会话只挂音频，不给再次派遣工具', async () => {
    const { prepare } = fixture()
    const launch = await prepare({ delegationParentId: 'parent' })
    expect(launch.codexConfig?.[audioKey]).toMatchObject({ url: audio.url })
    expect(launch.codexConfig?.[delegationKey]).toBeUndefined()
    expect(launch.allowTools).toEqual([`mcp__${HISTORY_SERVER_NAME}`])
  })

  it('不向其他引擎、非目标型号、远程、隔离、受限或频道状态未知的会话申请音频入口', async () => {
    const { entry, prepare, forSession } = fixture()
    const engines: EngineId[] = ['dot', 'omp', 'claude', 'pixel', 'antigravity']
    for (const engine of engines) {
      const launch = await prepare({ engine, model: null })
      expect(launch.key).not.toContain(AUDIO_SERVER_NAME)
      launch.dispose?.()
    }
    await prepare({ id: 'ssh-ab~session' })
    await prepare({ projectId: 'wsl-ab~project' })
    await prepare({ model: model + '-mini' })
    await prepare({ model: '' })
    forSession.mockResolvedValueOnce({ isolated: true })
    expect((await prepare()).strictMcp).toBe(true)
    forSession.mockResolvedValueOnce({ tools: { mode: 'only', ids: [AUDIO_SERVER_NAME] } })
    await prepare()
    forSession.mockRejectedValueOnce(new Error('频道不可用'))
    await prepare()
    expect(entry).not.toHaveBeenCalled()
  })
})
