import { existsSync, readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it, vi } from 'vitest'
import { astra, attachment, audioFixture, custom, mp4Attachments, platform, tone } from './audio-fixtures.test-support'
import { AUDIO_SERVER_NAME } from './audio-mcp'

type Input = { type: string; path?: string; text?: string }
const audioKey = `mcp_servers.${AUDIO_SERVER_NAME}`
const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(path => existsSync(path))

function lines<Value>(file: string): Value[] {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
}

function inputs(log: string, method: string): Input[] {
  const calls = lines<{ method: string; params: { input: Input[] } }>(log).filter(call => call.method === method)
  expect(calls).toHaveLength(1)
  return calls[0].params.input
}

function catalog(args: string[]) {
  const config = args.filter(arg => arg.startsWith('model_catalog_json='))
  expect(config).toHaveLength(1)
  const path = JSON.parse(config[0].slice('model_catalog_json='.length))
  const { models } = JSON.parse(readFileSync(path, 'utf8')) as {
    models: { slug: string; input_modalities?: string[] }[]
  }
  return models
}

describe('Codex 音频从队列到 app-server', () => {
  it.each([
    { name: '平台', source: platform, model: astra },
    { name: '自定义', source: custom, model: `openai/${astra}` },
    { name: '自有', source: null, model: astra },
  ])('$name：仅目标模型首轮直传 WAV、MP3、M4A，MP4 视频保留路径', async ({ source, model }) => {
    const { host, session, directory, rpc, argv, outcomes, launches } = audioFixture()
    const frame = Buffer.alloc(72)
    frame.set([0xff, 0xe3, 0x18, 0xc0])
    const wav = attachment(directory, 'wav', tone())
    const mp3 = attachment(directory, 'mp3', Buffer.concat([frame, frame, frame]))
    const { m4a, video } = ffmpeg
      ? mp4Attachments(directory, ffmpeg)
      : {
          m4a: attachment(directory, 'm4a', Buffer.from('fake-cli-audio')),
          video: attachment(directory, 'mp4', Buffer.from('fake-cli-video')),
        }
    const record = session(source, model)
    await host.send(record.id, { text: '比较音频', clientMessageId: 'first', files: [wav, mp3, video, m4a] })
    await vi.waitFor(() => expect(outcomes).toEqual(['completed']), { timeout: 5000 })
    const args = lines<string[]>(argv).at(-1)!
    const models = catalog(args)
    expect(models.filter(entry => entry.input_modalities?.includes('audio')).map(entry => entry.slug)).toEqual([model])
    expect(models.find(entry => entry.slug === model)?.input_modalities).toEqual(['text', 'image', 'audio'])
    const input = inputs(rpc, 'turn/start')
    expect(input.filter(part => part.type === 'localAudio')).toEqual([
      { type: 'localAudio', path: wav.path },
      { type: 'localAudio', path: mp3.path },
      { type: 'localAudio', path: m4a.path },
    ])
    const texts = input.filter(part => part.type === 'text').map(part => part.text)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toMatch(/^比较音频/)
    expect(texts[0]).toContain(`path="${video.path}"`)
    expect(texts[0]).toContain('reference="path"')
    for (const file of [wav, mp3, m4a]) expect(texts[0]).not.toContain(file.name)
    const launch = launches.get(record.id)!
    const config = launch.codexConfig?.[audioKey] as { url: string; env_http_headers: { Authorization: string } }
    expect(config?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const setting = args.find(arg => arg.startsWith(`${audioKey}=`))
    expect(setting).toContain(config.url)
    const client = new Client({ name: 'audio-test', version: '1' })
    try {
      const headers = { Authorization: launch.env![config.env_http_headers.Authorization] }
      await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers } }))
      const clip = await client.callTool({
        name: 'read_audio',
        arguments: { path: wav.name, start: 0.05, duration: 0.1 },
      })
      expect(clip.isError).not.toBe(true)
      const parts = clip.content as { type: string; mimeType?: string; data?: string }[]
      const audio = parts.find(part => part.type === 'audio')
      expect(audio?.mimeType).toBe('audio/wav')
      const bytes = Buffer.from(audio!.data!, 'base64')
      expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
      expect(bytes.readUInt32LE(24)).toBe(24000)
      expect(bytes.readUInt32LE(40)).toBe(4800)
      expect(bytes.subarray(44).some(sample => sample !== 0)).toBe(true)
      const missing = await client.callTool({ name: 'read_audio', arguments: { path: 'missing.wav' } })
      expect(missing.isError).toBe(true)
      expect(missing.content).toEqual([expect.objectContaining({ type: 'text', text: expect.stringMatching(/\S/) })])
    } finally {
      await client.close()
    }
  })

  it('平台：追加消息走 turn/steer，保留音频且不重复附带路径文本', async () => {
    const { host, session, directory, rpc } = audioFixture()
    const record = session(platform)
    const wav = attachment(directory, 'wav', tone())
    await host.send(record.id, '缓停')
    await vi.waitFor(() => expect(host.open(record.id).queue[0]?.delivered).toBe(true), { timeout: 5000 })
    expect(host.open(record.id).flags.steerAvailable).toBe(true)
    const turnId = host.open(record.id).turnId!
    const receipt = await host.send(record.id, { text: '补充', clientMessageId: 'more', files: [wav] })
    await host.steerQueued(record.id, receipt.queueId, turnId)
    const input = inputs(rpc, 'turn/steer')
    expect(input.filter(part => part.type === 'localAudio')).toEqual([{ type: 'localAudio', path: wav.path }])
    expect(input.filter(part => part.type === 'text').map(part => part.text)).toEqual(['补充'])
    await host.interrupt(record.id)
  })

  it('平台：相邻型号不强开音频，仍然发送普通文件引用', async () => {
    const { host, session, directory, rpc, argv, outcomes } = audioFixture()
    const record = session(platform, 'gpt-6.2-astra')
    const wav = attachment(directory, 'wav', tone())
    await host.send(record.id, { text: '普通附件', clientMessageId: 'other', files: [wav] })
    await vi.waitFor(() => expect(outcomes).toEqual(['completed']), { timeout: 5000 })
    const args = lines<string[]>(argv).at(-1)!
    const entry = catalog(args).find(item => item.slug === record.model)
    expect(args.some(arg => arg.startsWith(`${audioKey}=`))).toBe(false)
    expect(entry).toBeDefined()
    expect(entry?.input_modalities ?? []).not.toContain('audio')
    const input = inputs(rpc, 'turn/start')
    expect(input.some(part => part.type === 'localAudio')).toBe(false)
    expect(input.find(part => part.type === 'text')?.text).toContain(wav.name)
  })
})
