import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { app } from 'electron'
import { CodexAdapter, EngineHost } from '@pixelsky/engine'
import type { ExtensionLaunch } from '@pixelsky/protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createAppContext } from '../app/context'
import { Extensions } from '../extensions/ipc'
import { ExtensionService } from '../extensions/service'
import { QUOTA_SERVER_NAME, quotaServer } from './quota-mcp'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return { app: new EventEmitter() }
})
vi.mock('../ipc/guard', () => ({ handle: vi.fn() }))
vi.mock('../workspace/resolve', () => ({}))

function lines<T>(path: string): T[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
}

async function fixture(source: 'self' | 'platform') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quota-codex-')))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const env = { HOME: root, USERPROFILE: root, TMPDIR: root, CODEX_HOME: join(root, 'codex') }
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  const argv = join(root, 'argv.jsonl')
  const rpc = join(root, 'rpc.jsonl')
  const fake = new URL('../../../../../packages/engine/test/fakes/fake-codex.mjs', import.meta.url)
  const email = 'quota@example.invalid'
  const now = Math.floor(Date.now() / 1000)
  const codex = new CodexAdapter({
    launcher: { command: process.execPath, args: [fileURLToPath(fake)] },
    sessionEnv: () =>
      source === 'platform'
        ? { PIXELSKY_CODEX_BASE_URL: 'http://127.0.0.1:1/v1', PIXELSKY_CODEX_TOKEN: 'fixture' }
        : {},
    env: {
      ...env,
      FAKE_CODEX_LOG: rpc,
      FAKE_CODEX_ARGV: argv,
      FAKE_CODEX_ACCOUNT: JSON.stringify({
        account: { type: 'chatgpt', email, planType: 'plus' },
        requiresOpenaiAuth: true,
      }),
      FAKE_CODEX_RATE_LIMITS: JSON.stringify({
        ordinaryUsageAllowed: true,
        rateLimits: {
          planType: 'plus',
          primary: { windowDurationMins: 300, usedPercent: 37, resetsAt: now + 3600 },
          secondary: { windowDurationMins: 10080, usedPercent: 100, resetsAt: now + 86400 },
          credits: { hasCredits: true, unlimited: false, balance: '16' },
        },
        rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'private-card', status: 'available' }] },
      }),
    },
  })
  const consume = vi.spyOn(codex, 'consumeResetCredit')
  const ctx = createAppContext()
  ctx.channels = { sessionMember: () => null } as unknown as typeof ctx.channels
  ctx.channelTools = { forSession: async () => null, ownsSession: () => false, close: vi.fn() }
  const platform = {
    accountEpoch: vi.fn(() => 1),
    accountSnapshot: vi.fn(() => ({
      email,
      name: 'private-platform',
      balance: 0,
      currency: 'USD',
      group: null,
      plan: null,
      rateLimits: [{ window: '5h', used: 1, limit: 4 }],
      updatedAt: Date.now(),
    })),
    refreshAccountIfStale: vi.fn<(minMs?: number) => Promise<void>>(async () => {}),
  }
  const onQuota = vi.fn()
  const launches: ExtensionLaunch[] = []
  const host = new EngineHost({
    dataDir: join(root, 'engine'),
    adapters: { codex },
    extensions: async record => {
      const launch = await extensions.prepare(record)
      launches.push(launch)
      return launch
    },
    emit: () => {},
    onQuota,
  })
  ctx.engine = host
  const quota = quotaServer(ctx, platform)
  const extensions = new Extensions(ctx, null, null, null, null, quota)
  const service = new ExtensionService(
    join(root, 'extensions'),
    { available: () => false, encrypt: String, decrypt: String },
    () => env,
  )
  vi.spyOn(extensions, 'get').mockReturnValue(service)
  extensions.register()
  const clients: Client[] = []
  onTestFinished(async () => {
    try {
      await Promise.allSettled(clients.map(client => client.close()))
      app.removeAllListeners()
      quota.close()
      await host.shutdown()
      service.close()
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  await host.setEngineConfig('codex', { resetCreditAuto: { threshold: 95, minLeftHours: 0, perWeek: 1 } })
  const { id } = host.createSession({
    projectId: host.addProject(cwd).id,
    engine: 'codex',
    model: 'fake-codex',
    permissionMode: 'ask',
    ...(source === 'platform' && { platform: { account: email, groupId: '42' } }),
  })
  async function start() {
    await host.send(id, '缓停')
    await vi.waitFor(() => expect(host.open(id).queue[0]?.delivered).toBe(true), { timeout: 5000 })
    expect(host.quotaTurnId(id)).toBe(host.open(id).turnId)
    expect(host.quotaTurnId(id)).toBeTruthy()
    return launches.at(-1)!
  }
  async function stop() {
    await host.interrupt(id)
    await vi.waitFor(() => expect(host.open(id).state).toBe('idle'), { timeout: 5000 })
    expect(host.quotaTurnId(id)).toBeNull()
  }
  const key = `mcp_servers.${QUOTA_SERVER_NAME}`
  async function connect(launch: ExtensionLaunch) {
    const client = new Client({ name: 'quota-test', version: '1' })
    clients.push(client)
    const config = launch.codexConfig?.[key] as { url: string; env_http_headers: { Authorization: string } }
    expect(config.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const variable = config.env_http_headers.Authorization
    const authorization = launch.env![variable]
    expect(authorization).toMatch(/^Bearer .+/)
    const args = lines<string[]>(argv).flat()
    const setting = args.findLast(arg => arg.startsWith(key + '='))
    expect(setting).toContain(config.url)
    expect(setting).toContain(variable)
    expect(JSON.stringify([args, launch.key])).not.toContain(authorization.slice(7))
    await client.connect(
      new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: { Authorization: authorization } },
      }),
    )
    const { tools } = await client.listTools()
    expect(tools).toMatchObject([
      { name: 'get_current_quota', annotations: { readOnlyHint: true, destructiveHint: false } },
    ])
    return (args: Record<string, unknown> = {}) => client.callTool({ name: tools[0].name, arguments: args })
  }
  const requests = () => lines<{ method?: string; params?: { excludeResetCreditDetails?: boolean } }>(rpc)
  // 目录检测也会发一次不带参数的 rateLimits/read，只有额度读取显式请求重置卡明细。
  const reads = () =>
    requests().filter(r => r.method === 'account/rateLimits/read' && r.params?.excludeResetCreditDetails === false)
  const starts = () => requests().filter(r => r.method === 'initialize').length
  const launch = await start()
  const call = await connect(launch)
  expect(requests().some(r => r.method === 'account/read')).toBe(true)
  expect(reads()).toHaveLength(0)
  expect(platform.refreshAccountIfStale).not.toHaveBeenCalled()
  return {
    host,
    id,
    launch,
    call,
    start,
    stop,
    connect,
    key,
    extensions,
    requests,
    reads,
    starts,
    platform,
    consume,
    onQuota,
    email,
  }
}

it('活动的自有 Codex 通过启动参数发现额度工具，读原进程的订阅额度，达到自动用卡阈值也不重置', async () => {
  const { host, id, launch, call, stop, key, extensions, requests, reads, starts, platform, consume, onQuota, email } =
    await fixture('self')
  const before = starts()
  for (const args of [{}, { refresh: true }]) {
    const result = await call(args)
    expect(result.isError).not.toBe(true)
    const text = (result.content as { text: string }[])[0].text
    expect(text).not.toContain(email)
    expect(text).not.toContain('private-card')
    expect(JSON.parse(text)).toMatchObject({
      engine: 'codex',
      source: 'self',
      provider: 'chatgpt',
      status: 'ok',
      plan: 'plus',
      windows: [
        { durationMins: 300, usedPercent: 37, remainingPercent: 63 },
        { durationMins: 10080, remainingPercent: 0, exhausted: true },
      ],
      credits: { balance: 16 },
      resetCredits: { available: 1 },
    })
  }
  expect(reads()).toHaveLength(1)
  expect(starts()).toBe(before)
  expect(requests().some(r => r.method === 'account/rateLimitResetCredit/consume')).toBe(false)
  expect(consume).not.toHaveBeenCalled()
  expect(onQuota).not.toHaveBeenCalled()
  expect(platform.accountEpoch).not.toHaveBeenCalled()
  expect(platform.accountSnapshot).not.toHaveBeenCalled()
  expect(platform.refreshAccountIfStale).not.toHaveBeenCalled()
  const active = host.executionRecord(id)!
  expect((await extensions.prepare(active)).key).toBe(launch.key)
  await stop()
  expect((await call()).isError).toBe(true)
  expect(reads()).toHaveLength(1)
  expect((await extensions.prepare(active)).key).toBe(launch.key)
  app.emit('will-quit')
  expect((await extensions.prepare(active)).codexConfig?.[key]).toBeUndefined()
}, 15000)

it('平台同一连接仅在活动轮次可查，跨轮延迟响应失效，同邮箱重登必须更换入口', async () => {
  const { host, id, launch, call, start, stop, connect, platform, reads, starts } = await fixture('platform')
  const { accountEpoch, accountSnapshot, refreshAccountIfStale } = platform
  const before = starts()
  const firstTurn = host.quotaTurnId(id)!
  const result = await call()
  expect(result.isError).not.toBe(true)
  const text = (result.content as { text: string }[])[0].text
  expect(text).not.toContain(firstTurn)
  expect(text).not.toContain('private-platform')
  expect(JSON.parse(text)).toMatchObject({
    engine: 'codex',
    source: 'platform',
    provider: 'platform',
    status: 'ok',
    stale: false,
    balance: { amount: 0 },
    windows: [{ usedPercent: 25, remainingPercent: 75 }],
  })
  expect(refreshAccountIfStale).toHaveBeenCalledWith(60000)
  let finish!: () => void
  const blocked = new Promise<void>(resolve => {
    finish = resolve
  })
  refreshAccountIfStale.mockImplementationOnce(() => blocked)
  const pending = call({ refresh: true })
  await vi.waitFor(() => expect(refreshAccountIfStale).toHaveBeenCalledWith(5000))
  await stop()
  accountSnapshot.mockClear()
  refreshAccountIfStale.mockClear()
  expect((await call()).isError).toBe(true)
  expect(accountSnapshot).not.toHaveBeenCalled()
  expect(refreshAccountIfStale).not.toHaveBeenCalled()

  const resumed = await start()
  expect(host.quotaTurnId(id)).not.toBe(firstTurn)
  expect(resumed.key).toBe(launch.key)
  expect(starts()).toBe(before)
  finish()
  expect((await pending).isError).toBe(true)
  expect((await call()).isError).not.toBe(true)

  accountEpoch.mockReturnValue(2)
  expect((await call()).isError).toBe(true)
  await stop()
  const renewed = await start()
  expect(renewed.key).not.toBe(launch.key)
  expect(starts()).toBeGreaterThan(before)
  expect((await call()).isError).toBe(true)
  const newCall = await connect(renewed)
  expect((await newCall()).isError).not.toBe(true)
  expect(reads()).toHaveLength(0)
}, 15000)
