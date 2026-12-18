/** 桌面记忆提案的渲染进程只读投影。内容来自本机 MCP，会被用户明确审批后才应用。 */
export interface MemoryProposalView {
  id: string
  scopeType: 'session' | 'project' | 'client'
  scopeId: string
  key: string
  operation: 'create' | 'replace' | 'delete'
  content: string | null
  expectedRevision: number | null
  revision: number | null
  source: { engine: 'local'; sessionId: string; lineageRootSessionId: string }
  status: 'pending' | 'applied' | 'rejected'
  createdAt: number
  resolvedAt: number | null
}

export interface MemoryItemView {
  id: string
  scopeType: 'session' | 'project' | 'client'
  scopeId: string
  key: string
  content: string
  source: { engine: 'local'; sessionId: string; lineageRootSessionId: string }
  revision: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface MemoryBridge {
  pending(): Promise<MemoryProposalView[]>
  approve(proposalId: string): Promise<{ item: MemoryItemView }>
  reject(proposalId: string): Promise<{ proposal: MemoryProposalView }>
  onChange(callback: () => void): () => void
}
