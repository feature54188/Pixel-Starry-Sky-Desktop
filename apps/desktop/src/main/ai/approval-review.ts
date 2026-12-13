import { randomUUID } from 'node:crypto'
import type { ApprovalReviewResult } from '@pixelsky/engine'
import {
  resolveModelCapabilities,
  type ApprovalRequest,
  type AutoReviewTarget,
  type SessionRecord,
} from '@pixelsky/protocol'
import type { AppContext } from '../app/context'
import type { ProviderStore } from '../core/providers/store'
import { platformFetch, signedInEmail } from '../account/account'
import { oneShotBody, parseReply } from '../core/ai/oneshot'
import { REVIEW_SYSTEM, reviewToolApproval } from '../core/ai/approval-review'
import {
  geminiPath,
  PROTOCOL_PATH,
  providerFallbackModel,
  smallModelOf,
  upstreamUrl,
  providerHeaders,
} from '../core/providers/upstream'
import { platformGroups, platformPixelApi, routeModels } from '../platform/platform'
import { CODEX_REVIEW_MODEL, type CodexReviewRoute } from '../platform/gateway'
import type { CodexReviewPlan } from '@pixelsky/engine'
import type { OneShotProtocol } from '../core/ai/oneshot'
import { platformModelApi, platformModelSupportsEngine } from '../../shared/platform-models'

/** 审核回复的上限：推理模型会先花一部分在思考上，300 不够用 */
const REVIEW_MAX_TOKENS = 1024

/** 截断的回复里已经有完整的 JSON 决定时照样用 */
const hasDecision = (text: string): boolean => /\{[^{}]*"decision"\s*:\s*"(?:allow|deny)"[^{}]*\}/.test(text)

export function reviewEngineApproval(
  ctx: AppContext,
  session: SessionRecord,
  request: ApprovalRequest,
  userRequest: string,
): Promise<ApprovalReviewResult> {
  if (!ctx.engine) return Promise.resolve(null)
  const engine = ctx.engine
  return reviewToolApproval(
    engine,
    session,
    request,
    userRequest,
    (configured, prompt, signal) => reviewRouteApproval(ctx.providers, session, configured, prompt, signal),
    {
      target: () => {
        const target = engine.engineConfig().codex.autoReviewTarget
        if (
          target &&
          resolveModelCapabilities(session).review === 'native' &&
          codexReviewPlan(target, session, ctx.providers).kind === 'native'
        )
          return null
        return target
      },
      call: (target, prompt, signal) => reviewTargetApproval(ctx, target, prompt, signal),
    },
  )
}

/**
 * 按设置里选的来源和模型审核，和会话走哪条线路无关：平台线路经云端、自定义接口直连接口，
 * 本机授权（Claude / ChatGPT / Google）才用本机引擎的登录
 */
export async function reviewTargetApproval(
  ctx: Pick<AppContext, 'engine' | 'providers'>,
  target: AutoReviewTarget,
  prompt: string,
  signal: AbortSignal,
): Promise<string | { manualReason: string }> {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (target.source === 'claude' || target.source === 'codex' || target.source === 'antigravity') {
    if (!ctx.engine) return { manualReason: '审核引擎还没准备好，请手动确认。' }
    const reply = await ctx.engine.oneShot(
      target.source,
      { model: target.model, prompt: REVIEW_SYSTEM + '\n\n' + prompt },
      signal,
    )
    return reply.text
  }
  const model = target.model
  if (!model) return { manualReason: '没有选择审核模型，请手动确认。' }
  if (target.source === 'custom') {
    const provider = target.providerId ? ctx.providers?.resolve(target.providerId) : null
    if (!provider?.apiKey) return { manualReason: '自动审核的自定义接口或密钥不可用，请手动确认。' }
    const protocol: OneShotProtocol = provider.protocol
    const path = protocol === 'gemini' ? geminiPath(model, 'generateContent') : PROTOCOL_PATH[protocol]
    const response = await fetch(upstreamUrl(provider, path), {
      method: 'POST',
      body: JSON.stringify(
        oneShotBody({ protocol, model, system: REVIEW_SYSTEM, prompt, maxTokens: REVIEW_MAX_TOKENS }),
      ),
      signal,
      redirect: 'error',
      headers: providerHeaders(provider, headers),
    })
    return readReview(response, protocol)
  }
  if (target.source !== 'platform') return { manualReason: '自动审核来源不可用，请手动确认。' }
  if (!signedInEmail()) return { manualReason: '自动审核需要登录像素星空账号，请手动确认。' }
  let groups: string[]
  if (target.groupId) groups = [target.groupId]
  else {
    // 没指定线路：按倍率从低到高试有这个模型的线路，最多 3 条
    const all = await platformGroups().catch(() => [])
    groups = all
      .filter(g => g.models.includes(model))
      .sort((a, b) => a.rate_multiplier - b.rate_multiplier)
      .slice(0, 3)
      .map(g => g.id)
    if (!groups.length) return { manualReason: `平台线路上没有审核模型 ${model}，请手动确认。` }
  }
  let last: string | { manualReason: string } = { manualReason: '自动审核的平台线路不可用，请手动确认。' }
  for (const groupId of groups) {
    const protocol: OneShotProtocol =
      platformModelApi(model) === 'messages'
        ? 'anthropic'
        : platformPixelApi(groupId, model) === 'openai-responses'
          ? 'responses'
          : 'anthropic'
    const response = await platformFetch(
      protocol === 'responses' ? '/v1/platform/responses' : '/v1/platform/messages',
      {
        method: 'POST',
        body: JSON.stringify(
          oneShotBody({ protocol, model, system: REVIEW_SYSTEM, prompt, maxTokens: REVIEW_MAX_TOKENS }),
        ),
        signal,
        headers: {
          ...headers,
          'X-PixelSky-Group': groupId,
          'X-Client-Request-ID': 'pixelsky-' + randomUUID(),
          ...(protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
        },
      },
    )
    last = await readReview(response, protocol)
    // 线路拒绝或没有这个模型时换下一条；其它错误照实交回人工
    if (typeof last === 'string' || ![400, 403, 404].includes(response.status)) return last
  }
  return last
}

async function readReview(response: Response, protocol: OneShotProtocol): Promise<string | { manualReason: string }> {
  if (!response.ok) return { manualReason: `自动审核接口返回 HTTP ${response.status}，请手动确认。` }
  const reply = parseReply(protocol, await response.json())
  if (reply.truncated && !hasDecision(reply.text)) return { manualReason: '自动审核模型的回复被截断，请手动确认。' }
  return reply.text
}

/** 平台和自定义 API 的密钥只在桌面进程使用。远程宿主经已连接的桌面调用同一线路。 */
export async function reviewRouteApproval(
  providers: ProviderStore | null,
  session: SessionRecord,
  configured: string | null,
  prompt: string,
  signal: AbortSignal,
): Promise<string | { manualReason: string }> {
  const route = session.platform
  if (route && route.account !== signedInEmail())
    return { manualReason: '自动审核需要登录这个会话的平台账号，请手动确认。' }
  const provider = !route && session.provider ? providers?.resolve(session.provider.id) : null
  if (!route && !provider?.apiKey) return { manualReason: '自动审核的自定义接口或密钥不可用，请手动确认。' }
  let model = configured || session.model
  if (provider) {
    if (!model) model = smallModelOf(provider)
    if (session.engine === 'claude') model = providerFallbackModel(provider, model, session.model) ?? model
  }
  const separateClaudeReviewer = session.engine === 'claude' && !!configured && configured !== session.model
  if (route && (!model || separateClaudeReviewer)) {
    const models = await routeModels(route.groupId)
    if (!model || (models.length && !models.includes(model))) {
      model =
        session.model && models.includes(session.model)
          ? session.model
          : (models.find(id => platformModelSupportsEngine(id, session.engine)) ?? null)
    }
  }
  if (!model) return { manualReason: '会话线路没有可用的审核模型，请手动确认。' }
  const protocol =
    provider?.protocol ??
    (session.engine === 'antigravity'
      ? 'gemini'
      : route &&
          (session.engine === 'pixel' || (separateClaudeReviewer && model === configured)) &&
          platformPixelApi(route.groupId, model) === 'openai-responses'
        ? 'responses'
        : 'anthropic')
  const body = JSON.stringify(
    oneShotBody({ protocol, model, system: REVIEW_SYSTEM, prompt, maxTokens: REVIEW_MAX_TOKENS }),
  )
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  let response: Response
  if (route) {
    const path =
      protocol === 'gemini'
        ? '/v1/platform/gemini/models/' + encodeURIComponent(model) + ':generateContent'
        : protocol === 'responses'
          ? '/v1/platform/responses'
          : '/v1/platform/messages'
    response = await platformFetch(path, {
      method: 'POST',
      body,
      signal,
      headers: {
        ...headers,
        'X-PixelSky-Group': route.groupId,
        'X-Client-Request-ID': 'pixelsky-' + randomUUID(),
        ...(protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
      },
    })
  } else if (provider) {
    const path = protocol === 'gemini' ? geminiPath(model, 'generateContent') : PROTOCOL_PATH[protocol]
    response = await fetch(upstreamUrl(provider, path), {
      method: 'POST',
      body,
      signal,
      redirect: 'error',
      headers: providerHeaders(provider, headers),
    })
  } else return { manualReason: '自动审核的自定义接口或密钥不可用，请手动确认。' }
  if (!response.ok) return { manualReason: `自动审核接口返回 HTTP ${response.status}，请手动确认。` }
  const reply = parseReply(protocol, await response.json())
  if (reply.truncated && !hasDecision(reply.text)) return { manualReason: '自动审核模型的回复被截断，请手动确认。' }
  return reply.text
}

/**
 * Codex 会话用共用审核目标时怎么审（docs/ui/codex-auto-review-model.md）。能保留 Codex 自带 auto_review 的都保留（它快）：
 * - 会话经网关（平台线路 / 自定义接口），目标是平台线路或 Responses 协议的自定义接口：auto_review 的请求由网关转发过去；
 * - 会话用自己的 ChatGPT 登录，目标也是 ChatGPT 授权：auto_review 直接换模型；
 * - 其余（目标是 Claude / Google 授权、Chat 或 Anthropic 协议的接口，或自己登录的会话选了平台模型）：交给像素星空审核
 */
export function codexReviewPlan(
  target: AutoReviewTarget,
  record: Pick<SessionRecord, 'platform' | 'provider'>,
  providers: Pick<ProviderStore, 'resolve'> | null,
): CodexReviewPlan {
  const gateway = !!record.platform || !!record.provider
  if (target.source === 'codex') return gateway ? { kind: 'external' } : { kind: 'native', model: target.model }
  if (!gateway || !target.model) return { kind: 'external' }
  if (target.source === 'platform') {
    if (
      platformModelApi(target.model) === 'messages' ||
      (target.groupId && platformPixelApi(target.groupId, target.model) !== 'openai-responses')
    )
      return { kind: 'external' }
    return { kind: 'native', model: CODEX_REVIEW_MODEL }
  }
  if (target.source === 'custom' && target.providerId) {
    const p = providers?.resolve(target.providerId)
    if (p?.protocol === 'responses' && p.apiKey) return { kind: 'native', model: CODEX_REVIEW_MODEL }
  }
  return { kind: 'external' }
}

/** 网关收到 Codex 自带 auto_review 的请求时转发到哪（codexReviewPlan 为 native 且经网关时才会收到） */
export async function codexReviewRoute(target: AutoReviewTarget | null): Promise<CodexReviewRoute | null> {
  if (!target?.model) return null
  if (target.source === 'custom')
    return target.providerId ? { kind: 'custom', providerId: target.providerId, model: target.model } : null
  if (target.source !== 'platform') return null
  if (target.groupId) return { kind: 'platform', groupId: target.groupId, model: target.model }
  const groups = await platformGroups().catch(() => [])
  const best = groups
    .filter(g => g.models.includes(target.model!))
    .sort((a, b) => a.rate_multiplier - b.rate_multiplier)[0]
  if (!best) throw new Error('平台上没有可用的自动审核线路')
  return { kind: 'platform', groupId: best.id, model: target.model }
}
