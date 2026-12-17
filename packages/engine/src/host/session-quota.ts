// 快照里的线路可能是下一轮的，不能据此给这一轮授权。
import { sourceKey } from '@pixelsky/protocol'
import type { HostContext } from './context'

/** 三种线路共用；准备扩展、待派发、已结束但进程仍存活时都没有可用轮次。 */
export function activeQuotaTurn(ctx: HostContext, id: string) {
  const rt = ctx.runtimes.get(id)
  if (!rt || ctx.closing || ctx.changingSessions.has(id) || rt.stopping || rt.sourceSwitching) return null
  const { session, turn, execution, snapshot } = rt
  if (
    !session ||
    !turn?.turnId ||
    !rt.activeId ||
    rt.activeId !== turn.queueId ||
    snapshot.turnId !== turn.turnId ||
    (snapshot.state !== 'running' && snapshot.state !== 'waiting') ||
    snapshot.record.archivedAt != null ||
    snapshot.record.tui ||
    execution?.id !== id ||
    execution.archivedAt != null ||
    rt.sessionSource !== sourceKey(execution)
  )
    return null
  return { rt, session, turn, execution }
}

/** 订阅额外绑定当前账号和进程，不借用其他会话。 */
export function sessionQuotaBinding(ctx: HostContext, id: string) {
  const active = activeQuotaTurn(ctx, id)
  if (!active?.rt.sessionAccount) return null
  const { rt, session, turn, execution } = active
  const { sessionAccount, generation } = rt
  const { engine } = execution
  const accounts = ctx.m.accounts
  const detection = accounts.detected(engine)
  const current = (): boolean =>
    activeQuotaTurn(ctx, id)?.rt === rt &&
    rt.generation === generation &&
    rt.session === session &&
    rt.turn === turn &&
    rt.execution?.engine === engine &&
    rt.execution.platform == null &&
    rt.execution.provider == null &&
    rt.sessionSource === null &&
    rt.sessionAccount === sessionAccount &&
    accounts.currentId(engine) === sessionAccount &&
    accounts.detected(engine) === detection

  return current() ? { engine, session, turn, current } : null
}
