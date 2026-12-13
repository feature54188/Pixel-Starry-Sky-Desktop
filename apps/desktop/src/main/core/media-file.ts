import { open } from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import { MEDIA_CHUNK_BYTES, mediaMime, type MediaPreview } from '@pixelsky/protocol'

export function mediaVersion(info: Stats): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function matchesMedia(head: Buffer, mime: string): boolean {
  const tag = head.toString('latin1', 0, 4)
  switch (mime) {
    case 'audio/wav':
      return /^(RIFF|RF64|RIFX)$/.test(tag) && head.toString('latin1', 8, 12) === 'WAVE'
    case 'audio/flac':
      return tag === 'fLaC'
    case 'audio/ogg':
    case 'video/ogg':
      return tag === 'OggS'
    case 'audio/webm':
    case 'video/webm':
      return head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3
    case 'audio/mpeg':
    case 'audio/aac':
      return tag.startsWith('ID3') || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)
    case 'audio/mp4':
    case 'video/mp4':
    case 'video/quicktime':
      return /^(ftyp|moov|mdat|wide)$/.test(head.toString('latin1', 4, 8))
    default:
      return false
  }
}

export async function mediaInfo(file: string, info: Stats, strict = false): Promise<MediaPreview | null> {
  const mime = mediaMime(file)
  if (!mime || !info.isFile()) return null
  const handle = await open(file, readFlags)
  try {
    const current = await handle.stat()
    if (strict && mediaVersion(current) !== mediaVersion(info)) throw new Error('文件已更改，请重新打开')
    const prefix = Buffer.alloc(512)
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0)
    const head = prefix.subarray(0, bytesRead)
    // LFS 指针和误用媒体后缀的可读文本继续用文本编辑器打开。
    if (strict) {
      if (!matchesMedia(head, mime)) return null
      if (mediaVersion(await handle.stat()) !== mediaVersion(current)) throw new Error('文件已更改，请重新打开')
    } else if (
      !head.length ||
      (!/^(?:ID3|OggS|fLaC|RIFF)/.test(head.toString('latin1', 0, 4)) &&
        head.every(b => b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)))
    )
      return null
    return { kind: 'media', mime, bytes: current.size, version: mediaVersion(current) }
  } finally {
    await handle.close()
  }
}

/** The caller resolves the workspace or recorded artifact path on every request. */
export async function readMediaChunk(file: string, expected: unknown, offset: unknown): Promise<string> {
  if (!mediaMime(file) || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error('无效的媒体读取请求')
  const handle = await open(file, readFlags)
  try {
    const info = await handle.stat()
    if (!info.isFile() || mediaVersion(info) !== expected) throw new Error('文件已更改，请重新打开')
    if (offset >= info.size) throw new Error('读取位置超过文件大小')
    const data = Buffer.alloc(Math.min(MEDIA_CHUNK_BYTES, info.size - offset))
    let read = 0
    while (read < data.length) {
      const { bytesRead } = await handle.read(data, read, data.length - read, offset + read)
      if (!bytesRead) throw new Error('文件已更改，请重新打开')
      read += bytesRead
    }
    if (mediaVersion(await handle.stat()) !== expected) throw new Error('文件已更改，请重新打开')
    return data.toString('base64')
  } finally {
    await handle.close()
  }
}
