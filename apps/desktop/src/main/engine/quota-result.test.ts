import type { AccountQuota, QuotaWindow } from '@pixelsky/protocol'
import { describe, expect, it } from 'vitest'
import type { AccountInfo } from '../../shared/types/account'
import { platformQuotaResult, quotaResult } from './quota-result'

const now = Date.UTC(2026, 11, 16, 18)
const later = now + 60_000
const hour: QuotaWindow = { id: 'five_hour', durationMins: 300, usedPercent: 87.25, resetsAt: later }
const week: QuotaWindow = { id: 'seven_day', durationMins: 10_080, usedPercent: 0, resetsAt: null }
const quota = (over: Partial<AccountQuota> = {}): AccountQuota => ({
  provider: 'chatgpt',
  status: 'ok',
  plan: 'plus',
  account: 'private@example.test',
  windows: [hour],
  extras: {},
  blocked: null,
  observedAt: now,
  fetchedAt: now,
  source: 'usage',
  refreshable: true,
  error: null,
  ...over,
})

describe('quotaResult', () => {
  it('ChatGPT 保留百分比精度、已知恢复时间、零点数和卡片张数', () => {
    const result = quotaResult(
      quota({
        windows: [hour, week],
        extras: {
          credits: { hasCredits: true, unlimited: false, balance: 0 },
          resetCredits: {
            available: 1,
            credits: [{ id: 'private', title: 'private', expiresAt: later }],
            lastAutoAt: now,
          },
        },
      }),
      now,
    )
    expect(result).toMatchObject({
      provider: 'chatgpt',
      status: 'ok',
      plan: 'plus',
      observedAt: now,
      stale: false,
      windows: [
        {
          durationMins: 300,
          usedPercent: 87.25,
          remainingPercent: 12.75,
          resetsAt: later,
          resetsAtIso: new Date(later).toISOString(),
          exhausted: false,
        },
        { durationMins: 10_080, usedPercent: 0, remainingPercent: 100, resetsAt: null },
      ],
      credits: { balance: 0 },
    })
    expect(result.resetCredits).toEqual({ available: 1 })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it('Claude 明确拒绝的模型与达到上限的窗口均已用完，额外用量单列', () => {
    const result = quotaResult(
      quota({
        provider: 'claude',
        plan: 'max_20x',
        windows: [{ ...hour, usedPercent: 102 }],
        extras: {
          models: [{ name: 'Opus', durationMins: 10_080, usedPercent: 3, rejected: true, resetsAt: null }],
          extraUsage: { enabled: true, used: 1.25, limit: 5, usedPercent: null, currency: 'usd', inUse: true },
        },
      }),
      now,
    )
    expect(result).toMatchObject({
      plan: 'max_20x',
      windows: [{ usedPercent: 100, remainingPercent: 0, exhausted: true }],
      models: [{ name: 'Opus', usedPercent: 100, remainingPercent: 0, rejected: true, exhausted: true }],
      extraUsage: { used: 1.25, limit: 5, currency: 'USD', usedPercent: 25, remainingPercent: 75, inUse: true },
    })
  })

  it('Google 已过恢复时间，既不延续拒绝也不推断已恢复', () => {
    const result = quotaResult(
      quota({
        provider: 'google',
        plan: 'Google AI Ultra',
        windows: [{ ...hour, resetsAt: now, rejected: true }],
      }),
      now,
    )
    expect(result).toMatchObject({
      provider: 'google',
      plan: 'Google AI Ultra',
      stale: true,
      windows: [{ expired: true, stale: true }],
    })
    expect(result.windows).not.toContainEqual(expect.objectContaining({ remainingPercent: expect.any(Number) }))
    expect(result.windows).not.toContainEqual(expect.objectContaining({ rejected: true }))
  })

  it('事件缺少模型采样时间，旧的完整读取不能证明模型额度仍有效', () => {
    const result = quotaResult(
      quota({
        source: 'event',
        fetchedAt: now - 65_000,
        windowObservedAt: { five_hour: now },
        extras: { models: [{ name: 'Sonnet', durationMins: 10_080, usedPercent: 25, resetsAt: later }] },
      }),
      now,
    )
    expect(result).toMatchObject({
      stale: true,
      windows: [{ stale: false }],
      models: [{ stale: true, remainingPercent: null }],
    })
  })

  it('部分事件按窗口的采样时间判定过期，旧格式缺时间也不回退到事件时间', () => {
    const result = quotaResult(
      quota({
        windows: [hour, week],
        source: 'event',
        windowObservedAt: { five_hour: now, seven_day: now - 60_000 },
      }),
      now,
    )
    expect(result).toMatchObject({
      stale: true,
      windows: [
        { stale: false, observedAt: now, remainingPercent: 12.75 },
        { stale: true, observedAt: now - 60_000, remainingPercent: null },
      ],
    })
    expect(quotaResult(quota({ source: 'event' }), now)).toMatchObject({
      stale: true,
      windows: [{ observedAt: null, stale: true, remainingPercent: null }],
    })
  })

  it('全局拒绝不推定具体窗口用完，过时后也不假定有剩余', () => {
    const blocked = { kind: 'private', resetsAt: null }
    const result = quotaResult(quota({ blocked }), now)
    expect(result).toMatchObject({
      blocked: { resetsAt: null },
      windows: [{ usedPercent: 87.25, remainingPercent: null }],
    })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(quotaResult(quota({ blocked: { ...blocked, resetsAt: now } }), now)).toMatchObject({
      stale: true,
      windows: [{ remainingPercent: null }],
    })
  })

  it('读取失败不泄露错误原文，缓存不能作为当前可用量', () => {
    const result = quotaResult(quota({ status: 'error', error: { code: 'failed', message: '/private/sk-test' } }), now)
    expect(result).toMatchObject({ status: 'error', stale: true, windows: [{ stale: true, remainingPercent: null }] })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it.each(['empty', 'unsupported'] as const)('%s 不展示残留数据', status => {
    expect(quotaResult(quota({ status }), now)).toEqual({
      status,
      provider: 'chatgpt',
      observedAt: now,
      stale: false,
      windows: [],
    })
  })

  it('只接受有意义的数字，非法日期无 ISO，不把接近上限判作耗尽', () => {
    const result = quotaResult(
      quota({
        windows: [
          { ...hour, usedPercent: NaN },
          { ...week, usedPercent: 99.999999999999, durationMins: -1, resetsAt: 1e20 },
        ],
        extras: {
          resetCredits: { available: -1, credits: null },
          credits: { balance: Infinity, hasCredits: true, unlimited: false },
        },
      }),
      now,
    )
    expect(result).toMatchObject({
      windows: [{ durationMins: null, exhausted: false, resetsAt: null }],
      credits: { balance: null },
    })
    expect(result).not.toHaveProperty('resetCredits')
    expect(JSON.stringify(result)).not.toContain('resetsAtIso')
    expect(result).toEqual(JSON.parse(JSON.stringify(result)))
    expect(quotaResult(quota({ windows: [{ ...hour, usedPercent: NaN }] }), now).status).toBe('empty')
  })

  it('保留公开型号和系列名，不接受相同前缀加任意后缀', () => {
    const known = [
      'gpt-6.3-astra',
      'gpt-5.6-luna',
      'GPT-5.3-Codex-Spark',
      'Codex Spark',
      'Claude Opus 4.6',
      'Sonnet',
      'Fable',
    ]
    const models = [...known, 'gpt-6.3-astra-private', 'gpt-5.6-secret'].map(name => ({
      name,
      usedPercent: 25,
      durationMins: 300,
      resetsAt: null,
    }))
    expect(quotaResult(quota({ extras: { models } }), now).models).toMatchObject([
      ...known.map(name => ({ name })),
      { name: null },
      { name: null },
    ])
  })

  it('旧的拒绝记录不能当作当前剩余 0，真实零点数仍保留', () => {
    const result = quotaResult(
      quota({
        observedAt: now - 60_001,
        windows: [{ ...hour, usedPercent: 100, rejected: true }],
        extras: { credits: { hasCredits: true, unlimited: false, balance: 0 } },
      }),
      now,
    )
    expect(result).toMatchObject({
      stale: true,
      windows: [{ stale: true, remainingPercent: null, exhausted: null }],
      credits: { balance: 0 },
    })
    expect(result).not.toHaveProperty('windows.0.rejected')
  })

  it('只传公开模型名，过滤任意套餐、桶名、窗口 id 和币种文本', () => {
    const names = [
      'GPT-5.3-Codex-Spark',
      'private@example.test',
      'sk-private',
      'private',
      '/private/file',
      'a'.repeat(500),
    ]
    const result = quotaResult(
      quota({
        plan: 'private',
        windows: [{ ...hour, id: 'private' }],
        extras: {
          models: names.map(name => ({ name, usedPercent: 0, durationMins: 300, resetsAt: null })),
          extraUsage: { enabled: true, used: null, limit: null, usedPercent: null, currency: 'private' },
        },
      }),
      now,
    )
    expect(JSON.stringify(result)).toContain(names[0])
    expect(JSON.stringify(result)).not.toMatch(/private|a{50}/)
    expect(result.extraUsage).toEqual({ enabled: true, used: null, limit: null, currency: null })
  })
})

const account = (over: Partial<AccountInfo> = {}): AccountInfo => ({
  email: 'private@example.test',
  name: 'private',
  balance: 0,
  currency: 'USD',
  group: { name: 'private-group', billingSource: 'private-source' },
  plan: {
    name: 'Pro 月卡',
    expiresAt: null,
    daily: { used: 1.2, limit: 10 },
    weekly: { used: 50, limit: 40 },
    monthly: { used: 3, limit: 0 },
  },
  rateLimits: [
    { window: '5h', used: 0.5, limit: 2 },
    { window: '1d', used: 2, limit: 0 },
  ],
  updatedAt: now,
  ...over,
})

describe('platformQuotaResult', () => {
  it('按界面换算，保留零余额、实际超额和币种，跳过不限额项，不推算重置时间', () => {
    const result = platformQuotaResult(account(), now)
    expect(result).toMatchObject({
      provider: 'platform',
      status: 'ok',
      stale: false,
      observedAt: now,
      plan: 'Pro 月卡',
      balance: { amount: 0, currency: 'USD' },
      windows: [
        {
          durationMins: 300,
          used: 0.5,
          limit: 2,
          remaining: 1.5,
          currency: 'USD',
          usedPercent: 25,
          remainingPercent: 75,
          resetsAt: null,
        },
      ],
      planLimits: [
        { period: 'daily', used: 1.2, limit: 10, remaining: 8.8, usedPercent: 12 },
        { period: 'weekly', used: 50, limit: 40, remaining: 0, exhausted: true, usedPercent: 100 },
      ],
    })
    expect(JSON.stringify(result)).not.toMatch(/private|resetsAtIso/)
  })

  it('套餐是唯一数据时保留公开名称和额度，日期无效时省略到期时间', () => {
    const result = platformQuotaResult(
      account({
        balance: null,
        rateLimits: [],
        plan: { name: 'Pro 月卡', expiresAt: 'not-a-date', daily: { used: 2, limit: 8 }, weekly: null, monthly: null },
      }),
      now,
    )
    expect(result).toMatchObject({
      plan: 'Pro 月卡',
      status: 'ok',
      stale: false,
      planLimits: [{ period: 'daily', remainingPercent: 75 }],
    })
    expect(result).not.toHaveProperty('planExpiresAt')
  })

  it('仅月套餐也有数据，分组与套餐名相同时不返回名字', () => {
    const result = platformQuotaResult(
      account({
        balance: null,
        rateLimits: [],
        group: { name: 'Pro', billingSource: 'private' },
        plan: { name: 'Pro', expiresAt: null, daily: null, weekly: null, monthly: { used: 0, limit: 30 } },
      }),
      now,
    )
    expect(result).toMatchObject({
      status: 'ok',
      windows: [],
      planLimits: [{ period: 'monthly', remainingPercent: 100 }],
    })
    expect(result).not.toHaveProperty('plan')
    expect(result).not.toHaveProperty('balance')
  })

  it('余额未知且没有有效限额时为空，负余额保留原值', () => {
    const input = account({
      balance: null,
      plan: null,
      rateLimits: [
        { window: '5h', used: -1, limit: 20 },
        { window: '5h', used: 1, limit: Infinity },
        { window: '1d', used: 1, limit: 0 },
      ],
    })
    expect(platformQuotaResult(input, now)).toEqual({
      provider: 'platform',
      status: 'empty',
      stale: false,
      observedAt: now,
      windows: [],
    })
    expect(platformQuotaResult({ ...input, balance: -0.15 }, now)).toMatchObject({
      status: 'ok',
      balance: { amount: -0.15 },
    })
  })

  it('同一份 12 秒旧快照默认可用，强制刷新未更新时只保留历史数据', () => {
    const data = account({
      updatedAt: now - 12_000,
      balance: 3.5,
      rateLimits: [
        { window: '5h', used: 1.5, limit: 2 },
        { window: '7d', used: 4, limit: 4 },
      ],
    })
    expect(platformQuotaResult(data, now)).toMatchObject({
      stale: false,
      balance: { amount: 3.5 },
      windows: [
        { remaining: 0.5, remainingPercent: 25, exhausted: false },
        { remaining: 0, remainingPercent: 0, exhausted: true },
      ],
      planLimits: [
        { remaining: 8.8, remainingPercent: 88 },
        { remaining: 0, exhausted: true },
      ],
    })
    const historical = { stale: true, remaining: null, remainingPercent: null, exhausted: null }
    expect(platformQuotaResult(data, now, 5_000)).toMatchObject({
      status: 'ok',
      observedAt: data.updatedAt,
      stale: true,
      balance: { amount: 3.5, currency: 'USD', stale: true },
      windows: [{ ...historical, used: 1.5, limit: 2 }, historical],
      planLimits: [
        { ...historical, period: 'daily' },
        { ...historical, period: 'weekly' },
      ],
    })
  })

  it('窗口、套餐和零余额使用同一时效边界，缺少采样时间不能推断可用', () => {
    for (const minMs of [5_000, 60_000, 90_000]) {
      const updatedAt = now - minMs + 1
      expect(platformQuotaResult(account({ updatedAt }), now, minMs)).toMatchObject({
        stale: false,
        balance: { amount: 0 },
        windows: [{ stale: false, remainingPercent: 75 }],
        planLimits: [{ remainingPercent: 88 }, { exhausted: true }],
      })
      for (const at of [now - minMs, NaN, now + 1]) {
        expect(platformQuotaResult(account({ updatedAt: at }), now, minMs)).toMatchObject({
          stale: true,
          balance: { amount: 0, stale: true },
          windows: [{ stale: true, remainingPercent: null, exhausted: null }],
          planLimits: [{ remainingPercent: null }, { exhausted: null }],
        })
      }
    }
  })

  it('没有窗口时，单独的余额、套餐和空快照仍按强刷时效判断', () => {
    const data = account({ updatedAt: now - 12_000, rateLimits: [], balance: null })
    const historical = { stale: true, remaining: null, remainingPercent: null, exhausted: null }
    expect(platformQuotaResult(data, now, 5_000)).toMatchObject({
      status: 'ok',
      stale: true,
      windows: [],
      planLimits: [historical, historical],
    })
    expect(platformQuotaResult({ ...data, plan: null, balance: 0 }, now, 5_000)).toMatchObject({
      status: 'ok',
      stale: true,
      windows: [],
      balance: { amount: 0, stale: true },
    })
    expect(platformQuotaResult({ ...data, plan: null }, now, 5_000)).toEqual({
      provider: 'platform',
      status: 'empty',
      stale: true,
      observedAt: data.updatedAt,
      windows: [],
    })
  })

  it('旧快照和到期套餐均不声称当前有剩余额度', () => {
    const data = account()
    for (const input of [
      { ...data, updatedAt: now - 60_001 },
      { ...data, plan: { ...data.plan!, expiresAt: new Date(now).toISOString() } },
    ]) {
      expect(platformQuotaResult(input, now)).toMatchObject({
        stale: true,
        windows: [{ remaining: null, remainingPercent: null }],
        balance: { amount: 0 },
        planLimits: [
          { remaining: null, remainingPercent: null },
          { remaining: null, remainingPercent: null, exhausted: null },
        ],
      })
    }
  })
})
