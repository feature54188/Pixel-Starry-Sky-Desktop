// MCP 只输出额度数据。账号、原始窗口 id、拒绝原因、错误和重置卡明细都不跨这个边界。
import { quotaWindowObservedAt, type AccountQuota, type QuotaModelLimit, type QuotaWindow } from '@pixelsky/protocol'
import { platformPlanLimits, platformQuota } from '../../shared/platformQuota'
import type { AccountInfo } from '../../shared/types/account'

const MAX_AGE = 60_000
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const timestamp = (v: unknown) => (finite(v) && v > 0 && Number.isSafeInteger(v) && v <= 8.64e15 ? v : null)
const old = (at: number | null, now: number, minMs = MAX_AGE) =>
  at === null || !finite(now) || !finite(minMs) || at > now || now - at >= minMs
const rounded = (v: number) => Number(v.toPrecision(12))
const currencies = new Set(Intl.supportedValuesOf('currency'))
function currency(value: string | null) {
  const code = typeof value === 'string' && value.length === 3 ? value.toUpperCase() : ''
  return currencies.has(code) ? code : null
}

// 上游的 plan / limitName 可能是内部组名、桶 id 或任意文本。只认公开的档位、模型词和版本号。
const PLAN =
  /^(?:(?:google ai |gemini |g1-)?(?:free|starter|go|plus|pro|prolite|promax|max|ultra|team|business|enterprise|edu|ent26|self_serve_business(?:_prolite)?)(?:-tier|[_ ]\d{1,3}x)?|标准|专业|高级|旗舰)(?:版| [月季年]卡)?$/i
const MODEL =
  /^(?:gpt-6\.3-astra|gpt-5\.6-luna|(?:claude|opus|sonnet|haiku|fable|gpt|codex|spark|gemini|o[134])(?:[ _-](?:opus|sonnet|haiku|fable|codex|spark|mini|nano|pro|flash|max|\d{1,2}(?:\.\d{1,2})?))*)$/i

function label(value: string | null, pattern: RegExp): string | null {
  if (typeof value !== 'string' || value.length > 48) return null
  const text = value.trim()
  return pattern.test(text) ? text : null
}

function reset(value: number | null, now: number) {
  const resetsAt = timestamp(value)
  return {
    resetsAt,
    ...(resetsAt !== null && { resetsAtIso: new Date(resetsAt).toISOString() }),
    expired: resetsAt !== null && resetsAt <= now,
  }
}

// 不把很接近 100% 的值舍入成耗尽；被明确拒绝时与界面一样按 100% 处理。
function percentages(percent: number, unavailable: boolean, reached = false) {
  const used = Math.min(100, Math.max(0, percent))
  const exhausted = reached || used >= 100
  const usedPercent = rounded(used)
  return {
    usedPercent: usedPercent === 100 ? used : usedPercent,
    // 过期的满额记录只说明当时的用量，不能据此声称现在还剩 0。
    remainingPercent: unavailable ? null : exhausted ? 0 : rounded(100 - used),
    exhausted: unavailable ? null : exhausted,
  }
}

function amounts(m: NonNullable<QuotaWindow['money']>, unavailable: boolean) {
  if (!finite(m.used) || m.used < 0 || !finite(m.limit) || m.limit <= 0) return null
  return {
    used: m.used,
    limit: m.limit,
    currency: currency(m.currency),
    remaining: unavailable ? null : rounded(Math.max(0, m.limit - m.used)),
  }
}

function extrasOf(q: AccountQuota, stale: boolean) {
  const { credits, resetCredits, extraUsage: x, balance } = q.extras
  const out: Record<string, unknown> = {}
  if (balance && finite(balance.amount))
    out.balance = { amount: balance.amount, currency: currency(balance.currency), ...(stale && { stale: true }) }
  if (credits) {
    out.credits = {
      hasCredits: credits.hasCredits === true,
      unlimited: credits.unlimited === true,
      balance: finite(credits.balance) ? credits.balance : null,
    }
  }
  if (resetCredits && Number.isSafeInteger(resetCredits.available) && resetCredits.available >= 0)
    out.resetCredits = { available: resetCredits.available }
  if (x?.enabled === true) {
    const used = finite(x.used) && x.used >= 0 ? x.used : null
    const limit = finite(x.limit) && x.limit > 0 ? x.limit : null
    const percent = finite(x.usedPercent)
      ? x.usedPercent
      : used !== null && limit !== null
        ? (used / limit) * 100
        : null
    out.extraUsage = {
      enabled: true,
      ...(!stale && typeof x.inUse === 'boolean' && { inUse: x.inUse }),
      ...(!stale && typeof x.reached === 'boolean' && { reached: x.reached }),
      used,
      limit,
      currency: currency(x.currency),
      ...(percent !== null && percentages(percent, stale || !!q.blocked, x.reached === true)),
    }
  }
  return out
}

export function quotaResult(data: AccountQuota, now = Date.now()): Record<string, unknown> {
  return project(data, now)
}

function project(data: AccountQuota, now: number, platformStale?: boolean) {
  const { provider, status } = data
  if (
    !['chatgpt', 'claude', 'google', 'platform'].includes(provider) ||
    !['ok', 'error', 'empty', 'unsupported'].includes(status)
  )
    return { provider: null, status: 'error', stale: true, observedAt: null, windows: [] }
  const observedAt = timestamp(data.observedAt)
  if (data.pending || status === 'unsupported' || status === 'empty')
    return {
      provider,
      status: data.pending ? 'empty' : status,
      stale: !!data.pending || !!platformStale,
      observedAt,
      windows: [],
    }

  const blocked = data.blocked && reset(data.blocked.resetsAt, now)
  const failed = status === 'error'
  const stale = failed || (platformStale ?? old(observedAt, now)) || !!blocked?.expired
  // 局部事件只给主窗口单独记时。其余条目无法确认是否更新，按最近一次完整读取保守判断。
  const extrasStale = stale || (data.source === 'event' && old(timestamp(data.fetchedAt), now))
  const extras = extrasOf(data, extrasStale)
  const rows = (items: (QuotaWindow | QuotaModelLimit)[]) =>
    items.flatMap(item => {
      const model = 'name' in item
      const seen = model ? null : timestamp(quotaWindowObservedAt(data, item.id))
      const time = reset(item.resetsAt, now)
      // 与快照同一采样时刻的窗口沿用快照判定，只有独立采样的窗口需另查时效。
      const outdated = time.expired || stale || (model ? extrasStale : seen !== observedAt && old(seen, now))
      const rejected = item.rejected === true
      const unavailable = outdated || (!!blocked && !rejected && item.usedPercent < 100)
      if (!finite(item.usedPercent) && !rejected) return []
      const cost = 'money' in item ? item.money : null
      const money = cost && amounts(cost, unavailable || rejected)
      if (cost && !money) return []
      return [
        {
          ...(model ? { name: label(item.name, MODEL) } : { observedAt: seen }),
          durationMins: finite(item.durationMins) && item.durationMins > 0 ? item.durationMins : null,
          ...time,
          stale: outdated,
          ...(!time.expired && percentages(rejected ? 100 : item.usedPercent, unavailable)),
          ...(!outdated && rejected && { rejected: true }),
          ...(!time.expired && money),
        },
      ]
    })
  const windows = rows(data.windows)
  const models = rows(data.extras.models ?? [])
  const hasExtras = Object.keys(extras).length > 0
  const hasData = windows.length || models.length || hasExtras || (blocked && !stale)
  const plan = label(data.plan, PLAN)
  return {
    provider,
    status: failed || hasData ? status : 'empty',
    stale: stale || windows.some(w => w.stale) || models.some(m => m.stale) || (hasExtras && extrasStale),
    observedAt,
    ...(plan && { plan }),
    ...(blocked && !stale && { blocked }),
    windows,
    ...(models.length > 0 && { models }),
    ...extras,
  }
}

export function platformQuotaResult(data: AccountInfo, now = Date.now(), minMs = MAX_AGE): Record<string, unknown> {
  const quota = platformQuota(data)!
  const observedAt = timestamp(data.updatedAt)
  const expiresAt = data.plan?.expiresAt
  const planExpiresAt =
    expiresAt && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(expiresAt) ? timestamp(Date.parse(expiresAt)) : null
  const expired = planExpiresAt !== null && planExpiresAt <= now
  // 刷新可能静默失败。按调用方本次的刷新间隔判定整份平台快照，不能只改顶层标志。
  const stale = old(observedAt, now, minMs) || expired
  const planLimits = platformPlanLimits(data).flatMap(p => {
    const money = amounts(p, stale)
    return money
      ? [{ period: p.id, ...(stale && { stale: true }), ...money, ...percentages((p.used / p.limit) * 100, stale) }]
      : []
  })
  // 只有套餐限额、没有钱包和限流窗口时，界面的基础快照为 empty。
  if (planLimits.length) quota.status = 'ok'
  // 平台套餐名可能直接取自账号分组。
  const plan = label(quota.plan, PLAN)
  if (plan && [data.group?.name, data.name].some(name => name?.trim().toLowerCase() === plan.toLowerCase()))
    quota.plan = null
  return {
    ...project(quota, now, stale),
    ...(planExpiresAt !== null && { planExpiresAt, planExpired: expired }),
    ...(planLimits.length > 0 && { planLimits, status: 'ok' }),
  }
}
