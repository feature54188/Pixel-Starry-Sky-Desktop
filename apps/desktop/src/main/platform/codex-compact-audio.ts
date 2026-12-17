import { isUtf8 } from 'node:buffer'
import { setImmediate as yieldTurn } from 'node:timers/promises'

const TURN_METADATA = 'x-codex-turn-metadata'
const COMPACT_AUDIO_THRESHOLD = 32 * 1024 * 1024
const METADATA_LIMIT = 16 * 1024
const SLICE = 1024 * 1024
const PLACEHOLDER = Buffer.from(
  JSON.stringify({ type: 'input_text', text: '[Tool audio omitted from compaction. Re-read the original if needed.]' }),
)

function isCompaction(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > METADATA_LIMIT) return false
  try {
    return JSON.parse(value)?.request_kind === 'compaction'
  } catch {
    return false
  }
}

/** 只认 CLI 的请求头。正文同名标志可否决，不能单独触发。 */
export function isLargeCompaction(size: number, headers: Record<string, unknown>): boolean {
  return size > COMPACT_AUDIO_THRESHOLD && isCompaction(headers[TURN_METADATA])
}

export function isAudioUrl(value: unknown): boolean {
  return typeof value === 'string' && /^data:audio\/[\w.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
}

/**
 * 仅取长字符串的类型。分段校验原 JSON 转义和 base64，既不保留整串，也不把坏数据缩成合法音频。
 * latin1 的每个字符对应原文一个字节；调用前已检查 UTF-8，协议标识只含 ASCII。
 */
async function longString(bytes: Buffer, start: number, end: number): Promise<string> {
  let audio = true
  for (let i = start; i < end; ) {
    let next = end - i <= SLICE + 16 ? end : i + SLICE
    // 不切断反斜杠转义（最长为 \uXXXX），从切点前最后一串反斜杠的开头重读。
    if (next < end) {
      let cut = next
      while (cut > next - 5 && bytes[cut - 1] !== 92) cut--
      if (bytes[cut - 1] === 92) {
        while (cut > i && bytes[cut - 1] === 92) cut--
        next = cut === i ? i + SLICE : cut
      }
    }
    const raw = bytes.toString('latin1', i, next)
    const text: string = JSON.parse('"' + raw + '"')
    if (i === start) audio = isAudioUrl(text) && (next === end || !text.endsWith('='))
    else if (audio) audio = (next === end ? /^[A-Za-z0-9+/]+={0,2}$/ : /^[A-Za-z0-9+/]+$/).test(text)
    i = next
    if (i < end) await yieldTurn()
  }
  return audio ? '"data:audio/wav;base64,A"' : '"..."'
}

/**
 * 生成只供 JSON.parse 识别路径的索引。只在 input[i].output[j] 所在深度的非空对象末尾
 * 追加原始字节区间（同名键也由最后一项覆盖）。索引不转发，不用其中的字符串重建原文。
 * 结构过于复杂时退回原大小规则，避免在主进程同步解析一整份大包。
 */
async function indexBody(bytes: Buffer) {
  const parts: string[] = []
  let from = 0
  let depth = 0
  let start = 0
  let quote = -1
  let lastQuote = -1
  let escaped = false
  let retained = 0
  const append = (end: number, replacement: string, resume: number) => {
    retained += end - from + replacement.length
    if (retained > 8 * SLICE || parts.length >= 100_000) return false
    parts.push(bytes.toString('utf8', from, end), replacement)
    from = resume
    return true
  }
  for (let i = 0; i < bytes.length; i += SLICE) {
    const chunk = bytes.toString('latin1', i, i + SLICE)
    const tokens = /["{}[\]]|\\[\s\S]?/g
    tokens.lastIndex = escaped ? 1 : 0
    escaped = false
    for (let match; (match = tokens.exec(chunk)); ) {
      const at = i + match.index
      const token = match[0]
      if (quote >= 0) {
        if (token === '\\') escaped = true
        if (token !== '"') continue
        if (at - quote - 1 > METADATA_LIMIT && !append(quote, await longString(bytes, quote + 1, at), at + 1))
          return null
        lastQuote = at
        quote = -1
      } else if (token === '"') quote = at
      else if (token === '{' || token === '[') {
        if (++depth === 5) start = at
      } else if (token === '}' || token === ']') {
        if (depth-- === 5 && token === '}' && lastQuote > start) {
          if (!append(at, ',"__range":[' + start + ',' + (at + 1) + ']', at)) return null
        }
      } else return null
    }
    await yieldTurn()
  }
  if (!append(bytes.length, '', bytes.length)) return null
  return JSON.parse(parts.join(''))
}

export async function compactToolAudio(bytes: Buffer, matches: (model: unknown) => boolean) {
  if (!isUtf8(bytes)) return null
  // 索引只是优化。无法定位时把原文交给 codexBody，仍由它负责校验和超限处理。
  const parsed = await indexBody(bytes).catch(() => null)
  const metadata = parsed?.client_metadata?.[TURN_METADATA]
  if (metadata !== undefined && !isCompaction(metadata)) return null
  if (!Array.isArray(parsed?.input) || !matches(parsed.model)) return null

  let from = 0
  const chunks: Buffer[] = []
  for (const item of parsed.input) {
    if (item?.type !== 'function_call_output' && item?.type !== 'custom_tool_call_output') continue
    if (!Array.isArray(item.output)) continue
    for (const part of item.output) {
      if (part?.type !== 'input_audio' || !isAudioUrl(part.audio_url)) continue
      if (!Array.isArray(part.__range)) return null
      const [start, end] = part.__range
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < from ||
        end <= start ||
        bytes[start] !== 123 ||
        bytes[end - 1] !== 125
      )
        return null
      chunks.push(bytes.subarray(from, start), PLACEHOLDER)
      from = end
    }
  }
  if (!from) return null
  const count = chunks.length / 2
  chunks.push(bytes.subarray(from))
  return { bytes: Buffer.concat(chunks), count }
}
