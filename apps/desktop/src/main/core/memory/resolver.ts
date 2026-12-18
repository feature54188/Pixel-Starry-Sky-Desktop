import {
  assertTrustedMemoryPrincipal,
  issueResolvedScope,
  issueTrustedMemoryPrincipal,
  MemoryError,
  type MemoryScopeType,
  type ResolvedScope,
  type TrustedMemoryPrincipal,
} from './types'

/** Deliberately small adapter shape. Callers pass the current session records on each resolution. */
export interface MemorySessionRecord {
  id: string
  engine: string
  projectId: string | null
  delegationParentId?: string | null
  cwd?: string
  /** Archival is informational and does not revoke a memory capability. */
  archivedAt?: number | null
}

export interface MemoryResolverPolicy {
  allowedScopes: readonly MemoryScopeType[]
}

export type MemoryResolveErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'INVALID_SESSION'
  | 'NON_LOCAL_SESSION'
  | 'PROJECT_REQUIRED'
  | 'PROJECT_MISMATCH'
  | 'CWD_MISMATCH'
  | 'MISSING_PARENT'
  | 'LINEAGE_CYCLE'
  | 'INVALID_POLICY'
  | 'SCOPE_DENIED'

export class MemoryResolveError extends Error {
  constructor(
    readonly code: MemoryResolveErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'MemoryResolveError'
  }
}

export const DEFAULT_MEMORY_POLICY: MemoryResolverPolicy = Object.freeze({
  // 三层记忆都由主进程按当前会话解析范围 ID。写入仍需用户在主进程 UI 审批。
  allowedScopes: Object.freeze(['session', 'project', 'client'] as const),
})

const SCOPE_TYPES = new Set<MemoryScopeType>(['session', 'project', 'client'])

function policyScopes(policy: MemoryResolverPolicy): MemoryScopeType[] {
  if (!policy || !Array.isArray(policy.allowedScopes))
    throw new MemoryResolveError('INVALID_POLICY', 'Invalid memory resolver policy')
  const scopes = [...policy.allowedScopes]
  if (scopes.some(scope => !SCOPE_TYPES.has(scope)) || new Set(scopes).size !== scopes.length)
    throw new MemoryResolveError('INVALID_POLICY', 'Invalid memory resolver policy')
  return scopes
}

/** Resolve the token session and its lineage using the current records snapshot. */
export function resolvePrincipal(
  records: readonly MemorySessionRecord[],
  tokenSessionId: string,
  policy: MemoryResolverPolicy = DEFAULT_MEMORY_POLICY,
): TrustedMemoryPrincipal {
  if (typeof tokenSessionId !== 'string' || !tokenSessionId.trim())
    throw new MemoryResolveError('INVALID_SESSION', 'A session id is required')
  const allowedScopes = policyScopes(policy)
  const byId = new Map<string, MemorySessionRecord>()
  for (const record of records) {
    if (!record || typeof record.id !== 'string' || !record.id.trim() || byId.has(record.id))
      throw new MemoryResolveError('INVALID_SESSION', 'Invalid session records')
    byId.set(record.id, record)
  }

  const tokenRecord = byId.get(tokenSessionId)
  if (!tokenRecord) throw new MemoryResolveError('SESSION_NOT_FOUND', 'Token session does not exist')
  if (tokenRecord.engine !== 'local')
    throw new MemoryResolveError('NON_LOCAL_SESSION', 'Memory is available only to local sessions')
  if (typeof tokenRecord.projectId !== 'string' || !tokenRecord.projectId.trim())
    throw new MemoryResolveError('PROJECT_REQUIRED', 'Session must belong to a project')

  const visited = new Set<string>()
  let current = tokenRecord
  let cwd: string | undefined
  while (true) {
    if (visited.has(current.id))
      throw new MemoryResolveError('LINEAGE_CYCLE', 'Session delegation lineage contains a cycle')
    visited.add(current.id)
    if (current.engine !== 'local')
      throw new MemoryResolveError('NON_LOCAL_SESSION', 'Memory is available only to local sessions')
    if (current.projectId !== tokenRecord.projectId)
      throw new MemoryResolveError('PROJECT_MISMATCH', 'Delegated sessions must remain in the same project')
    if (typeof current.cwd === 'string') {
      if (cwd !== undefined && current.cwd !== cwd)
        throw new MemoryResolveError('CWD_MISMATCH', 'Delegated sessions must remain in the same working directory')
      cwd = current.cwd
    }

    const parentId = current.delegationParentId
    if (parentId == null) break
    if (typeof parentId !== 'string' || !parentId.trim())
      throw new MemoryResolveError('MISSING_PARENT', 'Delegation parent does not exist')
    const parent = byId.get(parentId)
    if (!parent) throw new MemoryResolveError('MISSING_PARENT', 'Delegation parent does not exist')
    current = parent
  }

  return issueTrustedMemoryPrincipal({
    sessionId: tokenRecord.id,
    lineageRootSessionId: current.id,
    projectId: tokenRecord.projectId,
    clientId: 'local',
    allowedScopes,
  })
}

/** Resolve only the requested scope kinds. Callers never supply a scope identifier. */
export function resolveScopes(
  principal: TrustedMemoryPrincipal,
  requestedTypes: readonly MemoryScopeType[],
  policy: MemoryResolverPolicy = DEFAULT_MEMORY_POLICY,
): ResolvedScope[] {
  assertTrustedMemoryPrincipal(principal)
  const currentPolicy = policyScopes(policy)
  if (!Array.isArray(requestedTypes) || requestedTypes.some(type => !SCOPE_TYPES.has(type)))
    throw new MemoryResolveError('SCOPE_DENIED', 'Invalid requested memory scopes')
  if (new Set(requestedTypes).size !== requestedTypes.length)
    throw new MemoryResolveError('SCOPE_DENIED', 'Duplicate requested memory scopes')

  const scopes: ResolvedScope[] = []
  for (const type of requestedTypes) {
    if (!principal.allowedScopes.includes(type) || !currentPolicy.includes(type))
      throw new MemoryResolveError('SCOPE_DENIED', 'Requested memory scope is not allowed by policy')
    const id = type === 'session' ? principal.lineageRootSessionId : type === 'project' ? principal.projectId : 'local'
    try {
      scopes.push(issueResolvedScope(principal, type, id))
    } catch (error) {
      if (error instanceof MemoryError) throw new MemoryResolveError('SCOPE_DENIED', error.message)
      throw error
    }
  }
  return scopes
}
