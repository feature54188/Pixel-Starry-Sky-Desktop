import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_AUDIO_BYTES, audioFiles, validateFiles } from '@pixelsky/protocol'
import { draftMedia, mediaReference, validateDraftFiles } from './media'

function setup() {
  const remember = vi.fn(async (_file: File, _id: string) => undefined)
  const stage = vi.fn(async (file: File) => `/staged/${file.name}`)
  const decode = vi.fn(async () => ({
    duration: 8.123,
    numberOfChannels: 2,
    getChannelData: (channel: number) => {
      const samples = new Float32Array(49)
      if (channel === 0) samples[0] = -0.25
      else samples[48] = 0.5
      return samples
    },
  }))
  vi.stubGlobal('window', { pixelsky: { attachmentMedia: { remember } } })
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      decodeAudioData = decode
    },
  )
  return { remember, stage, decode }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('mediaReference', () => {
  it('用实际 File 和附件 id 授权；草稿重新校验后保留来源，但协议和持久化记录不带 File 或 URL', async () => {
    const { remember, stage } = setup()
    const file = new File(['pcm'], 'voice.WAV')
    const attachment = await mediaReference(file, '/audio/voice.WAV', stage)
    expect(remember).toHaveBeenCalledWith(file, attachment.id)
    expect(stage).not.toHaveBeenCalled()
    expect(attachment).toMatchObject({ text: '', lines: 0, pathOnly: true, audio: { durationMs: 8123 } })
    expect(attachment.audio?.peaks).toEqual([0.5, ...Array(22).fill(0), 1])
    const draft = validateDraftFiles(validateDraftFiles([attachment]))[0]
    expect(draft).not.toBe(attachment)
    expect(draftMedia(draft)).toBe(file)
    const copy = structuredClone(draft)
    expect(draftMedia(copy)).toBeUndefined()
    expect(copy).toEqual(validateFiles([attachment])[0])
    expect(audioFiles([copy])).toEqual([copy])
  })

  it('无路径的 20 MiB MP3 暂存后可用，仍用原件试听', async () => {
    const { remember, stage } = setup()
    const file = new File([new Uint8Array(MAX_AUDIO_BYTES)], 'voice.mp3')
    const attachment = await mediaReference(file, '', stage)
    expect(stage).toHaveBeenCalledWith(file)
    expect(remember).not.toHaveBeenCalled()
    expect(attachment).toMatchObject({ staged: true, path: '/staged/voice.mp3', pathOnly: true })
    expect(audioFiles([attachment])).toHaveLength(1)
    expect(draftMedia(attachment)).toBe(file)
  })

  it.each(['/audio/track.M4A', ''])('可解码的 M4A 支持原生音频及试听，原路径：%s', async path => {
    const { decode, stage } = setup()
    const file = new File(['aac'], 'track.m4a', { type: 'audio/mp4' })
    const attachment = await mediaReference(file, path, stage)
    expect(decode).toHaveBeenCalledOnce()
    expect(attachment).toMatchObject({ path: path || '/staged/track.m4a', pathOnly: true, audio: { durationMs: 8123 } })
    expect(attachment.audio?.peaks).toHaveLength(24)
    expect(audioFiles(validateFiles([attachment]))).toEqual([attachment])
    expect(draftMedia(attachment)).toBe(file)
  })

  it.each(['clip.webm', 'clip.mp4', 'track.flac', 'track.aac', 'track.ogg', 'long.wav'])(
    '%s 不为直传读内容',
    async name => {
      const { decode, stage } = setup()
      const file = new File([name === 'long.wav' ? new Uint8Array(MAX_AUDIO_BYTES + 1) : 'media'], name)
      const attachment = await mediaReference(file, `/home/${name}`, stage)
      expect(decode).not.toHaveBeenCalled()
      expect(attachment.audio).toBeUndefined()
      expect(audioFiles([attachment])).toEqual([])
      expect(validateFiles([attachment])[0]).toMatchObject({ pathOnly: true, text: '', path: `/home/${name}` })
      expect(draftMedia(attachment)).toBe(file)
    },
  )

  it('授权拒绝和解码失败不阻止路径发送', async () => {
    const { remember, decode, stage } = setup()
    remember.mockRejectedValue(new Error('denied'))
    decode.mockRejectedValue(new Error('codec'))
    const broken = await mediaReference(new File(['broken'], 'bad.wav'), '/bad.wav', stage)
    expect(broken.audio).toBeUndefined()
    expect(validateFiles([broken])[0].path).toBe('/bad.wav')
  })

  it('不等待历史授权；解码超时仍可发路径', async () => {
    vi.useFakeTimers()
    const { remember, decode, stage } = setup()
    remember.mockReturnValue(new Promise(() => undefined))
    decode.mockReturnValue(new Promise(() => undefined))
    const loading = mediaReference(new File(['voice'], 'voice.mp3'), '/voice.mp3', stage)
    await vi.runAllTimersAsync()
    expect(await loading).toMatchObject({ pathOnly: true, path: '/voice.mp3' })
  })
})
