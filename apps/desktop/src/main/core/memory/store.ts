import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  assertResolvedScopeFor,
  assertTrustedMemoryPrincipal,
  assertUserMemoryApproval,
  consumeUserMemoryApproval,
  MemoryError,
  MemoryRevisionConflictError,
  type MemoryApplyOutput,
  type MemoryEntry,
  type MemoryOperation,
  type MemoryProposal,
  type MemoryProposalDecisionInput,
  type MemoryProposeInput,
  type MemoryProposeOutput,
  type MemoryReadInput,
  type MemoryReadOutput,
  type MemoryRejectOutput,
  type MemoryScopeType,
  type MemorySearchInput,
  type MemorySearchOutput,
  type MemorySource,
  type TrustedMemoryPrincipal,
  type UserMemoryApproval,
} from './types'

const SCHEMA_VERSION = 1
const MAX_KEY_LENGTH = 160
const MAX_CONTENT_LENGTH = 24_000
const MAX_QUERY_LENGTH = 500
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

type DatabaseRow = Record<string, string | number | null>
type StoredItem = DatabaseRow & {
  id: string
  scope_type: MemoryScopeType
  scope_id: string
  item_key: string
  content: string
  source_json: string
  revision: number
  created_at: number
  updated_at: number
  deleted_at: number | null
}
type StoredProposal = DatabaseRow & {
  id: string
  scope_type: MemoryScopeType
  scope_id: string
  item_key: string
  operation: MemoryOperation
  content: string | null
  expected_revision: number | null
  source_json: string
  status: MemoryProposal['status']
  created_at: number
  resolved_at: number | null
}

export interface MemoryStore {
  search(principal: TrustedMemoryPrincipal, input: MemorySearchInput): MemorySearchOutput
  read(principal: TrustedMemoryPrincipal, input: MemoryReadInput): MemoryReadOutput
  propose(principal: TrustedMemoryPrincipal, input: MemoryProposeInput): MemoryProposeOutput
  listPending(): MemoryProposal[]
  applyProposal(approval: UserMemoryApproval, input: MemoryProposalDecisionInput): MemoryApplyOutput
  rejectProposal(approval: UserMemoryApproval, input: MemoryProposalDecisionInput): MemoryRejectOutput
  close(): void
}

function validScopeType(value: unknown): value is MemoryScopeType {
  return value === 'session' || value === 'project' || value === 'client'
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength)
    throw new MemoryError('INVALID_INPUT', `Invalid ${name}`)
  return value
}

function validRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function parseSource(raw: string): MemorySource {
  try {
    const value: unknown = JSON.parse(raw)
    if (
      !value ||
      typeof value !== 'object' ||
      (value as MemorySource).engine !== 'local' ||
      typeof (value as MemorySource).sessionId !== 'string' ||
      typeof (value as MemorySource).lineageRootSessionId !== 'string'
    )
      throw new Error('invalid source')
    return value as MemorySource
  } catch {
    throw new MemoryError('STORE_ERROR', 'Memory database contains invalid stored data')
  }
}

function entryFromRow(row: StoredItem): MemoryEntry {
  if (!validScopeType(row.scope_type) || !validRevision(row.revision))
    throw new MemoryError('STORE_ERROR', 'Memory database contains invalid stored data')
  return {
    id: row.id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    key: row.item_key,
    content: row.content,
    source: parseSource(row.source_json),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  }
}

function proposalFromRow(row: StoredProposal): MemoryProposal {
  if (!validScopeType(row.scope_type))
    throw new MemoryError('STORE_ERROR', 'Memory database contains invalid stored data')
  return {
    id: row.id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    key: row.item_key,
    operation: row.operation,
    content: row.content,
    expectedRevision: row.expected_revision,
    revision: row.expected_revision,
    source: parseSource(row.source_json),
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  }
}

const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  memory_items: [
    'id',
    'scope_type',
    'scope_id',
    'item_key',
    'content',
    'source_json',
    'revision',
    'created_at',
    'updated_at',
    'deleted_at',
  ],
  memory_revisions: [
    'id',
    'item_id',
    'scope_type',
    'scope_id',
    'item_key',
    'revision',
    'operation',
    'content',
    'source_json',
    'created_at',
  ],
  memory_proposals: [
    'id',
    'scope_type',
    'scope_id',
    'item_key',
    'operation',
    'content',
    'expected_revision',
    'source_json',
    'status',
    'created_at',
    'resolved_at',
  ],
}

class SqliteMemoryStore implements MemoryStore {
  private closed = false

  constructor(private readonly database: DatabaseSync) {}

  search(principal: TrustedMemoryPrincipal, input: MemorySearchInput): MemorySearchOutput {
    this.assertOpen()
    assertResolvedScopeFor(principal, input?.scope)
    const query = requiredText(input?.query, 'search query', MAX_QUERY_LENGTH)
    const limit = input.limit ?? DEFAULT_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT)
      throw new MemoryError('INVALID_INPUT', `Search limit must be between 1 and ${MAX_LIMIT}`)
    try {
      const rows = this.database
        .prepare(
          `SELECT id, scope_type, scope_id, item_key, content, source_json, revision, created_at, updated_at, deleted_at
           FROM memory_items
           WHERE scope_type = ? AND scope_id = ? AND deleted_at IS NULL
             AND (instr(lower(item_key), lower(?)) > 0 OR instr(lower(content), lower(?)) > 0)
           ORDER BY updated_at DESC, item_key ASC LIMIT ?`,
        )
        .all(input.scope.type, input.scope.id, query, query, limit) as StoredItem[]
      return { items: rows.map(entryFromRow) }
    } catch (error) {
      throw this.safeError(error)
    }
  }

  read(principal: TrustedMemoryPrincipal, input: MemoryReadInput): MemoryReadOutput {
    this.assertOpen()
    assertResolvedScopeFor(principal, input?.scope)
    const key = requiredText(input?.key, 'memory key', MAX_KEY_LENGTH)
    try {
      const row = this.database
        .prepare(
          `SELECT id, scope_type, scope_id, item_key, content, source_json, revision, created_at, updated_at, deleted_at
           FROM memory_items WHERE scope_type = ? AND scope_id = ? AND item_key = ? AND deleted_at IS NULL`,
        )
        .get(input.scope.type, input.scope.id, key) as StoredItem | undefined
      return { item: row ? entryFromRow(row) : null }
    } catch (error) {
      throw this.safeError(error)
    }
  }

  propose(principal: TrustedMemoryPrincipal, input: MemoryProposeInput): MemoryProposeOutput {
    this.assertOpen()
    assertTrustedMemoryPrincipal(principal)
    assertResolvedScopeFor(principal, input?.scope)
    const key = requiredText(input?.key, 'memory key', MAX_KEY_LENGTH)
    const operation = input?.operation
    if (operation !== 'create' && operation !== 'replace' && operation !== 'delete')
      throw new MemoryError('INVALID_INPUT', 'Invalid memory operation')

    let content: string | null = null
    let expectedRevision: number | null = null
    if (operation === 'create') {
      content = requiredText(input.content, 'memory content', MAX_CONTENT_LENGTH)
      if (input.expectedRevision !== undefined)
        throw new MemoryError('INVALID_INPUT', 'Create proposals do not accept an expected revision')
    } else {
      if (!validRevision(input.expectedRevision))
        throw new MemoryError('INVALID_INPUT', 'Replace and delete proposals require a positive expected revision')
      expectedRevision = input.expectedRevision
      if (operation === 'replace') content = requiredText(input.content, 'memory content', MAX_CONTENT_LENGTH)
      else if (input.content !== undefined)
        throw new MemoryError('INVALID_INPUT', 'Delete proposals do not accept content')
    }

    const id = randomUUID()
    const createdAt = Date.now()
    const source: MemorySource = {
      engine: 'local',
      sessionId: principal.sessionId,
      lineageRootSessionId: principal.lineageRootSessionId,
    }
    try {
      this.database
        .prepare(
          `INSERT INTO memory_proposals
           (id, scope_type, scope_id, item_key, operation, content, expected_revision, source_json, status, created_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
        )
        .run(
          id,
          input.scope.type,
          input.scope.id,
          key,
          operation,
          content,
          expectedRevision,
          JSON.stringify(source),
          createdAt,
        )
      return {
        proposal: {
          id,
          scopeType: input.scope.type,
          scopeId: input.scope.id,
          key,
          operation,
          content,
          expectedRevision,
          revision: expectedRevision,
          source,
          status: 'pending',
          createdAt,
          resolvedAt: null,
        },
      }
    } catch (error) {
      throw this.safeError(error)
    }
  }

  listPending(): MemoryProposal[] {
    this.assertOpen()
    try {
      const rows = this.database
        .prepare(
          `SELECT id, scope_type, scope_id, item_key, operation, content, expected_revision, source_json, status, created_at, resolved_at
           FROM memory_proposals WHERE status = 'pending' ORDER BY created_at ASC, id ASC`,
        )
        .all() as StoredProposal[]
      return rows.map(proposalFromRow)
    } catch (error) {
      throw this.safeError(error)
    }
  }

  applyProposal(approval: UserMemoryApproval, input: MemoryProposalDecisionInput): MemoryApplyOutput {
    this.assertOpen()
    const proposalId = requiredText(input?.proposalId, 'proposal id', 100)
    assertUserMemoryApproval(approval, proposalId)
    const item = this.transaction(() => {
      const proposal = this.getProposal(proposalId)
      if (!proposal) throw new MemoryError('NOT_FOUND', 'Memory proposal does not exist')
      if (proposal.status !== 'pending') throw new MemoryError('PROPOSAL_STATE', 'Memory proposal is no longer pending')

      const current = this.getItemIncludingDeleted(proposal.scope_type, proposal.scope_id, proposal.item_key)
      let revision: number
      let itemId: string
      const now = Date.now()
      if (proposal.operation === 'create') {
        if (current && current.deleted_at == null) throw new MemoryRevisionConflictError(null, current.revision)
        itemId = current?.id ?? randomUUID()
        revision = current ? current.revision + 1 : 1
      } else {
        if (!current || current.deleted_at !== null || current.revision !== proposal.expected_revision)
          throw new MemoryRevisionConflictError(proposal.expected_revision, current?.revision ?? null)
        itemId = current.id
        revision = current.revision + 1
      }

      const source = parseSource(proposal.source_json)
      const nextContent = proposal.operation === 'delete' ? current!.content : proposal.content!
      const deletedAt = proposal.operation === 'delete' ? now : null
      if (current) {
        this.database
          .prepare(
            `UPDATE memory_items SET content = ?, source_json = ?, revision = ?, updated_at = ?, deleted_at = ?
             WHERE id = ?`,
          )
          .run(nextContent, JSON.stringify(source), revision, now, deletedAt, itemId)
      } else {
        this.database
          .prepare(
            `INSERT INTO memory_items
             (id, scope_type, scope_id, item_key, content, source_json, revision, created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            itemId,
            proposal.scope_type,
            proposal.scope_id,
            proposal.item_key,
            nextContent,
            JSON.stringify(source),
            revision,
            now,
            now,
            deletedAt,
          )
      }
      this.database
        .prepare(
          `INSERT INTO memory_revisions
           (item_id, scope_type, scope_id, item_key, revision, operation, content, source_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          itemId,
          proposal.scope_type,
          proposal.scope_id,
          proposal.item_key,
          revision,
          proposal.operation,
          nextContent,
          JSON.stringify(source),
          now,
        )
      this.database
        .prepare("UPDATE memory_proposals SET status = 'applied', resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(now, proposalId)
      const result = this.getItemIncludingDeleted(proposal.scope_type, proposal.scope_id, proposal.item_key)
      if (!result) throw new MemoryError('STORE_ERROR', 'Applied memory item could not be read')
      return entryFromRow(result)
    })
    consumeUserMemoryApproval(approval)
    return { item }
  }

  rejectProposal(approval: UserMemoryApproval, input: MemoryProposalDecisionInput): MemoryRejectOutput {
    this.assertOpen()
    const proposalId = requiredText(input?.proposalId, 'proposal id', 100)
    assertUserMemoryApproval(approval, proposalId)
    const proposal = this.transaction(() => {
      const current = this.getProposal(proposalId)
      if (!current) throw new MemoryError('NOT_FOUND', 'Memory proposal does not exist')
      if (current.status !== 'pending') throw new MemoryError('PROPOSAL_STATE', 'Memory proposal is no longer pending')
      const resolvedAt = Date.now()
      this.database
        .prepare("UPDATE memory_proposals SET status = 'rejected', resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(resolvedAt, proposalId)
      return proposalFromRow({ ...current, status: 'rejected', resolved_at: resolvedAt })
    })
    consumeUserMemoryApproval(approval)
    return { proposal }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.database.close()
    } catch {
      throw new MemoryError('STORE_ERROR', 'Memory database could not be closed')
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new MemoryError('STORE_CLOSED', 'Memory store is closed')
  }

  private safeError(error: unknown): MemoryError {
    return error instanceof MemoryError ? error : new MemoryError('STORE_ERROR', 'Memory operation failed')
  }

  private transaction<T>(operation: () => T): T {
    try {
      this.database.exec('BEGIN IMMEDIATE')
      const result = operation()
      this.database.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.database.exec('ROLLBACK')
      } catch {
        // A failed BEGIN has nothing to roll back.
      }
      throw this.safeError(error)
    }
  }

  private getProposal(id: string): StoredProposal | undefined {
    return this.database
      .prepare(
        `SELECT id, scope_type, scope_id, item_key, operation, content, expected_revision, source_json, status, created_at, resolved_at
         FROM memory_proposals WHERE id = ?`,
      )
      .get(id) as StoredProposal | undefined
  }

  private getItemIncludingDeleted(scopeType: MemoryScopeType, scopeId: string, key: string): StoredItem | undefined {
    return this.database
      .prepare(
        `SELECT id, scope_type, scope_id, item_key, content, source_json, revision, created_at, updated_at, deleted_at
         FROM memory_items WHERE scope_type = ? AND scope_id = ? AND item_key = ?`,
      )
      .get(scopeType, scopeId, key) as StoredItem | undefined
  }
}

function createSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS memory_items (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('session', 'project', 'client')),
      scope_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      content TEXT NOT NULL,
      source_json TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      UNIQUE (scope_type, scope_id, item_key)
    );
    CREATE INDEX IF NOT EXISTS memory_items_scope_updated
      ON memory_items (scope_type, scope_id, deleted_at, updated_at);
    CREATE TABLE IF NOT EXISTS memory_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL REFERENCES memory_items(id),
      scope_type TEXT NOT NULL CHECK (scope_type IN ('session', 'project', 'client')),
      scope_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      operation TEXT NOT NULL CHECK (operation IN ('create', 'replace', 'delete')),
      content TEXT,
      source_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (item_id, revision)
    );
    CREATE INDEX IF NOT EXISTS memory_revisions_scope_item
      ON memory_revisions (scope_type, scope_id, item_key, revision);
    CREATE TABLE IF NOT EXISTS memory_proposals (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('session', 'project', 'client')),
      scope_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('create', 'replace', 'delete')),
      content TEXT,
      expected_revision INTEGER,
      source_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rejected')),
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS memory_proposals_scope_status
      ON memory_proposals (scope_type, scope_id, status, created_at);
  `)
}

function validateSchema(database: DatabaseSync): void {
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    const names = new Set(columns.map(column => column.name))
    if (!required.every(name => names.has(name))) throw new Error('invalid memory schema')
  }
}

function migrate(database: DatabaseSync): void {
  let version: number
  try {
    const row = database.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    version = Number(row?.user_version)
    if (!Number.isInteger(version) || version < 0 || version > SCHEMA_VERSION)
      throw new Error('unsupported schema version')
  } catch {
    throw new MemoryError('MIGRATION_FAILED', 'Memory database migration failed')
  }

  if (version === 0) {
    try {
      database.exec('BEGIN IMMEDIATE')
      createSchema(database)
      validateSchema(database)
      database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      database.exec('COMMIT')
      return
    } catch {
      try {
        database.exec('ROLLBACK')
      } catch {
        // The connection may already have rolled the transaction back.
      }
      throw new MemoryError('MIGRATION_FAILED', 'Memory database migration failed')
    }
  }

  try {
    validateSchema(database)
  } catch {
    throw new MemoryError('MIGRATION_FAILED', 'Memory database migration failed')
  }
}

/** Open a database file, creating its containing memory directory if needed. */
export function createMemoryStore(path: string): MemoryStore {
  if (typeof path !== 'string' || !path.trim()) throw new MemoryError('INVALID_INPUT', 'A database path is required')
  let database: DatabaseSync | undefined
  try {
    mkdirSync(dirname(path), { recursive: true })
    database = new DatabaseSync(path, { allowExtension: false })
    database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2500')
    migrate(database)
    return new SqliteMemoryStore(database)
  } catch (error) {
    try {
      database?.close()
    } catch {
      // Preserve the safe error below.
    }
    if (error instanceof MemoryError) throw error
    throw new MemoryError('STORE_ERROR', 'Memory database could not be opened')
  }
}
