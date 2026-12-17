import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import type { SessionRecord } from '@pixelsky/protocol'
import { expect, it, onTestFinished } from 'vitest'
import { astra, audioGateway, custom, platform, tone } from '../engine/audio-fixtures.test-support'
import { BODY_LIMIT, CODEX_AUDIO_BODY_LIMIT } from './gateway'

type Source = typeof platform | typeof custom
type UpstreamStatus = 200 | 400 | 413
type Upstream = UpstreamStatus | ((body: Buffer) => UpstreamStatus | Response)
const platformTarget = '/v1/platform/responses'
const customTarget = 'http://127.0.0.1:1/v1/responses'
const metadataHeader = 'x-codex-turn-metadata'
const turn = JSON.stringify({ request_kind: 'turn' })
const compaction = JSON.stringify({ request_kind: 'compaction' })
const MiB = 1024 * 1024

async function startGateway(source: Source) {
  const record = { id: 'audio', engine: 'codex', model: astra, ...source } as SessionRecord
  // 各轮串行走同一个网关。只记录路由和字节比较结果，不累积大包或在断言失败时打印音频。
  const received: { url: string; group: string | null; unchanged: boolean }[] = []
  const threads: (string | null)[] = []
  let expected: Buffer
  let respond: Upstream
  const server = audioGateway(
    () => record,
    async (url, init) => {
      const body = typeof init.body === 'string' ? Buffer.from(init.body) : init.body
      if (!(body instanceof Uint8Array)) throw new TypeError('Unexpected request body')
      const headers = new Headers(init.headers)
      threads.push(headers.get('session_id'))
      received.push({ url, group: headers.get('X-PixelSky-Group'), unchanged: expected.equals(body) })
      const status =
        typeof respond === 'function' ? respond(Buffer.from(body.buffer, body.byteOffset, body.byteLength)) : respond
      if (status instanceof Response) return status
      if (status === 413) return Response.json({ error: { message: 'too large' } }, { status })
      if (status === 400) return Response.json({ error: { message: 'unsupported audio' } }, { status })
      return new Response('event: response.completed\ndata: {"type":"response.completed"}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  )
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`
  const post = (body: string | Buffer<ArrayBuffer>, upstream: Upstream = 200, metadata?: string) => {
    expected = typeof body === 'string' ? Buffer.from(body) : body
    respond = upstream
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer audio-test',
        'Content-Type': 'application/json',
        ...(metadata !== undefined && { [metadataHeader]: metadata, session_id: 'audio-thread' }),
      },
      body,
    })
  }
  return { post, received, record, threads }
}

const audio = (data: Buffer) => ({
  type: 'input_audio',
  audio_url: `data:audio/wav;base64,${data.toString('base64')}`,
})

function readAudio(id: string, part: ReturnType<typeof audio>) {
  const call = {
    type: 'function_call',
    namespace: 'mcp__pixelsky_audio',
    name: 'read_audio',
    arguments: '{"path":"tone.wav"}',
    call_id: id,
  }
  const result = {
    type: 'function_call_output',
    call_id: call.call_id,
    output: [{ type: 'input_text', text: 'mono' }, part],
  }
  return [call, result]
}

it.each([
  { source: platform, target: platformTarget },
  { source: custom, target: customTarget },
])('$target：首轮音频和 read_audio 的回传逐字节保留，上游拒绝时不降级为纯文本重试', async ({ source, target }) => {
  const { post, received } = await startGateway(source)
  const first = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '听音' }, audio(tone())] }
  const clip = tone()
  clip.fill(0, 44, 144)
  const [call, result] = readAudio('clip', audio(clip))
  const requests = [[first], [first, call, result], [first]]
  for (const [index, input] of requests.entries()) {
    const body = JSON.stringify({ model: astra, stream: true, input })
    const response = await post(body, index === 2 ? 400 : 200)
    expect(response.status).toBe(index === 2 ? 400 : 200)
    expect(await response.text()).toContain(index === 2 ? 'unsupported audio' : 'response.completed')
    expect(received.length).toBe(index + 1)
    expect(received[index].url).toBe(target)
    expect(received[index].unchanged, `第 ${index + 1} 次转发改变了请求体`).toBe(true)
  }
})

function longClip(bytes?: number) {
  const sample = tone()
  const wav = Buffer.concat([sample, ...Array<Buffer>(58).fill(sample.subarray(44))], bytes)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.writeUInt32LE(wav.length - 44, 40)
  return audio(wav)
}

function audioHistory() {
  // 复用同一段 14.75 秒的 WAV，107 次工具回传的音频本身就超过 64 MiB。
  const part = longClip()
  const history = Array.from({ length: 107 }, (_, i) => readAudio(`clip-${i}`, part)).flat()
  const user = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  const input = [user('Listen'), ...history, user('Continue')]
  return JSON.stringify({ model: astra, stream: true, input })
}

function sizedMessage(bytes: number, audioIn: 'content' | 'decoys' = 'content') {
  const part = audio(tone())
  const text = { type: 'input_text', text: (audioIn === 'content' ? '听音' : JSON.stringify(part)) + '<pad>' }
  const content = audioIn === 'content' ? [text, part] : [text]
  const input = [{ type: 'message', role: 'user', content }]
  const request = {
    model: astra,
    stream: true,
    input,
    ...(audioIn === 'decoys' && {
      metadata: { clip: part },
      tools: [{ type: 'function', name: 'example', parameters: { type: 'object', examples: [part] } }],
    }),
  }
  // 直接在字节缓冲区里填充文本，避免为含中文的 80 MiB 请求额外分配整份 UTF-16 字符串。
  // 保留缩进，使解析后重新序列化的请求也无法通过逐字节比较。
  const [prefix, suffix] = JSON.stringify(request, null, 1).split('<pad>')
  const body = Buffer.alloc(bytes, 'x')
  body.write(prefix)
  body.write(suffix, bytes - Buffer.byteLength(suffix))
  return body
}

async function expectTooLarge(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const sse = await response.text()
  expect(sse).toContain('event: response.failed')
  expect(JSON.parse(sse.split('data: ')[1])).toMatchObject({
    type: 'response.failed',
    response: { status: 'failed', error: { code: 'context_length_exceeded' } },
  })
}

async function expectCompleted(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  expect(await response.text()).toContain('event: response.completed')
}

it('Codex Astra 自定义接口：107 段 read_audio 原样转发一次，成功后超过 80 MiB 仍在本机拒绝', async () => {
  const { post, received } = await startGateway(custom)
  const body = Buffer.from(audioHistory())
  expect(body.length).toBeGreaterThan(BODY_LIMIT)
  expect(body.length).toBeLessThanOrEqual(CODEX_AUDIO_BODY_LIMIT)
  await expectCompleted(await post(body))
  expect(received).toEqual([{ url: customTarget, group: null, unchanged: true }])

  await expectTooLarge(await post(sizedMessage(CODEX_AUDIO_BODY_LIMIT + 1)))
  expect(received).toHaveLength(1)
})

it('Codex Astra 平台：413 后同分组只拦超 64 MiB 的请求，其他分组仍可发送 80 MiB', async () => {
  const { post, received, record } = await startGateway(platform)
  const body = sizedMessage(BODY_LIMIT + 1)
  const firstRoute = { url: platformTarget, group: platform.platform.groupId, unchanged: true }
  await expectCompleted(await post(body))
  expect(received).toHaveLength(1)
  await expectTooLarge(await post(body, 413))
  expect(received).toHaveLength(2)

  const shortened = JSON.stringify({ model: astra, stream: true, input: readAudio('short', audio(tone())) })
  await expectCompleted(await post(shortened))
  expect(received).toHaveLength(3)
  await expectCompleted(await post(JSON.stringify({ model: astra, stream: true, input: '继续' })))
  expect(received).toEqual(Array(4).fill(firstRoute))
  // 小包成功不能解除大包冷却。此时上游若收到请求会回成功，超限必须来自本机。
  await expectTooLarge(await post(body))
  expect(received).toHaveLength(4)

  record.platform = { ...platform.platform, groupId: '8' }
  await expectCompleted(await post(sizedMessage(CODEX_AUDIO_BODY_LIMIT)))
  expect(received).toHaveLength(5)
  expect(received[4]).toEqual({ ...firstRoute, group: '8' })
})

it('Codex Astra：仅文字、元数据或工具声明出现 input_audio 不放宽 64 MiB 上限', async () => {
  expect(BODY_LIMIT).toBe(64 * 1024 * 1024)
  expect(CODEX_AUDIO_BODY_LIMIT).toBe(80 * 1024 * 1024)
  const { post, received } = await startGateway(platform)
  await expectTooLarge(await post(sizedMessage(BODY_LIMIT + 1, 'decoys')))
  expect(received).toHaveLength(0)
})

const omitted = { type: 'input_text', text: '<tool-audio-slot>' }

// 模拟 6.3 的 exec 回传。音频之间穿插带序号的文字，使每一处占位的位置都可核对。
function execHistory(groups: number, metadata?: string, model = astra) {
  const image = {
    type: 'input_image',
    image_url:
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  }
  const prompt = { type: 'input_text', text: '请压缩历史并保留工具结果 ' + compaction }
  const text = '工具文字🎧'.repeat(256)
  let texts = 0
  const history = Array.from({ length: groups }, (_, index) => {
    const call_id = `exec-${index}`
    const clips = index < 30 ? (index % 6) + 1 : 1
    const output = []
    for (let i = 0; i < (index < 28 ? 9 : 8); i++) {
      output.push({ type: 'input_text', text: `${texts++} "${call_id}"\n${text}` })
      if (i < clips) output.push(omitted)
    }
    if (!index) output.push(image)
    return [
      { type: 'custom_tool_call', name: 'exec', call_id, input: `clip(${index})` },
      { type: 'custom_tool_call_output', call_id, output },
    ]
  }).flat()
  const request = {
    model,
    reasoning: { effort: 'persistent' },
    stream: true,
    ...(metadata && { client_metadata: { [metadataHeader]: metadata } }),
    input: [
      { type: 'message', role: 'user', content: [prompt, image] },
      ...history,
      { type: 'message', role: 'user', content: [prompt, audio(tone())] },
    ],
  }
  // 只序列化小模板，再把同一段合成 WAV 填进各个槽，避免产生 65 MiB 的整包 UTF-16 字符串。
  const clip = Buffer.from(JSON.stringify(longClip(471_042))) // 107 段 data URL 合计 64.091 MiB
  const parts = JSON.stringify(request).split(JSON.stringify(omitted))
  const body = Buffer.concat(parts.flatMap((part, i) => (i ? [clip, Buffer.from(part)] : [Buffer.from(part)])))
  return { request, body, clips: parts.length - 1, texts }
}

// 上游只接收轻量摘要。把短且可识别的占位还原为模板槽，再逐字段比对整份请求，绝不输出原文。
function summaryUpstream(expected: ReturnType<typeof execHistory>) {
  const stats = { bytes: 0, placeholders: 0, preserved: false }
  const accept = (body: Buffer): UpstreamStatus => {
    stats.bytes = body.length
    if (body.length > 2 * MiB) return 413
    const actual = JSON.parse(body.toString('utf8'), (_, value) => {
      if (
        value?.type === 'input_text' &&
        typeof value.text === 'string' &&
        value.text.length <= 256 &&
        !/data:audio\//i.test(value.text) &&
        /audio|音频/i.test(value.text) &&
        /omit|skip|not (?:sent|included)|省略|未发送|未随|略去/i.test(value.text) &&
        /read|retrieve|重读|重新|再次/i.test(value.text)
      ) {
        stats.placeholders++
        return { ...value, text: omitted.text }
      }
      return value
    })
    stats.preserved = isDeepStrictEqual(actual, expected.request)
    return stats.preserved && stats.placeholders === expected.clips ? 200 : 413
  }
  return { accept, stats }
}

it('Codex Astra 平台：32 组 exec 的 107 段音频遇到 413，冷却中只轻量化摘要，确认后同线程继续', async () => {
  const { post, received, threads } = await startGateway(platform)
  const history = execHistory(32)
  expect(history.clips).toBe(107)
  expect(history.texts).toBe(284)
  expect(history.body.length / MiB).toBeGreaterThan(65)
  expect(history.body.length / MiB).toBeLessThan(66)
  const route = { url: platformTarget, group: platform.platform.groupId, unchanged: true }
  await expectTooLarge(await post(history.body, 413, turn))
  expect(received).toEqual([route])

  const { accept, stats } = summaryUpstream(history)
  const summary = await post(history.body, accept, compaction)
  expect(received).toHaveLength(2)
  expect(stats.bytes).toBeLessThanOrEqual(2 * MiB)
  expect(stats).toMatchObject({ placeholders: 107, preserved: true })
  await expectCompleted(summary)

  // 此处模拟客户端在收到 completed 后发出的下一轮，网关只负责原样转发。
  const resume = JSON.stringify({ model: astra, stream: true, input: '继续' })
  await expectCompleted(await post(resume, 200, turn))
  // 摘要成功不能消除大包冷却，也不能让普通轮走轻量化路径。
  await expectTooLarge(await post(history.body, 200, turn))
  expect(received).toEqual([route, { ...route, unchanged: false }, route])
  expect(threads).toEqual(Array(3).fill('audio-thread'))
}, 15_000)

it('Codex Astra 自定义接口：64 MiB 以内的 exec 历史也要在原生压缩时移除工具音频', async () => {
  const { post, received } = await startGateway(custom)
  const history = execHistory(30, compaction)
  expect(history.body.length).toBeGreaterThan(63 * MiB)
  expect(history.body.length).toBeLessThan(BODY_LIMIT)
  const { accept, stats } = summaryUpstream(history)
  const response = await post(history.body, accept, compaction)
  expect(stats.bytes).toBeLessThanOrEqual(2 * MiB)
  expect(stats).toMatchObject({ placeholders: history.clips, preserved: true })
  await expectCompleted(response)
  expect(received).toEqual([{ url: customTarget, group: null, unchanged: false }])
})

it('Codex Astra：摘要流提前关闭，原样结束且不占用大音频通道', async () => {
  const { post, received } = await startGateway(platform)
  const history = execHistory(32)
  const { accept } = summaryUpstream(history)
  const partial = 'event: response.created\ndata: {"type":"response.created"}\n\n'
  const response = await post(
    history.body,
    body => (accept(body) === 200 ? new Response(partial, { headers: { 'Content-Type': 'text/event-stream' } }) : 413),
    compaction,
  )
  expect(await response.text()).toBe(partial)
  expect(received).toHaveLength(1)
  // 若按改写前的大小占用了 80 MiB 通道，缺少终止事件会令下一轮大包在本机被拒。
  await expectCompleted(await post(history.body, 200, turn))
  expect(received.map(r => r.unchanged)).toEqual([false, true])
})

it('Codex Astra：相同压缩提示、缺失或畸形头、嵌套标识、头体矛盾和小包均原样转发', async () => {
  const { post, received } = await startGateway(platform)
  const large = execHistory(17, compaction).body
  expect(large.length).toBeGreaterThan(32 * MiB)
  for (const header of [undefined, compaction.slice(0, -1), `{"nested":${compaction}}`, turn]) {
    await expectCompleted(await post(large, 200, header))
  }
  await expectCompleted(await post(execHistory(17, turn).body, 200, compaction))
  await expectCompleted(await post(execHistory(1, compaction).body, 200, compaction))
  expect(received.map(r => r.unchanged)).toEqual(Array(6).fill(true))
})

it('压缩标识不能让其它引擎或非 6.3 Astra 会话改写历史，也不能绕过平台模型校验', async () => {
  const { post, received, record } = await startGateway(platform)
  record.engine = 'pixel'
  await expectCompleted(await post(execHistory(17).body, 200, compaction))
  record.engine = 'codex'
  record.model = 'gpt-6.2-astra'
  const other = execHistory(17, compaction, record.model).body
  await expectCompleted(await post(other, 200, compaction))
  record.model = astra
  expect((await post(other, 200, compaction)).status).toBe(403)
  expect(received.map(r => r.unchanged)).toEqual([true, true])
})
