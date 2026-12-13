import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, open, realpath, stat, type FileHandle } from 'node:fs/promises'
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'

const RATE = 24_000
const MAX_FILE_BYTES = 512 * 1024 * 1024
const FORMATS = 'wav,mp3,flac,aiff,ogg,mov,mp4,m4a,3gp,3g2,mj2,aac,matroska,webm'
const MEDIA = /^\.(?:wav|mp3|flac|aiff?|ogg|oga|opus|m4a|aac|weba|webm|mp4|m4v|mov|mkv)$/i
const DECODE_ERROR = '无法解码音频，或所选片段为空。'

export class AudioError extends Error {}

interface Workspace {
  cwd: string
  extraDirs?: string[]
}

function localPath(path: string): boolean {
  if (!path || path.length > 4096 || path.includes('\0') || /^[\\/]{2}/.test(path)) return false
  const rest = process.platform === 'win32' ? path.replace(/^[a-z]:[\\/]/i, '') : path
  return !rest.includes(':')
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path)
  return !!part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

async function openAudio(workspace: Workspace, path: string) {
  if (!localPath(path) || !MEDIA.test(extname(path))) throw new AudioError('请提供本地音频文件路径。')
  const { cwd, extraDirs = [] } = workspace
  if (!isAbsolute(cwd) || !localPath(cwd)) throw new AudioError('工作目录无效。')
  const candidate = resolve(cwd, path)
  const roots = await Promise.all(
    [cwd, ...extraDirs]
      .filter(root => isAbsolute(root) && localPath(root))
      .map(async root => {
        const canonical = await realpath(root).catch(() => null)
        return canonical && localPath(canonical) && (inside(root, candidate) || inside(canonical, candidate))
          ? canonical
          : null
      }),
  )
  const denied = '只能读取当前工作目录或获授权附加目录中的音频文件。'
  if (!roots.some(Boolean)) throw new AudioError(denied)
  const file = await realpath(candidate)
  if (!localPath(file) || !MEDIA.test(extname(file)) || !roots.some(root => root && inside(root, file)))
    throw new AudioError(denied)
  if (!(await lstat(file)).isFile()) throw new AudioError('音频必须是普通文件。')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || (await realpath(file)) !== file) throw new AudioError(denied)
    const current = await lstat(file, { bigint: true })
    if (opened.dev !== current.dev || opened.ino !== current.ino) throw new AudioError(denied)
    if (opened.size > MAX_FILE_BYTES) throw new AudioError('音频文件不能超过 512 MiB。')
    return { handle, size: Number(opened.size), modified: opened.mtimeNs }
  } catch (error) {
    await handle.close()
    throw error
  }
}

function pcmLayout(header: Buffer, size: number) {
  if (header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8, 12) !== 'WAVE') return null
  const end = header.readUInt32LE(4) + 8
  if (end > size) throw new AudioError(DECODE_ERROR)
  let channels = 0
  let rate = 0
  for (let offset = 12; offset + 8 <= Math.min(end, header.length); ) {
    const tag = header.toString('latin1', offset, offset + 4)
    const length = header.readUInt32LE(offset + 4)
    const data = offset + 8
    if (data + length > end) throw new AudioError(DECODE_ERROR)
    if (tag === 'fmt ' && length >= 16 && data + 16 <= header.length) {
      if (header.readUInt16LE(data) !== 1 || header.readUInt16LE(data + 14) !== 16) return null
      channels = header.readUInt16LE(data + 2)
      rate = header.readUInt32LE(data + 4)
      if (![1, 2].includes(channels) || rate < 8000 || rate > 96_000) return null
      if (header.readUInt16LE(data + 12) !== channels * 2 || header.readUInt32LE(data + 8) !== rate * channels * 2)
        throw new AudioError(DECODE_ERROR)
    }
    if (tag === 'data' && channels) return { data, channels, rate, frames: Math.floor(length / (channels * 2)) }
    offset = data + length + (length % 2)
  }
  return null
}

async function readPcm(
  handle: FileHandle,
  layout: NonNullable<ReturnType<typeof pcmLayout>>,
  start: number,
  count: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const { data, rate, channels, frames } = layout
  const first = Math.round(start * rate)
  const length = Math.min(count, Math.floor(((frames - first) * RATE) / rate))
  if (length < 1) throw new AudioError(DECODE_ERROR)
  const pcm = Buffer.alloc(length * 2)
  const stride = channels * 2
  const block = Buffer.alloc((rate + 1) * stride)
  const sample = (index: number) => {
    const offset = index * stride
    const left = block.readInt16LE(offset)
    return channels === 1 ? left : (left + block.readInt16LE(offset + 2)) / 2
  }
  for (let base = 0; base < length; base += RATE) {
    signal.throwIfAborted()
    const frame = first + (base / RATE) * rate
    const amount = Math.min(RATE, length - base)
    const available = Math.min(frames - frame, Math.ceil((amount * rate) / RATE) + 1)
    const bytes = available * stride
    const read = await handle.read(block, 0, bytes, data + frame * stride)
    if (read.bytesRead !== bytes) throw new AudioError(DECODE_ERROR)
    for (let index = 0; index < amount; index++) {
      const position = (index * rate) / RATE
      const lower = Math.floor(position)
      const left = sample(lower)
      const right = sample(Math.min(lower + 1, available - 1))
      pcm.writeInt16LE(Math.round(left + (right - left) * (position - lower)), (base + index) * 2)
    }
  }
  return pcm
}

async function findFfmpeg(): Promise<string> {
  const candidates =
    process.platform === 'win32'
      ? ['C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe']
      : ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/local/bin/ffmpeg']
  for (const candidate of candidates) {
    try {
      const binary = await realpath(candidate)
      if (!localPath(binary) || !inside(dirname(dirname(candidate)), binary)) continue
      const info = await stat(binary)
      if (!info.isFile() || (process.platform !== 'win32' && info.mode & 0o002)) continue
      await access(binary, constants.X_OK)
      return binary
    } catch {}
  }
  throw new AudioError('未找到可用的本机 ffmpeg。请安装 ffmpeg，或使用单声道或双声道 PCM16 WAV。')
}

async function decode(
  handle: FileHandle,
  header: Buffer,
  start: number,
  count: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const seekable = /^(ftyp|moov|mdat|free|wide|skip)$/.test(header.toString('latin1', 4, 8))
  const binary = await findFfmpeg()
  signal.throwIfAborted()
  const args = [
    '-nostdin',
    '-v',
    'error',
    '-threads',
    '2',
    '-filter_threads',
    '1',
    '-max_alloc',
    '33554432',
    '-probesize',
    '4194304',
    '-analyzeduration',
    '5000000',
    '-max_streams',
    '32',
    '-protocol_whitelist',
    seekable ? 'fd' : 'pipe',
    '-format_whitelist',
    FORMATS,
    '-i',
    seekable ? 'fd:' : 'pipe:0',
    '-ss',
    start.toFixed(6),
    '-t',
    (count / RATE).toFixed(6),
    '-map',
    '0:a:0',
    '-ac',
    '1',
    '-ar',
    String(RATE),
    '-f',
    's16le',
    'pipe:1',
  ]
  return new Promise((resolveClip, reject) => {
    const child = spawn(binary, args, {
      cwd: dirname(binary),
      shell: false,
      windowsHide: true,
      env: {},
      stdio: [handle.fd, 'pipe', 'ignore'],
      signal,
      killSignal: 'SIGKILL',
    })
    const stdout = child.stdout!
    const output = Buffer.alloc(count * 2)
    let length = 0
    stdout.on('data', (chunk: Buffer) => {
      if (length + chunk.length > output.length) {
        child.kill('SIGKILL')
        reject(new AudioError('解码输出超过片段长度限制。'))
        return
      }
      length += chunk.copy(output, length)
    })
    stdout.on('error', () => {
      child.kill('SIGKILL')
      reject(new AudioError(DECODE_ERROR))
    })
    child.on('error', () => reject(new AudioError('无法运行本机 ffmpeg。')))
    child.on('close', code => {
      if (code !== 0 || !length || length % 2) reject(new AudioError(DECODE_ERROR))
      else resolveClip(output.subarray(0, length))
    })
  })
}

function wave(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(RATE, 24)
  header.writeUInt32LE(RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export async function audioClip(workspace: Workspace, args: Record<string, unknown>, cancel: AbortSignal) {
  const { path, start = 0, duration = 30 } = args
  if (typeof path !== 'string' || Object.keys(args).some(key => !['path', 'start', 'duration'].includes(key)))
    throw new AudioError('只接受 path、start 和 duration 参数。')
  if (typeof start !== 'number' || start < 0 || !Number.isSafeInteger(Math.round(start * RATE)))
    throw new AudioError('start 必须是非负的有效秒数。')
  if (typeof duration !== 'number' || !(duration > 0 && duration <= 60))
    throw new AudioError('duration 必须大于 0 且不超过 60 秒。')
  const count = Math.round(duration * RATE)
  if (!count) throw new AudioError(DECODE_ERROR)
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(25_000)])
  try {
    signal.throwIfAborted()
    const { handle, size, modified } = await openAudio(workspace, path)
    try {
      signal.throwIfAborted()
      const header = Buffer.alloc(Math.min(size, 65536))
      const read = await handle.read(header, 0, header.length, 0)
      if (read.bytesRead !== header.length || size < 12) throw new AudioError(DECODE_ERROR)
      const layout = pcmLayout(header, size)
      const pcm = layout
        ? await readPcm(handle, layout, start, count, signal)
        : await decode(handle, header, start, count, signal)
      const current = await handle.stat({ bigint: true })
      signal.throwIfAborted()
      if (current.mtimeNs !== modified || Number(current.size) !== size)
        throw new AudioError('音频文件已更改，请重试。')
      return { start, duration: pcm.length / (RATE * 2), wav: wave(pcm) }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (signal.aborted) throw new AudioError(cancel.aborted ? '音频读取已取消。' : '音频解码超时。')
    if (error instanceof AudioError) throw error
    throw new AudioError('无法读取本地音频文件，请检查路径和访问权限。')
  }
}
