import {
  EFFORTS,
  autoImageInput,
  modelEfforts,
  resolveModelCapabilities,
  supportsPersistentEffort,
  type EngineCatalog,
  type EngineModel,
  type Effort,
} from '@pixelsky/protocol'
import { describeError, logger } from '../log'
import { CodexProcess, array, object, string } from './process'

const log = logger('engine.codex')

export async function codexCatalog(
  proc: CodexProcess,
  onCatalogFile?: (path: string | null) => void,
): Promise<EngineCatalog> {
  const models: EngineModel[] = []
  let cursor: string | null = null
  const seen = new Set<string>()
  do {
    const page = await proc.request('model/list', { cursor, limit: 100, includeHidden: false })
    for (const raw of array(page.data)) {
      const model = object(raw),
        id = string(model.model || model.id)
      if (!id) continue
      const levels = model.supportedReasoningEfforts
      const reported = array(levels)
        .map(level => string(object(level).reasoningEffort))
        .filter((effort): effort is Effort => EFFORTS.includes(effort as Effort))
      const efforts = modelEfforts(
        'codex',
        id,
        levels == null && supportsPersistentEffort('codex', id) ? null : reported,
      )
      // Fast：新版在 serviceTiers 里列 priority（名字叫 Fast），老版只有 additionalSpeedTiers: ['fast']
      const tiers = array(model.serviceTiers).map(t => string(object(t).id))
      const fastTier = tiers.includes('priority')
        ? 'priority'
        : array(model.additionalSpeedTiers).map(string).includes('fast')
          ? 'fast'
          : undefined
      const defaultEffort = model.defaultReasoningEffort as Effort
      models.push({
        id,
        label: string(model.displayName) || id,
        efforts,
        defaultEffort:
          EFFORTS.includes(defaultEffort) && (defaultEffort !== 'persistent' || efforts.includes(defaultEffort))
            ? defaultEffort
            : null,
        inputModalities: array(model.inputModalities ?? ['text', 'image']).map(string),
        isDefault: model.isDefault === true,
        ...(fastTier ? { fastTier } : {}),
        ...(tiers.includes('ultrafast') ? { ultrafast: true } : {}),
      })
    }
    cursor = string(page.nextCursor) || null
    if (cursor && seen.has(cursor)) throw new Error('Codex model pagination repeated')
    if (cursor) seen.add(cursor)
  } while (cursor && seen.size < 20)
  const [auth, config] = await Promise.all([
    // 读账号要连 ChatGPT，网络慢时会超时（workspace routing discovery）；发消息不靠它，不能拖垮启动
    proc.request('account/read', { refreshToken: false }).catch(error => {
      log.warn('读不到 Codex 账号，账号类型暂时未知', { error: describeError(error) })
      return null
    }),
    proc.request('config/read', { includeLayers: false }),
  ])
  // undefined 是没读到，null 是读到了但没登录
  const authType = auth ? string(object(auth.account).type) || null : undefined
  onCatalogFile?.(string(object(config.config).model_catalog_json) || null)
  const rateLimits =
    authType === 'chatgpt' ? await proc.request('account/rateLimits/read', {}, 8000).catch(() => null) : null
  return {
    outputStyles: [],
    currentOutputStyle: null,
    models,
    currentModel: string(object(config.config).model) || null,
    currentProvider: string(object(config.config).model_provider) || 'openai',
    authType,
    rateLimits,
  }
}

/**
 * 当前模型能不能看图（发图片前拦不能看的）：
 * - 平台会话按平台的模型资料（autoImageInput：内置模型表、名字、Responses 协议默认能看）；线路里的模型不一定在 Codex 目录里；
 * - 其余按 Codex 的模型目录；目录里没有这个模型（本机 Codex 版本旧、自定义接口的模型）不拦，交给服务端判断
 */
export function codexModelSees(catalog: EngineCatalog | null, model: string | null, platform: boolean): boolean {
  if (platform && model) return autoImageInput(model, 'responses').images
  const inputModalities = model ? catalog?.models?.find(entry => entry.id === model)?.inputModalities : undefined
  return resolveModelCapabilities({ engine: 'codex', model, inputModalities }).imageInput
}
