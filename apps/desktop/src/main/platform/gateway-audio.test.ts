import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { SessionRecord } from '@pixelsky/protocol'
import { expect, it, onTestFinished } from 'vitest'
import { astra, audioGateway, custom, platform, tone } from '../engine/audio-fixtures.test-support'

it.each([
  { source: platform, target: '/v1/platform/responses' },
  { source: custom, target: 'http://127.0.0.1:1/v1/responses' },
])('$target：首轮音频和 read_audio 的回传逐字节保留，上游拒绝时不降级为纯文本重试', async ({ source, target }) => {
  const record = { id: 'audio', engine: 'codex', model: astra, ...source } as SessionRecord
  const received: { url: string; body: string }[] = []
  const server = audioGateway(
    () => record,
    async (url, init) => {
      received.push({ url, body: String(init.body) })
      if (received.length === 3) return Response.json({ error: { message: 'unsupported audio' } }, { status: 400 })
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
  const audio = (data: Buffer) => ({
    type: 'input_audio',
    audio_url: `data:audio/wav;base64,${data.toString('base64')}`,
  })
  const first = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '听音' }, audio(tone())] }
  const clip = tone()
  clip.fill(0, 44, 144)
  const call = {
    type: 'function_call',
    namespace: 'mcp__pixelsky_audio',
    name: 'read_audio',
    arguments: '{"path":"tone.wav"}',
    call_id: 'clip',
  }
  const result = {
    type: 'function_call_output',
    call_id: call.call_id,
    output: [{ type: 'input_text', text: 'mono' }, audio(clip)],
  }
  const requests = [[first], [first, call, result], [first]]
  for (const [index, input] of requests.entries()) {
    const body = JSON.stringify({ model: astra, stream: true, input })
    const response = await fetch(endpoint, { method: 'POST', headers: { Authorization: 'Bearer audio-test' }, body })
    expect(response.status).toBe(index === 2 ? 400 : 200)
    expect(await response.text()).toContain(index === 2 ? 'unsupported audio' : 'response.completed')
    expect(received.length).toBe(index + 1)
    expect(received[index].url).toBe(target)
    expect(received[index].body === body, `第 ${index + 1} 次转发改变了请求体`).toBe(true)
  }
})
