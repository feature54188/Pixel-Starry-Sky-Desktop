import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ENGINES, modelEfforts } from '@pixelsky/protocol'
import { I18nProvider } from '@/i18n/I18nProvider'
import { EffortSlider } from './EffortSlider'

vi.mock('@/features/engine', () => import('../engine/labels'))
vi.mock('@/ui', () => import('@/ui/cn'))

describe('Codex 强度滑块', () => {
  it('七档都有对应的按钮和停靠点，末档可聚焦选择，长标签靠右并交错排布', () => {
    const efforts = modelEfforts('codex', 'gpt-6.3-astra')
    const html = renderToStaticMarkup(
      <I18nProvider>
        <EffortSlider engine="codex" efforts={efforts} effort="persistent" defaultEffort="high" onChange={vi.fn()} />
      </I18nProvider>,
    )
    expect(html).toContain('role="slider" tabindex="0"')
    expect(html).toContain('aria-valuemax="6" aria-valuenow="6" aria-valuetext="Persistent"')
    expect(html.match(/class="effort-stop"/g)).toHaveLength(7)
    expect(html.match(/top-\[1lh\]/g)).toHaveLength(4)
    expect(html).toMatch(/aria-pressed="true"[^>]*translate-x-\[calc\(15px-100%\)\][^>]*>Persistent</)
    const labels = [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1])
    expect(labels).toEqual(['Low', 'Medium', 'High', 'XHigh', 'Max', 'Ultra', 'Persistent'])
    expect(ENGINES.codex.caps.efforts).not.toContain('persistent')
  })
})
