import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENGINES, PROVIDER_ID } from '@pixelsky/protocol'
import type {
  DelegationEngine,
  DelegationSource,
  DelegationStatus,
  DelegationTask,
} from '../../../shared/types/delegation'

export interface Entry {
  task: DelegationTask
  source: DelegationSource
  messageId: string
  deadline: number
  cancelling?: boolean
}

export const finished = (status: DelegationStatus): boolean =>
  status === 'completed' || status === 'stopped' || status === 'failed' || status === 'timed_out'

export const clip = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit - 1)}…`

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()

export const validEngine = (value: unknown): value is DelegationEngine =>
  typeof value === 'string' && value !== 'dot' && Object.hasOwn(ENGINES, value)

export function validSource(source: DelegationSource): boolean {
  return (
    source?.kind === 'self' ||
    (source?.kind === 'custom' && text(source.providerId) && PROVIDER_ID.test(source.providerId)) ||
    (source?.kind === 'platform' && text(source.account) && text(source.groupId) && /^\d+$/.test(source.groupId))
  )
}

const MAX_RECORDS = 128

function valid(entry: Entry): boolean {
  const task = entry?.task
  return (
    !!task &&
    [task.id, task.parentId, task.sessionId, task.templateId, task.name, task.model, task.prompt].every(text) &&
    text(entry.messageId) &&
    /^delegate-[a-f0-9-]{36}$/.test(entry.messageId) &&
    (entry.cancelling === undefined || (entry.cancelling === true && finished(task.status))) &&
    validEngine(task.engine) &&
    validSource(entry.source) &&
    (finished(task.status) || ['queued', 'running', 'waiting'].includes(task.status)) &&
    typeof task.result === 'string' &&
    task.result.length <= 16_000 &&
    task.prompt.length <= 16_000 &&
    (task.error === null || typeof task.error === 'string') &&
    [task.createdAt, task.updatedAt, entry.deadline].every(Number.isFinite)
  )
}

export class TaskRecords {
  entries = new Map<string, Entry>()
  readonly disabled: boolean = false
  private readonly file: string

  constructor(directory: string) {
    this.file = join(directory, 'delegation-tasks.json')
    try {
      mkdirSync(directory, { recursive: true })
      const saved = JSON.parse(readFileSync(this.file, 'utf8'))
      if (
        !Array.isArray(saved) ||
        saved.length > MAX_RECORDS ||
        !saved.every(valid) ||
        new Set(saved.map(entry => entry.task.id)).size !== saved.length ||
        new Set(saved.map(entry => entry.task.sessionId)).size !== saved.length
      ) {
        this.disabled = true
        return
      }
      this.entries = new Map(saved.map(entry => [entry.task.id, entry]))
    } catch (error) {
      this.disabled = (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
  }

  start(entry: Entry): void {
    const next = new Map(this.entries)
    next.delete(entry.task.id)
    if (next.size >= MAX_RECORDS) {
      const oldest = [...next.values()].find(saved => finished(saved.task.status) && !saved.cancelling)
      if (!oldest) throw new Error('子任务数量已达上限')
      next.delete(oldest.task.id)
    }
    next.set(entry.task.id, entry)
    this.save(next)
    this.entries = next
  }

  save(entries = this.entries): void {
    if (this.disabled) throw new Error('子任务记录不可用')
    const temp = `${this.file}.tmp`
    try {
      writeFileSync(temp, JSON.stringify([...entries.values()]), { mode: 0o600 })
      renameSync(temp, this.file)
    } catch {
      throw new Error('无法保存子任务记录')
    }
  }
}
