import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { audioClip, AudioError } from './clip'

const hasFfmpeg = [
  '/usr/bin/ffmpeg',
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/opt/local/bin/ffmpeg',
].some(existsSync)

vi.mock('node:fs/promises', async importOriginal => {
  const source = await importOriginal<typeof import('node:fs/promises')>()
  return { ...source, access: vi.fn(source.access) }
})

vi.mock('node:child_process', async importOriginal => {
  const source = await importOriginal<typeof import('node:child_process')>()
  return { ...source, spawn: vi.fn(source.spawn) }
})

afterEach(() => {
  vi.mocked(access).mockReset()
  vi.mocked(spawn).mockReset()
})

function tone(rate = 24_000, channels = 1, bits = 16, seconds = 1) {
  const stride = (bits / 8) * channels
  const bytes = Buffer.alloc(54 + seconds * rate * stride)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEJUNK', 8)
  bytes.writeUInt32LE(1, 16)
  bytes.write('fmt ', 22)
  bytes.writeUInt32LE(16, 26)
  bytes.writeUInt16LE(1, 30)
  bytes.writeUInt16LE(channels, 32)
  bytes.writeUInt32LE(rate, 34)
  bytes.writeUInt32LE(rate * stride, 38)
  bytes.writeUInt16LE(stride, 42)
  bytes.writeUInt16LE(bits, 44)
  bytes.write('data', 46)
  bytes.writeUInt32LE(bytes.length - 54, 50)
  for (let frame = 0; frame < seconds * rate; frame++) {
    const amplitude = frame < rate / 2 ? 0 : Math.sin((frame * 2 * Math.PI * 1000) / rate)
    if (bits === 16) bytes.writeInt16LE(Math.round(16000 * amplitude), 54 + frame * stride)
    else bytes[54 + frame] = Math.round(128 + 100 * amplitude)
  }
  return bytes
}

function fixture(bytes = tone()) {
  const root = mkdtempSync(join(tmpdir(), 'audio-clip-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  const extra = join(root, 'extra')
  mkdirSync(cwd)
  mkdirSync(extra)
  const path = 'sound $ (test).WAV'
  const file = join(cwd, path)
  writeFileSync(file, bytes)
  const controller = new AbortController()
  const read = (fields: Record<string, unknown> = {}) =>
    audioClip({ cwd, extraDirs: [extra] }, { path, ...fields }, controller.signal)
  return { cwd, root, file, extra, read, controller }
}

describe('受限本地音频裁切', () => {
  it.each([8000, 16_000, 24_000, 44_100, 48_000])('PCM16 %i Hz 双声道无需 ffmpeg，按秒选取并混为单声道', async rate => {
    const { read } = fixture(tone(rate, 2))
    const { wav, start, duration } = await read({ start: 0.5, duration: 0.25 })
    expect({ start, duration }).toEqual({ start: 0.5, duration: 0.25 })
    expect(wav.length).toBe(44 + 6000 * 2)
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF')
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8)
    expect(wav.toString('latin1', 8, 16)).toBe('WAVEfmt ')
    expect(wav.readUInt16LE(20)).toBe(1)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(24)).toBe(24_000)
    expect(wav.readUInt32LE(28)).toBe(48_000)
    expect(wav.readUInt16LE(32)).toBe(2)
    expect(wav.readUInt16LE(34)).toBe(16)
    expect(wav.toString('latin1', 36, 40)).toBe('data')
    expect(wav.readUInt32LE(40)).toBe(12_000)
    expect(wav.readInt16LE(44 + 6 * 2)).toBeGreaterThan(7900)
    expect(wav.readInt16LE(44 + 18 * 2)).toBeLessThan(-7900)
    expect((await read({ duration: 0.5 })).wav.subarray(44).every(byte => !byte)).toBe(true)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('默认 30 秒，最长 60 秒，尾部按实际长度返回，越过尾部报错', async () => {
    const { read } = fixture(tone(24_000, 1, 16, 61))
    expect((await read()).duration).toBe(30)
    expect((await read({ duration: 60 })).wav.length).toBe(44 + 60 * 48_000)
    expect((await read({ start: 60.875 })).duration).toBe(0.125)
    await expect(read({ start: 61 })).rejects.toThrow('为空')
  })

  it('允许绝对路径和已授权的附加目录；拒绝越界、符号链接逃逸、协议、播放列表及特殊文件', async () => {
    const { read, root, cwd, file, extra } = fixture()
    const outside = join(root, 'project-other.wav')
    const second = join(extra, 'second.wav')
    writeFileSync(outside, tone())
    writeFileSync(second, tone())
    symlinkSync(outside, join(cwd, 'link.wav'))
    symlinkSync(root, join(cwd, 'linked'), 'dir')
    mkdirSync(join(cwd, 'folder.wav'))
    writeFileSync(join(cwd, 'not.txt'), tone())
    symlinkSync('not.txt', join(cwd, 'renamed.wav'))
    await expect(read({ path: file })).resolves.toMatchObject({ duration: 1 })
    await expect(read({ path: second })).resolves.toMatchObject({ duration: 1 })
    await expect(read({ path: '../extra/second.wav' })).resolves.toMatchObject({ duration: 1 })
    for (const path of [
      outside,
      '../project-other.wav',
      'link.wav',
      'linked/project-other.wav',
      'folder.wav',
      'not.txt',
      'renamed.wav',
      'bad\0.wav',
      '',
      'missing.wav',
      'list.m3u8',
      'file:' + file,
      'http://localhost/test.mp3',
      'pipe:0.wav',
      'concat:first.wav|other.wav',
      '\\\\host\\share\\file.wav',
      '//host/share/file.wav',
    ])
      await expect(read({ path })).rejects.toBeInstanceOf(AudioError)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('拒绝无效参数、截断、过大文件及取消', async () => {
    const { file, read, controller } = fixture()
    for (const fields of [
      { path: null },
      { start: '1' },
      { start: -1 },
      { start: Infinity },
      { start: NaN },
      { start: 1e25 },
      { duration: false },
      { duration: null },
      { duration: 0 },
      { duration: 60.1 },
      { duration: NaN },
      { sessionId: 'other' },
    ])
      await expect(read(fields)).rejects.toBeInstanceOf(AudioError)
    truncateSync(file, 60)
    await expect(read()).rejects.toThrow('解码')
    truncateSync(file, 512 * 1024 * 1024 + 1)
    await expect(read()).rejects.toThrow('512')
    controller.abort()
    await expect(read()).rejects.toThrow('已取消')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('其他格式无可用本机 ffmpeg 时明确诊断，不尝试运行工作区程序', async () => {
    vi.mocked(access).mockRejectedValue(new Error('不可执行'))
    const { read, cwd } = fixture(tone(24_000, 1, 8))
    writeFileSync(join(cwd, 'ffmpeg'), 'fixture')
    await expect(read()).rejects.toThrow('未找到可用的本机 ffmpeg')
    expect(spawn).not.toHaveBeenCalled()
  })

  it.skipIf(!hasFfmpeg)('取消正在进行的音频解码会终止 ffmpeg', async () => {
    const { read, controller } = fixture(tone(24_000, 1, 8))
    const native = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    const killed = vi.fn()
    vi.mocked(spawn).mockImplementationOnce((binary, args, options) => {
      const child = native.spawn(binary, args, options)
      child.once('close', killed)
      queueMicrotask(() => controller.abort())
      return child
    })
    await expect(read()).rejects.toThrow('已取消')
    await vi.waitFor(() => expect(killed).toHaveBeenCalledWith(null, 'SIGKILL'))
  })

  it.skipIf(!hasFfmpeg)('本机 ffmpeg 仅接收文件描述符，不接受改后缀的播放列表或文本，解码失败后可恢复', async () => {
    const { read, file } = fixture()
    for (const text of [
      '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nother.wav',
      'ffconcat version 1.0\nfile other.wav',
      'not an audio file',
    ]) {
      writeFileSync(file, text)
      await expect(read()).rejects.toThrow('解码')
    }
    writeFileSync(file, tone(24_000, 1, 8))
    const clip = await read({ start: 0.5, duration: 0.125 })
    expect(clip.duration).toBe(0.125)
    expect(clip.wav.readInt16LE(44 + 6 * 2)).toBeGreaterThan(20_000)
    const [binary, args, options] = vi.mocked(spawn).mock.calls.at(-1)!
    expect(args).not.toContain(file)
    expect(args).toContain('pipe:0')
    expect(args).toContain('-protocol_whitelist')
    expect(args).toContain('-format_whitelist')
    expect(options).toMatchObject({ shell: false, env: {}, stdio: [expect.any(Number), 'pipe', 'ignore'] })
    const flac = execFileSync(binary, ['-v', 'error', '-f', 'wav', '-i', 'pipe:0', '-f', 'flac', 'pipe:1'], {
      input: tone(),
      env: {},
      timeout: 5000,
    })
    writeFileSync(file, flac)
    const decoded = await read({ start: 0.5, duration: 0.25 })
    expect(decoded.wav.readInt16LE(44 + 6 * 2)).toBe(16000)
    expect(decoded.duration).toBe(0.25)
  })
})
