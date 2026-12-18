import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MEMORY_POLICY,
  resolvePrincipal,
  resolveScopes,
  type MemorySessionRecord,
  type MemoryResolverPolicy,
} from './resolver'

const records: MemorySessionRecord[] = [
  { id: 'parent', engine: 'local', projectId: 'project-a', cwd: '/work/project-a' },
  {
    id: 'child',
    engine: 'local',
    projectId: 'project-a',
    cwd: '/work/project-a',
    delegationParentId: 'parent',
    archivedAt: 1,
  },
]

describe('memory resolver', () => {
  it('requires an existing local session in a project and keeps archived lineage usable', () => {
    expect(() => resolvePrincipal(records, 'missing')).toThrowError(
      expect.objectContaining({ code: 'SESSION_NOT_FOUND' }),
    )
    expect(resolvePrincipal(records, 'child').lineageRootSessionId).toBe('parent')
    expect(resolvePrincipal(records, 'child').sessionId).toBe('child')

    expect(() => resolvePrincipal([{ id: 'remote', engine: 'ssh', projectId: 'p' }], 'remote')).toThrowError(
      expect.objectContaining({ code: 'NON_LOCAL_SESSION' }),
    )
    expect(() => resolvePrincipal([{ id: 'orphan', engine: 'local', projectId: null }], 'orphan')).toThrowError(
      expect.objectContaining({ code: 'PROJECT_REQUIRED' }),
    )
  })

  it('rejects project or cwd changes anywhere along a delegation chain', () => {
    const differentProject = records.map(record =>
      record.id === 'parent' ? { ...record, projectId: 'project-b' } : record,
    )
    expect(() => resolvePrincipal(differentProject, 'child')).toThrowError(
      expect.objectContaining({ code: 'PROJECT_MISMATCH' }),
    )

    const differentCwd = records.map(record => (record.id === 'parent' ? { ...record, cwd: '/work/other' } : record))
    expect(() => resolvePrincipal(differentCwd, 'child')).toThrowError(
      expect.objectContaining({ code: 'CWD_MISMATCH' }),
    )
  })

  it('rejects missing parents and cycles', () => {
    expect(() =>
      resolvePrincipal([{ id: 'child', engine: 'local', projectId: 'p', delegationParentId: 'gone' }], 'child'),
    ).toThrowError(expect.objectContaining({ code: 'MISSING_PARENT' }))

    const cycle: MemorySessionRecord[] = [
      { id: 'a', engine: 'local', projectId: 'p', delegationParentId: 'b' },
      { id: 'b', engine: 'local', projectId: 'p', delegationParentId: 'a' },
    ]
    expect(() => resolvePrincipal(cycle, 'a')).toThrowError(expect.objectContaining({ code: 'LINEAGE_CYCLE' }))
  })

  it('defaults to all three scopes, fixes client id to local, and only resolves policy-authorized kinds', () => {
    const principal = resolvePrincipal(records, 'child')
    expect(principal.clientId).toBe('local')
    expect(resolveScopes(principal, ['session'])).toEqual([{ type: 'session', id: 'parent' }])
    expect(resolveScopes(principal, ['project', 'client'])).toEqual([
      { type: 'project', id: 'project-a' },
      { type: 'client', id: 'local' },
    ])

    const broadPolicy: MemoryResolverPolicy = { allowedScopes: ['session', 'project', 'client'] }
    const broadPrincipal = resolvePrincipal(records, 'child', broadPolicy)
    expect(resolveScopes(broadPrincipal, ['project', 'client'], broadPolicy)).toEqual([
      { type: 'project', id: 'project-a' },
      { type: 'client', id: 'local' },
    ])
    expect(() => resolveScopes(broadPrincipal, ['client'], { allowedScopes: ['session', 'project'] })).toThrowError(
      expect.objectContaining({ code: 'SCOPE_DENIED' }),
    )

    expect(DEFAULT_MEMORY_POLICY.allowedScopes).toEqual(['session', 'project', 'client'])
  })

  it('does not accept lookalike principals or caller-selected scope ids', () => {
    expect(() => resolveScopes({ sessionId: 'child' } as never, ['session'])).toThrowError(
      expect.objectContaining({ code: 'UNTRUSTED_PRINCIPAL' }),
    )
    const principal = resolvePrincipal(records, 'child')
    expect(() => resolveScopes(principal, ['session', 'session'])).toThrowError(
      expect.objectContaining({ code: 'SCOPE_DENIED' }),
    )
  })
})
