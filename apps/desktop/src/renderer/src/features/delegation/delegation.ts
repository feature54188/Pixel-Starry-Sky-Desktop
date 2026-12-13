import { resolveModelCapabilities, type EngineId } from '@pixelsky/protocol'
import {
  sameTarget,
  type DelegationEngine,
  type DelegationOption,
  type DelegationSource,
  type DelegationStatus,
  type DelegationTask,
} from '../../../../shared/types/delegation'

export const MAX_TEMPLATES = 32
export const MAX_NAME = 60
export const MAX_DESCRIPTION = 1000

export function isParentEngine(engine: EngineId): boolean {
  return resolveModelCapabilities({ engine }).delegationParent
}

export function sourceKey(source: DelegationSource): string {
  switch (source.kind) {
    case 'self':
      return 'self'
    case 'custom':
      return JSON.stringify([source.kind, source.providerId])
    case 'platform':
      return JSON.stringify([source.kind, source.groupId, source.account])
  }
}

export function sourceDetail(source: DelegationSource, self: string): string {
  switch (source.kind) {
    case 'self':
      return self
    case 'custom':
      return source.providerId
    case 'platform':
      return `${source.groupId} · ${source.account}`
  }
}

export function choicesFor(
  catalog: DelegationOption[],
  engine: DelegationEngine | '',
  sourceId: string,
  model: string,
  self: string,
) {
  const engines = [...new Set(catalog.map(option => option.engine))]
  const options = catalog.filter(option => option.engine === engine)
  const bySource = new Map(options.map(option => [sourceKey(option.source), option]))
  const labels = new Set<string>()
  const duplicates = new Set<string>()
  for (const { label } of bySource.values()) {
    if (labels.has(label)) duplicates.add(label)
    labels.add(label)
  }
  const sources = Array.from(bySource, ([value, { label, source }]) => ({
    value,
    label: duplicates.has(label) ? `${label} · ${sourceDetail(source, self)}` : label,
  }))
  const source = bySource.get(sourceId)?.source
  const models = [
    ...new Set(options.filter(option => sourceKey(option.source) === sourceId).map(option => option.model)),
  ]
  const target = engine && source && model ? { engine, source, model } : null
  const option = target ? options.find(candidate => sameTarget(candidate, target)) : undefined
  return {
    engines,
    sources,
    models,
    option,
    target: option ? target : null,
  }
}

export function validLimits(maxConcurrent: number, timeoutMinutes: number): boolean {
  return (
    Number.isInteger(maxConcurrent) &&
    maxConcurrent >= 1 &&
    maxConcurrent <= 8 &&
    Number.isInteger(timeoutMinutes) &&
    timeoutMinutes >= 1 &&
    timeoutMinutes <= 180
  )
}

export function canStop(status: DelegationStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting'
}

function priority(task: DelegationTask): number {
  return task.status === 'waiting' ? 0 : canStop(task.status) ? 1 : 2
}

export function parentTasks(tasks: DelegationTask[], parentId: string): DelegationTask[] {
  return tasks
    .filter(task => task.parentId === parentId)
    .sort((left, right) => priority(left) - priority(right) || right.createdAt - left.createdAt)
}
