import { describe, expect, it } from 'vitest'
import { ENGINES, isAstraAudioModel, isNativeAudioPath, mediaMime } from '../src'

describe('Codex 原生音频能力', () => {
  it('只有 Codex 声明音频输入', () => {
    expect(Object.values(ENGINES).filter(engine => engine.caps.audioInput)).toEqual([ENGINES.codex])
  })

  it('只匹配完整的 Astra 型号，允许合法的多段提供商前缀', () => {
    const model = 'gpt-6.3-astra'
    for (const prefix of ['', 'openai/', 'router_1/acme-cn.v2/']) expect(isAstraAudioModel(prefix + model)).toBe(true)
    for (const other of [
      undefined,
      null,
      '',
      'gpt-6.3',
      'GPT-6.3-ASTRA',
      'gpt-6x3-astra',
      ` ${model}`,
      `${model} `,
      `not-${model}`,
      `${model}-mini`,
      `${model}-20261212`,
      `${model}:latest`,
      `${model}/other`,
      `/${model}`,
      `../${model}`,
      `acme//${model}`,
      `two words/${model}`,
      `https://api/${model}`,
    ])
      expect(isAstraAudioModel(other), String(other)).toBe(false)
  })

  it('原生音频只认 WAV、MP3 和 M4A 后缀，不混入视频和其他可预览格式', () => {
    for (const path of ['voice.wav', 'song.MP3', 'record.m4a', 'D:\\录音.M4A'])
      expect(isNativeAudioPath(path), path).toBe(true)
    for (const path of ['clip.mp4', 'clip.WebM', 'song.ogg', 'voice.aac', 'voice.m4a.txt', '/tmp/voice.m4a/file'])
      expect(isNativeAudioPath(path), path).toBe(false)
    expect(mediaMime('record.M4A')).toBe('audio/mp4')
  })

  it('预览按实际路径后缀判定，不受直传格式限制', () => {
    expect(mediaMime('C:\\music\\voice.WAV')).toBe('audio/wav')
    expect(mediaMime('file.Mp3')).toBe('audio/mpeg')
    expect(mediaMime('/tmp/record.flac')).toBe('audio/flac')
    expect(mediaMime('clip.mp4')).toBe('video/mp4')
    expect(mediaMime('/tmp/movie.webm')).toBe('video/webm')
    expect(mediaMime('/tmp/record.wav/notes')).toBeUndefined()
    expect(mediaMime('voice.mp3.txt')).toBeUndefined()
  })
})
