import { logger, type EngineHost } from '@pixelsky/engine'
import type { HostEvent } from '@pixelsky/protocol'
import type { AppContext } from '../app/context'
import { effectiveSettings } from '../core/delegation/policy'
import { DelegationService } from '../core/delegation/service'
import { codexManager, delegationParent, delegationServer } from '../engine/delegation-mcp'
import * as ipc from '../ipc/guard'
import { delegationCatalog } from './catalog'
import { availableTemplates, DelegationStore, selectTemplate } from './templates'

const log = logger('delegation')

function identifier(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(raw)) throw new Error('子任务或会话标识无效')
  return raw
}

export function initDelegation(ctx: AppContext, host: EngineHost, settingsDir: string, directory: string) {
  const store = new DelegationStore(settingsDir)
  const settings = () => store.snapshot()
  const changed = () => ctx.events.broadcast('delegation:changed')
  const channelAllowed = (parentId: string): boolean | undefined => {
    if (!ctx.channels) return undefined
    try {
      const member = ctx.channels.sessionMember(parentId)
      return !member?.isolated && !member?.tools
    } catch {
      return undefined
    }
  }
  const parent = (raw: unknown): string | null => {
    if (typeof raw === 'string' && raw.includes('~')) return null
    const id = identifier(raw)
    const record = host.record(id)
    return record && record.id === id && delegationParent(record) && channelAllowed(id) ? id : null
  }
  const available = async (parentId: string) => {
    const record = host.record(parentId)
    if (!store.canDispatch || !record || record.id !== parentId || !channelAllowed(parentId)) return []
    const config = effectiveSettings(store.get(), record)
    if (!config.templates.some(template => template.enabled)) return []
    return availableTemplates(config, await delegationCatalog(ctx, config))
  }
  let service: DelegationService | null = null
  const tasks = (): DelegationService => {
    if (!service) throw new Error('子任务服务不可用')
    return service
  }
  ipc.handle('delegation:get', () => store.get())
  ipc.handle('delegation:set', (_event, input: unknown) => {
    const saved = store.set(input)
    changed()
    return saved
  })
  ipc.handle('delegation:catalog', () => delegationCatalog(ctx))
  ipc.handle('delegation:list', (_event, parentId: unknown) => {
    const id = parent(parentId)
    return id ? tasks().list(id) : []
  })
  ipc.handle('delegation:stop', (_event, parentId: unknown, taskId: unknown) => {
    const id = parent(parentId)
    if (!id) throw new Error('当前会话不能使用子任务')
    return tasks().stop(id, identifier(taskId))
  })

  try {
    service = new DelegationService({
      host,
      directory,
      // 选择、附件复核和创建子会话之间可能发生外部修改，派发时必须读到有效配置。
      settings: () => store.get(),
      channelAllowed: id => channelAllowed(id) === true,
      choose: async (prompt, templateId, parentId, kinds) => {
        const templates = await available(parentId)
        if (!parent(parentId)) throw new Error('当前会话不能使用子任务')
        return selectTemplate(templates, prompt, templateId, kinds)
      },
      changed,
    })
  } catch {
    log.warn('子任务服务初始化失败')
    return {
      managesCodex: codexManager({ settings, channelAllowed }),
      entry: async () => null,
      close() {},
      async recover() {},
    }
  }
  const server = delegationServer({
    host,
    service,
    settings,
    available,
    channelAllowed,
    canDispatch: () => store.canDispatch,
  })
  const onEvent = (event: HostEvent): void => {
    try {
      service?.event(event)
    } catch {
      log.warn('处理子任务事件失败')
    }
  }
  const close = (): void => {
    if (!service) return
    ctx.hostListeners.delete(onEvent)
    server.close()
    service.close()
    service = null
  }
  ctx.hostListeners.add(onEvent)
  ctx.lifecycle.onShutdown(close)
  return {
    entry: server.entry,
    managesCodex: server.managesCodex,
    close,
    async recover() {
      try {
        await service?.recover()
      } catch {
        log.warn('恢复子任务失败')
        close()
      }
    },
  }
}
