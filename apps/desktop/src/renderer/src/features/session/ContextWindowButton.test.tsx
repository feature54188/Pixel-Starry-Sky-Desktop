import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ContextWindow } from '@pixelsky/protocol'
import { I18nProvider } from '@/i18n/I18nProvider'
import { setCurrentLocale } from '@/i18n/core'
import { contextCacheUsage } from './contextData'
import { ContextCacheRow } from './ContextWindowButton'

vi.mock('@/features/engine', () => ({}))
vi.mock('@/features/files/store', () => ({}))
vi.mock('@/features/machines/store', () => ({}))
vi.mock('@/features/settings/SettingsProvider', () => ({}))

const request: ContextWindow = {
  model: 'main',
  window: 200_000,
  used: 100_000,
  input: 10_000,
  cacheRead: 72_000,
  cacheWrite: 8_000,
  output: 10_000,
  observedAt: 1,
  source: 'request',
  stale: false,
  compacting: false,
  diagnostic: null,
  diagnosticStale: false,
}

afterEach(() => {
  vi.unstubAllGlobals()
  setCurrentLocale('zh-CN')
})

function render(patch: Partial<ContextWindow> = {}, locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  vi.stubGlobal('localStorage', { getItem: () => locale })
  const usage = contextCacheUsage({ ...request, ...patch })
  const row = (detail: boolean) =>
    renderToStaticMarkup(
      <I18nProvider>
        <ContextCacheRow usage={usage} detail={detail} />
      </I18nProvider>,
    )
  return { summary: row(false), detail: row(true) }
}

describe('上下文浮窗的缓存用量', () => {
  it('摘要按已用计，明细按全部输入计，悬停保留准确数量', () => {
    const { summary, detail } = render()
    expect(summary).toContain('bg-chart-cache')
    expect(summary).toContain('缓存读取')
    expect(summary).toContain('72k Token · 占已用 72%')
    expect(summary).toContain('title="72,000 Token / 已用 100,000 Token（72%）"')
    expect(summary).toContain('class="sr-only">72,000 Token / 已用 100,000 Token（72%）')
    expect(detail).toContain('输入缓存命中率')
    expect(detail).toContain('72k / 90k（80%）')
    expect(detail).toContain('title="缓存读取 72,000 Token / 总输入 90,000 Token（80%）"')
  })

  it('读屏文本相对缓存行定位，避免折叠后撑高弹窗', () => {
    const { summary, detail } = render()
    for (const row of [summary, detail]) {
      expect(row).toMatch(/^<div class="[^"]*\brelative\b/)
      expect(row).toContain('class="sr-only"')
    }
  })

  it.each([false, true])('请求带诊断分类时仍按请求读数显示，diagnosticStale=%s', diagnosticStale => {
    const { summary, detail } = render({
      diagnosticStale,
      diagnostic: {
        model: 'main',
        window: 200_000,
        used: 120_000,
        categories: [{ name: 'Messages', tokens: 120_000, kind: 'used' }],
        tools: [],
        memory: [],
        agents: [],
        skills: [],
        observedAt: 2,
      },
    })
    expect(summary).toContain('72k Token · 占已用 72%')
    expect(detail).toContain('72k / 90k（80%）')
  })

  it('没有窗口上限、读取为零时仍显示，缺少写入只隐藏命中率', () => {
    const { summary, detail } = render({ window: null, cacheRead: 0, cacheWrite: null })
    expect(summary).toContain('0 Token · 占已用 0%')
    expect(detail).toBe('')
    expect(render({ cacheRead: 0 }).detail).toContain('0 / 18k（0%）')
  })

  it('英文界面保留一位小数', () => {
    const { summary, detail } = render({ used: 7, cacheRead: 2, input: 3, cacheWrite: 1 }, 'en-US')
    expect(summary).toContain('Cache read')
    expect(summary).toContain('2 tokens · 28.6% of used context')
    expect(detail).toContain('Input cache hit rate')
    expect(detail).toContain('2 / 6 (33.3%)')
  })

  it.each([{ stale: true }, { compacting: true }, { cacheRead: null }, { source: 'diagnostic' }] as const)(
    '没有可靠缓存读数时两行都隐藏 %o',
    patch => {
      expect(render(patch)).toEqual({ summary: '', detail: '' })
    },
  )
})
