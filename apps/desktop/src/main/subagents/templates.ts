import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENGINE_ORDER, PROVIDER_ID, resolveModelCapabilities } from '@pixelsky/protocol'
import {
  DEFAULT_DELEGATION_SETTINGS,
  sameTarget,
  type DelegationEngine,
  type DelegationOption,
  type DelegationSettings,
  type DelegationSource,
  type DelegationTarget,
  type DelegationTemplate,
} from '../../shared/types/delegation'
import { DelegationDispatchError, supportsDelegationInput, type DelegationInputKind } from '../core/delegation/service'

function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('子会话模板设置格式不对')
  return raw as Record<string, unknown>
}

function identifier(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\s\p{Cc}]/u.test(value)
}

function parseSource(raw: unknown): DelegationSource {
  const source = record(raw)
  if (source.kind === 'self') return { kind: 'self' }
  if (source.kind === 'custom' && typeof source.providerId === 'string' && PROVIDER_ID.test(source.providerId))
    return { kind: 'custom', providerId: source.providerId }
  if (
    source.kind === 'platform' &&
    typeof source.groupId === 'string' &&
    /^\d{1,20}$/.test(source.groupId) &&
    identifier(source.account, 320)
  )
    return { kind: 'platform', groupId: source.groupId, account: source.account }
  throw new Error('子会话模板的额度来源无效')
}

export function parseDelegationTarget(raw: unknown): DelegationTarget {
  const target = record(raw)
  const { model } = target
  if (!identifier(model, 200)) throw new Error('子会话模板的模型名无效')
  const engine = ENGINE_ORDER.find(
    (id): id is DelegationEngine =>
      id === target.engine && resolveModelCapabilities({ engine: id, model }).delegationTarget,
  )
  if (!engine) throw new Error('不支持这个子会话引擎')
  return { engine, source: parseSource(target.source), model }
}

function parseTemplate(raw: unknown): DelegationTemplate {
  const { id, name, description, enabled } = record(raw)
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw new Error('模板标识无效')
  if (typeof name !== 'string' || !name.trim() || name.length > 60 || /\p{Cc}/u.test(name))
    throw new Error('模板名称不能为空且最多 60 个字符')
  if (
    typeof description !== 'string' ||
    !description.trim() ||
    description.length > 1000 ||
    /\p{Cc}/u.test(description.replace(/[\t\r\n]/g, ''))
  )
    throw new Error('模板描述不能为空且最多 1000 个字符')
  if (typeof enabled !== 'boolean') throw new Error('模板启用状态无效')
  return { id, name: name.trim(), description: description.trim(), enabled, ...parseDelegationTarget(raw) }
}

function validCount(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maximum
}

function parseSettings(raw: unknown): DelegationSettings {
  const { templates, maxConcurrent, timeoutMinutes } = record(raw)
  if (!Array.isArray(templates) || templates.length > 32) throw new Error('子会话模板最多 32 个')
  if (!validCount(maxConcurrent, 8)) throw new Error('并发数必须是 1 到 8 的整数')
  if (!validCount(timeoutMinutes, 180)) throw new Error('超时分钟数必须是 1 到 180 的整数')
  const parsed = Array.from(templates, parseTemplate)
  if (new Set(parsed.map(template => template.id)).size !== parsed.length) throw new Error('模板标识不能重复')
  return { templates: parsed, maxConcurrent, timeoutMinutes }
}

export class DelegationStore {
  private readonly file: string
  private settings: DelegationSettings

  constructor(directory: string) {
    this.file = join(directory, 'delegation.json')
    try {
      this.settings = parseSettings(JSON.parse(readFileSync(this.file, 'utf8')))
    } catch {
      this.settings = structuredClone(DEFAULT_DELEGATION_SETTINGS)
    }
  }

  get(): DelegationSettings {
    return structuredClone(this.settings)
  }

  set(raw: unknown): DelegationSettings {
    const settings = parseSettings(raw)
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify(settings, null, 2), { mode: 0o600 })
    renameSync(temp, this.file)
    this.settings = settings
    return this.get()
  }
}

export function availableTemplates(settings: DelegationSettings, options: DelegationOption[]): DelegationTemplate[] {
  return settings.templates.flatMap(template => {
    if (!template.enabled) return []
    const option = options.find(candidate => sameTarget(template, candidate))
    if (!option || !resolveModelCapabilities(option).delegationTarget) return []
    const { inputModalities: _ignored, ...saved } = template
    return [{ ...saved, ...(option.inputModalities && { inputModalities: [...option.inputModalities] }) }]
  })
}

const COMMON_WORDS = new Set(
  'a an and are as at by can do for from help in is it me of on or please that the this to with you your'.split(' '),
)
const COMMON_PAIRS = new Set(['帮我', '负责', '擅长', '这个', '这些', '一下', '任务', '进行', '处理', '完成'])

function keywords(text: string): Set<string> {
  const words = new Set<string>()
  const normalized = text.normalize('NFKC').toLowerCase()
  for (const [word] of normalized.matchAll(/\p{Script=Han}+|[a-z0-9]+/gu)) {
    if (/\p{Script=Han}/u.test(word)) {
      for (let index = 1; index < word.length; index++) {
        const pair = word.slice(index - 1, index + 1)
        if (!COMMON_PAIRS.has(pair)) words.add(pair)
      }
    } else if (!COMMON_WORDS.has(word) && /[a-z]/.test(word)) {
      words.add(word.length > 4 ? word.replace(/(?:ing|ed|s)$/, '') : word)
    }
  }
  return words
}

export function selectTemplate(
  templates: DelegationTemplate[],
  prompt: string,
  templateId?: string,
  kinds: readonly DelegationInputKind[] = [],
): DelegationTemplate {
  const candidates = templates.filter(
    template => template.enabled && (templateId === undefined || template.id === templateId),
  )
  const enabled = candidates.filter(template => supportsDelegationInput(template, kinds))
  if (kinds.length && candidates.length && !enabled.length) throw new DelegationDispatchError('unsupported')
  if (templateId !== undefined) {
    if (!enabled.length) throw new Error('指定的子会话模板已停用或不可用，请查看可用模板列表并重新指定 templateId')
    return enabled[0]
  }
  if (!enabled.length) throw new Error('没有可用的子会话模板，请检查模板设置和额度来源')
  if (enabled.length === 1) return enabled[0]
  const requested = keywords(prompt)
  let best: DelegationTemplate | undefined
  let highest = 0
  for (const template of enabled) {
    let score = 0
    for (const word of keywords(`${template.name} ${template.description}`)) {
      if (requested.has(word)) score++
    }
    if (score > highest) {
      best = template
      highest = score
    } else if (score === highest) best = undefined
  }
  if (!best) throw new Error('无法唯一匹配子会话模板，请用 list_subagent_templates 查看列表并按专长显式指定 templateId')
  return best
}
