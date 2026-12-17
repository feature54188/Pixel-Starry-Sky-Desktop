import { randomUUID } from 'node:crypto'
import type { EngineHost } from '@pixelsky/engine'
import {
  resolveModelCapabilities,
  type EngineEvent,
  type HostEvent,
  type SessionSnapshot,
  type TurnOutcome,
} from '@pixelsky/protocol'
import {
  sameTarget,
  type DelegationSettings,
  type DelegationStatus,
  type DelegationTask,
  type DelegationTemplate,
} from '../../../shared/types/delegation'
import { resolveDelegationAttachments } from './attachments'
import { effectiveSettings, managedRoute } from './policy'
import { clip, finished, TaskRecords, type Entry } from './records'
import {
  canDelegateAuto,
  checkTemplate,
  childOf,
  createChild,
  inheritedPermissionMode,
  autoReviewTargetKey,
  matches,
  ownUser,
  parentRecord,
  round,
} from './session'

type ResolvedAttachments = Awaited<ReturnType<typeof resolveDelegationAttachments>>
export type DelegationInputKind = ResolvedAttachments['kinds'][number]

const dispatchErrors = {
  expired: '附件不可用或已过期，请调用 list_subagent_attachments 重新选择本轮附件。',
  unsupported: '子会话模板不支持所选附件，请调用 list_subagent_templates 查看可用模板的输入能力。',
  auto: '子会话已不符合自动审核条件，请将子会话切换为询问模式或重新派发任务。',
  permission: '子会话权限已变更或尚未同步，请确认当前权限后重试。',
}

export class DelegationDispatchError extends Error {
  constructor(reason: keyof typeof dispatchErrors) {
    super(dispatchErrors[reason])
  }
}

export function supportsDelegationInput(template: DelegationTemplate, kinds: readonly DelegationInputKind[]): boolean {
  const { delegationTarget, imageInput, audioInput } = resolveModelCapabilities(template)
  return (
    delegationTarget &&
    kinds.every(kind => kind === 'text' || (kind === 'image' && imageInput) || (kind === 'audio' && audioInput))
  )
}

interface Options {
  host: EngineHost
  directory: string
  settings: () => DelegationSettings
  choose: (
    prompt: string,
    templateId: string | undefined,
    parentId: string,
    kinds: readonly DelegationInputKind[],
  ) => Promise<DelegationTemplate>
  channelAllowed?: (parentId: string) => boolean
  changed: () => void
}

interface Run {
  entry: Entry
  seq: number
  turnId: string | null
  failing?: boolean
  interrupting?: string
  timer?: NodeJS.Timeout
  waiters: Set<() => void>
}

const failure = '子任务执行失败，请在子会话中查看详情'
const unavailable = () => new Error('子任务不存在或不可操作')
const ready = (status: DelegationStatus) => finished(status) || status === 'waiting'

export class DelegationService {
  private readonly host: EngineHost
  private readonly records: TaskRecords
  private readonly runs = new Map<string, Run>()
  private readonly selecting = new Map<string, symbol>()
  private closed = false
  private dirty = false
  private recovery?: Promise<void>

  constructor(private readonly options: Options) {
    this.host = options.host
    this.records = new TaskRecords(options.directory)
    for (const entry of this.records.entries.values()) {
      if (!finished(entry.task.status) || entry.cancelling) this.track(entry, 0)
    }
  }

  get disabled(): boolean {
    return this.closed || this.records.disabled
  }

  private track(entry: Entry, seq: number): Run {
    const run: Run = { entry, seq, turnId: null, waiters: new Set() }
    this.runs.set(entry.task.sessionId, run)
    return run
  }

  private current(run: Run): boolean {
    return !this.closed && this.runs.get(run.entry.task.sessionId) === run
  }

  private parent(parentId: string, launching = false) {
    if (this.disabled) throw new Error('子任务服务不可用')
    const parent = parentRecord(this.host, parentId, launching)
    if (launching && this.options.channelAllowed?.(parentId) === false) throw new Error('当前会话不能派发子任务')
    return parent
  }

  private owned(parentId: string, taskId: string): Entry {
    const parent = this.parent(parentId)
    const entry = this.records.entries.get(taskId)
    if (!entry || entry.task.parentId !== parentId) throw unavailable()
    const { sessionId } = entry.task
    if (!childOf(parent, this.host.record(sessionId), sessionId)) throw unavailable()
    return entry
  }

  list(parentId: string): DelegationTask[] {
    const parent = this.parent(parentId)
    return [...this.records.entries.values()]
      .map(entry => entry.task)
      .filter(task => task.parentId === parentId && childOf(parent, this.host.record(task.sessionId), task.sessionId))
      .reverse()
      .map(task => ({ ...task }))
  }

  read(parentId: string, taskId: string): DelegationTask {
    return { ...this.owned(parentId, taskId).task }
  }

  async wait(parentId: string, taskId: string, timeoutMs: number): Promise<DelegationTask> {
    const { task } = this.owned(parentId, taskId)
    const run = this.runs.get(task.sessionId)
    if (!run || ready(task.status) || !(timeoutMs > 0)) return { ...task }
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        run.waiters.delete(done)
        resolve({ ...task })
      }
      const timer = setTimeout(done, Math.min(timeoutMs, 30_000))
      run.waiters.add(done)
    })
  }

  async spawn(
    parentId: string,
    prompt: string,
    templateId?: string,
    attachmentIds?: readonly string[],
  ): Promise<DelegationTask> {
    return this.launch(parentId, prompt, templateId, attachmentIds)
  }

  async send(
    parentId: string,
    taskId: string,
    prompt: string,
    attachmentIds?: readonly string[],
  ): Promise<DelegationTask> {
    const previous = this.owned(parentId, taskId)
    if (!finished(previous.task.status) || previous.cancelling) throw new Error('子任务仍在执行')
    return this.launch(parentId, prompt, previous.task.templateId, attachmentIds, previous)
  }

  private async resolve(parentId: string, ids: readonly string[]): Promise<ResolvedAttachments> {
    const result = await resolveDelegationAttachments(this.host, parentId, ids).catch(() => {
      throw new DelegationDispatchError('expired')
    })
    if (
      result.kinds.length !== ids.length ||
      (result.attachments?.length ?? 0) + (result.files?.length ?? 0) !== ids.length
    )
      throw new DelegationDispatchError('expired')
    return result
  }

  private async launch(
    parentId: string,
    prompt: string,
    templateId?: string,
    attachmentIds?: readonly string[],
    previous?: Entry,
  ): Promise<DelegationTask> {
    const owner = this.parent(parentId, true)
    const previousChild = previous ? this.host.record(previous.task.sessionId) : null
    if (previous && !childOf(owner, previousChild, previous.task.sessionId)) throw unavailable()
    const readReviewTarget = () => {
      try {
        return autoReviewTargetKey(this.host)
      } catch {
        throw new DelegationDispatchError('auto')
      }
    }
    const followAuthorization = previousChild
      ? {
          permissionMode: previousChild.permissionMode,
          delegationPermission: previousChild.delegationPermission ?? null,
          parentPermissionMode: owner.permissionMode,
          reviewTarget: previousChild.permissionMode === 'auto' ? readReviewTarget() : null,
        }
      : null
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 1_000_000 || prompt.includes('\0'))
      throw new Error('子任务内容无效')
    if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || !attachmentIds.length))
      throw new DelegationDispatchError('expired')
    const id = previous?.task.id ?? randomUUID()
    const initial = effectiveSettings(this.options.settings(), owner)
    const route = managedRoute(initial, owner)
    if (!initial.templates.some(item => item.enabled && (templateId === undefined || item.id === templateId)))
      throw new Error('子任务模板不可用')
    const limit = initial.maxConcurrent
    if (this.selecting.has(id) || !(this.runs.size + this.selecting.size < limit)) throw new Error('子任务并发已达上限')
    const reservation = Symbol()
    this.selecting.set(id, reservation)
    const confirm = (selected?: DelegationTemplate) => {
      if (this.selecting.get(id) !== reservation) throw unavailable()
      const parent = this.parent(parentId, true)
      const settings = effectiveSettings(this.options.settings(), parent)
      const stored = route && this.host.loaded?.(parentId)?.record
      if (route !== managedRoute(settings, parent) || (stored && route !== managedRoute(settings, stored)))
        throw new Error('父会话的调度线路已变更')
      if (
        selected &&
        ![initial, settings].every(config =>
          config.templates.some(item => item.id === selected.id && item.enabled && sameTarget(item, selected)),
        )
      )
        throw new Error('子任务模板已变更')
      return { parent, settings }
    }
    try {
      const ids = attachmentIds === undefined ? undefined : [...attachmentIds]
      const kinds = ids ? (await this.resolve(parentId, ids)).kinds : []
      if (ids) confirm()
      let template: DelegationTemplate
      try {
        template = await this.options.choose(prompt, templateId, parentId, kinds)
      } catch (error) {
        if (error instanceof DelegationDispatchError) throw error
        throw new Error('未能匹配可用模板，请检查并明确指定模板')
      }
      checkTemplate(template, templateId, previous)
      if (ids) confirm(template)
      if (!supportsDelegationInput(template, kinds)) throw new DelegationDispatchError('unsupported')
      const resolved = ids ? await this.resolve(parentId, ids) : undefined
      if (resolved && resolved.kinds.some((kind, index) => kind !== kinds[index]))
        throw new DelegationDispatchError('expired')
      const { parent, settings } = confirm(template)
      if (this.runs.size >= settings.maxConcurrent) throw new Error('子任务并发已达上限')
      if (!(settings.timeoutMinutes > 0 && settings.timeoutMinutes <= 180)) throw new Error('子任务超时设置无效')
      if (previous && this.owned(parentId, id) !== previous) throw unavailable()
      const sessionId = previous?.task.sessionId ?? createChild(this.host, parent, template).id
      const now = Date.now()
      const entry: Entry = {
        task: {
          id,
          parentId,
          sessionId,
          templateId: template.id,
          name: template.name,
          engine: template.engine,
          model: template.model,
          prompt: clip(prompt.trim(), 16_000),
          status: 'queued',
          result: '',
          error: null,
          createdAt: previous?.task.createdAt ?? now,
          updatedAt: now,
        },
        source: { ...template.source },
        messageId: `delegate-${randomUUID()}`,
        deadline: now + settings.timeoutMinutes * 60_000,
      }
      const child = this.host.record(sessionId)
      if (!childOf(parent, child, sessionId) || !matches(child, entry) || this.runs.has(sessionId)) throw unavailable()
      let opened
      try {
        opened = this.host.openSession(sessionId)
      } catch {
        throw unavailable()
      }
      const { snapshot, seq } = opened
      const { parent: latestParent } = confirm(template)
      if (!childOf(latestParent, snapshot.record, sessionId) || !matches(snapshot.record, entry)) throw unavailable()
      if (
        snapshot.state !== 'idle' ||
        snapshot.turnId ||
        snapshot.pending.length ||
        snapshot.background ||
        snapshot.queue.some(item => item.status !== 'failed')
      )
        throw new Error('子会话正忙')
      const currentChild = this.host.record(sessionId)
      if (!currentChild || !childOf(latestParent, currentChild, sessionId) || !matches(currentChild, entry))
        throw unavailable()
      const before = followAuthorization
      const childMode = currentChild.permissionMode
      const followsParent = currentChild.delegationPermission === 'inherit'
      const followChanged =
        before &&
        (childMode !== before.permissionMode ||
          (currentChild.delegationPermission ?? null) !== before.delegationPermission ||
          (before.delegationPermission === 'inherit' && latestParent.permissionMode !== before.parentPermissionMode))
      if (
        snapshot.record.permissionMode !== childMode ||
        snapshot.record.delegationPermission !== currentChild.delegationPermission ||
        followChanged ||
        (followsParent && childMode !== inheritedPermissionMode(this.host, latestParent, currentChild))
      ) {
        const auto =
          childMode === 'auto' ||
          snapshot.record.permissionMode === 'auto' ||
          before?.permissionMode === 'auto' ||
          (before?.delegationPermission === 'inherit' && before.parentPermissionMode === 'auto') ||
          (followsParent && latestParent.permissionMode === 'auto')
        throw new DelegationDispatchError(auto ? 'auto' : 'permission')
      }
      if (
        childMode === 'auto' &&
        ((before && readReviewTarget() !== before.reviewTarget) ||
          !canDelegateAuto(this.host, latestParent, currentChild))
      )
        throw new DelegationDispatchError('auto')
      this.records.start(entry)
      const run = this.track(entry, seq)
      this.selecting.delete(id)
      this.arm(run)
      if (!this.current(run) || entry.cancelling) return { ...entry.task }
      return this.dispatch(run, prompt, resolved)
    } finally {
      if (this.selecting.get(id) === reservation) this.selecting.delete(id)
    }
  }

  private async dispatch(run: Run, prompt: string, resolved?: ResolvedAttachments): Promise<DelegationTask> {
    const { task, messageId } = run.entry
    try {
      const receipt = await this.host.send(task.sessionId, {
        text: prompt,
        clientMessageId: messageId,
        ...(resolved?.attachments && { attachments: resolved.attachments }),
        ...(resolved?.files && { files: resolved.files }),
      })
      if (this.current(run) && !run.entry.cancelling) {
        if (receipt.queueId !== messageId) this.cancel(run, 'failed')
        else if (receipt.status === 'cancelled') this.update(run, 'stopped')
        else this.notify()
      }
    } catch {
      if (this.current(run) && !run.entry.cancelling) this.cancel(run, 'failed')
    }
    return { ...task }
  }

  private arm(run: Run): void {
    clearTimeout(run.timer)
    const remaining = run.entry.deadline - Date.now()
    if (remaining <= 0) this.cancel(run, 'timed_out')
    else {
      run.timer = setTimeout(() => this.cancel(run, 'timed_out'), remaining)
      run.timer.unref()
    }
  }

  private notify(): void {
    try {
      this.options.changed()
    } catch {}
  }

  private persist(): void {
    try {
      this.records.save()
      this.dirty = false
    } catch {
      this.dirty = true
    }
  }

  private release(run: Run): void {
    clearTimeout(run.timer)
    this.runs.delete(run.entry.task.sessionId)
    delete run.entry.cancelling
  }

  private update(run: Run, status: DelegationStatus, result = ''): void {
    const { task } = run.entry
    if (!this.current(run) || task.status === status || finished(task.status)) return
    task.status = status
    task.updatedAt = Date.now()
    task.result = result
    task.error = status === 'failed' ? failure : status === 'timed_out' ? '子任务已超时' : null
    if (finished(status) && !run.entry.cancelling) this.release(run)
    this.persist()
    if (ready(status)) for (const done of run.waiters) done()
    this.notify()
  }

  async stop(parentId: string, taskId: string): Promise<DelegationTask> {
    const entry = this.owned(parentId, taskId)
    const run = this.runs.get(entry.task.sessionId)
    this.selecting.delete(taskId)
    if (run?.entry === entry) this.cancel(run, 'stopped')
    return { ...entry.task }
  }

  private cancel(run: Run, status: 'stopped' | 'timed_out' | 'failed'): void {
    if (!this.current(run)) return
    clearTimeout(run.timer)
    run.entry.cancelling = true
    this.update(run, status)
    this.drain(run)
  }

  private drain(run: Run): void {
    if (!this.current(run) || !run.entry.cancelling) return
    const { task, messageId } = run.entry
    const { sessionId } = task
    try {
      const snapshot = this.host.open(sessionId)
      if (snapshot.record.delegationParentId === task.parentId) {
        const item = snapshot.queue.find(queued => queued.id === messageId)
        if (item?.status === 'dispatching' || item?.status === 'delivering') return
        if (item?.status === 'queued') this.host.cancelQueued(sessionId, messageId)
        if (item?.status === 'running' || snapshot.turnId) {
          const turnId = snapshot.turnId
          if (!turnId || turnId === run.interrupting) return
          if ((!run.turnId || turnId === run.turnId) && round(snapshot, messageId)?.turnId === turnId) {
            run.interrupting = turnId
            void this.host.interruptTurn(sessionId, turnId).then(
              stopped => {
                if (!stopped) run.interrupting = undefined
              },
              () => {
                run.interrupting = undefined
              },
            )
            return
          }
        }
      }
    } catch {
      if (this.host.record(sessionId)) return
    }
    if (this.current(run)) {
      this.release(run)
      this.persist()
    }
  }

  event(event: HostEvent): void {
    if (this.closed || !this.runs.size) return
    try {
      if (event.kind === 'sessions') {
        for (const run of this.runs.values()) {
          const { parentId, sessionId } = run.entry.task
          const parent = this.host.record(parentId)
          if (!parent || parent.archivedAt != null || !childOf(parent, this.host.record(sessionId), sessionId))
            this.cancel(run, 'failed')
        }
      }
      if (event.kind !== 'session') return
      const run = this.runs.get(event.sessionId)
      if (!run || event.seq <= run.seq) return
      run.seq = event.seq
      this.onEvent(run, event.event)
    } catch {}
  }

  private onEvent(run: Run, event: EngineEvent): void {
    const { entry } = run
    const { task, messageId } = entry
    if (event.type === 'item_completed' && ownUser(event.item, messageId) && event.item.turnId) {
      run.turnId = event.item.turnId
      run.failing = false
      this.update(run, 'running')
    }
    if (entry.cancelling) {
      if (event.type === 'turn_started') queueMicrotask(() => this.drain(run))
      if (event.type === 'queue' || event.type === 'turn_completed') this.drain(run)
      return
    }
    if (event.type === 'record' && (!matches(event.record, entry, true) || event.record.archivedAt != null)) {
      this.cancel(run, 'failed')
      return
    }
    if (event.type === 'queue') {
      const item = event.items.find(queued => queued.id === messageId)
      if (!item) this.update(run, run.failing ? 'failed' : 'stopped')
      else if (item.status === 'failed' || item.status === 'uncertain') this.update(run, 'failed')
      else if (item.status === 'queued') {
        run.turnId = null
        run.failing = false
        this.update(run, 'queued')
      }
      return
    }
    if (event.type === 'approval_request' || event.type === 'approval_resolved') {
      const snapshot = this.host.open(task.sessionId)
      if (!run.turnId && snapshot.turnId === round(snapshot, messageId)?.turnId) run.turnId = snapshot.turnId
      if (run.turnId && snapshot.turnId === run.turnId) this.approval(run, snapshot)
    }
    if (event.type === 'turn_completed' && (!run.turnId || event.turnId === run.turnId)) {
      const last = round(this.host.open(task.sessionId), messageId)
      if (last?.turnId !== event.turnId) return
      if (event.outcome === 'failed') run.failing = true
      else this.finish(run, event.outcome, last.result)
    }
  }

  private approval(run: Run, snapshot: SessionSnapshot): void {
    this.update(run, snapshot.pending.some(request => request.isBlocking !== false) ? 'waiting' : 'running')
  }

  private finish(run: Run, outcome: TurnOutcome, result: string): void {
    if (outcome === 'completed') this.update(run, 'completed', result)
    else this.update(run, outcome === 'interrupted' ? 'stopped' : 'failed')
  }

  async recover(): Promise<void> {
    if (this.closed) return
    this.recovery ??= Promise.all([...this.runs.values()].map(run => this.restore(run))).then(() => undefined)
    await this.recovery
  }

  private async restore(run: Run): Promise<void> {
    const { entry } = run
    const { task, messageId } = entry
    try {
      this.owned(task.parentId, task.id)
      await this.host.prepare(task.sessionId)
      if (!this.current(run)) return
      this.owned(task.parentId, task.id)
      const { snapshot, seq } = this.host.openSession(task.sessionId)
      run.seq = seq
      const last = round(snapshot, messageId)
      const item = snapshot.queue.find(queued => queued.id === messageId)
      const live = last?.last && last.turnId === snapshot.turnId
      run.turnId = live ? snapshot.turnId : null
      if (entry.cancelling) return this.drain(run)
      if (!matches(snapshot.record, entry, true)) return this.cancel(run, 'failed')
      if (item?.status === 'failed' || item?.status === 'uncertain') return this.update(run, 'failed')
      if (!live && !item) {
        if (last?.outcome) this.finish(run, last.outcome, last.result)
        else this.update(run, 'stopped')
        return
      }
      if (!live && snapshot.queuePaused) return this.cancel(run, 'stopped')
      if (live) this.approval(run, snapshot)
      else this.update(run, 'queued')
      this.arm(run)
    } catch {
      if (!this.current(run)) return
      if (entry.cancelling) {
        this.release(run)
        this.persist()
      } else this.update(run, 'failed')
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.selecting.clear()
    for (const run of this.runs.values()) {
      clearTimeout(run.timer)
      for (const done of run.waiters) done()
    }
    this.runs.clear()
    if (this.dirty) this.persist()
  }
}
