import { createHash, randomUUID } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  ENGINES,
  PROVIDER_ID,
  sourceKind,
  type AccountQuota,
  type EngineId,
  type EngineQuotaProvider,
  type SessionRecord,
} from '@pixelsky/protocol'
import type { AccountInfo } from '../../shared/types/account'
import { validPlatform } from '../core/delegation/policy'
import { childOf } from '../core/delegation/session'
import { localMcpHttp, READ_ONLY, toolText, type LocalMcpEntry } from './local-mcp'
import { platformQuotaResult, quotaResult } from './quota-result'

export const QUOTA_SERVER_NAME = 'pixelsky_quota'

interface QuotaContext {
  engine: {
    record(id: string): SessionRecord | null
    executionRecord(id: string): SessionRecord | null
    quotaAccountRevision(engine: EngineId): number
    quotaTurnId(id: string): string | null
    readSessionQuota(id: string, refresh?: boolean): Promise<AccountQuota | null>
  } | null
  channels: {
    sessionMember(id: string): { memberId: string; isolated?: boolean; tools: unknown } | null
  } | null
}

interface Platform {
  accountEpoch(): number
  accountSnapshot(): AccountInfo | null
  refreshAccountIfStale(minMs?: number): Promise<void>
}

export interface QuotaServer {
  entry(record: SessionRecord): Promise<LocalMcpEntry | null>
  close(): void
}

const TOOL = {
  name: 'get_current_quota',
  description: '仅在用户询问当前账号额度、剩余用量或何时恢复时调用，按本会话的实际线路读取。不要轮询。',
  annotations: READ_ONLY,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { refresh: { type: 'boolean', default: false, description: '要求刷新，仍受最短刷新间隔限制' } },
  },
}

const denied = () => toolText(JSON.stringify({ status: 'unavailable', reason: '当前会话无法读取额度。' }), true)
const subscriptions: Partial<Record<EngineId, EngineQuotaProvider>> = {
  codex: 'chatgpt',
  claude: 'claude',
  antigravity: 'google',
}

function local(r: SessionRecord): boolean {
  return (
    !!r.id &&
    !r.id.includes('~') &&
    !!r.projectId &&
    !r.projectId.includes('~') &&
    !r.delegationParentId?.includes('~') &&
    r.archivedAt == null &&
    !r.branch?.copyRemoved &&
    !r.dot &&
    typeof r.engine === 'string' &&
    r.engine !== 'dot' &&
    Object.hasOwn(ENGINES, r.engine) &&
    (r.platform == null || (r.provider == null && validPlatform(r.platform))) &&
    (r.provider == null || (typeof r.provider.id === 'string' && PROVIDER_ID.test(r.provider.id)))
  )
}

function workspace(r: SessionRecord) {
  return JSON.stringify([r.id, r.createdAt, r.projectId, r.cwd, r.extraDirs ?? [], r.delegationParentId])
}

// prepare 早于 rt.execution 赋值，排队项的启动来源可能与列表中下一轮的设置不同。
// 只在签发时使用 launch；列工具和取数必须由执行记录重新证明同一份授权。
function scope(ctx: QuotaContext, platform: Platform, id: string, launch?: SessionRecord, expectedKey?: string) {
  const { engine, channels } = ctx
  if (!engine || !channels) return null
  const stored = engine.record(id)
  const r = launch ?? engine.executionRecord(id)
  if (!stored || !r || r.id !== id || !local(stored) || !local(r) || workspace(stored) !== workspace(r)) return null
  const parent = r.delegationParentId == null ? null : engine.record(r.delegationParentId)
  if (
    r.delegationParentId != null &&
    (!parent ||
      parent.id !== r.delegationParentId ||
      parent.delegationParentId != null ||
      !local(parent) ||
      !childOf(parent, r, id))
  )
    return null
  const members = []
  for (const session of parent ? [r, parent] : [r]) {
    const member = channels.sessionMember(session.id)
    if (member !== null && (!member.memberId || member.isolated || member.tools !== null)) return null
    members.push(member?.memberId)
  }
  const route = createHash('sha256')
    .update(
      JSON.stringify([
        workspace(r),
        parent && workspace(parent),
        members,
        r.engine,
        r.platform?.account,
        r.platform?.groupId,
        r.provider?.id,
      ]),
    )
    .digest('hex')
  // 先核对线路，旧入口不能探测新线路的登录状态。
  if (expectedKey && !expectedKey.startsWith(route + ':')) return null
  const provider = sourceKind(r) === 'self' ? subscriptions[r.engine] : undefined
  // 同一邮箱重新登录也必须换入口，即使此前从未调用过工具。
  const revision = r.platform ? platform.accountEpoch() : provider ? engine.quotaAccountRevision(r.engine) : 0
  if (!Number.isSafeInteger(revision) || revision < 0) return null
  const key = route + ':' + revision
  if (expectedKey && expectedKey !== key) return null
  const account = r.platform ? platform.accountSnapshot() : null
  if (r.platform && account?.email !== r.platform.account) return null
  return { key, record: r, engine, channels, account, provider }
}

function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('额度读取已中止'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function quotaServer(ctx: QuotaContext, platform: Platform): QuotaServer {
  const shutdown = new AbortController()
  const grants = new Map<
    string,
    {
      binding: string
      key: string
      engine: QuotaContext['engine']
      channels: QuotaContext['channels']
    }
  >()

  const http = localMcpHttp(binding => {
    const [id] = JSON.parse(binding) as [string]
    const current = () => {
      try {
        const grant = grants.get(id)
        if (
          shutdown.signal.aborted ||
          grant?.binding !== binding ||
          grant.engine !== ctx.engine ||
          grant.channels !== ctx.channels
        )
          return null
        return scope(ctx, platform, id, undefined, grant.key)
      } catch {
        return null
      }
    }
    const server = new Server({ name: QUOTA_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: current() ? [TOOL] : [] }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const args = params.arguments ?? {}
      if (params.name !== TOOL.name || Object.keys(args).some(k => k !== 'refresh' || typeof args[k] !== 'boolean'))
        return toolText(JSON.stringify({ status: 'error', reason: '工具名或参数无效。' }), true)
      try {
        // 同一进程跨轮次复用入口。只在调用时绑定活动轮次，先验轮次再读取账号快照。
        const turn = ctx.engine?.quotaTurnId(id)
        if (!turn || signal.aborted) return denied()
        const access = current()
        if (!access) return denied()
        const { record, engine: host, provider } = access
        const engine = record.engine
        const source = sourceKind(record)
        const refresh = args.refresh === true
        const cancel = AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(15_000)])
        const recheck = () =>
          !cancel.aborted && ctx.engine === host && host.quotaTurnId(id) === turn ? current() : null
        const unsupported = (reason: string) =>
          toolText(JSON.stringify({ engine, source, provider: null, status: 'unsupported', reason }))
        let result: Record<string, unknown>
        if (record.platform) {
          const email = record.platform.account
          const minMs = refresh ? 5000 : 60_000
          await bounded(platform.refreshAccountIfStale(minMs), cancel)
          const account = recheck()?.account
          if (!account || account.email !== email) return denied()
          result = platformQuotaResult(account, Date.now(), minMs)
        } else if (record.provider) {
          return unsupported('自定义 API 不支持查询订阅额度。')
        } else {
          if (!provider) return unsupported('此引擎不支持查询订阅额度。')
          const data = await bounded(host.readSessionQuota(id, refresh), cancel)
          if (!data || data.provider !== provider || !recheck()) return denied()
          if (data.status === 'unsupported') return unsupported('当前登录方式不支持查询订阅额度。')
          if (data.status !== 'ok' && data.status !== 'empty' && data.status !== 'error') return denied()
          result = quotaResult(data)
        }
        return toolText(JSON.stringify({ ...result, engine, source }))
      } catch {
        return denied()
      }
    })
    return server
  })

  return {
    async entry(record) {
      try {
        if (shutdown.signal.aborted) return null
        const { id } = record
        const access = scope(ctx, platform, id, record)
        if (!access) return null
        const { key, engine, channels } = access
        // 同一路线复用进程；重新签发后旧入口不能随会话切回而恢复。
        let grant = grants.get(id)
        if (!grant || grant.key !== key || grant.engine !== engine || grant.channels !== channels) {
          grant = { binding: JSON.stringify([id, randomUUID()]), key, engine, channels }
          grants.set(id, grant)
        }
        const entry = await bounded(
          http.entry(grant.binding),
          AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]),
        )
        const latest = scope(ctx, platform, id, record, key)
        return grants.get(id) === grant && latest?.engine === engine && latest.channels === channels ? entry : null
      } catch {
        return null
      }
    },
    close() {
      shutdown.abort()
      grants.clear()
      http.close()
    },
  }
}
