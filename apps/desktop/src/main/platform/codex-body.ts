import { isUtf8 } from 'node:buffer'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { isAudioUrl } from './codex-compact-audio'
import { trimOldImages } from './codex-images'

export interface RequestJson {
  model?: unknown
  input?: unknown
  reasoning?: { effort?: unknown }
}

interface RequestBody {
  body: string | Buffer
  parsed: RequestJson
  dropped: number
}

const AUDIO = Buffer.from('"audio_url":"data:audio/')
const BASE64 = ';base64,'
const SLICE = 1024 * 1024

/**
 * 只缩短 Codex 写出的音频字符串，供 JSON.parse 校验结构、读模型和判断输入类型。
 * 只跳过整段普通 base64，保留引号和前缀。转义、控制字符等一律回到原文解析。
 * 每次最多检查一小段，让主进程有机会处理其它事件；不在正则里解释 JSON。
 */
async function metadata(bytes: Buffer): Promise<RequestJson | null> {
  let from = 0
  let checked = 0
  const parts: string[] = []
  for (;;) {
    const key = bytes.indexOf(AUDIO, from)
    if (key < 0) break
    const mime = key + AUDIO.length
    const semi = bytes.indexOf(59, mime)
    if (semi <= mime || semi - mime > 127 || !/^[\w.+-]+$/.test(bytes.toString('latin1', mime, semi))) return null
    const start = semi + BASE64.length
    if (bytes.toString('latin1', semi, start) !== BASE64) return null
    const end = bytes.indexOf(34, start)
    if (end <= start) return null
    for (let i = start; i < end; i += SLICE) {
      const next = Math.min(end, i + SLICE)
      const slice = bytes.toString('latin1', i, next)
      if (!(next === end ? /^[A-Za-z0-9+/]+={0,2}$/ : /^[A-Za-z0-9+/]+$/).test(slice)) return null
      checked += next - i
      if (checked >= SLICE) {
        await yieldTurn()
        checked = 0
      }
    }
    parts.push(bytes.toString('utf8', from, start + 1))
    from = end
  }
  if (!from) return null
  parts.push(bytes.toString('utf8', from))
  return JSON.parse(parts.join(''))
}

/** 只看消息和工具返回的直接内容，忽略声明、元数据和引用的 JSON 文本。 */
function hasAudio(input: unknown): boolean {
  if (!Array.isArray(input)) return false
  return input.some(item => {
    const message = item?.role === 'user' && (item.type === 'message' || item.type === undefined)
    const tool = item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output'
    const parts: unknown = message ? item.content : tool ? item.output : null
    return Array.isArray(parts) && parts.some(part => part?.type === 'input_audio' && isAudioUrl(part.audio_url))
  })
}

/** 原始字节不能用缩短过的元数据重建。只有改写时才需要完整 JSON。 */
export function fullBody(body: string | Buffer, parsed: RequestJson): RequestJson {
  return typeof body === 'string' ? parsed : JSON.parse(body.toString('utf8'))
}

/** 超限且删图也放不下时返回 null；限内 JSON 错误交给网关回 400。 */
export async function codexBody(
  bytes: Buffer,
  limit: number,
  allowAudio?: (model: unknown) => boolean,
): Promise<RequestBody | null> {
  const over = bytes.length > limit
  // image_url、input_audio 中的字符在 JSON 里只能原样写或用 Unicode 转义。
  const escaped = over && bytes.includes('\\u')
  const mayTrim = over && (escaped || bytes.includes('"image_url"'))
  const mayExtend = over && allowAudio && (escaped || bytes.includes('"input_audio"'))
  if (over && !mayTrim && !mayExtend) return null
  // 非法 UTF-8 解码为替换字符后再编码会改变请求内容和字节数，不能走放宽或删图路径。
  if (!isUtf8(bytes)) throw new SyntaxError('Invalid UTF-8')
  try {
    // 有可能删图时直接解析原文，避免先解析缩短版本、再为修剪重读整包。
    const info = !mayTrim ? await metadata(bytes) : null
    const body = info ? bytes : bytes.toString('utf8')
    const parsed: RequestJson = info ?? JSON.parse(body.toString())
    if (parsed === null) throw new SyntaxError('Invalid JSON request')
    if (!over || (mayExtend && hasAudio(parsed.input) && allowAudio?.(parsed.model))) {
      return { body: over ? bytes : body, parsed: info ? { model: info.model } : parsed, dropped: 0 }
    }
    if (!mayTrim) return null
    const dropped = trimOldImages(parsed, bytes.length, limit)
    return dropped === null ? null : { body: JSON.stringify(parsed), parsed, dropped }
  } catch (error) {
    if (over) return null
    throw error
  }
}
