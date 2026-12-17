import { createHash } from 'node:crypto'
import { PROVIDER_ID, resolveModelCapabilities, type SessionRecord } from '@pixelsky/protocol'
import type { DelegationSettings, DelegationSource } from '../../../shared/types/delegation'

// 下划线开头的临时标识不能由用户模板占用。
export const savedTemplateId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export const dispatchTemplateId = new RegExp(`${savedTemplateId.source}|^_codex_[A-Za-z0-9_-]{43}$`)

export function validModel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\p{Cc}]/u.test(value)
}

export function validPlatform(value: {
  groupId?: unknown
  account?: unknown
}): value is NonNullable<SessionRecord['platform']> {
  return (
    typeof value.groupId === 'string' &&
    /^\d{1,20}$/.test(value.groupId) &&
    typeof value.account === 'string' &&
    value.account.length > 0 &&
    value.account.length <= 320 &&
    !/[\s\p{Cc}]/u.test(value.account)
  )
}

function localParent(record: SessionRecord): boolean {
  return (
    resolveModelCapabilities(record).delegationParent &&
    !!record.id &&
    !record.id.includes('~') &&
    !record.projectId.includes('~') &&
    record.archivedAt == null &&
    record.delegationParentId == null &&
    !record.branch?.copyRemoved
  )
}

export function delegationParent(record: SessionRecord): boolean {
  return (
    localParent(record) &&
    (!record.nextEngine ||
      resolveModelCapabilities({ engine: record.nextEngine, model: record.model }).delegationParent)
  )
}

// 排队消息按入队时的引擎和来源执行。准备扩展时 nextEngine 仍可能指向下一轮，
// 它可以禁止注入入口，但不能让当前 Codex 恢复原生派发。
export function managesCodex(settings: DelegationSettings, record: SessionRecord): boolean {
  const mode = settings.codexDispatch ?? 'gateway'
  return (
    record.engine === 'codex' &&
    (mode === 'all' || (mode === 'gateway' && !!(record.platform || record.provider))) &&
    localParent(record)
  )
}

export function managedRoute(settings: DelegationSettings, record: SessionRecord): string | null {
  if (!managesCodex(settings, record)) return null
  const { id, model, platform, provider } = record
  // 固定派发时的线路快照，拒绝复用换源前列出的临时 id。模型端不接收账号、分组或接口名。
  return createHash('sha256')
    .update(JSON.stringify([id, model, platform?.account, platform?.groupId, provider?.id]))
    .digest('base64url')
}

/** 只生成当前父会话的候选项。是否可用和输入能力仍由实时目录决定，不能写回设置。 */
export function effectiveSettings(settings: DelegationSettings, record: SessionRecord): DelegationSettings {
  const empty = { ...settings, templates: [] }
  if (!delegationParent(record)) return empty
  if (record.platform && record.provider && managesCodex(settings, record)) return empty
  if (settings.templates.length)
    return { ...settings, templates: settings.templates.filter(template => savedTemplateId.test(template.id)) }
  const { model, platform, provider } = record
  const route = managedRoute(settings, record)
  if (!route || !validModel(model)) return empty
  if (platform && !validPlatform(platform)) return empty
  if (provider && (typeof provider.id !== 'string' || !PROVIDER_ID.test(provider.id))) return empty
  const source: DelegationSource = platform
    ? { kind: 'platform', groupId: platform.groupId, account: platform.account }
    : provider
      ? { kind: 'custom', providerId: provider.id }
      : { kind: 'self' }
  return {
    ...settings,
    templates: [
      {
        id: `_codex_${route}`,
        enabled: true,
        name: '同线路 Codex',
        description: '在独立子会话中使用当前 Codex 的同一来源和模型处理任务。',
        engine: 'codex',
        model,
        source,
      },
    ],
  }
}
