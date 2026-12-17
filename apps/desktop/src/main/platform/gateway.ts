import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { describeError, logger, type CompactionRequestReport } from '@pixelsky/engine'
import { isAstraAudioModel, supportsPersistentEffort, type SessionRecord } from '@pixelsky/protocol'
import type { ResolvedProvider } from '../core/providers/store'
import {
  balanceProblem,
  classifyError,
  geminiPath,
  providerHeaders,
  redact,
  providerFallbackModel,
  upstreamMessage,
  upstreamUrl,
  type Fetch,
} from '../core/providers/upstream'
import { stripLongContextSuffix } from './pixel-env'
import { speaksPi } from '../../shared/provider-protocols'
import { codexBody, fullBody, type RequestJson } from './codex-body'
import { compactToolAudio, isLargeCompaction } from './codex-compact-audio'
import {
  audioRoute,
  CODEX_ERROR_BYTES,
  codexOverflowCode,
  CodexAudioLimit,
  type AudioAttempt,
} from './codex-audio-limit'
import { chatUsage, withUsageOption } from './chat-usage'
import { CacheUsageFix } from './usageFix'
import { compactionTap, type CompactionTap } from './compaction-tap'
import { platformModelApi } from '../../shared/platform-models'
import { vendorFallbackModel } from './vendor-models'
import type { SubagentTarget } from '../../shared/types/subagents'
import { SUBAGENT_OPTIONS_PATH } from './subagent-options'

const log = logger('gateway')

/** buf 里最后一个完整 SSE 事件结束的位置（事件以空行结尾，\n\n 或 \r\n\r\n）；一个都没有时是 0 */
export function eventEnd(buf: Buffer): number {
  const lf = buf.lastIndexOf('\n\n'),
    crlf = buf.lastIndexOf('\r\n\r\n')
  return Math.max(lf < 0 ? 0 : lf + 2, crlf < 0 ? 0 : crlf + 4)
}

/**
 * 上游中途断开时的说明。只用中文：Pi 按错误原文里的英文关键词（terminated、connection、timeout、stream ended、5xx 状态码……）
 * 决定要不要自动重试，重试会重发整段上下文、重新计费（pi-ai utils/retry.js）
 */
export const MID_STREAM_TEXT = '上游连接中途断开，这次请求已停止（不自动反复重试，避免重复计费）'

const midStreamError = `event: error\ndata: ${JSON.stringify({
  type: 'error',
  error: { type: 'api_error', message: MID_STREAM_TEXT },
})}\n\n`

/** Responses 中途断开：收尾用 response.failed（Pi 和 OpenAI SDK 都认这个终止事件；错误代码避开 server_error 这类会重试的词） */
const responsesFailed = (code = 'stream_interrupted', message = MID_STREAM_TEXT): string =>
  `event: response.failed\ndata: ${JSON.stringify({
    type: 'response.failed',
    response: {
      id: `resp_pixelsky_${randomUUID().replace(/-/g, '')}`,
      object: 'response',
      status: 'failed',
      error: { code, message },
      output: [],
    },
  })}\n\n`

/** 本机网关收的请求体上限 */
export const BODY_LIMIT = 64 * 1024 * 1024
/** 仅限同线路、同模型的 Codex Astra 音频输入；不影响其它请求和删图读取上限。 */
export const CODEX_AUDIO_BODY_LIMIT = 80 * 1024 * 1024
const OPTIONS_BODY_LIMIT = 64 * 1024
/** Antigravity（agy）的 Gemini 请求：/v1beta/models/{模型}:{方法}，平台线路转到云端同名接口（docs/antigravity-engine.md §13） */
export const GEMINI_PATH =
  /^\/v1beta\/models\/([A-Za-z0-9._-]{1,128}):(generateContent|streamGenerateContent|countTokens)$/
/** Codex 超限时最多读进来多大来删旧图；再大就直接回上下文超限 */
const TRIM_LIMIT = 4 * BODY_LIMIT
/** Codex 超过上限时的说明（Codex 按错误代码显示它自己的「上下文窗口不够」，这句只进日志和原始事件） */
const tooLargeText = (limit: number) =>
  `Request exceeds size limit (${limit / (1024 * 1024)} MB): compact the conversation`

/** Chat Completions 中途断开：OpenAI SDK 读到带 error 的数据块就报错 */
const chatFailed = `data: ${JSON.stringify({ error: { type: 'stream_interrupted', message: MID_STREAM_TEXT } })}\n\n`

/** 转发出去的这段 SSE 里有没有正常的收尾事件：Messages 的 message_stop、Responses 的终止事件、Chat 的 finish_reason 或 [DONE]，或者已有错误事件 */
const TERMINAL = {
  messages: /^event:\s*(?:message_stop|error)\s*$|"type"\s*:\s*"message_stop"/m,
  responses: /"type"\s*:\s*"(?:response\.(?:completed|incomplete|failed)|error)"|^event:\s*error\s*$/m,
  chat: /"finish_reason"\s*:\s*"|^data:\s*(?:\[DONE\]|\{\s*"error"\s*:)/m,
} as const

/** Codex 自带 auto_review 用的占位模型名：网关看到它就按共用审核目标转发 */
export const CODEX_REVIEW_MODEL = 'pixelsky-auto-review'

export type CodexReviewRoute =
  | { kind: 'platform'; groupId: string; model: string }
  | { kind: 'custom'; providerId: string; model: string }

/**
 * 本机网关自己回的错误：类型按状态码（以前一律 authentication_error，502、413 这类也被界面认成要重新登录）。
 * OpenAI 格式的 402 用 insufficient_quota：Pi 认这个词，不会自动重试
 */
export function gatewayErrorType(status: number, openai = false): string {
  if (status === 401) return 'authentication_error'
  if (status === 402) return openai ? 'insufficient_quota' : 'billing_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status === 503 || status === 529) return 'overloaded_error'
  if (status >= 500) return 'api_error'
  return 'invalid_request_error'
}

/** 余额不足 / 额度用完时给像素星空的说明：带上 billing，Pi 不会自动重试（这类错误重试也没用） */
export function balanceText(kind: 'balance' | 'quota', where: string, detail: string): string {
  const head = kind === 'balance' ? `${where}余额不足，请充值后重试` : `${where}的额度已用完`
  const tail = detail.length > 200 ? detail.slice(0, 200) + '…' : detail
  return `${head}（billing${tail ? '：' + tail : ''}）`
}

/** 像素星空的上游错误里这几种状态码可能其实是余额不足（Sub2api 用 403 / 429 回），要看一眼错误体 */
const BALANCE_STATUSES = new Set([400, 403, 429])

/** 像素星空把会话的模型名原样发出：去掉 Claude Code 的 `[1m]` 后缀，上游不认（Claude Code 自己发之前会去掉） */
export function withoutLongContextSuffix(body: string): string {
  if (!body.includes('[1m]') && !body.includes('[1M]')) return body
  const parsed = JSON.parse(body) as { model?: unknown }
  if (typeof parsed.model !== 'string') return body
  const model = stripLongContextSuffix(parsed.model)
  return model === parsed.model ? body : JSON.stringify({ ...parsed, model })
}

/** 计数接口这些状态码当作「没有这个接口」 */
const COUNT_TOKENS_MISSING = new Set([404, 405, 501])
const COUNT_TOKENS_RECHECK_MS = 60 * 60_000

/**
 * 平台的「在途预留」冲突（docs/ui/queue-jump-balance-403.md）：Sub2api 给每个请求先按估算占住一笔余额，
 * 被中断的请求要等后台计费扣完才释放；紧接着的请求（插队、停了马上再发）会因为「余额 − 在途 < 估算」被拒，
 * 回 403 billing_error「insufficient balance」，过几秒就好。同一个平台账号最近这么久内断开过请求，才认为是这种情况
 */
export const RESERVATION_WINDOW_MS = 20_000
/** 认出预留冲突后隔这么久重发一次（只重发一次；被拒的请求 Sub2api 没转发，不扣费） */
export const RESERVATION_RETRY_MS = 2_500

/** 等 ms；引擎断开（signal）时立刻抛出，交给外面按「引擎先断开了连接」收尾 */
const sleep = (ms: number, signal: AbortSignal): Promise<void> => delay(ms, undefined, { signal })

/**
 * 是不是 Sub2api 在途预留拒绝的回应：403 且错误文字正好是「insufficient balance」（Messages 和 Responses 的错误体都认）。
 * 余额真的用完（鉴权层）写的是「Insufficient account balance」，不算；余额低于预留门槛回的是同一句，分不出来，只多重发一次
 */
export function reservationConflict(status: number, text: string): boolean {
  if (status !== 403) return false
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message
    return typeof message === 'string' && message.trim().toLowerCase() === 'insufficient balance'
  } catch {
    return false
  }
}

export interface GatewaySession {
  secret: string
  recordId: string
  /** 像素星空子智能体单独走的站点（设置 › 子智能体）：这把密钥的请求按它选上游，其余照会话记录 */
  target?: SubagentTarget
}

/** 子智能体的请求：会话记录换成子智能体的站点和模型（计费、日志仍记在这个会话上） */
export function subagentRecord(record: SessionRecord, target: SubagentTarget): SessionRecord {
  return {
    ...record,
    platform: target.kind === 'platform' ? { groupId: target.groupId, account: target.account } : null,
    provider: target.kind === 'custom' ? { id: target.providerId } : null,
    model: target.model,
  }
}

/**
 * 本机网关：平台和自定义 API 的会话都经过它（docs/ui/custom-api.md §4.1）。引擎只拿到本机地址和会话密钥，
 * 每个请求按会话的当前记录选上游：平台发往云端服务，自定义 API 换上真实 Key 发往用户填的地址。
 */
export function platformGateway(options: {
  sessions: Map<string, GatewaySession>
  record: (id: string) => SessionRecord | null | Promise<SessionRecord | null>
  account: () => string | null
  fetch: (path: string, init: RequestInit) => Promise<Response>
  /** Claude Code 压缩请求换模型；models 是这条线路 / 这个接口可用的模型 */
  rewrite?: (body: string, models: () => Promise<string[]>) => Promise<string>
  /** 平台线路的模型，压缩换模型时核对 */
  routeModels?: (groupId: string) => Promise<string[]>
  /** Codex 自动审核用的模型；null 跟随对话模型 */
  reviewModel?: (record: SessionRecord) => string | null
  /**
   * 设了共用审核目标时，Codex 自带 auto_review 的请求（模型是 CODEX_REVIEW_MODEL 或旧别名 codex-auto-review）
   * 转发到哪：平台线路或 Responses 协议的自定义接口。null 照旧按会话线路
   */
  reviewRoute?: (record: SessionRecord) => CodexReviewRoute | null | Promise<CodexReviewRoute | null>
  /** 自定义 API：按 id 取接口配置（带真实 Key） */
  provider?: (id: string) => ResolvedProvider | null
  /** 直接发往自定义接口的 fetch（测试时替换） */
  upstream?: Fetch
  /** 发请求前用本机 ID 记一次；收到响应后带上 Sub2api 回传的 chargeId 再记一次（docs/cloud-service.md §4.9） */
  requestContext?: (
    record: SessionRecord,
  ) => ((requestId: string, model: string, chargeId?: string) => void | Promise<void>) | undefined
  /** Claude Code 压缩请求的实时进度（接通、首字、已输出多少、上游报错），按会话报给宿主 */
  compaction?: (record: SessionRecord, report: CompactionRequestReport) => void
  /** 在途预留冲突的等待（测试时缩短）：最近断开过的时间窗口、重发前等多久 */
  reservationRetry?: { windowMs: number; delayMs: number }
  /** 主模型调度：命令行问现在能选哪些模型；密钥不对时返回 null（这把密钥不在 sessions 里，发不了模型请求） */
  subagentOptions?: (token: string, request: unknown) => Promise<unknown | null>
}): Server {
  /** 没有计数接口的自定义接口地址 → 发现的时间；过一小时再试一次（接口可能补上了） */
  const noCountTokens = new Map<string, number>()
  /** 平台账号 → 最近一次引擎断开平台请求的时间（那个请求的在途预留可能还没释放） */
  const recentAborts = new Map<string, number>()
  const reservationRetry = options.reservationRetry ?? {
    windowMs: RESERVATION_WINDOW_MS,
    delayMs: RESERVATION_RETRY_MS,
  }
  /** 上游的缓存用量口径（GitHub #34）：按线路 / 接口 + 模型记住，含缓存的改回标准口径 */
  const usageFix = new CacheUsageFix()
  const audioLimits = new CodexAudioLimit()
  return createServer(async (req, res) => {
    const abort = new AbortController()
    let audioAttempt: AudioAttempt | null = null
    // 摘要减负后可能不再占用大包额度，但仍含用户原音和文字，不能记录回显或由网关重发。
    let compactedAudio = false
    const singleAttempt = () => compactedAudio || audioAttempt !== null
    const releaseAudio = () => audioAttempt?.release()
    res.on('close', () => {
      abort.abort()
      releaseAudio()
    })
    const dispatch = (send: () => Promise<Response>) => (audioAttempt ? audioAttempt.send(send, abort.signal) : send())
    const path = req.url?.split('?')[0] ?? ''
    // 日志（docs/ui/logging.md §4.5）：断在哪一段、什么时候、转发了多少
    const started = Date.now()
    let headersAt: number | null = null
    let status: number | null = null
    let bytes = 0
    let requestId: string | null = null
    let sessionId: string | null = null
    /** 已知的、不用每次记警告的失败（自定义接口没有计数接口） */
    let quiet = false
    /** 已经发往平台的请求属于哪个平台账号：引擎中途断开时记下（Sub2api 那边可能还占着它的在途预留） */
    let sentAccount: string | null = null
    const noteAbort = (): void => {
      if (sentAccount) recentAborts.set(sentAccount, Date.now())
    }
    /** 是压缩请求时读出进度报给会话 */
    let tap: CompactionTap | null = null
    const startTap = (record: SessionRecord, body: string | Buffer, requested: unknown): CompactionTap | null => {
      const report = options.compaction
      return report && !responses && !chat && !countTokens && typeof body === 'string'
        ? compactionTap(r => report(record, r), body, requested)
        : null
    }
    const trace = (error?: unknown) => ({
      path,
      ...(sessionId ? { sessionId } : {}),
      ...(requestId ? { requestId } : {}),
      status,
      elapsedMs: Date.now() - started,
      streamMs: headersAt === null ? null : Date.now() - headersAt,
      bytes,
      ...(error === undefined || compactedAudio ? {} : { error: describeError(error) }),
    })
    const responses = path === '/v1/responses'
    const chat = path === '/v1/chat/completions'
    const countTokens = path === '/v1/messages/count_tokens'
    const gemini = GEMINI_PATH.exec(path)
    const fail = (status: number, message: string, code?: string): void => {
      if (gemini) {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(
          JSON.stringify({
            error: { code: status, message, status: status === 401 ? 'UNAUTHENTICATED' : 'FAILED_PRECONDITION' },
          }),
        )
        return
      }
      const type = gatewayErrorType(status, responses || chat)
      res
        .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(
          JSON.stringify(
            responses || chat
              ? { error: { type, code: status === 402 ? type : code, message } }
              : { type: 'error', error: { type, message } },
          ),
        )
    }
    /**
     * Codex 的请求太大（超过本地上限或上游明确拒绝）：回它认得的上下文超限（response.failed + context_length_exceeded），
     * 下一轮先压缩，压缩请求也超限时它会丢掉最旧的历史再试；回 413 它只当普通错误重试，之后每轮都 413（ui/pixel-request-size.md §5）
     */
    const codexTooLarge = (message = 'Upstream rejected the request as too large: compact the conversation'): void => {
      status = 200
      res
        .writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
        .end(responsesFailed('context_length_exceeded', message))
    }
    /** 像素星空的会话（Pi 会按错误原文重试；余额错误、中途断开要按它的规则回） */
    let pixel = false
    /** 上游报余额不足时说是谁（平台 / 自定义接口「名字」），detail 里的 Key 去掉 */
    let balanceWhere = '平台'
    let redactDetail = (text: string): string => text
    /** usageKey：Messages 请求的「线路或接口 + 模型」，转发时按它校正缓存用量的口径；计数接口、Responses 不传 */
    const pipe = async (upstream: Response, usageKey: string | null = null): Promise<void> => {
      // 像素星空：余额不足 / 额度用完常以 403 / 429 回来（Sub2api），改成 402 加说明：界面按余额提示，Pi 不按 429 重试
      if (pixel && BALANCE_STATUSES.has(upstream.status)) {
        const text = await upstream.text()
        const kind = balanceProblem(text)
        if (kind) {
          status = 402
          headersAt = Date.now()
          bytes += Buffer.byteLength(text)
          log.warn('上游报余额不足或额度用完', { ...trace(), upstreamStatus: upstream.status })
          const message = balanceText(kind, balanceWhere, redactDetail(upstreamMessage(text)))
          tap?.fail(message)
          fail(402, message)
          return
        }
        upstream = new Response(text, { status: upstream.status, headers: upstream.headers })
      }
      // Responses 线路只有 Codex 和像素星空；像素星空（Pi）认 413，自己压缩重试
      if (responses && !pixel && upstream.status === 413) {
        // 大包和减负摘要已有明确状态码，不等待完整错误体，也不记录可能回显的音频。
        if (singleAttempt()) {
          void upstream.body?.cancel().catch(() => {})
          log.warn('上游说请求太大', { ...trace(), upstreamStatus: 413 })
        } else {
          const text = await upstream.text()
          log.warn('上游说请求太大', { ...trace(), upstreamStatus: 413, detail: redactDetail(upstreamMessage(text)) })
        }
        codexTooLarge()
        return
      }
      const output: Record<string, string> = {
        'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json',
        'Cache-Control': 'no-store',
      }
      for (const name of ['retry-after', 'x-request-id', 'request-id']) {
        const value = upstream.headers.get(name)
        if (value) output[name] = value
      }
      status = upstream.status
      headersAt = Date.now()
      tap?.response(upstream.status)
      // Codex 会重试部分 400/422。只暂存一份小错误体，超过上限立即按原状态流式转发。
      const codexError = responses && !pixel && (status === 400 || status === 422)
      let errorBody = codexError ? Buffer.allocUnsafe(CODEX_ERROR_BYTES) : null
      if (!errorBody) res.writeHead(upstream.status, output)
      // SSE 只按完整事件转发：上游中途断开时能接一个错误事件收尾，而不是掐断连接。Messages 一直这样；
      // Responses / Chat 只对像素星空（掐断的话 Pi 报 terminated、按它的规则重试三次）。Codex 遇到 response.failed 怎么处理没验证过，照旧
      // Gemini 原样转发（agy 自己处理断流），不按 Messages 的事件规则补错误事件
      const sse = !gemini && output['Content-Type'].includes('text/event-stream') && (pixel || (!responses && !chat))
      const protocol = responses ? 'responses' : chat ? 'chat' : 'messages'
      const failEvent = (): string => (responses ? responsesFailed() : chat ? chatFailed : midStreamError)
      // 像素星空：上游正常结束却没有收尾事件（云端的 Responses 中途断开就是这样）时也补一个错误事件，
      // 不然 Pi 报「stream ended before …」又去重试
      let terminal = !(pixel && sse && upstream.ok)
      // 非流式的成功响应（Claude Code 流式失败后会改用非流式再试）整个收齐再校正用量，响应体不大
      const rewriter = usageKey === null ? null : usageFix.request(usageKey)
      const whole = rewriter !== null && !sse && upstream.ok && output['Content-Type'].includes('json')
      const held: Buffer[] = []
      // Chat Completions：留下末尾一段，收尾时读最后一个 usage chunk 记进日志
      let chatTail = ''
      let tail: Buffer = Buffer.alloc(0)
      try {
        if (upstream.body)
          for await (const chunk of upstream.body) {
            if (abort.signal.aborted) break
            if (errorBody) {
              if (bytes + chunk.length <= errorBody.length) {
                errorBody.set(chunk, bytes)
                bytes += chunk.length
                continue
              }
              res.writeHead(upstream.status, output)
              if (bytes && !res.write(errorBody.subarray(0, bytes))) await once(res, 'drain', { signal: abort.signal })
              errorBody = null
            }
            bytes += chunk.length
            tap?.touch()
            let out = codexError ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(chunk)
            audioAttempt?.observe(out)
            if (chat) chatTail = (chatTail + out.toString('utf8')).slice(-256 * 1024)
            if (whole) {
              held.push(out)
              continue
            }
            if (sse) {
              const all = tail.length ? Buffer.concat([tail, out]) : out
              const end = eventEnd(all)
              out = all.subarray(0, end)
              tail = all.subarray(end)
              if ((rewriter || tap || !terminal) && out.length) {
                const text = out.toString('utf8')
                if (!terminal && TERMINAL[protocol].test(text)) terminal = true
                tap?.sse(text)
                const fixed = rewriter ? rewriter.sse(text) : text
                if (fixed !== text) out = Buffer.from(fixed, 'utf8')
              }
            } else if (tap && !upstream.ok) tap.body(out.toString('utf8'))
            if (out.length && !res.write(out)) await once(res, 'drain', { signal: abort.signal })
          }
      } catch (error) {
        if (!abort.signal.aborted) audioAttempt?.unavailable()
        if (!sse || abort.signal.aborted) throw error
        // 掐断连接的话 Claude Code 当成网络抖动，最多重试十几次，每次都重发整段上下文、重新计费（压缩时尤其贵）；
        // 回 error 事件：普通请求它只改用非流式再试一次，压缩直接失败
        log.warn('上游连接中途断开', trace(error))
        tap?.fail('上游连接中途断开')
        res.end(failEvent())
        return
      }
      if (errorBody && !abort.signal.aborted) {
        tail = errorBody.subarray(0, bytes)
        const code = codexOverflowCode(tail)
        if (code) {
          audioAttempt?.reject()
          // CLI 能直接处理这一种标准错误，保留上游原文和响应头。
          if (upstream.status !== 400 || code !== 'context_length_exceeded') return codexTooLarge()
        }
        res.writeHead(upstream.status, output)
      }
      if (!abort.signal.aborted) audioAttempt?.end()
      if (whole && held.length) res.write(rewriter!.json(Buffer.concat(held).toString('utf8')))
      // 最后一个事件后面没有空行：照样转发（收尾事件可能就在这里）
      if (!terminal && tail.length && TERMINAL[protocol].test(tail.toString('utf8'))) terminal = true
      if (!terminal && !abort.signal.aborted) {
        // 没收尾就结束了：半截事件丢掉，补一个错误事件
        log.warn('上游没发收尾事件就结束了', trace())
        tap?.fail('上游连接中途断开')
        res.end(failEvent())
        return
      }
      if (tail.length) res.write(tail)
      res.end()
      tap?.end()
      if (abort.signal.aborted) {
        noteAbort()
        log.info('引擎先断开了连接', trace())
      } else if (upstream.status >= 400 && !quiet) log.warn('上游返回错误', trace())
      else {
        const usage = chat && upstream.ok ? chatUsage(chatTail) : null
        log.debug('请求完成', { ...trace(), ...(usage ? { usage } : {}) })
      }
    }
    const passthrough = (): Record<string, string> => {
      const out: Record<string, string> = {}
      // 引擎自己的 User-Agent 都带上（Codex 的 codex_cli_rs/…、像素星空引擎的）：不带的话上游看到的是网关的默认 UA，
      // 中转按 UA 认客户端、排查日志都对不上
      for (const name of chat
        ? ['user-agent']
        : responses
          ? ['session_id', 'conversation_id', 'originator', 'openai-beta', 'user-agent']
          : // Claude Code 的身份头：Sub2api「仅限 Claude Code」的分组靠 User-Agent / X-App / anthropic-beta 认终端
            [
              'anthropic-version',
              'anthropic-beta',
              'user-agent',
              'x-app',
              'anthropic-dangerous-direct-browser-access',
            ]) {
        const value = req.headers[name]
        if (typeof value === 'string') out[name] = value
      }
      return out
    }

    const reviewRetryModel = (record: SessionRecord, requested: unknown): string | null => {
      if (singleAttempt() || !responses || record.engine !== 'codex' || !record.model || typeof requested !== 'string')
        return null
      if (requested === record.model) return null
      return requested === options.reviewModel?.(record) ? record.model : null
    }

    /**
     * 自定义 API：换上真实 Key 发往配置里的地址，不跟随跳转。请求的模型不在接口的模型列表里时（开关默认开），
     * Haiku 这类后台小任务换成后台小模型，其他换成会话当前的模型。
     */
    const forwardCustom = async (
      p: ResolvedProvider,
      record: SessionRecord,
      parsed: RequestJson,
      raw: string | Buffer,
    ) => {
      // Chat Completions：流式请求补 include_usage，没有最后那个 usage chunk 就记不上用量
      if (chat) parsed = withUsageOption(parsed as { model?: unknown; stream?: unknown; stream_options?: unknown })
      let body = chat ? JSON.stringify(parsed) : raw
      const ids = p.models.map(m => m.id)
      const requested = typeof parsed.model === 'string' ? parsed.model : null
      const fallback = providerFallbackModel(p, requested, record.model)
      if (fallback) {
        parsed = fullBody(raw, parsed)
        if (
          record.engine === 'codex' &&
          parsed.reasoning?.effort === 'persistent' &&
          !supportsPersistentEffort(record.engine, fallback)
        )
          delete parsed.reasoning.effort
        body = JSON.stringify({ ...parsed, model: fallback })
      }
      if (typeof body === 'string') {
        if (!responses && !chat && !countTokens && options.rewrite) body = await options.rewrite(body, async () => ids)
        if (pixel) body = withoutLongContextSuffix(body)
      }
      tap = startTap(record, body, requested)
      const headers = providerHeaders(p, {
        'content-type': 'application/json',
        accept: countTokens ? 'application/json' : 'text/event-stream',
        ...passthrough(),
      })
      const url = upstreamUrl(p, path)
      // 很多第三方接口没有计数接口：Claude Code 一次连发好几个，每次都 404。记住这个地址，之后在本机直接回 404
      // （它照样改用估算），不再发出去，也不再每次记警告（docs/ui/custom-api.md §8）
      if (countTokens) {
        const since = noCountTokens.get(url)
        if (since !== undefined && Date.now() - since < COUNT_TOKENS_RECHECK_MS) {
          status = 404
          res
            .writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            .end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'Not Found' } }))
          log.debug('计数接口不可用，本机直接回复', trace())
          return
        }
      }
      const post = (): Promise<Response> =>
        (options.upstream ?? fetch)(url, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: abort.signal,
        })
      let upstream: Response
      try {
        upstream = await dispatch(post)
        const retryWith = fallback ? null : reviewRetryModel(record, requested)
        if (retryWith && !upstream.ok) {
          await upstream.body?.cancel().catch(() => {})
          log.warn('自动审核模型调不通，改用对话模型重发', { ...trace(), status: upstream.status, model: requested })
          body = JSON.stringify({ ...fullBody(raw, parsed), model: retryWith })
          upstream = await post()
        }
      } catch (error) {
        if (abort.signal.aborted) throw error
        log.warn('连不上自定义接口', trace(error))
        const message = classifyError(error, url).message
        tap?.fail(message)
        fail(502, message)
        return
      }
      if (countTokens && COUNT_TOKENS_MISSING.has(upstream.status)) {
        quiet = true
        if (!noCountTokens.has(url) || Date.now() - noCountTokens.get(url)! >= COUNT_TOKENS_RECHECK_MS)
          log.info('自定义接口没有计数接口，之后在本机直接回复', {
            ...trace(),
            status: upstream.status,
            provider: p.name,
          })
        noCountTokens.set(url, Date.now())
      }
      if (responses || chat || countTokens) return pipe(upstream)
      const model = (JSON.parse(body.toString()) as RequestJson).model
      await pipe(upstream, `custom:${p.id}|${String(model ?? record.model ?? '')}`)
    }

    /**
     * 自定义 Gemini 接口（Antigravity）：模型在路径里。agy 会请求接口没列的模型（改名成 -preview、后台用 flash-lite，
     * 菜单选了 agy 不认的名字时它用自己的默认模型），开着兜底时换成会话当前的模型。响应原样回传（agy 自己处理断流）
     */
    const forwardGemini = async (
      p: ResolvedProvider,
      record: SessionRecord,
      requested: string,
      method: string,
      stream: boolean,
      body: Buffer,
    ) => {
      balanceWhere = `自定义接口「${p.name}」`
      redactDetail = text => redact(text, p)
      const ids = p.models.map(m => m.id)
      let model = requested
      if (p.modelFallback && ids.length && !ids.includes(requested))
        model = record.model && ids.includes(record.model) ? record.model : ids[0]!
      const url = upstreamUrl(p, geminiPath(model, method)) + (stream ? '?alt=sse' : '')
      let upstream: Response
      try {
        upstream = await (options.upstream ?? fetch)(url, {
          method: 'POST',
          headers: providerHeaders(p, {
            'content-type': 'application/json',
            accept: stream ? 'text/event-stream' : 'application/json',
            ...(typeof req.headers['user-agent'] === 'string' ? { 'user-agent': req.headers['user-agent'] } : {}),
          }),
          body,
          redirect: 'error',
          signal: abort.signal,
        })
      } catch (error) {
        if (abort.signal.aborted) throw error
        log.warn('连不上自定义接口', trace(error))
        fail(502, classifyError(error, url).message)
        return
      }
      await pipe(upstream)
    }

    try {
      if (req.method === 'POST' && path === SUBAGENT_OPTIONS_PATH && options.subagentOptions) {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size <= OPTIONS_BODY_LIMIT) chunks.push(Buffer.from(chunk))
        }
        if (size > OPTIONS_BODY_LIMIT) return fail(413, 'Request exceeds size limit')
        let request: unknown = null
        try {
          request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return fail(400, 'Invalid JSON request')
        }
        const token = req.headers.authorization?.replace(/^Bearer /i, '') ?? ''
        const reply = await options.subagentOptions(token, request)
        if (!reply) return fail(401, 'Invalid token')
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(reply))
        return
      }
      if (req.method === 'POST' && gemini) {
        // agy 带的是 x-goog-api-key（也认 ?key=）：值是这条会话的网关密钥
        const key = req.headers['x-goog-api-key'] ?? new URLSearchParams(req.url?.split('?')[1] ?? '').get('key')
        const session = [...options.sessions.values()].find(entry => entry.secret === key)
        const record = session ? await options.record(session.recordId) : null
        sessionId = record?.id ?? null
        // 自定义 Gemini 接口（docs/ui/custom-api.md §15）：换上真实 Key 发往接口地址
        let provider: ResolvedProvider | null = null
        if (record?.provider && !record.platform) {
          provider = options.provider?.(record.provider.id) ?? null
          if (!provider) {
            fail(401, '这个会话用的自定义接口已删除，请换一个接口')
            return
          }
          if (provider.protocol !== 'gemini') {
            fail(403, '接口协议与当前引擎不兼容')
            return
          }
          if (!provider.apiKey) {
            fail(401, `自定义接口「${provider.name}」还没有 Key，请在设置里填写`)
            return
          }
        } else if (!record?.platform || options.account() !== record.platform.account) {
          fail(401, '平台账号已退出或切换，请重新登录原账号')
          return
        }
        if (record.engine !== 'antigravity') {
          fail(403, '线路协议与当前引擎不兼容')
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size <= BODY_LIMIT) chunks.push(Buffer.from(chunk))
        }
        if (size > BODY_LIMIT) {
          fail(413, 'Request exceeds size limit')
          return
        }
        const [, model, method] = gemini
        const stream = new URLSearchParams(req.url?.split('?')[1] ?? '').get('alt') === 'sse'
        if (provider) {
          await forwardGemini(provider, record, model, method, stream, Buffer.concat(chunks))
          return
        }
        const platform = record.platform!
        // agy 不认菜单选的模型时（没登录读不到它的目录，或线路上的名字它没有）会改用自己的默认模型（如
        // gemini-3.1-pro-preview），线路里没有就 404。线路里没有请求的模型、却有会话选的模型时，换成会话的模型
        // 会话的模型名可能带着档位（gemini-4-neon-medium），线路里也可能只有系列名，两种都试
        let sentModel = model
        if (record.model && model !== record.model && options.routeModels) {
          const models = await options.routeModels(platform.groupId).catch(() => [] as string[])
          const series = record.model.replace(/-(?:low|medium|high|xhigh|max)$/, '')
          const fallback = [record.model, series].find(m => models.includes(m))
          if (models.length && !models.includes(model) && fallback && fallback !== model) {
            log.info('Antigravity 请求的模型不在线路里，换成会话选的模型', {
              ...trace(),
              requested: model,
              model: fallback,
            })
            sentModel = fallback
          }
        }
        requestId = `pixelsky-${randomUUID()}`
        const trackRequest = options.requestContext?.(record)
        // 先记下再发：记不上（SSH 断了）就不发，免得扣了费却对不上这一轮
        await trackRequest?.(requestId, sentModel)
        sentAccount = platform.account
        const upstream = await options.fetch(
          `/v1/platform/gemini/models/${sentModel}:${method}${stream ? '?alt=sse' : ''}`,
          {
            method: 'POST',
            headers: new Headers({
              'Content-Type': 'application/json',
              Accept: stream ? 'text/event-stream' : 'application/json',
              'X-PixelSky-Group': platform.groupId,
              'X-Client-Request-ID': requestId,
              ...(typeof req.headers['user-agent'] === 'string' ? { 'User-Agent': req.headers['user-agent'] } : {}),
            }),
            body: Buffer.concat(chunks),
            signal: abort.signal,
          },
        )
        const chargeId = upstream.headers.get('x-client-request-id')
        if (chargeId && chargeId !== requestId && /^[a-f0-9-]{36}$/.test(chargeId))
          await Promise.resolve(trackRequest?.(requestId, sentModel, chargeId)).catch(error =>
            log.warn('记不上平台请求的计费 ID', { ...trace(error), chargeId }),
          )
        await pipe(upstream)
        return
      }
      if (req.method !== 'POST' || (!responses && !chat && !countTokens && path !== '/v1/messages')) {
        fail(404, 'Unsupported gateway endpoint')
        return
      }
      const token = req.headers.authorization?.replace(/^Bearer /i, '') ?? req.headers['x-api-key']
      const session = [...options.sessions.values()].find(entry => entry.secret === token)
      const current = session ? await options.record(session.recordId) : null
      let record = current && session?.target ? subagentRecord(current, session.target) : current
      sessionId = record?.id ?? null
      let provider: ResolvedProvider | null = null
      if (record?.provider && !record.platform) {
        provider = options.provider?.(record.provider.id) ?? null
        if (!provider) {
          fail(401, '这个会话用的自定义接口已删除，请换一个接口')
          return
        }
        if (provider.protocol !== (responses ? 'responses' : chat ? 'chat' : 'anthropic')) {
          fail(403, '接口协议与当前引擎不兼容')
          return
        }
        if (!provider.apiKey) {
          fail(401, `自定义接口「${provider.name}」还没有 Key，请在设置里填写`)
          return
        }
      } else if (!record?.platform || options.account() !== record.platform.account) {
        fail(401, '平台账号已退出或切换，请重新登录原账号')
        return
      } else if (countTokens || chat) {
        // 平台线路没有 Chat Completions 入口（云端目录里没有这个协议）
        fail(404, 'Unsupported gateway endpoint')
        return
      }
      // 像素星空三种协议都能走：Messages（与 Claude Code 共用）、Responses（与 Codex 共用）、Chat Completions（只有它）
      const engineOk = chat
        ? speaksPi(record.engine)
        : responses
          ? record.engine === 'codex' || speaksPi(record.engine)
          : record.engine === 'claude' || speaksPi(record.engine)
      if (!engineOk) {
        fail(403, '线路协议与当前引擎不兼容')
        return
      }
      pixel = speaksPi(record.engine)
      if (provider) {
        const p = provider
        balanceWhere = `自定义接口「${p.name}」`
        redactDetail = text => redact(text, p)
      }
      const chunks: Buffer[] = []
      let size = 0
      // 超限也读完再回：中途跳出循环会销毁请求，回复可能发不全
      // Codex 的请求超限时要整段读进来删旧图，最多读到 TRIM_LIMIT
      const codex = responses && record.engine === 'codex'
      // 分片解析和异步记账都会让出事件循环，原记录本身也可能被就地更新。
      const original = codex && record.platform ? { ...record.platform } : null
      const samePlatform = () =>
        !original ||
        (options.account() === original.account &&
          record?.platform?.account === original.account &&
          record.platform.groupId === original.groupId)
      const keep = codex ? TRIM_LIMIT : BODY_LIMIT
      for await (const chunk of req) {
        size += chunk.length
        if (size <= keep) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        else chunks.length = 0
      }
      const bytesIn = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
      chunks.length = 0
      let body: string | Buffer
      let parsed: RequestJson
      let dropped: number | null = null
      let rejectedLimit = BODY_LIMIT
      try {
        if (codex && size <= keep) {
          // 只有原会话同型号直发才能精简工具音频或试用大包。排除审核换站、子智能体和自定义兜底。
          const compact = isLargeCompaction(size, req.headers)
          const model = record.model
          let route: string | undefined
          const source = record
          if (
            (size > BODY_LIMIT || compact) &&
            !session?.target &&
            model &&
            isAstraAudioModel(model) &&
            !(provider && providerFallbackModel(provider, model, model))
          ) {
            route = audioRoute({ platform: original }, provider)
          }
          const sameTarget = (requested: unknown) => {
            // 分片校验会让出事件循环，改写或占用线路前再确认目标和兜底规则。
            if (!model || requested !== model || source.model !== model || abort.signal.aborted) return false
            if (compact && (session?.target || (provider && source.provider?.id !== provider.id))) return false
            if (!provider && !source.platform) return false
            if (provider && providerFallbackModel(provider, model, model)) return false
            return audioRoute(source, provider) === route
          }
          // 压缩先减负再按实际字节数走原限额。限内摘要不占大包通道，冷却期间也能发送。
          const summary = compact && route ? await compactToolAudio(bytesIn, sameTarget) : null
          if (abort.signal.aborted) return
          if (summary) {
            compactedAudio = true
            log.info('Codex 压缩省略工具音频', { count: summary.count, before: size, after: summary.bytes.length })
            size = summary.bytes.length
          }
          const key = size > BODY_LIMIT && route && audioLimits.status(route) !== 'limited' ? route : undefined
          const allowAudio = (requested: unknown) => {
            if (!key || !sameTarget(requested) || audioLimits.status(key) === 'limited') return false
            if (size <= CODEX_AUDIO_BODY_LIMIT) return true
            rejectedLimit = CODEX_AUDIO_BODY_LIMIT
            return false
          }
          const result = await codexBody(summary?.bytes ?? bytesIn, BODY_LIMIT, key ? allowAudio : undefined)
          if (abort.signal.aborted) return
          if (!samePlatform()) return fail(401, '平台账号已退出或切换，请重新登录原账号')
          if (summary && result && !sameTarget(result.parsed.model)) return fail(403, '请求目标与当前会话不一致')
          if (key && result?.dropped === 0) {
            audioAttempt = audioLimits.begin(key)
            if (!audioAttempt) {
              const state = audioLimits.status(key)
              if (state === 'limited') return codexTooLarge(tooLargeText(BODY_LIMIT))
              // CLI 会反复重试 5xx；这里明确结束本轮，避免重复上传和误触发压缩。
              if (state === 'unavailable')
                return fail(400, '该线路的上游刚刚出错，音频请求暂未转发，请稍后重试', 'audio_route_unavailable')
              return fail(400, '该线路正在处理另一个大音频请求，请稍后重试', 'audio_route_busy')
            }
          }
          dropped = result?.dropped ?? null
          body = result?.body ?? ''
          parsed = result?.parsed ?? {}
        } else {
          body = bytesIn.toString('utf8')
          parsed = size <= keep ? JSON.parse(body) : {}
        }
      } catch {
        fail(400, 'Invalid JSON request')
        return
      }
      if (size > BODY_LIMIT && dropped !== 0) {
        log.warn('请求超过本机网关的大小上限', {
          ...trace(),
          size,
          engine: record.engine,
          model: record.model,
          droppedImages: dropped,
        })
        if (dropped === null) {
          if (codex)
            codexTooLarge(
              size > keep && isAstraAudioModel(record.model)
                ? 'Request exceeds size limit (64 MB, up to 80 MB for eligible audio): compact the conversation'
                : tooLargeText(rejectedLimit),
            )
          else fail(413, 'Request exceeds size limit')
          return
        }
      }
      // Codex 自带 auto_review 的请求：设了共用审核目标时整条换到目标的线路或接口（不看会话走哪条）
      const reviewRoute =
        responses &&
        record.engine === 'codex' &&
        (parsed.model === CODEX_REVIEW_MODEL || parsed.model === 'codex-auto-review')
          ? ((await options.reviewRoute?.(record)) ?? null)
          : null
      if (reviewRoute) {
        parsed = { ...fullBody(body, parsed), model: reviewRoute.model }
        body = JSON.stringify(parsed)
        if (reviewRoute.kind === 'custom') {
          const p = options.provider?.(reviewRoute.providerId) ?? null
          if (!p?.apiKey || p.protocol !== 'responses') {
            fail(401, '自动审核用的自定义接口不可用，请在设置里重新选择审核模型')
            return
          }
          provider = p
          record = { ...record, platform: null, provider: { id: p.id }, model: reviewRoute.model }
          balanceWhere = `自定义接口「${p.name}」`
          redactDetail = text => redact(text, p)
        } else {
          const account = options.account()
          if (!account) {
            fail(401, '自动审核需要登录像素星空账号')
            return
          }
          provider = null
          record = {
            ...record,
            provider: null,
            platform: { account, groupId: reviewRoute.groupId },
            model: reviewRoute.model,
          }
          balanceWhere = '平台'
          redactDetail = text => text
        }
        log.info('Codex 自动审核转发到所选审核模型', { ...trace(), kind: reviewRoute.kind, model: reviewRoute.model })
      }
      // 旧版 Codex 可能仍请求目录里的审核别名。转换后走正常的模型校验和回退。
      if (responses && record.engine === 'codex' && parsed.model === 'codex-auto-review') {
        const review = options.reviewModel?.(record) ?? (provider ? record.model : null)
        if (review) {
          parsed = { ...fullBody(body, parsed), model: review }
          body = JSON.stringify(parsed)
        }
      }
      if (provider) {
        await forwardCustom(provider, record, parsed, body)
        return
      }

      const platform = record.platform!
      const api = responses ? 'responses' : 'messages'
      const recordApi = platformModelApi(record.model)
      if (recordApi && recordApi !== api) {
        fail(403, '线路协议与当前引擎不兼容')
        return
      }
      const trackRequest = options.requestContext?.(record)
      let reviewFallback: string | null = null
      if (responses && (!parsed.model || (record.model && parsed.model !== record.model))) {
        const back = reviewRetryModel(record, parsed.model)
        if (!back) {
          fail(403, '请求模型与当前平台会话不一致')
          return
        }
        const models = await (options.routeModels?.(platform.groupId) ?? Promise.resolve([])).catch(
          () => [] as string[],
        )
        if (models.includes(String(parsed.model))) reviewFallback = back
        else {
          log.info('自动审核模型不在这个分组里，改用对话模型', { ...trace(), model: parsed.model })
          parsed = { ...fullBody(body, parsed), model: back }
          body = JSON.stringify(parsed)
        }
      }
      const headers = new Headers({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-PixelSky-Group': platform.groupId,
      })
      for (const [name, value] of Object.entries(passthrough())) headers.set(name, value)
      if (typeof body === 'string') {
        if (!responses && options.rewrite)
          body = await options.rewrite(body, () => options.routeModels?.(platform.groupId) ?? Promise.resolve([]))
        if (pixel) body = withoutLongContextSuffix(body)
      }
      // DeepSeek 这类线路没有 Claude 模型：Claude Code 请求的 claude-* 换成线路里的模型（haiku 后台请求换小模型）
      if (!responses && options.routeModels) {
        const sent = JSON.parse(body.toString()) as RequestJson
        const fallback = vendorFallbackModel(
          await options.routeModels(platform.groupId),
          typeof sent.model === 'string' ? sent.model : null,
          record.model,
        )
        if (fallback) body = JSON.stringify({ ...sent, model: fallback })
      }
      requestId = `pixelsky-${randomUUID()}`
      const sent = codex ? parsed : (JSON.parse(body.toString()) as RequestJson)
      let model = String(sent.model ?? record.model ?? 'unknown')
      const modelApi = platformModelApi(model)
      if (modelApi && modelApi !== api) {
        fail(403, '线路协议与当前引擎不兼容')
        return
      }
      headers.set('X-Client-Request-ID', requestId)
      tap = startTap(record, body, parsed.model)
      // 先记下再发：记不上（SSH 断了）就不发，免得扣了费却对不上这一轮
      await trackRequest?.(requestId, model)
      if (!reviewRoute && !samePlatform()) return fail(401, '平台账号已退出或切换，请重新登录原账号')
      if (compactedAudio) {
        abort.signal.throwIfAborted()
        if (record.model !== model || session?.target) return fail(403, '请求目标与当前会话不一致')
      }
      const send = (): Promise<Response> =>
        options.fetch(responses ? '/v1/platform/responses' : '/v1/platform/messages', {
          method: 'POST',
          headers,
          body,
          signal: abort.signal,
        })
      sentAccount = platform.account
      let upstream = await dispatch(send)
      // 刚断开过一个请求（插队、停了马上再发）就被在途预留拒了：旧请求的预留几秒后才释放，等一下原样重发一次，
      // 引擎看不到这次拒绝（docs/ui/queue-jump-balance-403.md）。还被拒就照常转给引擎
      const aborted = recentAborts.get(platform.account)
      if (
        !singleAttempt() &&
        upstream.status === 403 &&
        aborted !== undefined &&
        Date.now() - aborted <= reservationRetry.windowMs
      ) {
        const text = await upstream.text()
        if (reservationConflict(upstream.status, text)) {
          log.info('平台的在途预留还没释放，稍后重发一次', { ...trace(), abortedMsAgo: Date.now() - aborted })
          await sleep(reservationRetry.delayMs, abort.signal)
          upstream = await send()
        } else upstream = new Response(text, { status: upstream.status, headers: upstream.headers })
      }
      if (!singleAttempt() && reviewFallback && !upstream.ok) {
        await upstream.body?.cancel().catch(() => {})
        log.warn('自动审核模型调不通，改用对话模型重发', { ...trace(), status: upstream.status, model })
        body = JSON.stringify({ ...fullBody(body, parsed), model: reviewFallback })
        model = reviewFallback
        requestId = `pixelsky-${randomUUID()}`
        headers.set('X-Client-Request-ID', requestId)
        await trackRequest?.(requestId, model)
        upstream = await send()
      }
      // Sub2api 不认我们的 ID，调用记录按它自己生成、回在响应头里的 ID 记（docs/cloud-service.md §4.9）
      const chargeId = upstream.headers.get('x-client-request-id')
      if (chargeId && chargeId !== requestId && /^[a-f0-9-]{36}$/.test(chargeId))
        await Promise.resolve(trackRequest?.(requestId, model, chargeId)).catch(error =>
          log.warn('记不上平台请求的计费 ID', { ...trace(error), chargeId }),
        )
      await pipe(upstream, responses ? null : `platform:${platform.groupId}|${model}`)
    } catch (error) {
      if (abort.signal.aborted) tap?.end()
      else tap?.fail((error as Error).message || '上游请求失败')
      if (abort.signal.aborted) noteAbort()
      if (abort.signal.aborted) log.info('引擎先断开了连接', trace(error))
      else if (res.headersSent) log.warn('上游连接中途断开', trace(error))
      else if ((error as { code?: unknown }).code !== 'AUTH_EXPIRED') log.warn('上游请求失败', trace(error))
      // 平台账号的登录失效（过期或被吊销）：401 加上原因，引擎不会当成暂时故障反复重试
      if (!res.headersSent)
        fail((error as { code?: unknown }).code === 'AUTH_EXPIRED' ? 401 : 502, (error as Error).message)
      else res.destroy()
    } finally {
      releaseAudio()
    }
  })
}
