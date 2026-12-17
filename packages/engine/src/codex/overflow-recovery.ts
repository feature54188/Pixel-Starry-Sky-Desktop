import { randomUUID } from 'node:crypto'
import type { PermissionMode } from '@pixelsky/protocol'
import { object, string, type Message } from './process'

/** 只保存开轮参数，绝不保留原消息、交接材料或附件供重发。 */
export interface OverflowRecovery {
  phase: 'input' | 'compact' | 'continue'
  userId: string
  observed: boolean
  options: Message
  model: string | null
  effort: string | null
  reviewModel?: string | null
  error?: Message
  compactItem?: string
  compacted?: boolean
  timer?: ReturnType<typeof setTimeout>
}

export const overflowNotice = '上下文或请求过大，正在自动压缩。压缩成功后将继续当前任务。'
export const overflowTimeout = { compactMs: 300_000, startMs: 30_000, errorMs: 5_000 }

/** 只认原生错误码，不从用户文本、网关提示或本地化后的报错猜。 */
export const contextOverflow = (error: unknown): boolean => object(error).codexErrorInfo === 'contextWindowExceeded'

const prefix = 'pixelsky-overflow-continue-'
export const continuationId = (): string => prefix + randomUUID()

/** 回读时仅隐藏本机发出的内部指令，用户手动说的「继续」照常保留。 */
export function internalContinuation(item: Message): boolean {
  const id = string(item.clientId || item.clientUserMessageId)
  return id.startsWith(prefix) && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id.slice(prefix.length))
}

/** 运行中改权限通常下一轮生效。内部续轮可以收紧，不能趁压缩自动提权。 */
export function restrictPermission(current: PermissionMode, next: PermissionMode): PermissionMode {
  const order: PermissionMode[] = ['plan', 'ask', 'edits', 'auto', 'full']
  return order.indexOf(next) < order.indexOf(current) ? next : current
}
