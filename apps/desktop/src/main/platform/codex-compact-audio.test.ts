import { once } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { setLogSink } from '@pixelsky/engine'
import type { SessionRecord } from '@pixelsky/protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import { codexBody, fullBody } from './codex-body'
import { compactToolAudio, isLargeCompaction } from './codex-compact-audio'
import { platformGateway } from './gateway'

const TURN_METADATA = 'x-codex-turn-metadata'
const mib = 1024 * 1024
const model = 'gpt-6.3-astra'
const matches = (value: unknown) => value === model
const compact = JSON.stringify({ request_kind: 'compaction' })
const turn = JSON.stringify({ request_kind: 'turn' })
const client_metadata = { [TURN_METADATA]: compact }
const audio = { type: 'input_audio', audio_url: 'data:audio/wav;base64,AQID+/==' }
const text = { type: 'input_text', text: '继续🎧\\" } ] [ { ' + JSON.stringify(audio), __range: [1, 2] }
const image = { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(1024) }
const user = { type: 'message', role: 'user', content: [text, audio, image] }
const output = (parts: unknown[]) => ({ type: 'function_call_output', call_id: '1', output: parts })
const bytes = (input: unknown[]) => Buffer.from(JSON.stringify({ model, input }))

it.each([
  undefined,
  null,
  42,
  [compact],
  {},
  '',
  '{',
  'null',
  'compaction',
  '"compaction"',
  turn,
  '{"request_kind":"Compaction"}',
  '{"request_kind":["compaction"]}',
  '{"nested":' + compact + '}',
  '[' + compact + ']',
])('缺头、非字符串、非法或非顶层压缩标志都无效 %#', value => {
  expect(isLargeCompaction(64 * mib, { [TURN_METADATA]: value })).toBe(false)
})

it('需要精确的协议标志、匹配的请求模型，正文有冲突或损坏时不改写', async () => {
  expect(isLargeCompaction(32 * mib, client_metadata)).toBe(false)
  expect(isLargeCompaction(32 * mib + 1, client_metadata)).toBe(true)
  expect(isLargeCompaction(64 * mib, {})).toBe(false)
  const input = [output([audio])]
  expect(await compactToolAudio(bytes(input), () => false)).toBeNull()
  for (const flag of [turn, 'invalid', null, { request_kind: 'turn' }]) {
    const body = { model, input, client_metadata: { [TURN_METADATA]: flag } }
    expect(await compactToolAudio(Buffer.from(JSON.stringify(body)), matches)).toBeNull()
  }
})

it('只替换直接工具输出，原样保留用户原音、转义、缩进、同名字段和相邻对象', async () => {
  const call = { type: 'function_call', name: 'other', call_id: '1', arguments: JSON.stringify(audio) }
  const clip = { ...audio, __range: [0, 3] }
  const current = { ...audio, audio_url: audio.audio_url + 'not-a-clip' }
  const input = [
    user,
    call,
    output([text, clip, image, clip, clip, text, current]),
    { type: 'custom_tool_call', name: 'exec', call_id: '2' },
    { ...output([clip, { nested: audio }, text]), type: 'custom_tool_call_output', call_id: '2' },
  ]
  const request = { model, input, reasoning: { effort: 'persistent' }, client_metadata, __range: [0, 1], extra: audio }
  const encode = (replacement: unknown) =>
    JSON.stringify(request, (_, value) => (value === clip ? replacement : value), 2)
      .replaceAll('input_audio', 'input_\\u0061udio')
      .replaceAll('audio_url', 'audio_\\u0075rl')
      .replaceAll('+/', '+\\/')
      .replaceAll('function_call_output', 'function_call_\\u006futput')
  const original = encode(clip)
  const source = Buffer.from(original)
  const reduced = (await compactToolAudio(source, matches))!
  expect(reduced.count).toBe(4)
  expect(source.toString()).toBe(original)
  const parsed = JSON.parse(reduced.bytes.toString())
  const placeholder = parsed.input[2].output[1]
  expect(placeholder).toEqual({ type: 'input_text', text: expect.stringMatching(/audio omitted.*re-read/i) })
  expect(reduced.bytes.toString()).toBe(encode('CLIP').replaceAll('"CLIP"', JSON.stringify(placeholder)))
})

it('用户、声明、示例、字符串、伪类型和无效音频均不改写', async () => {
  const input = [
    user,
    { ...user, role: 'assistant' },
    { ...output([audio]), type: 'function_call' },
    { ...output([]), output: JSON.stringify([audio]) },
    output([
      text,
      { nested: audio },
      { ...audio, type: 'audio' },
      image,
      { ...audio, audio_url: 'data:audio/wav;base64,AB=C' },
    ]),
  ]
  const source = Buffer.from(
    JSON.stringify({ model, input, tools: [output([audio])], metadata: { input: [output([audio])] } }),
  )
  expect(await compactToolAudio(source, matches)).toBeNull()
})

it('原文损坏或转义无效，不用占位修复错误', async () => {
  const source = bytes([output([audio])])
  for (const fragment of ['\n', '\0', '\\x', '\\uZZZZ', '"bad', 'A'.repeat(20_000) + '\\x']) {
    const invalid = Buffer.from(source.toString().replace('AQID', fragment))
    expect(await compactToolAudio(invalid, matches)).toBeNull()
    await expect(codexBody(invalid, invalid.length)).rejects.toThrow(SyntaxError)
  }
  source[source.indexOf('AQID')] = 0xff
  expect(await compactToolAudio(source, matches)).toBeNull()
})

it('按改写后的字节数判断上限，超限文字不获额外额度，混合图片仍按旧顺序删图', async () => {
  const permit = vi.fn(matches)
  const reduced = (await compactToolAudio(bytes([output([text, audio, image, image])]), matches))!.bytes
  expect((await codexBody(reduced, reduced.length, permit))?.dropped).toBe(0)
  const result = (await codexBody(reduced, reduced.length - 1, permit))!
  expect(result.dropped).toBe(1)
  expect(JSON.parse(result.body.toString()).input[0].output.slice(-2)).toEqual([
    expect.objectContaining({ type: 'input_text' }),
    image,
  ])
  expect(await codexBody(reduced, 1, permit)).toBeNull()
  expect(permit).not.toHaveBeenCalled()
  const withUser = (await compactToolAudio(bytes([user, output([audio])]), matches))!.bytes
  const allowed = (await codexBody(withUser, withUser.length - 1, permit))!
  expect(permit).toHaveBeenCalledWith(model)
  expect(fullBody(allowed.body, allowed.parsed).input).toEqual([user, expect.anything()])
})

it('32 次 exec 共 107 段音频和 284 条文字，分片处理后只保留用户音频，摘要不占大包额度', async () => {
  const clip = { ...audio, audio_url: 'data:audio/mpeg;base64,' + 'A'.repeat(628080) }
  const message = { ...user, content: [{ ...audio, audio_url: 'data:audio/ogg;base64,' + 'Z'.repeat(512 * 1024) }] }
  const input: unknown[] = [message]
  let texts = 0
  for (let i = 0; i < 32; i++) {
    const call_id = String(i)
    const parts: unknown[] = Array.from({ length: i < 28 ? 9 : 8 }, () => ({
      type: 'input_text',
      text: String(texts++) + '长'.repeat(900),
    }))
    for (let k = 0; k < (i < 30 ? (i % 6) + 1 : 1); k++) parts.splice(k * 2, 0, clip)
    input.push(
      { type: 'custom_tool_call', name: 'exec', call_id },
      { type: 'custom_tool_call_output', call_id, output: parts },
    )
  }
  const source = Buffer.from(JSON.stringify({ model, input, client_metadata }))
  expect(source.length).toBeGreaterThan(64 * mib)
  expect(source.length).toBeLessThan(66 * mib)
  let yielded = false
  setImmediate(() => {
    yielded = true
  })
  const result = (await compactToolAudio(source, matches))!
  expect(yielded).toBe(true)
  expect(result.count).toBe(107)
  expect(result.bytes.length).toBeLessThan(2 * mib)
  const permit = vi.fn(matches)
  const checked = (await codexBody(result.bytes, 64 * mib, permit))!
  expect(permit).not.toHaveBeenCalled()
  const parsed = JSON.parse(checked.body.toString())
  expect(parsed.input[0].content[0].audio_url === message.content[0].audio_url).toBe(true)
  const outputParts = parsed.input.flatMap((item: { output?: unknown[] }) => item.output ?? [])
  expect(outputParts.every((part: { type: string }) => part.type === 'input_text')).toBe(true)
  expect(outputParts.filter((part: { text: string }) => part.text.endsWith('长')).length).toBe(284)
})

it('引号和 Unicode 转义跨分片时保留长文本，合法音频可以替换，坏音频原样留在相邻位置', async () => {
  const prefix = '{"model":"' + model + '","note":"'
  const note = 'x'.repeat(mib - prefix.length - 1) + '\\"}]🎧'
  const url = 'data:audio\\/wav;base64,'
  const escaped = url + 'Q'.repeat(mib - url.length - 2) + '\\u0041' + 'Q'.repeat(50)
  const clip = '{"type":"input_audio","audio_url":"' + escaped + '"}'
  const wrong = clip.replace('\\u0041', '\\u003F')
  const raw = prefix + note + '","input":[{"output":[' + clip + ',' + wrong + '],"type":"custom_tool_call_output"}]}'
  const result = (await compactToolAudio(Buffer.from(raw), matches))!
  expect(result.count).toBe(1)
  const parsed = JSON.parse(result.bytes.toString())
  const original = JSON.parse(raw)
  expect(parsed.note === original.note).toBe(true)
  expect(parsed.input[0].output[1].audio_url === original.input[0].output[1].audio_url).toBe(true)
  expect(parsed.input[0].output[0].type).toBe('input_text')
})

it('重复字段以 JSON 最终值为准，索引过大时回退检查原包', async () => {
  const part = JSON.stringify(audio)
  const raw =
    '{"model":"' +
    model +
    '","input":[{"type":"function_call_output","output":[' +
    part +
    '],"output":[' +
    part +
    ']}]}'
  const reduced = (await compactToolAudio(Buffer.from(raw), matches))!
  expect(reduced.count).toBe(1)
  expect(reduced.bytes.toString().includes('"output":[' + part + ']')).toBe(true)
  const padded = Buffer.from(' '.repeat(8 * mib) + raw)
  expect(await compactToolAudio(padded, matches)).toBeNull()
  const original = (await codexBody(padded, padded.length))!
  expect(original.body.toString() === padded.toString()).toBe(true)
})

// 用同一份合成原包验证摘要和普通轮的计费、错误处理与重发策略，不打开端口。
function gatewayFixture() {
  const record = { id: 's', engine: 'codex', model, platform: { account: 'offline', groupId: '1' } } as SessionRecord
  const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('ok'))
  const track = vi.fn()
  const server = platformGateway({
    sessions: new Map([['s', { recordId: 's', secret: 'fixture' }]]),
    record: () => record,
    account: () => 'offline',
    fetch: send,
    requestContext: () => track,
    reservationRetry: { windowMs: 20_000, delayMs: 1 },
  })
  const [before, after] = JSON.stringify({
    model,
    input: [user, output([{ ...audio, audio_url: 'data:audio/wav;base64,<pad>' }])],
  }).split('<pad>')
  const body = Buffer.alloc(64 * mib + 4096, 'A')
  body.write(before)
  body.write(after, body.length - Buffer.byteLength(after))
  const post = async (flag = compact, cancel?: AbortSignal) => {
    const request = Object.assign(Readable.from([body]), {
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: 'Bearer fixture', [TURN_METADATA]: flag },
    })
    const response = Object.assign(new PassThrough(), { writeHead: vi.fn().mockReturnThis() })
    cancel?.addEventListener('abort', () => response.emit('close'), { once: true })
    const chunks: Buffer[] = []
    response.on('data', chunk => chunks.push(chunk))
    const done = once(response, 'finish')
    server.emit('request', request, response)
    await done
    return { status: response.writeHead.mock.calls[0][0], text: Buffer.concat(chunks).toString() }
  }
  return { send, post, record, track }
}

it('改写后 413 丢弃回显且不冷却大包，转发异常也不记录用户文字和原音', async () => {
  const { send, post } = gatewayFixture()
  const logs: unknown[] = []
  setLogSink({ enabled: () => true, write: (...args) => logs.push(args) })
  onTestFinished(() => setLogSink(null))
  const marker = 'synthetic-private-text ' + audio.audio_url
  const echo = Response.json({ error: { message: marker } }, { status: 413 })
  const cancel = vi.spyOn(echo.body!, 'cancel')
  send.mockResolvedValueOnce(echo)
  const response = await post()
  expect(response.status).toBe(200)
  expect(response.text).toContain('context_length_exceeded')
  expect(send).toHaveBeenCalledTimes(1)
  expect(String(send.mock.calls[0][1].body).length).toBeLessThan(4096)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect((await post(turn)).text).toBe('ok')
  send.mockRejectedValueOnce(new Error(marker))
  expect((await post()).status).toBe(502)
  expect(send).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(logs).includes('synthetic-private-text')).toBe(false)
  expect(JSON.stringify(logs).includes(audio.audio_url)).toBe(false)
})

it('刚取消过请求，减负摘要遇到 403 预留冲突也不重投，记账期间变更目标则不发', async () => {
  const { send, post, record, track } = gatewayFixture()
  const controller = new AbortController()
  send.mockImplementationOnce(async (_, init) => {
    controller.abort()
    init.signal!.throwIfAborted()
    return new Response('ok')
  })
  await post(turn, controller.signal)
  send.mockResolvedValueOnce(Response.json({ error: { message: 'insufficient balance' } }, { status: 403 }))
  expect((await post()).status).toBe(403)
  expect(send).toHaveBeenCalledTimes(2)
  expect(track).toHaveBeenCalledTimes(2)
  track.mockImplementationOnce(() => {
    record.model = 'other'
  })
  expect((await post()).status).toBe(403)
  expect(send).toHaveBeenCalledTimes(2)
})
