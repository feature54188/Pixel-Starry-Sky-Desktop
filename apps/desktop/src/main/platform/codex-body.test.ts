import { expect, it, vi } from 'vitest'
import { codexBody, fullBody } from './codex-body'

const model = 'gpt-6.3-astra'
const audio = { type: 'input_audio', audio_url: 'data:audio/wav;base64,QUJD+/==' }
const content = [{ type: 'input_text', text: '继续🎧' }, audio]
const message = { type: 'message', role: 'user', content }
const tool = { type: 'function_call_output', call_id: 'id', output: content }
const raw = (input: unknown[]) => Buffer.from(JSON.stringify({ model, input }))
const allow = (requested: unknown) => requested === model

it.each(['mpeg', 'mp4', 'ogg', 'webm', 'x-m4a', 'flac', 'aac'])('紧凑 audio/%s 只解析元数据，直传原件', async mime => {
  const part = { type: 'input_audio', audio_url: 'data:audio/' + mime + ';base64,QUJDRA==' }
  const input = [{ ...message, content: [content[0], part] }]
  const bytes = raw(input)
  const result = (await codexBody(bytes, bytes.length - 1, allow))!
  expect(result.body === bytes).toBe(true)
  expect(result.parsed).toEqual({ model })
  expect(fullBody(result.body, result.parsed)).toEqual({ model, input })
})

it.each([
  'data:video/mp4;base64,AQID',
  'data:audio/;base64,AQID',
  'data:audio/mp4;utf8,AQID',
  'data:audio/mpeg;base64,AB=C',
])('非标准音频字段不能靠紧凑前缀放宽上限 %s', async audio_url => {
  const bytes = raw([{ ...message, content: [{ ...audio, audio_url }] }])
  expect(await codexBody(bytes, bytes.length - 1, allow)).toBeNull()
  expect((await codexBody(bytes, bytes.length))?.body.toString()).toBe(bytes.toString())
})

it('超限且有图和音频时只解析一次，删图仍保留完整音频', async () => {
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(512) }
  const bytes = raw([{ ...tool, output: [image, audio] }])
  const parse = vi.spyOn(JSON, 'parse')
  try {
    const result = await codexBody(bytes, bytes.length - 200, () => false)
    expect(parse).toHaveBeenCalledTimes(1)
    expect(result?.body.toString()).toContain(audio.audio_url)
    expect(result?.dropped).toBe(1)
  } finally {
    parse.mockRestore()
  }
})

it.each([message, { role: 'user', content }, tool, { ...tool, type: 'custom_tool_call_output' }])(
  '限内和允许扩展的请求都保留原始音频字节，改写前能取回完整 JSON %#',
  async item => {
    const bytes = raw([item])
    for (const limit of [bytes.length, bytes.length - 1]) {
      const result = (await codexBody(bytes, limit, allow))!
      expect(result.body === bytes).toBe(true)
      expect(result.parsed).toEqual({ model })
      expect(fullBody(result.body, result.parsed)).toEqual({ model, input: [item] })
    }
  },
)

it('仅文本、工具声明、嵌套示例和空音频均不能取得额外额度', async () => {
  const decoys = [
    { ...message, content: [{ type: 'input_text', text: JSON.stringify(audio) }] },
    { ...message, role: 'assistant' },
    { type: 'function', content, output: content },
    { ...tool, output: JSON.stringify(content) },
    { ...tool, output: [{ nested: audio }] },
    { ...message, content: [{ ...audio, audio_url: 'data:audio/wav;base64,' }] },
    { ...message, content: [{ ...audio, audio_url: 'data:audio/wav;base64,broken data' }] },
    { ...message, content: [{ ...audio, audio_url: null }] },
  ]
  const bytes = Buffer.from(JSON.stringify({ model, input: decoys, metadata: message, tools: [tool] }))
  const permit = vi.fn(allow)
  expect(await codexBody(bytes, bytes.length - 1, permit)).toBeNull()
  expect(permit).not.toHaveBeenCalled()
})

it('顶层模型由 JSON.parse 决定，保留 Unicode 转义、重复键和工具参数的字节', async () => {
  const input = [
    { ...message, model },
    { type: 'function_call', arguments: '{"model":"other"}' },
  ]
  const text = '{"model":"other","input":' + JSON.stringify(input) + ',"mo\\u0064el":"' + model + '"}\n'
  const bytes = Buffer.from(text)
  const result = (await codexBody(bytes, bytes.length - 1, allow))!
  expect(result.parsed.model).toBe(model)
  expect(result.body.toString()).toBe(text)
  const wrong = Buffer.from(text.replace('mo\\u0064el":"' + model, 'mo\\u0064el":"other'))
  expect(await codexBody(wrong, wrong.length - 1, allow)).toBeNull()
})

it('转义过的音频字段、斜杠和类型名回到完整 JSON 校验', async () => {
  const text = raw([message])
    .toString()
    .replace('input_audio', 'input_\\u0061udio')
    .replace('audio_url', 'audio_\\u0075rl')
    .replace('+/', '+\\/')
  const bytes = Buffer.from(text)
  expect((await codexBody(bytes, bytes.length - 1, allow))?.body === bytes).toBe(true)
})

it('转义输入也拒绝无效 UTF-8，合法的替换字符可原样转发', async () => {
  const bytes = Buffer.from(raw([message]).toString().replace('audio_url', 'audio_\\u0075rl').replace('继续', '�继续'))
  const accept = vi.fn(allow)
  expect((await codexBody(bytes, bytes.length - 1, accept))?.body === bytes).toBe(true)
  bytes[bytes.indexOf('继续')] = 0xff
  await expect(codexBody(bytes, bytes.length - 1, accept)).rejects.toThrow(SyntaxError)
  expect(accept).toHaveBeenCalledTimes(1)
})

it.each(['\n', '\0', '\t', '\\x', '\\uZZZZ', '",false,"'])('非法音频 JSON 不能被跳过 %#', async fragment => {
  const bytes = Buffer.from(raw([message]).toString().replace('QUJD', fragment))
  await expect(codexBody(bytes, bytes.length)).rejects.toThrow(SyntaxError)
  expect(await codexBody(bytes, bytes.length - 1, allow)).toBeNull()
})

it('跨检查分片的长音频照常校验，尾部非法 JSON 不转发', async () => {
  const bytes = raw([
    { ...tool, output: [{ ...audio, audio_url: audio.audio_url.replace('QUJD', 'A'.repeat(2 ** 21)) }] },
  ])
  expect((await codexBody(bytes, bytes.length - 1, allow))?.body === bytes).toBe(true)
  bytes[bytes.length - 1] = 44
  await expect(codexBody(bytes, bytes.length)).rejects.toThrow(SyntaxError)
})

it.each([false, true])('超过原上限先按原顺序删图，工具音频、较新图片不变，转义键 %s', async escaped => {
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + 'x'.repeat(1024) }
  const text = raw([{ ...tool, output: [image, audio, image] }]).toString()
  const bytes = Buffer.from(escaped ? text.replaceAll('image_url', 'image_\\u0075rl') : text)
  const result = (await codexBody(bytes, bytes.length - 512))!
  expect(result.dropped).toBe(1)
  expect(JSON.parse(result.body.toString()).input[0].output).toEqual([
    expect.objectContaining({ type: 'input_text' }),
    audio,
    image,
  ])
  expect(await codexBody(bytes, 10)).toBeNull()
})
