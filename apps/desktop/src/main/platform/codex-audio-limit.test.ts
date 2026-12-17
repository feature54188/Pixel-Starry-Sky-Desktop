import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
import type { SessionRecord } from '@pixelsky/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { ResolvedProvider } from '../core/providers/store'
import { audioRoute, CodexAudioLimit } from './codex-audio-limit'
import { BODY_LIMIT, CODEX_AUDIO_BODY_LIMIT, CODEX_REVIEW_MODEL, platformGateway } from './gateway'

const model = 'gpt-6.3-astra'
const platform = { account: 'offline', groupId: '1' }
const failed =
  'event: response.failed\r\ndata: {"type":"response.failed","response":{"error":{"code":"context_length_exceeded"}}}\r\n\r\n'
const completed = 'event: response.completed\ndata: {"type":"response.completed"}\n\n'
const sse = (data: string) => new Response(data, { headers: { 'Content-Type': 'text/event-stream' } })
afterEach(() => vi.restoreAllMocks())

it('按账号、分组、接口 ID 和地址区分线路，状态只存摘要', () => {
  const provider = { id: 'test', baseUrl: 'http://127.0.0.1:1/v1' }
  const routes = [
    audioRoute({ platform }, null),
    audioRoute({ platform: { ...platform, account: 'b' } }, null),
    audioRoute({ platform: { ...platform, groupId: '2' } }, null),
    audioRoute({}, provider),
    audioRoute({}, { ...provider, id: 'other' }),
    audioRoute({}, { ...provider, baseUrl: provider.baseUrl + '/other' }),
  ]
  expect(new Set(routes).size).toBe(routes.length)
  for (const key of routes) expect(key).toMatch(/^[0-9a-f]{64}$/)
})

it('请求有期限，过期请求的迟到结果不会覆盖新请求，冷却 30 分钟', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
  const limits = new CodexAudioLimit()
  const pending = limits.begin('one')!
  expect(limits.begin('one')).toBeNull()
  const halfHour = 30 * 60_000
  clock.mockReturnValue(halfHour)
  const next = limits.begin('one')!
  pending.release()
  expect(limits.status('one')).toBe('pending')
  next.reject()
  next.release()
  clock.mockReturnValue(halfHour * 2 - 1)
  expect(limits.status('one')).toBe('limited')
  clock.mockReturnValue(halfHour * 2)
  expect(limits.status('one')).toBeNull()
})

it('路线容量满时不挤掉在途或冷却的路线，释放后可复用', () => {
  const limits = new CodexAudioLimit()
  const first = limits.begin('first')!
  for (let i = 1; i < 256; i++) limits.begin(String(i))!.reject()
  expect(limits.begin('new')).toBeNull()
  first.release()
  expect(limits.begin('new')).not.toBeNull()
  expect(limits.begin('1')).toBeNull()
})

it('SSE 跨行、跨块识别终止与超限，只对已收全却无终止的流暂停线路', async () => {
  const test = async (data: string) => {
    const limits = new CodexAudioLimit()
    const attempt = limits.begin('key')!
    await attempt.send(async () => sse(''), new AbortController().signal)
    for (const byte of Buffer.from(data)) attempt.observe(Buffer.of(byte))
    attempt.end()
    attempt.release()
    return limits.status('key')
  }
  const text = 'data: {"type":"response.output_text.delta","delta":"context_length_exceeded response.completed"}\n\n'
  for (const end of [
    completed.trimEnd(),
    'event: response.completed\r\ndata: {}\r\n\r\n',
    'data: {"type":"response.failed","response":{"error":{"code":"other"}}}\n\n',
    'data: {"type":"response.incomplete"}\n\n',
    'data: {"type":"error","code":"other"}\n\n',
    'data: [DONE]',
  ])
    expect(await test(text + end)).toBeNull()
  expect(await test(text)).toBe('unavailable')
  expect(await test('')).toBe('unavailable')
  const exact = ':' + 'x'.repeat(65535)
  expect(await test(exact)).toBe('unavailable')
  expect(await test(exact + '\n\n' + failed)).toBeNull()
  expect(await test(failed.trimEnd())).toBe('limited')
  expect(
    await test(
      ': 心跳\n\ndata: {"type":"response.created"}\n\n' + failed.replace(',"response"', ',\r\ndata: "response"'),
    ),
  ).toBe('limited')
})

const small = (requested = model, data = 'AQID') =>
  Buffer.from(
    JSON.stringify({
      model: requested,
      stream: true,
      reasoning: { effort: 'persistent' },
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '听音🎧' },
            { type: 'input_audio', audio_url: 'data:audio/wav;base64,' + data },
          ],
        },
      ],
    }),
  )

// 共用一份只读合成请求。用 Node 的 request 事件驱动实际网关，不需要打开端口。
function paddedAudio(size: number, requested = model) {
  const template = small(requested, '')
  const bytes = Buffer.alloc(size, 'A')
  const end = template.indexOf('base64,') + 'base64,'.length
  template.copy(bytes, 0, 0, end)
  template.copy(bytes, end + size - template.length, end)
  return bytes
}

const large = paddedAudio(BODY_LIMIT + 1)

function fixture(custom = false) {
  const provider: ResolvedProvider = {
    id: 'p',
    name: 'offline',
    protocol: 'responses',
    baseUrl: 'http://127.0.0.1:1/v1',
    auth: 'bearer',
    apiKey: 'fixture',
    headers: {},
    headerNames: [],
    smallModel: null,
    template: 'openai',
    models: [{ id: model }],
    modelFallback: true,
    createdAt: 0,
    updatedAt: 0,
  }
  const record = {
    id: 's',
    engine: 'codex',
    model,
    ...(custom ? { provider: { id: provider.id } } : { platform: { ...platform } }),
  } as SessionRecord
  const tracked = vi.fn<(id: string, model: string, chargeId?: string) => void | Promise<void>>()
  const account = vi.fn(() => record.platform?.account ?? null)
  const send = vi.fn(async (_url: string, _init: RequestInit) => sse(completed))
  const server = platformGateway({
    sessions: new Map([['s', { recordId: 's', secret: 'test' }]]),
    record: () => record,
    provider: () => provider,
    account,
    requestContext: () => tracked,
    fetch: send,
    upstream: send,
    reviewRoute: () => ({ kind: 'custom', providerId: provider.id, model }),
    reviewModel: () => 'gpt-review',
    routeModels: async () => [model, 'gpt-review'],
    reservationRetry: { windowMs: 20_000, delayMs: 1 },
  })
  const postRaw = async (bytes = large, split = false, cancel?: AbortSignal) => {
    const request = Object.assign(Readable.from(split ? Array.from(bytes, b => Buffer.of(b)) : [bytes]), {
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: 'Bearer test' },
    })
    const response = Object.assign(new PassThrough(), { writeHead: vi.fn().mockReturnThis() })
    cancel?.addEventListener('abort', () => response.emit('close'), { once: true })
    const chunks: Buffer[] = []
    response.on('data', chunk => chunks.push(chunk))
    const done = once(response, 'finish')
    server.emit('request', request, response)
    await done
    expect(response.writeHead).toHaveBeenCalledTimes(1)
    const [status, headers] = response.writeHead.mock.calls[0]
    return { status, headers: new Headers(headers), body: Buffer.concat(chunks) }
  }
  const post = async (...args: Parameters<typeof postRaw>) => {
    const { status, body } = await postRaw(...args)
    return { status, text: body.toString() }
  }
  return { server, post, postRaw, send, record, provider, tracked, account }
}

it.each(['分片解析', '异步记账'])('%s 中途账号切换，不发送大包且原账号可立即再次使用', async phase => {
  const { post, send, tracked, account } = fixture()
  const switchAccount = async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    account.mockReturnValue('other')
  }
  if (phase === '异步记账') tracked.mockImplementationOnce(switchAccount)
  const result = post()
  if (phase === '分片解析') await switchAccount()
  const response = await result
  expect(response.status).toBe(401)
  expect(JSON.parse(response.text).error.type).toBe('authentication_error')
  expect(tracked).toHaveBeenCalledTimes(phase === '异步记账' ? 1 : 0)
  expect(send).not.toHaveBeenCalled()
  account.mockReturnValue(platform.account)
  expect((await post()).text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([{ ...platform, account: 'other' }, { ...platform, groupId: '2' }, null])(
  '记账期间记录与登录账号或分组变更也不能转给新目标 %#',
  async target => {
    const { post, record, tracked, send } = fixture()
    tracked.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setImmediate(resolve))
      record.platform = target
    })
    expect((await post()).status).toBe(401)
    expect(send).not.toHaveBeenCalled()
  },
)

it.each([true, false])(
  'SSE 只有 response.created 后正常 EOF，原样转发，60 秒内阻止再次上传，自定义 %s',
  async custom => {
    const { post, send } = fixture(custom)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
    const created = 'event: response.created\r\ndata: {"type":"response.created"}\r\n\r\n'
    send.mockResolvedValueOnce(sse(created))
    expect(await post()).toEqual({ status: 200, text: created })
    clock.mockReturnValue(59_999)
    const retry = await post()
    expect(retry.status).toBe(400)
    expect(JSON.parse(retry.text).error.code).toBe('audio_route_unavailable')
    expect(send).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(60_000)
    expect((await post()).text).toBe(completed)
  },
)

it('大包的非法 UTF-8 不能被替换字符扩容后发出，原线路保持可用', async () => {
  const { post, send, tracked } = fixture()
  const bytes = paddedAudio(CODEX_AUDIO_BODY_LIMIT)
  bytes[bytes.indexOf('听音')] = 0xff
  expect((await post(bytes)).status).toBe(400)
  expect(send).not.toHaveBeenCalled()
  expect(tracked).not.toHaveBeenCalled()
  expect((await post()).text).toBe(completed)
})

it('逐字节切块时保留中文、音频和计费关联 ID，非法 JSON、模型不符都不外发', async () => {
  const { post, send, tracked } = fixture()
  const charge = '00000000-0000-0000-0000-000000000001'
  send.mockResolvedValueOnce(new Response('ok', { headers: { 'x-client-request-id': charge } }))
  expect((await post(small(), true)).status).toBe(200)
  expect(String(send.mock.calls[0][1].body)).toBe(small().toString())
  const id = new Headers(send.mock.calls[0][1].headers).get('X-Client-Request-ID')
  expect(tracked.mock.calls).toEqual([
    [id, model],
    [id, model, charge],
  ])
  expect((await post(small().subarray(0, -1), true)).status).toBe(400)
  expect((await post(Buffer.alloc(0))).status).toBe(400)
  expect((await post(Buffer.from('null'))).status).toBe(400)
  expect((await post(small('other'), true)).status).toBe(403)
  expect(send).toHaveBeenCalledTimes(1)
  expect(tracked).toHaveBeenCalledTimes(2)
})

it('跨站审核、接口兜底改写取完整音频，兜底到不支持 persistent 的模型时移除该强度', async () => {
  const { post, send, provider } = fixture()
  const review = small(CODEX_REVIEW_MODEL)
  await post(review)
  expect(send.mock.calls[0][0]).toBe(provider.baseUrl + '/responses')
  expect(JSON.parse(String(send.mock.calls[0][1].body))).toEqual(JSON.parse(small().toString()))
  const other = fixture(true)
  other.provider.models = [{ id: 'gpt-6.2-astra' }]
  await other.post(small())
  expect(JSON.parse(String(other.send.mock.calls[0][1].body))).toEqual({
    ...JSON.parse(small().toString()),
    model: 'gpt-6.2-astra',
    reasoning: {},
  })
  expect((await other.post()).text).toContain('context_length_exceeded')
  expect(other.send).toHaveBeenCalledTimes(1)
})

it('平台同路在途只发一次，另一分组照常，返回的 SSE 原样转发并触发本组冷却', async () => {
  const { post, send, record, tracked } = fixture()
  let respond!: (response: Response) => void
  let notify!: () => void
  const started = new Promise<void>(resolve => {
    notify = resolve
  })
  send.mockImplementationOnce(() => {
    notify()
    return new Promise<Response>(resolve => {
      respond = resolve
    })
  })
  const first = post()
  await started
  const busy = await post()
  expect(busy.status).toBe(400)
  expect(JSON.parse(busy.text).error).toMatchObject({ type: 'invalid_request_error', code: 'audio_route_busy' })
  expect(busy.text).toContain('正在处理')
  expect(busy.text).not.toContain('context_length_exceeded')
  expect(send).toHaveBeenCalledTimes(1)
  record.platform = { ...platform, groupId: '2' }
  expect((await post()).text).toBe(completed)
  record.platform = platform
  respond(sse(failed))
  expect((await first).text).toBe(failed)
  expect((await post()).text).toContain('context_length_exceeded')
  expect((await post(small())).text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(3)
  expect(tracked.mock.calls.map(call => call[1])).toEqual([model, model, model])
})

it.each([413, 408, 502, 401, 429])('自定义上游 %i 只发一次，不把其它错误翻成超限', async status => {
  const { post, send, provider } = fixture(true)
  send.mockResolvedValueOnce(new Response('refused', { status }))
  const first = await post()
  if (status === 413) expect(first.text).toContain('context_length_exceeded')
  else expect(first).toEqual({ status, text: 'refused' })
  expect(send).toHaveBeenCalledTimes(1)
  const cool = [413, 408, 502].includes(status)
  const retry = await post()
  if (status === 413) expect(retry.text).toContain('context_length_exceeded')
  else if (cool) {
    expect(retry.status).toBe(400)
    expect(JSON.parse(retry.text).error.code).toBe('audio_route_unavailable')
    expect(retry.text).toContain('稍后重试')
    expect(retry.text).not.toMatch(/context_length_exceeded|refused/)
  } else expect(retry.text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(cool ? 1 : 2)
  provider.baseUrl += '/changed'
  expect((await post()).text).toBe(completed)
})

it.each([true, false])('上游连接超时后只对本路大包冷却，自定义 %s', async custom => {
  const { post, send } = fixture(custom)
  send.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
  expect((await post()).status).toBe(502)
  const retry = await post()
  expect(retry.status).toBe(400)
  expect(JSON.parse(retry.text).error.code).toBe('audio_route_unavailable')
  expect(retry.text).not.toContain('context_length_exceeded')
  expect((await post(small())).text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(2)
})

it.each([true, false])('模拟 CLI 重试：502 后 60 秒内只回暂时故障，不重传、不误报超限，自定义 %s', async custom => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const { post, send, tracked } = fixture(custom)
  send.mockResolvedValueOnce(new Response('synthetic private detail', { status: 502 }))
  expect(await post()).toEqual({ status: 502, text: 'synthetic private detail' })
  for (const ms of [1, 500, 5000, 59_999]) {
    clock.mockReturnValue(1000 + ms)
    const retry = await post()
    expect(retry.status).toBe(400)
    expect(JSON.parse(retry.text).error).toMatchObject({
      type: 'invalid_request_error',
      code: 'audio_route_unavailable',
    })
    expect(retry.text).toContain('刚刚出错')
    expect(retry.text).not.toMatch(/context_length_exceeded|synthetic private detail/)
  }
  expect(send).toHaveBeenCalledTimes(1)
  expect(tracked).toHaveBeenCalledTimes(custom ? 0 : 1)
  expect((await post(small())).text).toBe(completed)
  expect((await post()).status).toBe(400)
  clock.mockReturnValue(61_000)
  expect((await post()).text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(3)
})

it('大包故障期间普通超限、超过 80 MiB 的音频和不同线路各按原规则处理', async () => {
  const { post, record, send } = fixture()
  send.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect((await post()).status).toBe(503)
  const bigger = paddedAudio(CODEX_AUDIO_BODY_LIMIT + 1)
  expect((await post(bigger)).text).toContain('80 MB')
  bigger.write('input_other', bigger.indexOf('input_audio'))
  expect((await post(bigger)).text).toContain('64 MB')
  record.platform = { ...platform, groupId: 'other' }
  expect((await post()).text).toBe(completed)
  record.platform = platform
  expect((await post()).status).toBe(400)
  expect(send).toHaveBeenCalledTimes(2)
})

it.each([false, true])('小包审核模型失败后回退使用完整音频，自定义 %s', async custom => {
  const { post, send, tracked, provider } = fixture(custom)
  provider.models.push({ id: 'gpt-review' })
  send.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
  expect((await post(small('gpt-review'))).text).toBe(completed)
  expect(send.mock.calls.map(([, init]) => String(init.body))).toEqual([
    small('gpt-review').toString(),
    small().toString(),
  ])
  expect(tracked.mock.calls.map(call => call[1])).toEqual(custom ? [] : ['gpt-review', model])
})

it('用户取消及时释放线路，紧接着 403 预留冲突不重发大包', async () => {
  const { post, send } = fixture()
  const controller = new AbortController()
  send.mockImplementationOnce(async (_, init) => {
    controller.abort()
    init.signal!.throwIfAborted()
    return sse(completed)
  })
  await post(large, false, controller.signal)
  expect(send.mock.calls[0][1].signal?.aborted).toBe(true)
  send.mockResolvedValueOnce(Response.json({ error: { message: 'insufficient balance' } }, { status: 403 }))
  expect((await post()).status).toBe(403)
  expect(send).toHaveBeenCalledTimes(2)
})

it('平台抛出登录失效回 401，后续大包可正常转发', async () => {
  const { post, send } = fixture()
  send.mockRejectedValueOnce(Object.assign(new Error('已退出'), { code: 'AUTH_EXPIRED' }))
  expect((await post()).status).toBe(401)
  expect((await post()).text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(2)
})

it('解析让出事件循环期间自定义模型变为需要兜底时不转发大包', async () => {
  const { post, send, provider } = fixture(true)
  const result = post()
  await new Promise<void>(resolve => setImmediate(resolve))
  provider.models = [{ id: 'other' }]
  expect((await result).text).toContain('context_length_exceeded')
  expect(send).not.toHaveBeenCalled()
})

it('超限说明按音频和普通请求区分，不占用线路或记费', async () => {
  const { post, send, tracked } = fixture()
  const bigger = paddedAudio(CODEX_AUDIO_BODY_LIMIT + 1)
  expect((await post(bigger)).text).toContain('80 MB')
  bigger.write('input_other', bigger.indexOf('input_audio'))
  expect((await post(bigger)).text).toContain('64 MB')
  expect(tracked).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect((await post()).text).toBe(completed)
})

const errorJson = (code: string) => JSON.stringify({ error: { message: '太长 context_length_exceeded', code } })

const chunked = (status: number, chunks: Uint8Array[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    }),
    { status, headers: { 'content-type': 'application/json', 'x-request-id': 'offline' } },
  )

function expectOverflow(result: { status: number; headers: Headers; body: Buffer }) {
  expect(result.status).toBe(200)
  expect(result.headers.get('content-type')).toContain('text/event-stream')
  const data = result.body.toString()
  expect(data).toMatch(/^event: response.failed\ndata: /)
  expect(JSON.parse(data.split('data: ')[1])).toMatchObject({
    type: 'response.failed',
    response: { status: 'failed', error: { code: 'context_length_exceeded' } },
  })
  expect(data).not.toContain('太长')
}

it.each([
  { status: 400, custom: true, code: 'context_length_exceeded' },
  { status: 400, custom: false, code: 'request_too_large' },
  { status: 422, custom: true, code: 'context_length_exceeded' },
  { status: 422, custom: false, code: 'request_too_large' },
])('HTTP $status 分块 JSON $code 兼容普通请求和大包，只冷却大包', async ({ status, custom, code }) => {
  const { post, postRaw, send } = fixture(custom)
  const json = Buffer.from(errorJson(code))
  for (const input of [Buffer.from(JSON.stringify({ model, input: '继续' })), large]) {
    send.mockResolvedValueOnce(
      chunked(
        status,
        Array.from(json, b => Buffer.of(b)),
      ),
    )
    const result = await postRaw(input)
    if (status === 400 && code === 'context_length_exceeded') {
      expect(result.status).toBe(400)
      expect(result.headers.get('x-request-id')).toBe('offline')
      expect(result.body.equals(json)).toBe(true)
    } else expectOverflow(result)
  }
  expect((await post()).text).toContain('context_length_exceeded')
  expect(send).toHaveBeenCalledTimes(2)
  expect((await post(small())).text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(3)
})

it.each([
  [400, ''],
  [400, errorJson('unsupported_audio')],
  [400, errorJson('invalid_request_error')],
  [400, errorJson('context_length_exceeded') + ' trailing'],
  [422, errorJson('request_too_large ')],
  [422, errorJson('unsupported_audio')],
  [422, '{"error":{"message":"request_too_large","code":["request_too_large"]}}'],
  [422, '{"metadata":{"error":{"code":"request_too_large"}}}'],
  [401, errorJson('context_length_exceeded')],
  [429, errorJson('request_too_large')],
] as const)('HTTP %i 的空体、普通错误、嵌套或无效 JSON 不冷却 %#', async (status, text) => {
  const { post, send } = fixture()
  send.mockResolvedValueOnce(new Response(text || null, { status }))
  expect(await post()).toEqual({ status, text })
  expect((await post()).text).toBe(completed)
  expect(send).toHaveBeenCalledTimes(2)
})

it.each([400, 422])('HTTP %i 恰好 64 KiB 能识别，多一个字节或 UTF-8 损坏就原样转发', async status => {
  const { post, postRaw, send } = fixture()
  const json = Buffer.alloc(65536, ' ')
  json.write(errorJson('request_too_large'))
  const broken = Buffer.from(json)
  broken[broken.indexOf('太')] = 0xff
  const over = Buffer.concat([json, Buffer.of(32)])
  for (const parts of [[broken], [over], [json, Buffer.of(32), Buffer.of(0, 255)]]) {
    send.mockResolvedValueOnce(chunked(status, parts))
    const result = await postRaw()
    expect(result.status).toBe(status)
    expect(result.headers.get('x-request-id')).toBe('offline')
    expect(result.body.equals(Buffer.concat(parts))).toBe(true)
  }
  send.mockResolvedValueOnce(chunked(status, [json.subarray(0, -1), json.subarray(-1)]))
  expectOverflow(await postRaw())
  expect((await post()).text).toContain('context_length_exceeded')
  expect(send).toHaveBeenCalledTimes(4)
})

it.each([400, 422])('非 Codex 的 Responses 不转换 HTTP %i 的结构化拒绝', async status => {
  const { post, record, send } = fixture()
  record.engine = 'pixel'
  const text = errorJson('request_too_large')
  send.mockResolvedValueOnce(new Response(text, { status }))
  expect(await post(small())).toEqual({ status, text })
  expect(send).toHaveBeenCalledTimes(1)
})

it('未知长度 422 超过 64 KiB 立即在回环连接发出原字节，不等上游关闭', async () => {
  const { server, send } = fixture()
  const prefix = Buffer.alloc(65536, ' ')
  prefix.write(errorJson('request_too_large'))
  let finish!: () => void
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(prefix)
      controller.enqueue(Buffer.of(32))
      finish = () => {
        controller.enqueue(Buffer.of(0xff))
        controller.close()
      }
    },
  })
  send.mockResolvedValueOnce(new Response(stream, { status: 422 }))
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const response = await fetch('http://127.0.0.1:' + port + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
      body: JSON.stringify({ model, input: '继续' }),
      signal: AbortSignal.timeout(3000),
    })
    expect(response.status).toBe(422)
    const reader = response.body!.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      received += value.length
      if (received === 65537) finish()
    }
    expect(Buffer.concat(chunks).equals(Buffer.concat([prefix, Buffer.of(32, 0xff)]))).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
