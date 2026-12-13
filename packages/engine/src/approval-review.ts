import { resolveModelCapabilities, type ApprovalRequest } from '@pixelsky/protocol'
import type { SessionContext } from './adapter'

export type ApprovalReviewResult = 'allow' | 'deny' | { manualReason: string } | null

/** 工具请求可以委托给审核模型。计划和提问需要用户回答，已取消的请求丢弃迟到的结果。 */
export function reviewOrAsk(
  ctx: SessionContext,
  request: ApprovalRequest,
  isPending: () => boolean,
  answer: (decision: 'allow' | 'deny') => void,
  reviewRequest: ApprovalRequest = request,
): void {
  const ask = (): void => ctx.emit({ type: 'approval_request', request })
  const record = ctx.record()
  if (
    !ctx.reviewApproval ||
    record.permissionMode !== 'auto' ||
    (record.engine && resolveModelCapabilities(record).review === 'none') ||
    request.kind === 'plan' ||
    request.kind === 'question' ||
    request.formSchema != null
  ) {
    ask()
    return
  }
  const review = async () => {
    let decision: ApprovalReviewResult
    try {
      decision = await ctx.reviewApproval!(reviewRequest)
    } catch {
      decision = null
    }
    if (!isPending()) return
    const current = ctx.record()
    if (current.permissionMode === 'auto' && current.engine === record.engine) {
      if ((decision === 'allow' && request.canAllow !== false) || (decision === 'deny' && request.canDeny !== false)) {
        answer(decision)
        return
      }
      if (decision && typeof decision === 'object' && decision.manualReason) {
        ctx.emit({
          type: 'item_completed',
          item: { kind: 'notice', id: `review-${request.requestId}`, level: 'warn', text: decision.manualReason },
        })
      }
    }
    ask()
  }
  void review()
}
