import { basename, dirname, join } from 'node:path'
import type { EngineHost } from '@pixelsky/engine'
import {
  CHAT_PROJECT_ID,
  resolveModelCapabilities,
  type EngineId,
  type Item,
  type SessionRecord,
  type SessionSnapshot,
  type TurnOutcome,
} from '@pixelsky/protocol'
import { sameTarget, type DelegationTemplate } from '../../../shared/types/delegation'
import { clip, validEngine, validSource, type Entry } from './records'

function validParent(parent: SessionRecord, id: string, launching: boolean): boolean {
  return (
    parent.id === id &&
    !id.includes('~') &&
    !parent.projectId.includes('~') &&
    parent.archivedAt == null &&
    parent.delegationParentId == null &&
    resolveModelCapabilities(parent).delegationParent &&
    (!parent.nextEngine ||
      resolveModelCapabilities({ engine: parent.nextEngine, model: parent.model }).delegationParent) &&
    !parent.branch?.copyRemoved &&
    (!launching || parent.permissionMode !== 'plan')
  )
}

export function parentRecord(host: EngineHost, id: string, launching = false): SessionRecord {
  const parent = host.record(id)
  const stored = launching ? host.loaded?.(id)?.record : null
  if (!parent || !validParent(parent, id, launching) || (stored && !validParent(stored, id, true)))
    throw new Error('当前会话不能操作子任务')
  if (stored && parent.permissionMode !== stored.permissionMode) return { ...parent, permissionMode: 'ask' }
  return parent
}

export function canDelegateAuto(
  host: EngineHost,
  parent: SessionRecord,
  child: { engine: EngineId; model?: string | null },
): boolean {
  if (parent.permissionMode !== 'auto') return false
  try {
    const { delegationTarget, review } = resolveModelCapabilities(child)
    if (!delegationTarget || review === 'none') return false
    const execution = host.record ? host.record(parent.id) : parent
    const stored = host.loaded?.(parent.id)?.record ?? execution
    return (
      execution?.permissionMode === 'auto' &&
      stored?.permissionMode === 'auto' &&
      validParent(execution, parent.id, true) &&
      validParent(stored, parent.id, true) &&
      !!host.engineConfig?.().codex?.autoReviewTarget
    )
  } catch {
    return false
  }
}

function sameWorkspace(parent: SessionRecord, child: SessionRecord): boolean {
  if (child.cwd === parent.cwd) return true
  const root = dirname(parent.cwd)
  return (
    parent.projectId === CHAT_PROJECT_ID &&
    basename(root) === 'chats' &&
    basename(child.cwd) === child.id &&
    child.cwd === join(root, child.id)
  )
}

export function childOf(parent: SessionRecord, child: SessionRecord | null, id: string): child is SessionRecord {
  return (
    !!child &&
    child.id === id &&
    !id.includes('~') &&
    id !== parent.id &&
    child.delegationParentId === parent.id &&
    child.archivedAt == null &&
    resolveModelCapabilities(child).delegationTarget &&
    child.projectId === parent.projectId &&
    sameWorkspace(parent, child) &&
    !child.extraDirs?.some(folder => !parent.extraDirs?.includes(folder))
  )
}

export function matches(child: SessionRecord, entry: Entry, inFlight = false): boolean {
  const { task, source } = entry
  const mode = inFlight && child.permissionMode === 'plan' ? (child.planReturn ?? 'ask') : child.permissionMode
  if (child.nextEngine || child.tui || child.platformFallback) return false
  if (mode !== 'ask' && !(mode === 'auto' && resolveModelCapabilities(child).review !== 'none')) return false
  if (child.engine !== task.engine || child.model !== task.model) return false
  if (source.kind === 'custom') return !child.platform && child.provider?.id === source.providerId
  if (source.kind === 'platform')
    return !child.provider && child.platform?.groupId === source.groupId && child.platform.account === source.account
  return !child.platform && !child.provider
}

export function checkTemplate(template: DelegationTemplate, requested?: string, previous?: Entry): void {
  if (
    !template?.enabled ||
    !template.id ||
    !template.name?.trim() ||
    !template.model?.trim() ||
    !validEngine(template.engine) ||
    !resolveModelCapabilities(template).delegationTarget ||
    !validSource(template.source) ||
    (requested !== undefined && template.id !== requested) ||
    (previous && !sameTarget(template, { ...previous.task, source: previous.source }))
  )
    throw new Error('子任务模板不可用或已变更')
}

export function createChild(host: EngineHost, parent: SessionRecord, template: DelegationTemplate): SessionRecord {
  const { source } = template
  try {
    return host.createSession(
      {
        projectId: parent.projectId,
        delegationParentId: parent.id,
        rememberChoices: false,
        engine: template.engine,
        model: template.model,
        permissionMode: canDelegateAuto(host, parent, template) ? 'auto' : 'ask',
        provider: source.kind === 'custom' ? { id: source.providerId } : null,
        platform: source.kind === 'platform' ? { groupId: source.groupId, account: source.account } : null,
      },
      parent.cwd,
    )
  } catch {
    throw new Error('无法创建子会话')
  }
}

export function ownUser(item: Item, messageId: string): item is Extract<Item, { kind: 'user' }> {
  return (
    item.kind === 'user' &&
    item.mode !== 'guidance' &&
    (item.id === messageId ||
      item.id.startsWith(`${messageId}-retry-`) ||
      item.id.startsWith(`${messageId}-reconnect-`))
  )
}

export function round(snapshot: SessionSnapshot, messageId: string) {
  const { items, record } = snapshot
  const index = items.findLastIndex(item => ownUser(item, messageId))
  const user = items[index]
  if (user?.kind !== 'user' || !user.turnId) return null
  const seen = record.engineSessions?.[record.engine]?.seen
  let confirmed = seen === user.id
  let last = true
  let result = ''
  let outcome: TurnOutcome | null = null
  for (let cursor = index + 1; cursor < items.length; cursor++) {
    const item = items[cursor]
    if (item.kind === 'user' && item.turnId !== user.turnId) {
      last = false
      break
    }
    if (item.id === seen) confirmed = true
    if (item.kind === 'turn_stats' && item.turnId === user.turnId) {
      outcome = item.outcome
      break
    }
    if (item.kind === 'assistant' && item.status === 'completed' && item.text.trim()) result = item.text
  }
  if (last && confirmed) outcome ??= record.lastOutcome
  return { turnId: user.turnId, last, outcome, result: clip(result, 16_000) }
}
