import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { AccountQuota, EngineId, SessionRecord } from '@pixelsky/protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AccountInfo } from '../../shared/types/account'
import { READ_ONLY } from './local-mcp'
import { quotaServer, QUOTA_SERVER_NAME } from './quota-mcp'

const secret = 'private-token /private/file card-123'
const email = 'private@example.invalid'
const platform = { account: email, groupId: '951753' }
const custom = { id: 'private-api' }
const tool = 'get_current_quota'

function fixture(fields: Partial<SessionRecord> = {}) {
  const session: SessionRecord = {
    id: 'private-session',
    projectId: 'private-project',
    cwd: '/private/workspace',
    engine: 'codex',
    engineSessionId: null,
    title: secret,
    createdAt: 1,
    updatedAt: 1,
    model: null,
    effort: null,
    permissionMode: 'ask',
    ultracode: false,
    fast: false,
    thinkingSummaries: false,
    lastOutcome: null,
    ...fields,
  }
  const records = new Map([[session.id, session]])
  const record = (id: string) => records.get(id) ?? null
  const executionRecord = vi.fn(record)
  const quotaTurnId = vi.fn<(id: string) => string | null>(id => (id === session.id ? 'private-turn' : null))
  const accountEpoch = vi.fn(() => 1)
  const quotaAccountRevision = vi.fn<(engine: EngineId) => number>(() => 1)
  const quota: AccountQuota = {
    provider: 'chatgpt',
    status: 'ok',
    plan: 'plus',
    account: email,
    source: 'usage',
    observedAt: Date.now(),
    fetchedAt: Date.now(),
    refreshable: true,
    error: null,
    windows: [{ id: 'five_hour', durationMins: 300, usedPercent: 40, resetsAt: Date.now() + 600_000 }],
    blocked: null,
    extras: {},
  }
  const account: AccountInfo = {
    email,
    name: secret,
    balance: 0,
    currency: 'USD',
    group: { name: secret, billingSource: secret },
    plan: null,
    rateLimits: [{ window: '5h', used: 3, limit: 4 }],
    updatedAt: Date.now(),
  }
  const accountSnapshot = vi.fn<() => AccountInfo | null>(() => account)
  const refreshAccountIfStale = vi.fn<(minMs?: number) => Promise<void>>(async () => {})
  const readSessionQuota = vi.fn<(id: string, refresh?: boolean) => Promise<AccountQuota | null>>(async () => quota)
  const sessionMember = vi.fn<(id: string) => { memberId: string; tools: unknown; isolated?: boolean } | null>(
    () => null,
  )
  const ctx: Parameters<typeof quotaServer>[0] = {
    engine: { record, executionRecord, quotaAccountRevision, quotaTurnId, readSessionQuota },
    channels: { sessionMember },
  }
  const server = quotaServer(ctx, { accountSnapshot, refreshAccountIfStale, accountEpoch })
  const clients: Client[] = []
  onTestFinished(async () => {
    await Promise.allSettled(clients.map(client => client.close()))
    server.close()
    vi.restoreAllMocks()
  })
  async function connect(launch = session) {
    const entry = await server.entry(launch)
    if (!entry) throw new Error('缺少入口')
    expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const client = new Client({ name: 'quota-test', version: '1' })
    clients.push(client)
    await client.connect(
      new StreamableHTTPClientTransport(new URL(entry.url), {
        requestInit: { headers: { Authorization: 'Bearer ' + entry.token } },
      }),
    )
    expect(client.getServerVersion()?.name).toBe(QUOTA_SERVER_NAME)
    const list = async () => (await client.listTools()).tools
    const call = async (args: Record<string, unknown> = {}, name = tool) => {
      const result = await client.callTool({ name, arguments: args })
      expect(JSON.stringify(result)).not.toMatch(/private|example\.invalid|card-123|951753/)
      const [{ text }] = result.content as { text: string }[]
      return { error: !!result.isError, data: JSON.parse(text) as Record<string, unknown> }
    }
    return { entry, list, call }
  }
  return {
    session,
    records,
    executionRecord,
    quotaTurnId,
    accountEpoch,
    quotaAccountRevision,
    quota,
    account,
    accountSnapshot,
    readSessionQuota,
    refreshAccountIfStale,
    sessionMember,
    ctx,
    server,
    connect,
  }
}

const denied = { error: true, data: { status: 'unavailable', reason: '当前会话无法读取额度。' } }

describe('pixelsky_quota 回环', () => {
  it('只列出一个只读工具，不预取，拒绝额外参数、非布尔刷新与未知操作', async () => {
    const f = fixture()
    const { list, call, entry } = await f.connect()
    expect(QUOTA_SERVER_NAME).toBe('pixelsky_quota')
    expect(await list()).toMatchObject([
      {
        name: tool,
        annotations: READ_ONLY,
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { refresh: { type: 'boolean', default: false } },
        },
      },
    ])
    expect(await f.server.entry(f.session)).toEqual(entry)
    for (const args of [
      { account: email },
      { sessionId: 'other' },
      { source: 'platform' },
      { url: secret },
      { path: secret },
      { refresh: null },
      { refresh: 1 },
      { refresh: 'true' },
      { refresh: false, extra: secret },
    ])
      expect(await call(args)).toMatchObject({ error: true })
    expect(await call({}, 'reset_quota')).toMatchObject({ error: true })
    expect(f.readSessionQuota).not.toHaveBeenCalled()
    expect(f.accountEpoch).not.toHaveBeenCalled()
    expect(f.accountSnapshot).not.toHaveBeenCalled()
    expect(f.refreshAccountIfStale).not.toHaveBeenCalled()
  })

  it.each([
    ['codex', 'chatgpt'],
    ['claude', 'claude'],
    ['antigravity', 'google'],
  ] as const)('自有 %s 按本次会话查询，传递刷新选项', async (engine, provider) => {
    const f = fixture({ engine })
    f.quota.provider = provider
    const { call } = await f.connect()
    expect(await call()).toMatchObject({
      error: false,
      data: { engine, source: 'self', provider, status: 'ok', windows: [{ remainingPercent: 60 }] },
    })
    await call({ refresh: true })
    expect(f.quotaAccountRevision).toHaveBeenCalledWith(engine)
    expect(f.readSessionQuota.mock.calls).toEqual([
      [f.session.id, false],
      [f.session.id, true],
    ])
    expect(f.accountEpoch).not.toHaveBeenCalled()
    expect(f.accountSnapshot).not.toHaveBeenCalled()
  })

  it.each(['pixel', 'claude', 'codex'] as const)(
    '平台 %s 保留零余额，按需刷新，静默失败的旧缓存标记过期',
    async engine => {
      const f = fixture({ engine, platform })
      f.account.plan = {
        name: 'plus',
        expiresAt: null,
        daily: { used: 1, limit: 5 },
        weekly: { used: 8, limit: 8 },
        monthly: null,
      }
      f.account.updatedAt = Date.now() - 12_000
      const { call, list } = await f.connect()
      expect(await list()).toHaveLength(1)
      expect(f.refreshAccountIfStale).not.toHaveBeenCalled()
      expect(await call()).toMatchObject({
        error: false,
        data: {
          engine,
          source: 'platform',
          provider: 'platform',
          status: 'ok',
          stale: false,
          balance: { amount: 0 },
          windows: [{ remainingPercent: 25, remaining: 1 }],
          planLimits: [
            { remaining: 4, exhausted: false },
            { remaining: 0, exhausted: true },
          ],
        },
      })
      const unknown = { stale: true, remaining: null, remainingPercent: null, exhausted: null }
      expect(await call({ refresh: true })).toMatchObject({
        error: false,
        data: {
          stale: true,
          observedAt: f.account.updatedAt,
          balance: { amount: 0, stale: true },
          windows: [unknown],
          planLimits: [unknown, unknown],
        },
      })
      expect(f.refreshAccountIfStale.mock.calls).toEqual([[60_000], [5000]])
      expect(f.quotaAccountRevision).not.toHaveBeenCalled()
      expect(f.readSessionQuota).not.toHaveBeenCalled()
    },
  )

  it('启动早于执行记录就绪，排队的本轮用自有，列表及下一轮用平台', async () => {
    const f = fixture({ platform, engine: 'claude', nextEngine: 'pixel' })
    const launch = { ...f.session, platform: null, engine: 'codex' as const }
    f.executionRecord.mockReturnValue(null)
    const { list, call } = await f.connect(launch)
    expect(await list()).toEqual([])
    expect(await call()).toEqual(denied)
    f.executionRecord.mockReturnValue(launch)
    expect(await call()).toMatchObject({ data: { source: 'self', engine: 'codex' } })
    f.executionRecord.mockReturnValue(f.session)
    expect(await call()).toEqual(denied)
    expect(f.accountEpoch).not.toHaveBeenCalled()
    expect(f.accountSnapshot).not.toHaveBeenCalled()
    const next = await f.connect()
    expect(await next.call()).toMatchObject({ data: { source: 'platform', engine: 'claude' } })
    f.executionRecord.mockReturnValue(launch)
    expect(await call()).toEqual(denied)
    expect(f.readSessionQuota).toHaveBeenCalledTimes(1)
  })

  it.each([{ provider: custom }, { engine: 'omp' as const }, { engine: 'pixel' as const }])(
    '不支持的线路不读取任何账号 $engine $provider',
    async fields => {
      const f = fixture(fields)
      const { call } = await f.connect()
      expect(await call()).toMatchObject({
        error: false,
        data: {
          engine: f.session.engine,
          source: f.session.provider ? 'custom' : 'self',
          provider: null,
          status: 'unsupported',
        },
      })
      expect(f.accountEpoch).not.toHaveBeenCalled()
      expect(f.accountSnapshot).not.toHaveBeenCalled()
      expect(f.quotaAccountRevision).not.toHaveBeenCalled()
      expect(f.readSessionQuota).not.toHaveBeenCalled()
    },
  )

  it('自有无数据、错误、登录方式不支持、错源、读取被拒或抛错均不回退', async () => {
    const f = fixture()
    const { call } = await f.connect()
    f.readSessionQuota
      .mockResolvedValueOnce({ ...f.quota, status: 'empty' })
      .mockResolvedValueOnce({ ...f.quota, status: 'error', error: { code: 'failed', message: secret } })
      .mockResolvedValueOnce({ ...f.quota, status: 'unsupported' })
      .mockResolvedValueOnce({ ...f.quota, provider: 'google' })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error(secret))
    expect(await call()).toMatchObject({ data: { status: 'empty', windows: [] } })
    expect(await call()).toMatchObject({ data: { status: 'error', stale: true } })
    expect(await call()).toMatchObject({ data: { status: 'unsupported', provider: null } })
    for (let i = 0; i < 3; i++) expect(await call()).toEqual(denied)
    expect(f.accountEpoch).not.toHaveBeenCalled()
    expect(f.accountSnapshot).not.toHaveBeenCalled()
  })

  it.each([{ platform }, {}, { provider: custom }])(
    '活动前可发现，轮次间拒绝，原入口下一轮可用 $platform $provider',
    async fields => {
      const f = fixture(fields)
      f.quotaTurnId.mockReturnValue(null)
      const { entry, list, call } = await f.connect()
      expect(await list()).toHaveLength(1)
      expect(f.quotaTurnId).not.toHaveBeenCalled()
      f.accountSnapshot.mockClear()
      expect(await call()).toEqual(denied)
      expect(f.accountSnapshot).not.toHaveBeenCalled()
      expect(f.refreshAccountIfStale).not.toHaveBeenCalled()
      expect(f.readSessionQuota).not.toHaveBeenCalled()
      f.quotaTurnId.mockReturnValue('private-turn-1')
      expect((await call()).error).toBe(false)
      f.quotaTurnId.mockReturnValue(null)
      f.accountSnapshot.mockClear()
      expect(await call()).toEqual(denied)
      expect(f.accountSnapshot).not.toHaveBeenCalled()
      f.quotaTurnId.mockReturnValue('private-turn-2')
      expect(await f.server.entry(f.session)).toEqual(entry)
      expect((await call()).error).toBe(false)
      expect(f.refreshAccountIfStale).toHaveBeenCalledTimes(f.session.platform ? 2 : 0)
    },
  )

  it.each([null, 'private-next-turn'])('平台刷新时原轮结束，拒绝延迟结果，当前轮为 %s', async next => {
    const f = fixture({ platform })
    const { call } = await f.connect()
    f.accountSnapshot.mockClear()
    f.refreshAccountIfStale.mockImplementationOnce(async () => {
      f.quotaTurnId.mockReturnValue(next)
    })
    expect(await call({ refresh: true })).toEqual(denied)
    expect(f.accountSnapshot).toHaveBeenCalledOnce()
    f.quotaTurnId.mockReturnValue('private-next-turn')
    expect(await call()).toMatchObject({ error: false, data: { source: 'platform' } })
  })

  it('自有返回时已进入下一轮，不交付前轮数据', async () => {
    const f = fixture()
    const { call } = await f.connect()
    f.readSessionQuota.mockImplementationOnce(async () => {
      f.quotaTurnId.mockReturnValue('private-next-turn')
      return f.quota
    })
    expect(await call()).toEqual(denied)
    expect(await call()).toMatchObject({ error: false, data: { source: 'self' } })
    expect(f.accountEpoch).not.toHaveBeenCalled()
  })

  it('平台同邮箱重登、换号再切回均更换入口，旧入口不能读取账号快照', async () => {
    const f = fixture({ platform })
    const a = await f.connect()
    f.accountEpoch.mockReturnValue(2)
    f.accountSnapshot.mockClear()
    expect(await a.list()).toEqual([])
    expect(await a.call()).toEqual(denied)
    expect(f.accountSnapshot).not.toHaveBeenCalled()
    expect(f.refreshAccountIfStale).not.toHaveBeenCalled()
    const relogin = await f.connect()
    expect(relogin.entry.token).not.toBe(a.entry.token)
    expect((await relogin.call()).error).toBe(false)
    f.accountEpoch.mockReturnValue(3)
    f.account.email = 'other@example.invalid'
    f.session.platform = { ...platform, account: f.account.email }
    const b = await f.connect()
    expect((await b.call()).error).toBe(false)
    f.accountEpoch.mockReturnValue(4)
    f.account.email = email
    f.session.platform = platform
    const again = await f.connect()
    expect((await again.call()).error).toBe(false)
    for (const old of [a, relogin, b]) {
      expect(again.entry.token).not.toBe(old.entry.token)
      expect(await old.call()).toEqual(denied)
    }
    expect(f.refreshAccountIfStale).toHaveBeenCalledTimes(3)
  })

  it('平台刷新期间同邮箱重登，拒绝旧调用并允许新入口首次读取', async () => {
    const f = fixture({ platform })
    const { call } = await f.connect()
    f.refreshAccountIfStale.mockImplementationOnce(async () => {
      f.accountEpoch.mockReturnValue(2)
    })
    expect(await call()).toEqual(denied)
    const next = await f.connect()
    expect((await next.call()).error).toBe(false)
  })

  it('平台账号须严格匹配，退出或刷新期间切号均不交付缓存', async () => {
    const f = fixture({ platform })
    f.accountSnapshot.mockReturnValueOnce(null)
    expect(await f.server.entry(f.session)).toBeNull()
    const { call, list } = await f.connect()
    f.account.email = email.toUpperCase()
    expect(await list()).toEqual([])
    expect(await call()).toEqual(denied)
    expect(f.refreshAccountIfStale).not.toHaveBeenCalled()
    f.account.email = email
    f.refreshAccountIfStale.mockRejectedValueOnce(new Error(secret)).mockImplementationOnce(async () => {
      f.account.email = 'other@example.invalid'
    })
    expect(await call()).toEqual(denied)
    expect(await call()).toEqual(denied)
    expect(f.readSessionQuota).not.toHaveBeenCalled()
  })

  it('并发平台调用中撤回权限，两次都不能返回原快照', async () => {
    const f = fixture({ platform })
    const { call } = await f.connect()
    let release!: () => void
    f.refreshAccountIfStale.mockReturnValue(
      new Promise<void>(resolve => {
        release = resolve
      }),
    )
    const pending = Promise.all([call(), call({ refresh: true })])
    await vi.waitFor(() => expect(f.refreshAccountIfStale).toHaveBeenCalledTimes(2))
    f.sessionMember.mockReturnValue({ memberId: 'member', tools: { mode: 'only', ids: [] } })
    release()
    expect(await pending).toEqual([denied, denied])
  })

  it.each([true, false])('换号 A → B → A 时旧入口始终失效，新入口首次即生效（A 已查过 %s）', async queried => {
    const f = fixture()
    const a = await f.connect()
    if (queried) expect((await a.call()).error).toBe(false)
    f.quotaAccountRevision.mockReturnValue(2)
    f.quota.account = 'other@example.invalid'
    f.quota.windows[0].usedPercent = 75
    expect(await a.list()).toEqual([])
    expect(await a.call()).toEqual(denied)
    expect(f.readSessionQuota).toHaveBeenCalledTimes(queried ? 1 : 0)
    const b = await f.connect()
    expect(b.entry.token).not.toBe(a.entry.token)
    expect(await b.call()).toMatchObject({ error: false, data: { windows: [{ remainingPercent: 25 }] } })
    expect(await a.call()).toEqual(denied)
    f.quotaAccountRevision.mockReturnValue(3)
    f.quota.account = email
    f.quota.windows[0].usedPercent = 40
    const again = await f.connect()
    expect(again.entry.token).not.toBe(a.entry.token)
    expect(again.entry.token).not.toBe(b.entry.token)
    expect(await again.call()).toMatchObject({ error: false, data: { windows: [{ remainingPercent: 60 }] } })
    expect(await a.call()).toEqual(denied)
    expect(await b.call()).toEqual(denied)
    expect(f.readSessionQuota).toHaveBeenCalledTimes(queried ? 3 : 2)
  })

  it('签发期间代次变化或账号状态不可用时不交付入口', async () => {
    const f = fixture()
    f.quotaAccountRevision.mockReturnValueOnce(1).mockReturnValue(2)
    expect(await f.server.entry(f.session)).toBeNull()
    f.quotaAccountRevision.mockImplementationOnce(() => {
      throw new Error(secret)
    })
    expect(await f.server.entry(f.session)).toBeNull()
    expect(f.readSessionQuota).not.toHaveBeenCalled()
    const { call } = await f.connect()
    expect((await call()).error).toBe(false)
  })

  it('自有查询中换源或重新登录，不交付旧快照', async () => {
    const f = fixture()
    const { call } = await f.connect()
    expect((await call()).error).toBe(false)
    f.readSessionQuota.mockImplementationOnce(async () => {
      f.session.provider = custom
      return f.quota
    })
    expect(await call()).toEqual(denied)
    f.session.provider = null
    f.readSessionQuota.mockImplementationOnce(async () => {
      f.quotaAccountRevision.mockReturnValue(2)
      return f.quota
    })
    expect(await call()).toEqual(denied)
    expect(await call()).toEqual(denied)
    expect(f.readSessionQuota).toHaveBeenCalledTimes(3)
  })

  it('拒绝远程、Dot、归档、损坏线路、跨工作区、移除和断开的会话', async () => {
    const f = fixture()
    const { list, call } = await f.connect()
    for (const patch of [
      { id: 'remote~id' },
      { projectId: 'remote~project' },
      { delegationParentId: 'remote~id' },
      { engine: 'dot' },
      { platform, provider: custom },
      { platform: { ...platform, account: '' } },
      { provider: { id: '' } },
      { archivedAt: 1 },
      { branch: { copyRemoved: true } },
      { createdAt: 2 },
      { cwd: '/other' },
      { extraDirs: ['/other'] },
      { projectId: 'other' },
    ]) {
      const record = { ...f.session, ...patch } as SessionRecord
      expect(await f.server.entry(record)).toBeNull()
      f.executionRecord.mockReturnValue(record)
      expect(await call()).toEqual(denied)
    }
    f.executionRecord.mockReturnValue(f.session)
    f.records.clear()
    expect(await list()).toEqual([])
    expect(await call()).toEqual(denied)
    f.ctx.engine = null
    expect(await call()).toEqual(denied)
    expect(f.readSessionQuota).not.toHaveBeenCalled()
  })

  it('子会话只读自己的来源，父频道限制、隔离、状态不明或父记录缺失时拒绝', async () => {
    const f = fixture({ delegationParentId: 'parent' })
    const parent = { ...f.session, id: 'parent', delegationParentId: undefined, platform }
    f.records.set(parent.id, parent)
    const { call, list } = await f.connect()
    expect(await call()).toMatchObject({ data: { source: 'self' } })
    expect(f.readSessionQuota).toHaveBeenCalledWith(f.session.id, false)
    expect(f.accountEpoch).not.toHaveBeenCalled()
    expect(f.accountSnapshot).not.toHaveBeenCalled()
    for (const restriction of [{ isolated: true, tools: null }, { tools: { mode: 'only', ids: [] } }]) {
      f.sessionMember.mockImplementation(id => (id === 'parent' ? { memberId: 'm', ...restriction } : null))
      expect(await f.server.entry(f.session)).toBeNull()
      expect(await call()).toEqual(denied)
    }
    f.sessionMember.mockImplementation(() => {
      throw new Error(secret)
    })
    expect(await list()).toEqual([])
    expect(await call()).toEqual(denied)
    f.sessionMember.mockReturnValue(null)
    f.records.delete(parent.id)
    expect(await call()).toEqual(denied)
    f.ctx.channels = null
    expect(await f.server.entry(f.session)).toBeNull()
    expect(f.readSessionQuota).toHaveBeenCalledTimes(1)
  })

  it('平台刷新超时不交付快照，后续调用仍可使用', async () => {
    const f = fixture({ platform })
    const { call } = await f.connect()
    const timer = new AbortController()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms === 15_000 ? timer.signal : timeout(ms)))
    f.refreshAccountIfStale.mockReturnValueOnce(new Promise<void>(() => {}))
    const pending = call()
    await vi.waitFor(() => expect(f.refreshAccountIfStale).toHaveBeenCalledOnce())
    timer.abort()
    expect(await pending).toEqual(denied)
    vi.restoreAllMocks()
    expect((await call()).error).toBe(false)
  })

  it('关闭立即中断挂起读取，不再签发入口', async () => {
    const f = fixture()
    const { call } = await f.connect()
    f.readSessionQuota.mockReturnValue(new Promise(() => {}))
    const pending = call().catch(() => null)
    await vi.waitFor(() => expect(f.readSessionQuota).toHaveBeenCalledOnce())
    f.server.close()
    expect(await pending).toBeNull()
    expect(await f.server.entry(f.session)).toBeNull()
  })
})
