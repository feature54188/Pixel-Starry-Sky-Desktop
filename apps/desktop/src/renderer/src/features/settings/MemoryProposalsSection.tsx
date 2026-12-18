import { useEffect, useState } from 'react'
import { Button } from '@/ui'
import { SectionTitle, SettingGroup } from './SettingRow'
import type { MemoryProposalView } from '../../../../shared/types/memory-proposals'

const scopeName: Record<MemoryProposalView['scopeType'], string> = {
  session: '会话级',
  project: '项目级',
  client: '客户端级',
}

const operationName: Record<MemoryProposalView['operation'], string> = {
  create: '新增',
  replace: '替换',
  delete: '删除',
}

/** 设置 › 存储 › 记忆提案。MCP 只能提交建议，用户在这里明确批准或拒绝。 */
export function MemoryProposalsSection() {
  const [proposals, setProposals] = useState<MemoryProposalView[]>([])
  const [busy, setBusy] = useState<string | null>(null)

  const load = (): void => {
    void window.pixelsky?.memory.pending().then(setProposals, () => setProposals([]))
  }

  useEffect(() => {
    load()
    return window.pixelsky?.memory.onChange(load)
  }, [])

  const decide = async (proposal: MemoryProposalView, action: 'approve' | 'reject'): Promise<void> => {
    setBusy(proposal.id)
    try {
      if (action === 'approve') await window.pixelsky?.memory.approve(proposal.id)
      else await window.pixelsky?.memory.reject(proposal.id)
      load()
    } finally {
      setBusy(null)
    }
  }

  return (
    <section>
      <SectionTitle>记忆</SectionTitle>
      <p className="mb-4 text-meta text-fg-muted">
        客户端、项目和会话记忆由本机代理按权限读取。代理提交的变更必须由你明确批准后才会写入。
      </p>
      <SettingGroup title="待审核的记忆建议">
        {proposals.length === 0 ? (
          <div className="px-5 py-4 text-meta text-fg-muted">当前没有待审核的记忆建议。</div>
        ) : (
          proposals.map(proposal => (
            <div key={proposal.id} className="relative px-5 py-4 first:[&>.memory-divider]:hidden">
              <div
                aria-hidden
                className="memory-divider pointer-events-none absolute top-0 right-5 left-5 h-px bg-line-subtle/55"
              />
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-ui font-medium text-fg">
                    {operationName[proposal.operation]}「{proposal.key}」
                  </div>
                  <div className="mt-0.5 text-meta text-fg-muted">
                    {scopeName[proposal.scopeType]} · 来源会话 {proposal.source.sessionId}
                  </div>
                  {proposal.content !== null && (
                    <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-subtle px-3 py-2 text-meta text-fg-secondary">
                      {proposal.content}
                    </pre>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button disabled={busy !== null} onClick={() => void decide(proposal, 'approve')}>
                    批准
                  </Button>
                  <Button variant="ghost" disabled={busy !== null} onClick={() => void decide(proposal, 'reject')}>
                    拒绝
                  </Button>
                </div>
              </div>
            </div>
          ))
        )}
      </SettingGroup>
    </section>
  )
}
