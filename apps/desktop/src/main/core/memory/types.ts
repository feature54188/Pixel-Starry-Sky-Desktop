/** Scope identifiers come from resolver-issued capabilities, never from MCP input. */
export type MemoryScopeType = 'session' | 'project' | 'client'

export const MEMORY_SCOPE_TYPES: readonly MemoryScopeType[] = Object.freeze(['session', 'project', 'client'])

export interface MemorySource {
  engine: 'local'
  sessionId: string
  lineageRootSessionId: string
}

export interface TrustedMemoryPrincipal {
  readonly sessionId: string
  readonly lineageRootSessionId: string
  readonly projectId: string
  readonly clientId: 'local'
  readonly allowedScopes: readonly MemoryScopeType[]
}

export interface ResolvedScope {
  readonly type: MemoryScopeType
  readonly id: string
}

export type MemoryOperation = 'create' | 'replace' | 'delete'
export type MemoryProposalStatus = 'pending' | 'applied' | 'rejected'

export interface MemoryEntry {
  id: string
  scopeType: MemoryScopeType
  scopeId: string
  key: string
  content: string
  source: MemorySource
  revision: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface MemoryProposal {
  id: string
  scopeType: MemoryScopeType
  scopeId: string
  key: string
  operation: MemoryOperation
  content: string | null
  expectedRevision: number | null
  /** Current item revision proposed against, equal to expectedRevision for replace/delete. */
  revision: number | null
  source: MemorySource
  status: MemoryProposalStatus
  createdAt: number
  resolvedAt: number | null
}

/** Opaque capability issued by the main-process UI after an explicit user action. */
export interface UserMemoryApproval {
  readonly __userMemoryApproval?: never
}

export interface MemorySearchInput {
  scope: ResolvedScope
  query: string
  limit?: number
}

export interface MemorySearchOutput {
  items: MemoryEntry[]
}

export interface MemoryReadInput {
  scope: ResolvedScope
  key: string
}

export interface MemoryReadOutput {
  item: MemoryEntry | null
}

export interface MemoryProposeInput {
  scope: ResolvedScope
  operation: MemoryOperation
  key: string
  content?: string
  expectedRevision?: number
}

export interface MemoryProposeOutput {
  proposal: MemoryProposal
}

export interface MemoryProposalDecisionInput {
  proposalId: string
}

export interface MemoryApplyOutput {
  item: MemoryEntry
}

export interface MemoryRejectOutput {
  proposal: MemoryProposal
}

export type MemoryErrorCode =
  | 'INVALID_INPUT'
  | 'UNTRUSTED_PRINCIPAL'
  | 'SCOPE_DENIED'
  | 'NOT_FOUND'
  | 'PROPOSAL_STATE'
  | 'APPROVAL_REQUIRED'
  | 'REVISION_CONFLICT'
  | 'MIGRATION_FAILED'
  | 'STORE_ERROR'
  | 'STORE_CLOSED'

export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'MemoryError'
  }
}

export class MemoryRevisionConflictError extends MemoryError {
  constructor(
    readonly expectedRevision: number | null,
    readonly actualRevision: number | null,
  ) {
    super('REVISION_CONFLICT', 'Memory changed since this proposal was made')
    this.name = 'MemoryRevisionConflictError'
  }
}

const principals = new WeakSet<object>()
const scopeOwners = new WeakMap<object, TrustedMemoryPrincipal>()
const approvals = new WeakMap<object, { proposalId: string; consumed: boolean }>()

/** Internal constructor used only after the resolver has checked the session lineage. */
export function issueTrustedMemoryPrincipal(
  value: Pick<
    TrustedMemoryPrincipal,
    'sessionId' | 'lineageRootSessionId' | 'projectId' | 'clientId' | 'allowedScopes'
  >,
): TrustedMemoryPrincipal {
  const principal = Object.freeze({ ...value, allowedScopes: Object.freeze([...value.allowedScopes]) })
  principals.add(principal)
  return principal
}

export function assertTrustedMemoryPrincipal(value: unknown): asserts value is TrustedMemoryPrincipal {
  if (!value || typeof value !== 'object' || !principals.has(value))
    throw new MemoryError('UNTRUSTED_PRINCIPAL', 'A resolver-issued memory principal is required')
}

/** Internal constructor used only by resolveScopes. The capability is bound to one principal. */
export function issueResolvedScope(
  principal: TrustedMemoryPrincipal,
  type: MemoryScopeType,
  id: string,
): ResolvedScope {
  assertTrustedMemoryPrincipal(principal)
  const expectedId =
    type === 'session' ? principal.lineageRootSessionId : type === 'project' ? principal.projectId : 'local'
  if (!principal.allowedScopes.includes(type) || id !== expectedId)
    throw new MemoryError('SCOPE_DENIED', 'Requested memory scope is not authorized')
  const scope = Object.freeze({ type, id })
  scopeOwners.set(scope, principal)
  return scope
}

export function assertResolvedScopeFor(
  principal: TrustedMemoryPrincipal,
  value: unknown,
): asserts value is ResolvedScope {
  assertTrustedMemoryPrincipal(principal)
  if (!value || typeof value !== 'object' || scopeOwners.get(value) !== principal)
    throw new MemoryError('SCOPE_DENIED', 'A scope resolved for this principal is required')
  const scope = value as ResolvedScope
  const expectedId =
    scope.type === 'session' ? principal.lineageRootSessionId : scope.type === 'project' ? principal.projectId : 'local'
  if (!principal.allowedScopes.includes(scope.type) || scope.id !== expectedId)
    throw new MemoryError('SCOPE_DENIED', 'Requested memory scope is not authorized')
}

/**
 * Main-process UI capability factory. Keep this out of MCP handlers and never accept its output
 * from IPC or model arguments. A capability approves exactly one proposal and can be consumed once.
 */
export function issueUserMemoryApproval(proposalId: string): UserMemoryApproval {
  if (!proposalId || proposalId.length > 100) throw new MemoryError('INVALID_INPUT', 'Invalid proposal id')
  const approval = Object.freeze({})
  approvals.set(approval, { proposalId, consumed: false })
  return approval
}

export function assertUserMemoryApproval(value: unknown, proposalId: string): asserts value is UserMemoryApproval {
  if (!value || typeof value !== 'object') throw new MemoryError('APPROVAL_REQUIRED', 'User approval is required')
  const state = approvals.get(value)
  if (!state || state.consumed || state.proposalId !== proposalId)
    throw new MemoryError('APPROVAL_REQUIRED', 'A valid approval for this proposal is required')
}

export function consumeUserMemoryApproval(value: UserMemoryApproval): void {
  const state = approvals.get(value)
  if (!state || state.consumed) throw new MemoryError('APPROVAL_REQUIRED', 'User approval is no longer valid')
  state.consumed = true
}
