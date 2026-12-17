import { afterEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { ApprovalRequest, AutoReviewTarget, SessionRecord } from '@pixelsky/protocol'
import type { AppContext } from '../app/context'
import { platformFetch } from '../account/account'
import { routeModels } from '../platform/platform'
import { reviewToolApproval } from '../core/ai/approval-review'
import { reviewEngineApproval } from './approval-review'

vi.mock('../account/account', () => ({ platformFetch: vi.fn(), signedInEmail: () => 'owner@example.org' }))
vi.mock('../platform/platform', () => ({
  platformPixelApi: () => 'openai-responses',
  routeModels: vi.fn().mockResolvedValue(['gpt-5', 'claude-sonnet-4-6']),
  platformGroups: vi.fn().mockResolvedValue([
    { id: '7', rate_multiplier: 1, models: ['deepseek-v4'] },
    { id: '3', rate_multiplier: 0.2, models: ['deepseek-v4', 'gpt-5'] },
  ]),
}))
const request: ApprovalRequest = {
  requestId: 'test',
  itemId: null,
  kind: 'command',
  title: '运行命令',
  command: 'echo hi',
  alwaysScopes: [],
}
const model = 'review-model'
function setup(
  engine: SessionRecord['engine'],
  reviewModel: string | null = model,
  autoReviewTarget: AutoReviewTarget | null = null,
) {
  const oneShot = vi.fn().mockResolvedValue({ text: '{"decision":"allow"}' })
  const resolve = vi.fn()
  const ctx = {
    engine: { engineConfig: () => ({ codex: { autoReviewModel: reviewModel, autoReviewTarget } }), oneShot },
    providers: { resolve },
  } as unknown as AppContext
  const session = { engine, permissionMode: 'auto' } as SessionRecord
  return { ctx, session, oneShot, resolve }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('本机审核仅收到打码后的任务和操作，按连续字符长度处理边界', async () => {
  const { ctx, session, oneShot } = setup('claude', null)
  const short64 = 'Zg+/'.repeat(8)
  const long64 = short64 + 'Z'
  const url64 = 'g_7-'.repeat(9)
  const userText = ['12abCDef', '12abCDef0', short64, long64, url64, 'zz123456789zz'].join('\n')
  const expected = ['12abCDef', '**mask**', short64, '**mask**', '**mask**', 'zz**mask**zz'].join('\n')
  const operation = { ...request, command: 'echo "' + userText + '"' }
  await reviewEngineApproval(ctx, session, operation, userText)
  const prompt = oneShot.mock.calls[0][1].prompt as string
  expect(prompt).toContain(JSON.stringify(expected))
  expect(prompt).toContain(JSON.stringify('echo "' + expected + '"'))
  for (const secret of ['12abCDef0', long64, url64, '123456789']) expect(prompt).not.toContain(secret)
  expect(operation.command).toContain(long64)
})

it('送往接口的审核请求会打码嵌套字段和值，Base64 计入末尾填充', async () => {
  const { ctx, session } = setup('claude', 'gpt-5')
  session.platform = { account: 'owner@example.org', groupId: '25' }
  vi.mocked(platformFetch).mockResolvedValue(Response.json({ output_text: '{"decision":"deny"}' }))
  const atLimit = 'Z'.repeat(30) + '=='
  const aboveLimit = 'Z'.repeat(34) + '=='
  const field = 'g'.repeat(33)
  const operation = { ...request, input: { [field]: [atLimit, aboveLimit, 'A0123bC45'] } }
  expect(await reviewEngineApproval(ctx, session, operation, '检查 ' + aboveLimit)).toBe('deny')
  const { input } = JSON.parse(vi.mocked(platformFetch).mock.calls[0][1]!.body as string)
  expect(input).toContain(JSON.stringify({ '**mask**': [atLimit, '**mask**', '**mask**'] }))
  expect(input).toContain('检查 **mask**')
  for (const secret of [field, aboveLimit, 'A0123bC45']) expect(input).not.toContain(secret)
})

it('Claude 本机自动审核默认跟随会话模型，能读到代码块中的明确决定', async () => {
  const { ctx, session, oneShot } = setup('claude', null)
  oneShot.mockResolvedValue({ text: '```json\n{"decision":"deny"}\n```' })
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('deny')
  expect(oneShot).toHaveBeenCalledWith('claude', expect.objectContaining({ model: null }), expect.any(AbortSignal))
  session.model = 'sonnet'
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('deny')
  expect(oneShot).toHaveBeenLastCalledWith(
    'claude',
    expect.objectContaining({ model: 'sonnet' }),
    expect.any(AbortSignal),
  )
})

it('Claude 本机会话指定 GPT 审核模型时通过 Codex 调用，引擎失败交给用户', async () => {
  const { ctx, session, oneShot } = setup('claude', 'gpt-5')
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('allow')
  expect(oneShot).toHaveBeenCalledWith('codex', expect.objectContaining({ model: 'gpt-5' }), expect.any(AbortSignal))
  oneShot.mockRejectedValueOnce(new Error('not signed in'))
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toMatchObject({
    manualReason: expect.stringMatching(/调用.*失败/),
  })
  oneShot.mockResolvedValueOnce({ text: 'allow' })
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toMatchObject({
    manualReason: expect.stringContaining('有效决定'),
  })
  session.permissionMode = 'ask'
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBeNull()
  expect(oneShot).toHaveBeenCalledTimes(3)
})

it('Claude 走平台时，指定 GPT 审核走原分组的 Responses 接口', async () => {
  const { ctx, session, oneShot } = setup('claude', 'gpt-5')
  session.platform = { account: 'owner@example.org', groupId: '25' }
  vi.mocked(platformFetch).mockResolvedValue(Response.json({ output_text: '{"decision":"allow"}' }))
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('allow')
  expect(platformFetch).toHaveBeenCalledWith(
    '/v1/platform/responses',
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-PixelSky-Group': '25' }),
      body: expect.stringContaining('"model":"gpt-5"'),
    }),
  )
  expect(oneShot).not.toHaveBeenCalled()
})

it('Claude 按完整工具参数审查一次写入，显示用的差异不占审核额度', async () => {
  const { ctx, session, oneShot } = setup('claude', null)
  const content = 'one line of text\n'.repeat(550)
  const input = { file_path: 'notes.txt', content }
  const write: ApprovalRequest = {
    requestId: 'write',
    itemId: null,
    kind: 'file_change',
    title: '写入文件',
    alwaysScopes: [],
    toolName: 'Write',
    input,
    changes: [{ path: input.file_path, kind: 'add', newText: content, diff: '+' + content, added: 550, removed: 0 }],
  }
  expect(JSON.stringify(write.changes).length).toBeGreaterThan(16_000)
  expect(await reviewEngineApproval(ctx, session, write, 'write notes')).toBe('allow')
  const prompt = oneShot.mock.calls[0][1].prompt as string
  expect(prompt).toContain(JSON.stringify(input))
  expect(prompt).not.toContain('"diff"')
  write.input = { ...input, content: content.repeat(2) }
  expect(await reviewEngineApproval(ctx, session, write, 'write notes')).toMatchObject({
    manualReason: expect.stringContaining('16000'),
  })
  expect(oneShot).toHaveBeenCalledTimes(1)
})

it('Claude 自定义审核接口错误显示 HTTP 状态，不转发响应正文', async () => {
  const { ctx, session, resolve } = setup('claude')
  session.provider = { id: 'custom' }
  resolve.mockReturnValue({ protocol: 'anthropic', baseUrl: 'https://unit.test', apiKey: 'test', headers: {} })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private details', { status: 429 })))
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toEqual({
    manualReason: '自动审核接口返回 HTTP 429，请手动确认。',
  })
})

it('Claude 自定义线路没有显式模型时，默认使用接口配置的后台模型', async () => {
  const { ctx, session, resolve, oneShot } = setup('claude', null)
  session.provider = { id: 'custom' }
  resolve.mockReturnValue({
    protocol: 'anthropic',
    baseUrl: 'https://unit.test',
    apiKey: 'test',
    headers: {},
    models: [{ id: 'first' }, { id: 'review' }],
    smallModel: 'review',
  })
  const fetch = vi.fn().mockResolvedValue(Response.json({ content: [{ type: 'text', text: '{"decision":"deny"}' }] }))
  vi.stubGlobal('fetch', fetch)
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('deny')
  expect(fetch).toHaveBeenCalledWith(
    'https://unit.test/v1/messages',
    expect.objectContaining({
      body: expect.stringContaining('"model":"review"'),
    }),
  )
  expect(oneShot).not.toHaveBeenCalled()
})

it('Claude 自定义 API 开启模型兜底时使用接口的会话模型，关闭时保留指定审核模型', async () => {
  const { ctx, session, resolve } = setup('claude', 'gpt-5')
  session.model = 'deepseek-v4-pro'
  session.provider = { id: 'custom' }
  const received: unknown[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    received.push([req.url, body.model, req.headers['anthropic-version']])
    if (body.model !== session.model) return void res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        content: [{ type: 'text', text: '{"decision":"deny"}' }],
        stop_reason: 'end_turn',
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('本机测试接口没有端口')
    const provider = {
      baseUrl: 'http://127.0.0.1:' + address.port,
      protocol: 'anthropic',
      apiKey: 'test',
      headers: {},
      models: [{ id: 'deepseek-flash' }, { id: session.model }],
      modelFallback: true,
    }
    resolve.mockReturnValue(provider)
    expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('deny')
    provider.modelFallback = false
    expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toMatchObject({
      manualReason: expect.stringContaining('404'),
    })
    expect(received).toEqual([
      ['/v1/messages', session.model, '2023-06-01'],
      ['/v1/messages', 'gpt-5', '2023-06-01'],
    ])
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

it('Claude 在双协议平台分组跟随会话模型时使用 Messages', async () => {
  const { ctx, session } = setup('claude', null)
  session.platform = { account: 'owner@example.org', groupId: '25' }
  session.model = 'vendor-model'
  vi.mocked(platformFetch).mockImplementationOnce(async path =>
    path === '/v1/platform/messages'
      ? Response.json({ content: [{ type: 'text', text: '{"decision":"allow"}' }] })
      : new Response(null, { status: 404 }),
  )
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('allow')
  expect(platformFetch).toHaveBeenCalledWith(
    '/v1/platform/messages',
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-PixelSky-Group': '25' }),
      body: expect.stringContaining('"model":"vendor-model"'),
    }),
  )
})

it('Claude 指定的审核模型不在平台分组时，通过原分组的 Messages 审核', async () => {
  const { ctx, session } = setup('claude', 'gpt-5')
  session.model = 'deepseek-v4-pro'
  session.platform = { account: 'owner@example.org', groupId: '31' }
  vi.mocked(routeModels).mockResolvedValueOnce(['deepseek-flash', session.model])
  vi.mocked(platformFetch).mockResolvedValueOnce(
    Response.json({ content: [{ type: 'text', text: '{"decision":"deny"}' }] }),
  )
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('deny')
  expect(platformFetch).toHaveBeenCalledExactlyOnceWith(
    '/v1/platform/messages',
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-PixelSky-Group': '31' }),
      body: expect.stringContaining('"model":"deepseek-v4-pro"'),
    }),
  )
})

it.each(['pixel', 'antigravity'] as const)('uses the shared model with the local %s account', async engine => {
  const { ctx, session, oneShot } = setup(engine)
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('allow')
  expect(oneShot).toHaveBeenCalledWith(engine, expect.objectContaining({ model }), expect.any(AbortSignal))
  expect(platformFetch).not.toHaveBeenCalled()
})

it('Pi 的 OpenAI 平台线路使用 Responses 协议和原分组', async () => {
  const { ctx, session } = setup('pixel')
  session.platform = { account: 'owner@example.org', groupId: '25' }
  vi.mocked(platformFetch).mockResolvedValue(Response.json({ output_text: '{"decision":"deny"}', status: 'completed' }))
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('deny')
  expect(platformFetch).toHaveBeenCalledWith(
    '/v1/platform/responses',
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-PixelSky-Group': '25' }),
      body: expect.stringContaining('"model":"review-model"'),
    }),
  )
})

it('反重力自定义接口使用 Gemini 协议，截断的结果回退人工', async () => {
  const { ctx, session, resolve } = setup('antigravity')
  session.provider = { id: 'custom' }
  resolve.mockReturnValue({ protocol: 'gemini', baseUrl: 'https://unit.test', apiKey: 'test', headers: {} })
  const parts = [{ thought: true, text: 'thinking' }, { text: '{"decision":"allow"}' }]
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts }, finishReason: 'STOP' }] }))
    .mockResolvedValueOnce(
      Response.json({
        candidates: [{ content: { parts: [{ text: '{"decision":"al' }] }, finishReason: 'MAX_TOKENS' }],
      }),
    )
  vi.stubGlobal('fetch', fetch)
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toBe('allow')
  expect(fetch).toHaveBeenCalledWith(
    'https://unit.test/v1beta/models/review-model:generateContent',
    expect.objectContaining({
      headers: expect.objectContaining({ 'x-goog-api-key': 'test' }),
      redirect: 'error',
    }),
  )
  expect(await reviewEngineApproval(ctx, session, request, 'Print hi')).toMatchObject({
    manualReason: expect.stringContaining('截断'),
  })
})

it('选了平台模型时，本机会话和 Pi 也经平台线路审核，按倍率选线路，不用本机登录', async () => {
  for (const engine of ['pixel', 'claude', 'antigravity'] as const) {
    const { ctx, session, oneShot } = setup(engine, null, {
      source: 'platform',
      model: 'deepseek-v4',
      groupId: null,
      providerId: null,
    })
    vi.mocked(platformFetch).mockResolvedValueOnce(Response.json({ output_text: '{"decision":"allow"}' }))
    await expect(reviewEngineApproval(ctx, session, request, '运行测试')).resolves.toBe('allow')
    expect(oneShot).not.toHaveBeenCalled()
    const [path, init] = vi.mocked(platformFetch).mock.calls.at(-1)!
    expect(path).toBe('/v1/platform/responses')
    expect((init!.headers as Record<string, string>)['X-PixelSky-Group']).toBe('3')
    expect(JSON.parse(init!.body as string).model).toBe('deepseek-v4')
  }
})

it('平台会话选了自定义接口模型时直连该接口，不走会话线路', async () => {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      expect(req.url).toBe('/v1/chat/completions')
      expect(JSON.parse(body).model).toBe('qwen-max')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { content: '{"decision":"deny"}' }, finish_reason: 'stop' }] }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  try {
    const { ctx, session, resolve } = setup('codex', 'gpt-5', {
      source: 'custom',
      model: 'qwen-max',
      groupId: null,
      providerId: 'p1',
    })
    session.platform = { account: 'owner@example.org', groupId: '25' }
    resolve.mockReturnValue({
      id: 'p1',
      protocol: 'chat',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'k',
      auth: 'bearer',
      headers: {},
      models: [{ id: 'qwen-max' }],
    })
    await expect(reviewEngineApproval(ctx, session, request, '运行测试')).resolves.toBe('deny')
    expect(platformFetch).not.toHaveBeenCalled()
  } finally {
    server.close()
  }
})

it('选了本机 ChatGPT 授权时 Claude 会话用 Codex 单独问一次', async () => {
  const { ctx, session, oneShot } = setup('claude', null, {
    source: 'codex',
    model: 'gpt-5.5',
    groupId: null,
    providerId: null,
  })
  await expect(reviewEngineApproval(ctx, session, request, '运行测试')).resolves.toBe('allow')
  expect(oneShot.mock.calls[0][0]).toBe('codex')
  expect(oneShot.mock.calls[0][1].model).toBe('gpt-5.5')
})

it.each(['omp', 'dot'] as const)('%s 即使残留 auto 和审核目标也不调用审核模型', async engine => {
  const { ctx, session, oneShot } = setup(engine, model, {
    source: 'claude',
    model: null,
    groupId: null,
    providerId: null,
  })
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toBeNull()
  expect(oneShot).not.toHaveBeenCalled()
})

it('Codex 原生可审时不再外审，不兼容的授权交给指定引擎而不是旧审核模型', async () => {
  const own = { source: 'codex', model: 'gpt-5', groupId: null, providerId: null } as const
  const { ctx, session, oneShot } = setup('codex', 'old', own)
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toBeNull()
  expect(oneShot).not.toHaveBeenCalled()
  session.platform = { account: 'owner@example.org', groupId: '25' }
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toBe('allow')
  expect(oneShot).toHaveBeenCalledExactlyOnceWith(
    'codex',
    expect.objectContaining({ model: 'gpt-5' }),
    expect.any(AbortSignal),
  )
  expect(platformFetch).not.toHaveBeenCalled()
})

it.each(['inherit', 'custom'] as const)('标记为 %s 的子会话使用常规审核目标', async delegationPermission => {
  const target = { source: 'claude', model: 'gpt-5', groupId: null, providerId: null } as const
  const { ctx, session, oneShot } = setup('claude', 'gpt-5', target)
  session.delegationParentId = 'parent'
  session.delegationPermission = delegationPermission
  session.permissionMode = 'auto'
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toBe('allow')
  expect(oneShot).toHaveBeenCalledExactlyOnceWith(
    'claude',
    expect.objectContaining({ model: 'gpt-5' }),
    expect.any(AbortSignal),
  )
})

it('继承权限的 Codex 子会话使用原生审核时不重复外审', async () => {
  const own = { source: 'codex', model: 'gpt-5', groupId: null, providerId: null } as const
  const { ctx, session, oneShot } = setup('codex', 'gpt-5', own)
  session.delegationParentId = 'parent'
  session.delegationPermission = 'inherit'
  session.permissionMode = 'auto'
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toBeNull()
  expect(oneShot).not.toHaveBeenCalled()
})

it('旧子会话没有权限标记和审核目标时不能自动审核', async () => {
  const { ctx, session, oneShot } = setup('claude', 'gpt-5')
  session.delegationParentId = 'parent'
  session.permissionMode = 'auto'
  delete session.delegationPermission
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toMatchObject({
    manualReason: expect.any(String),
  })
  expect(oneShot).not.toHaveBeenCalled()
})

it('子会话没有共用目标、远程读取目标失败或接口失效时不改用原有线路', async () => {
  const { ctx, session, oneShot } = setup('claude', 'gpt-5')
  session.delegationParentId = 'parent'
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toMatchObject({ manualReason: expect.any(String) })
  expect(oneShot).not.toHaveBeenCalled()
  const route = vi.fn().mockResolvedValue('{"decision":"allow"}')
  const call = vi.fn()
  const target = vi.fn().mockRejectedValue(new Error('offline'))
  const remote = { ...session, delegationParentId: undefined, platform: { account: 'owner@example.org', groupId: '7' } }
  expect(await reviewToolApproval(ctx.engine!, remote, request, '执行', route, { target, call })).toMatchObject({
    manualReason: expect.stringContaining('手动确认'),
  })
  expect(route).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
  const missing = setup('claude', 'old', { source: 'custom', providerId: 'removed', groupId: null, model: 'chosen' })
  expect(await reviewEngineApproval(missing.ctx, remote, request, '执行')).toMatchObject({
    manualReason: expect.stringContaining('手动确认'),
  })
  expect(platformFetch).not.toHaveBeenCalled()
  expect(missing.oneShot).not.toHaveBeenCalled()
})

it.each([
  '{"decision":"allow"} {"decision":"deny"}',
  '{"decision":"deny","decision":"allow"}',
  '{"sample":{"decision":"allow"}}',
])('不从歧义回复中提取放行：%s', async text => {
  const { ctx, session, oneShot } = setup('claude')
  oneShot.mockResolvedValueOnce({ text })
  expect(await reviewEngineApproval(ctx, session, request, '执行')).toMatchObject({ manualReason: expect.any(String) })
})

it('Codex 尽量保留自带 auto_review：经网关的会话按目标转发，其余交给像素星空审核', async () => {
  const { codexReviewPlan, codexReviewRoute } = await import('./approval-review')
  const t = (source: AutoReviewTarget['source'], extra: Partial<AutoReviewTarget> = {}): AutoReviewTarget => ({
    source,
    model: 'm',
    groupId: null,
    providerId: null,
    ...extra,
  })
  const viaPlatform = { platform: { account: 'a', groupId: '7' }, provider: null }
  const own = { platform: null, provider: null }
  const providers = {
    resolve: (id: string) =>
      ({ responses: { protocol: 'responses', apiKey: 'k' }, chat: { protocol: 'chat', apiKey: 'k' } })[id] as never,
  }
  expect(codexReviewPlan(t('platform'), viaPlatform, providers)).toEqual({
    kind: 'native',
    model: 'pixelsky-auto-review',
  })
  expect(codexReviewPlan(t('custom', { providerId: 'responses' }), viaPlatform, providers).kind).toBe('native')
  expect(codexReviewPlan(t('platform', { model: 'claude-sonnet-4-6' }), viaPlatform, providers).kind).toBe('external')
  await expect(codexReviewRoute(t('platform', { model: 'missing' }))).rejects.toThrow('审核线路')
  expect(codexReviewPlan(t('custom', { providerId: 'chat' }), viaPlatform, providers).kind).toBe('external')
  expect(codexReviewPlan(t('claude'), viaPlatform, providers).kind).toBe('external')
  expect(codexReviewPlan(t('codex', { model: 'gpt-5.5-mini' }), own, providers)).toEqual({
    kind: 'native',
    model: 'gpt-5.5-mini',
  })
  expect(codexReviewPlan(t('platform'), own, providers).kind).toBe('external')
  await expect(codexReviewRoute(t('platform', { model: 'deepseek-v4' }))).resolves.toEqual({
    kind: 'platform',
    groupId: '3',
    model: 'deepseek-v4',
  })
  await expect(codexReviewRoute(t('custom', { providerId: 'p1' }))).resolves.toEqual({
    kind: 'custom',
    providerId: 'p1',
    model: 'm',
  })
})

it('文件路径按段打码：审核模型能看到要读写哪个文件，路径里像密钥的段仍打码', async () => {
  const { maskReviewText } = await import('../core/ai/approval-review')
  const read =
    'R=/c/Users/me/Documents/deepseek-harness/default-workspace/pixel-platform-check; cd $R; ' +
    'sed -n 262,300p apps/desktop/src/renderer/src/features/account/platform.ts'
  expect(maskReviewText(read)).toBe(read)
  const secretInPath = 'cat /tmp/' + 'Ab1'.repeat(12) + '/key.txt'
  expect(maskReviewText(secretInPath)).toBe('cat /tmp/**mask**/key.txt')
  expect(maskReviewText('git show 5511254f0f1e2d3c')).toBe('git show **mask**')
  // Base64 里的 / 不当路径：+ 和 / 混在一起的长串整串打码
  expect(maskReviewText('Zg+/'.repeat(8) + 'Z')).toBe('**mask**')
})

it('回复被截断但已经给出完整决定时照样采用，审核请求给推理模型留足输出', async () => {
  const { ctx, session } = setup('claude', 'claude-opus-5-5')
  session.platform = { account: 'owner@example.org', groupId: '25' }
  vi.mocked(platformFetch).mockResolvedValue(
    Response.json({
      content: [{ type: 'text', text: '{"decision":"allow","reason":"read-only"} The command only reads' }],
      stop_reason: 'max_tokens',
    }),
  )
  expect(await reviewEngineApproval(ctx, session, request, '运行测试')).toBe('allow')
  expect(JSON.parse(vi.mocked(platformFetch).mock.calls[0][1]!.body as string).max_tokens).toBe(1024)
  vi.mocked(platformFetch).mockResolvedValue(
    Response.json({ content: [{ type: 'text', text: '{"decision":"al' }], stop_reason: 'max_tokens' }),
  )
  expect(await reviewEngineApproval(ctx, session, request, '运行测试')).toEqual({
    manualReason: '自动审核模型的回复被截断，请手动确认。',
  })
})
