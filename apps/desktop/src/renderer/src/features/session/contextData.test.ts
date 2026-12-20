import { describe, expect, it } from 'vitest'
import {
  changedRows,
  compactBlock,
  contextCacheUsage,
  contextNumber,
  contextPercentage,
  contextSegments,
  diagnosticValues,
  spinRemaining,
} from './contextData'
import type { ContextDiagnostic, ContextWindow } from '@pixelsky/protocol'
const base: ContextWindow = {
  model: 'main',
  used: 160000,
  window: 200000,
  input: 10000,
  cacheRead: 140000,
  cacheWrite: 10000,
  output: 5000,
  observedAt: 1,
  source: 'request',
  stale: false,
  compacting: false,
  diagnostic: null,
  diagnosticStale: false,
}
describe('compactBlock', () => {
  const idle = { state: 'idle', queue: [], flags: { compactAvailable: true } } as unknown as Parameters<
    typeof compactBlock
  >[0]
  it('空闲、没排队、引擎支持才能压', () => {
    expect(compactBlock(idle)).toBeNull()
  })
  it('运行中、有排队、快照还没到：等', () => {
    expect(compactBlock({ ...idle!, state: 'running' })).toBe('busy')
    expect(compactBlock({ ...idle!, queue: [{}] as never })).toBe('busy')
    expect(compactBlock(null)).toBe('busy')
  })
  it('引擎不支持', () => {
    expect(compactBlock({ ...idle!, flags: { compactAvailable: false } as never })).toBe('unsupported')
  })
})
describe('contextCacheUsage', () => {
  const request: ContextWindow = {
    ...base,
    used: 100000,
    input: 10000,
    cacheRead: 72000,
    cacheWrite: 8000,
    output: 10000,
  }
  const expected = { read: 72000, used: 100000, usedPercent: 72, inputTotal: 90000, hitPercent: 80 }
  const diagnostic: ContextDiagnostic = {
    model: 'main',
    used: 100000,
    window: 200000,
    observedAt: 2,
    categories: [{ name: 'Messages', tokens: 100000, kind: 'used' }],
    tools: [],
    memory: [],
    agents: [],
    skills: [],
  }

  it('分别返回读取占已用比例和读取占全部输入的命中率，写入不算命中', () => {
    expect(contextCacheUsage(request)).toEqual(expected)
    expect(contextCacheUsage({ ...request, output: 90000 })).toEqual(expected)
    expect(request).toEqual({ ...base, used: 100000, input: 10000, cacheRead: 72000, cacheWrite: 8000, output: 10000 })
  })
  it('有效零读取显示 0%，纯写入也不算命中', () => {
    expect(contextCacheUsage({ ...request, input: 0, cacheRead: 0, cacheWrite: 8000 })).toEqual({
      read: 0,
      used: 100000,
      usedPercent: 0,
      inputTotal: 8000,
      hitPercent: 0,
    })
  })
  it('输入合计为零时保留读取占比，输入总量和命中率未知', () => {
    expect(contextCacheUsage({ ...request, input: 0, cacheRead: 0, cacheWrite: 0 })).toEqual({
      read: 0,
      used: 100000,
      usedPercent: 0,
      inputTotal: null,
      hitPercent: null,
    })
  })
  it('支持 100% 和最大安全整数', () => {
    const count = Number.MAX_SAFE_INTEGER
    expect(contextCacheUsage({ ...request, used: count, cacheRead: count, input: 0, cacheWrite: 0 })).toEqual({
      read: count,
      used: count,
      usedPercent: 100,
      inputTotal: count,
      hitPercent: 100,
    })
  })
  it('保留百分数原始精度', () => {
    expect(contextCacheUsage({ ...request, used: 3, input: 1, cacheRead: 1, cacheWrite: 1 })).toEqual({
      read: 1,
      used: 3,
      usedPercent: (1 / 3) * 100,
      inputTotal: 3,
      hitPercent: (1 / 3) * 100,
    })
  })
  it('没有上下文上限仍能计算两个比例', () => {
    expect(contextCacheUsage({ ...request, window: null })).toEqual(expected)
  })
  it.each([false, true])('请求包含诊断分类时仍能显示，diagnosticStale=%s', diagnosticStale => {
    expect(contextCacheUsage({ ...request, diagnostic, diagnosticStale })).toEqual(expected)
  })
  it('旧诊断标记不能遮住新请求', () => {
    expect(contextCacheUsage({ ...request, diagnosticStale: true })).toEqual(expected)
  })
  it.each([null, undefined])('没有上下文 %s 时隐藏', context => {
    expect(contextCacheUsage(context)).toBeNull()
  })
  it.each([
    ['过期', { stale: true }],
    ['压缩中', { compacting: true }],
    ['诊断覆盖保留旧计数', { source: 'diagnostic', diagnostic }],
    ['没有诊断分类的诊断来源', { source: 'diagnostic' }],
    ['已用为零', { used: 0 }],
    ['读取超过已用', { cacheRead: 100001 }],
  ] satisfies [string, Partial<ContextWindow>][])('%s 时隐藏', (_name, patch) => {
    expect(contextCacheUsage({ ...request, ...patch })).toBeNull()
  })
  describe.each(['used', 'cacheRead'] as const)('%s 必须可靠', field => {
    it.each([null, undefined, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
      '拒绝无效计数 %s',
      value => {
        expect(contextCacheUsage({ ...request, [field]: value })).toBeNull()
      },
    )
  })
  describe.each(['input', 'cacheWrite'] as const)('%s 无效时保留读取占比', field => {
    it.each([null, undefined, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
      '计数 %s 无法用于命中率',
      value => {
        expect(contextCacheUsage({ ...request, [field]: value })).toEqual({
          ...expected,
          inputTotal: null,
          hitPercent: null,
        })
      },
    )
  })
  it.each([
    { input: Number.MAX_SAFE_INTEGER, cacheWrite: 0 },
    { input: 0, cacheWrite: Number.MAX_SAFE_INTEGER },
  ])('有效分项合计超出安全整数时隐藏输入总量和命中率 %o', patch => {
    expect(contextCacheUsage({ ...request, ...patch })).toEqual({ ...expected, inputTotal: null, hitPercent: null })
  })
})
describe('上下文显示', () => {
  it('展示有效零、未知、过期与超过容量的真实百分比', () => {
    expect(contextPercentage(base)).toBe(80)
    expect(contextPercentage({ ...base, used: 0 })).toBe(0)
    expect(contextPercentage({ ...base, used: 210000 })).toBe(105)
    expect(contextPercentage({ ...base, window: null })).toBeNull()
    expect(contextPercentage({ ...base, stale: true })).toBeNull()
    expect(contextNumber(null)).toBe('—')
    expect(contextNumber(166000)).toBe('166k')
    expect(contextNumber(1000000)).toBe('1M')
  })
  it('输入三段与剩余构成容量，输出不重复加进条形图', () => {
    const parts = contextSegments(base)
    expect(parts.map(p => p.tokens)).toEqual([10000, 140000, 10000, 40000])
    expect(parts.reduce((sum, p) => sum + p.tokens, 0)).toBe(200000)
    expect(contextSegments({ ...base, stale: true })).toEqual([])
  })
  it('刷新前后对比：数字变了的行、新出现的行', () => {
    const diagnostic = (messages: number, memory: { name: string; tokens: number }[]): ContextDiagnostic => ({
      model: 'main',
      used: 1,
      window: 200000,
      observedAt: 1,
      categories: [
        { name: 'System prompt', tokens: 7000, kind: 'used' },
        { name: 'Messages', tokens: messages, kind: 'used' },
      ],
      tools: [],
      memory,
      agents: [],
      skills: [],
    })
    const before = diagnosticValues(diagnostic(100, [{ name: 'a.md', tokens: 5 }]))
    const after = diagnosticValues(
      diagnostic(120, [
        { name: 'a.md', tokens: 5 },
        { name: 'b.md', tokens: 3 },
      ]),
    )
    expect([...changedRows(before, after)]).toEqual(['category:Messages', 'memory:b.md'])
    expect(changedRows(after, after).size).toBe(0)
    expect(diagnosticValues(null).size).toBe(0)
  })
  it('刷新图标至少转完一圈、停在一圈的末尾', () => {
    expect(spinRemaining(40, 700)).toBe(660)
    expect(spinRemaining(700, 700)).toBe(0)
    expect(spinRemaining(900, 700)).toBe(500)
    expect(spinRemaining(0, 700)).toBe(700)
  })
})
