import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import type { SessionRecord } from '@pixelsky/protocol'
import type { ResolvedProvider } from '../core/providers/store'

const COOLDOWN = 30 * 60_000
const TRANSIENT = 60_000
const MAX_ROUTES = 256
export const CODEX_ERROR_BYTES = 64 * 1024
type RouteState = 'pending' | 'limited' | 'unavailable'

/** 只在网关内记录线路摘要，不持有会话、账号、地址或密钥。 */
export function audioRoute(
  record: Pick<SessionRecord, 'platform'>,
  provider: Pick<ResolvedProvider, 'id' | 'baseUrl'> | null,
): string {
  const route = provider
    ? ['custom', provider.id, provider.baseUrl]
    : ['platform', record.platform!.account, record.platform!.groupId]
  return createHash('sha256').update(JSON.stringify(route)).digest('hex')
}

const isOverflow = (code: unknown) => code === 'context_length_exceeded' || code === 'request_too_large'
const TERMINAL = new Set(['response.completed', 'response.failed', 'response.incomplete', 'error'])

/** 只对已完整收齐的 Codex 400/422 错误体判定，正文提及错误码不算。 */
export function codexOverflowCode(bytes: Buffer) {
  if (!bytes.length || bytes.length > CODEX_ERROR_BYTES || !isUtf8(bytes)) return null
  try {
    const code: unknown = JSON.parse(bytes.toString('utf8'))?.error?.code
    return isOverflow(code) ? code : null
  } catch {
    return null
  }
}

export class AudioAttempt {
  private remaining = CODEX_ERROR_BYTES
  private sse = false
  private truncated = false
  private terminal = false
  private event = ''
  private tail = ''
  private data = ''

  constructor(private readonly settle: (state: 'limited' | 'unavailable' | null) => void) {}

  async send(post: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
    try {
      signal.throwIfAborted()
      const response = await post()
      const { status } = response
      if (status === 413) this.reject()
      else if (status === 408 || status >= 500) this.unavailable()
      else if (response.ok)
        this.sse = !!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')
      return response
    } catch (error) {
      if (!signal.aborted && (error as { code?: unknown } | null)?.code !== 'AUTH_EXPIRED') this.unavailable()
      throw error
    }
  }

  /** 只看 SSE 前 64 KiB 内的完整事件。 */
  observe(chunk: Buffer): void {
    if (!this.sse || this.truncated) return
    this.truncated = chunk.length > this.remaining
    // JSON 的字段名和错误码都是 ASCII，latin1 保留切块位置，不必解码其它内容。
    const lines = chunk.toString('latin1', 0, this.remaining).split('\n')
    this.remaining -= Math.min(this.remaining, chunk.length)
    lines[0] = this.tail + lines[0]
    this.tail = lines.pop()!
    for (const line of lines) this.line(line)
  }

  private line(line: string): void {
    if (line.startsWith('data:')) this.data += line.slice(5) + '\n'
    else if (line.startsWith('event:')) this.event = line.slice(6).trim()
    else if (!line || line === '\r') {
      const data = this.data.trim()
      if (data === '[DONE]' || TERMINAL.has(this.event)) this.terminal = true
      if (data.startsWith('{')) {
        try {
          const event = JSON.parse(data)
          const type = event.type ?? this.event
          if (TERMINAL.has(type)) this.terminal = true
          if (type === 'response.failed' && isOverflow(event.response?.error?.code)) this.reject()
          if (type === 'error' && isOverflow(event.code ?? event.error?.code)) this.reject()
        } catch {
          // 未解析的片段不作为超限依据。
        }
      }
      this.event = this.data = ''
    }
  }

  end(): void {
    if (this.sse && !this.truncated) {
      // 已看到整个流，才可判断提前结束。末尾可能没写空行，不改交给 CLI 的字节。
      this.line(this.tail)
      this.line('')
      if (!this.terminal) this.unavailable()
    }
  }

  reject(): void {
    this.settle('limited')
  }

  unavailable(): void {
    this.settle('unavailable')
  }

  release(): void {
    this.settle(null)
  }
}

/** 只有明确超限才回落到 64 MiB。在途或暂时故障时，网关用独立错误码结束本轮。 */
export class CodexAudioLimit {
  private readonly routes = new Map<string, { state: RouteState; until: number }>()

  status(key: string): RouteState | null {
    const now = Date.now()
    for (const [route, state] of this.routes) if (state.until <= now) this.routes.delete(route)
    return this.routes.get(key)?.state ?? (this.routes.size >= MAX_ROUTES ? 'pending' : null)
  }

  begin(key: string): AudioAttempt | null {
    if (this.status(key)) return null
    const pending = { state: 'pending' as const, until: Date.now() + COOLDOWN }
    this.routes.set(key, pending)
    return new AudioAttempt(state => {
      if (this.routes.get(key) !== pending) return
      if (state) this.routes.set(key, { state, until: Date.now() + (state === 'limited' ? COOLDOWN : TRANSIENT) })
      else this.routes.delete(key)
    })
  }
}
