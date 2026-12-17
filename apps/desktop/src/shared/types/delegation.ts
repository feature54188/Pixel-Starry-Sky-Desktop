import type { EngineId } from '@pixelsky/protocol'

export type DelegationEngine = Exclude<EngineId, 'dot'>

export type DelegationSource =
  | { kind: 'self' }
  | { kind: 'custom'; providerId: string }
  | { kind: 'platform'; groupId: string; account: string }

export interface DelegationTarget {
  engine: DelegationEngine
  source: DelegationSource
  model: string
}

export type DelegationOption = DelegationTarget & { label: string; inputModalities?: string[] }

export type DelegationTemplate = DelegationTarget & {
  id: string
  name: string
  description: string
  enabled: boolean
  inputModalities?: string[]
}

export interface DelegationSettings {
  codexDispatch?: 'gateway' | 'all' | 'off'
  templates: DelegationTemplate[]
  maxConcurrent: number
  timeoutMinutes: number
}

export type DelegationStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'timed_out'

export interface DelegationTask {
  id: string
  parentId: string
  sessionId: string
  templateId: string
  name: string
  engine: DelegationEngine
  model: string
  prompt: string
  status: DelegationStatus
  result: string
  error: string | null
  createdAt: number
  updatedAt: number
}

export interface DelegationBridge {
  get(): Promise<DelegationSettings>
  set(settings: DelegationSettings): Promise<DelegationSettings>
  catalog(): Promise<DelegationOption[]>
  list(parentId: string): Promise<DelegationTask[]>
  stop(parentId: string, taskId: string): Promise<DelegationTask>
  onChange(callback: () => void): () => void
}

export const DEFAULT_DELEGATION_SETTINGS: DelegationSettings = {
  codexDispatch: 'gateway',
  templates: [],
  maxConcurrent: 2,
  timeoutMinutes: 30,
}

export function sameTarget(left: DelegationTarget, right: DelegationTarget): boolean {
  if (left.engine !== right.engine || left.model !== right.model) return false
  const source = left.source
  const other = right.source
  switch (source.kind) {
    case 'self':
      return other.kind === 'self'
    case 'custom':
      return other.kind === 'custom' && source.providerId === other.providerId
    case 'platform':
      return other.kind === 'platform' && source.groupId === other.groupId && source.account === other.account
  }
}
