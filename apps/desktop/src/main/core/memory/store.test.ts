import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_MEMORY_POLICY, resolvePrincipal, resolveScopes, type MemorySessionRecord } from './resolver'
import { createMemoryStore, type MemoryStore } from './store'
import {
  issueUserMemoryApproval,
  MemoryError,
  MemoryRevisionConflictError,
  type MemoryScopeType,
  type ResolvedScope,
  type TrustedMemoryPrincipal,
} from './types'

let directory: string
let databasePath: string
let store: MemoryStore

const records: MemorySessionRecord[] = [
  { id: 'parent', engine: 'local', projectId: 'project-a', cwd: '/work/project-a' },
  {
    id: 'child',
    engine: 'local',
    projectId: 'project-a',
    cwd: '/work/project-a',
    delegationParentId: 'parent',
  },
  { id: 'other', engine: 'local', projectId: 'project-b', cwd: '/work/project-b' },
]

const principal = (sessionId = 'parent', allowedScopes?: readonly MemoryScopeType[]): TrustedMemoryPrincipal =>
  resolvePrincipal(records, sessionId, allowedScopes ? { allowedScopes } : DEFAULT_MEMORY_POLICY)

const scope = (who: TrustedMemoryPrincipal, type: MemoryScopeType = 'session'): ResolvedScope =>
  resolveScopes(who, [type], { allowedScopes: who.allowedScopes })[0]

function createItem(who: TrustedMemoryPrincipal, target: ResolvedScope, key: string, content: string) {
  const proposal = store.propose(who, { scope: target, operation: 'create', key, content }).proposal
  return store.applyProposal(issueUserMemoryApproval(proposal.id), { proposalId: proposal.id }).item
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'pixel-memory-store-'))
  databasePath = join(directory, 'memory', 'memory.sqlite3')
  store = createMemoryStore(databasePath)
})

afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

describe('memory store', () => {
  it('creates a proposal, applies it with a one-use approval, and shares a session lineage', () => {
    const child = principal('child')
    const parent = principal('parent')
    const childScope = scope(child)
    const proposal = store.propose(child, {
      scope: childScope,
      operation: 'create',
      key: 'response-style',
      content: 'Keep answers concise',
    }).proposal

    expect(proposal).toMatchObject({
      scopeType: 'session',
      scopeId: 'parent',
      operation: 'create',
      status: 'pending',
      revision: null,
      source: { sessionId: 'child', lineageRootSessionId: 'parent', engine: 'local' },
    })
    expect(store.read(parent, { scope: scope(parent), key: 'response-style' }).item).toBeNull()

    const item = store.applyProposal(issueUserMemoryApproval(proposal.id), { proposalId: proposal.id }).item
    expect(item).toMatchObject({
      scopeId: 'parent',
      key: 'response-style',
      content: 'Keep answers concise',
      revision: 1,
      source: { sessionId: 'child', lineageRootSessionId: 'parent' },
      deletedAt: null,
    })
    expect(store.read(parent, { scope: scope(parent), key: 'response-style' }).item).toEqual(item)
    expect(store.listPending()).toEqual([])
    expect(() => store.applyProposal(issueUserMemoryApproval(proposal.id), { proposalId: proposal.id })).toThrowError(
      expect.objectContaining({ code: 'PROPOSAL_STATE' }),
    )
  })

  it('uses optimistic revisions for replace and does not overwrite a newer revision', () => {
    const who = principal()
    const target = scope(who)
    const original = createItem(who, target, 'editor', 'vim')
    const first = store.propose(who, {
      scope: target,
      operation: 'replace',
      key: 'editor',
      content: 'nvim',
      expectedRevision: original.revision,
    }).proposal
    const stale = store.propose(who, {
      scope: target,
      operation: 'replace',
      key: 'editor',
      content: 'emacs',
      expectedRevision: original.revision,
    }).proposal

    const updated = store.applyProposal(issueUserMemoryApproval(first.id), { proposalId: first.id }).item
    expect(updated).toMatchObject({ content: 'nvim', revision: 2 })
    expect(() => store.applyProposal(issueUserMemoryApproval(stale.id), { proposalId: stale.id })).toThrowError(
      MemoryRevisionConflictError,
    )
    expect(store.read(who, { scope: target, key: 'editor' }).item).toMatchObject({ content: 'nvim', revision: 2 })
  })

  it('tombstones deletes and keeps them out of read and search results', () => {
    const who = principal()
    const target = scope(who)
    const original = createItem(who, target, 'private-note', 'blue notebook')
    const proposal = store.propose(who, {
      scope: target,
      operation: 'delete',
      key: 'private-note',
      expectedRevision: original.revision,
    }).proposal

    const deleted = store.applyProposal(issueUserMemoryApproval(proposal.id), { proposalId: proposal.id }).item
    expect(deleted).toMatchObject({ revision: 2, deletedAt: expect.any(Number), source: expect.any(Object) })
    expect(store.read(who, { scope: target, key: 'private-note' }).item).toBeNull()
    expect(store.search(who, { scope: target, query: 'notebook' }).items).toEqual([])
  })

  it('rejects proposals with a UI-bound approval and never exposes another scope', () => {
    const who = principal('parent', ['session', 'project', 'client'])
    const sessionScope = scope(who, 'session')
    const projectScope = scope(who, 'project')
    createItem(who, sessionScope, 'session-only', 'lineage memory')

    expect(store.read(who, { scope: projectScope, key: 'session-only' }).item).toBeNull()
    expect(store.search(who, { scope: projectScope, query: 'lineage' }).items).toEqual([])

    const proposal = store.propose(who, {
      scope: sessionScope,
      operation: 'create',
      key: 'discard-me',
      content: 'unapproved memory',
    }).proposal
    expect(() => store.rejectProposal(issueUserMemoryApproval('different'), { proposalId: proposal.id })).toThrowError(
      expect.objectContaining({ code: 'APPROVAL_REQUIRED' }),
    )
    const rejected = store.rejectProposal(issueUserMemoryApproval(proposal.id), { proposalId: proposal.id }).proposal
    expect(rejected).toMatchObject({ status: 'rejected', revision: null, source: expect.any(Object) })
    expect(store.read(who, { scope: sessionScope, key: 'discard-me' }).item).toBeNull()
  })

  it('stores all three scope kinds under their independently resolved ids', () => {
    const who = principal('parent', ['session', 'project', 'client'])
    const sessionScope = scope(who, 'session')
    const projectScope = scope(who, 'project')
    const clientScope = scope(who, 'client')
    expect([sessionScope.id, projectScope.id, clientScope.id]).toEqual(['parent', 'project-a', 'local'])

    createItem(who, sessionScope, 'same-key', 'session value')
    createItem(who, projectScope, 'same-key', 'project value')
    createItem(who, clientScope, 'same-key', 'client value')
    expect(store.read(who, { scope: sessionScope, key: 'same-key' }).item?.content).toBe('session value')
    expect(store.read(who, { scope: projectScope, key: 'same-key' }).item?.content).toBe('project value')
    expect(store.read(who, { scope: clientScope, key: 'same-key' }).item?.content).toBe('client value')
  })

  it('persists entries and revisions across database reopen', () => {
    const who = principal()
    const target = scope(who)
    createItem(who, target, 'durable', 'survives restart')
    store.close()
    store = createMemoryStore(databasePath)
    expect(store.read(who, { scope: target, key: 'durable' }).item).toMatchObject({
      content: 'survives restart',
      revision: 1,
      source: { sessionId: 'parent', lineageRootSessionId: 'parent' },
    })
  })

  it('rejects future or malformed database schemas without exposing SQLite details', () => {
    const futurePath = join(directory, 'future', 'memory.sqlite3')
    mkdirSync(join(directory, 'future'), { recursive: true })
    const future = new DatabaseSync(futurePath)
    future.exec('PRAGMA user_version = 2')
    future.close()
    expect(() => createMemoryStore(futurePath)).toThrowError(expect.objectContaining({ code: 'MIGRATION_FAILED' }))

    const malformedPath = join(directory, 'malformed', 'memory.sqlite3')
    mkdirSync(join(directory, 'malformed'), { recursive: true })
    const malformed = new DatabaseSync(malformedPath)
    malformed.exec('CREATE TABLE memory_items (id TEXT); PRAGMA user_version = 1')
    malformed.close()
    expect(() => createMemoryStore(malformedPath)).toThrowError(expect.objectContaining({ code: 'MIGRATION_FAILED' }))
  })

  it('enforces content, key, query, and limit bounds', () => {
    const who = principal()
    const target = scope(who)
    const oversizedKey = 'k'.repeat(161)
    const oversizedContent = 'x'.repeat(24_001)
    expect(() =>
      store.propose(who, { scope: target, operation: 'create', key: oversizedKey, content: 'x' }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() =>
      store.propose(who, { scope: target, operation: 'create', key: 'large', content: oversizedContent }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() => store.search(who, { scope: target, query: 'x'.repeat(501) })).toThrowError(MemoryError)
    expect(() => store.search(who, { scope: target, query: 'x', limit: 101 })).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('does not allow a caller-built scope or principal to cross the store boundary', () => {
    const who = principal()
    expect(() => store.read(who, { scope: { type: 'session', id: 'elsewhere' }, key: 'x' })).toThrowError(
      expect.objectContaining({ code: 'SCOPE_DENIED' }),
    )
    expect(() =>
      store.search({ sessionId: 'parent' } as TrustedMemoryPrincipal, {
        scope: scope(who),
        query: 'x',
      }),
    ).toThrowError(expect.objectContaining({ code: 'UNTRUSTED_PRINCIPAL' }))

    const proposal = store.propose(who, {
      scope: scope(who),
      operation: 'create',
      key: 'approval-check',
      content: 'must require a UI capability',
    }).proposal
    expect(() => store.applyProposal({} as never, { proposalId: proposal.id })).toThrowError(
      expect.objectContaining({ code: 'APPROVAL_REQUIRED' }),
    )
  })
})
