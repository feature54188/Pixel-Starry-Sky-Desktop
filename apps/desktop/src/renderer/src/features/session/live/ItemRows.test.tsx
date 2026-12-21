import type { Item } from '@pixelsky/protocol'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n/I18nProvider'
import { tr } from '@/i18n/core'
import { RowModeContext, type ViewMode } from '../viewMode'
import { ToolItemRow } from './ItemRows'

vi.hoisted(() => vi.stubGlobal('window', new EventTarget()))
vi.mock('@/features/coding/bottom', () => ({}))
afterAll(() => vi.unstubAllGlobals())

const command: Extract<Item, { kind: 'command' }> = {
  kind: 'command',
  id: 'cmd',
  status: 'running',
  command: `py=/example/${'a'.repeat(240)}\n  last-argument`,
  description: 'summary',
  output: '',
  exitCode: null,
}

function render(item: Extract<Item, { kind: 'command' | 'tool' }>, mode: ViewMode = 'normal') {
  return renderToStaticMarkup(
    <I18nProvider>
      <RowModeContext.Provider value={{ mode, gen: 0 }}>
        <ToolItemRow item={item} />
      </RowModeContext.Provider>
    </I18nProvider>,
  )
}

describe('命令行详情', () => {
  it.each(['running', 'completed'] as const)('没有输出也有展开按钮，详细模式仍默认收起（%s）', status => {
    for (const mode of ['normal', 'detailed'] as const) {
      const html = render({ ...command, status }, mode)
      expect(html).toContain('data-fold="closed"')
      expect(html).toMatch(/<button\b[^>]*aria-expanded="false"/)
      expect(html).toContain('lucide-chevron-right')
      expect(html).toContain(`data-status-dot="${status}"`)
      expect(html).toMatch(/<code\b[^>]*data-tool-arg[^>]*\btruncate\b/)
      expect(html).not.toContain('<pre')
    }
  })

  it('详细模式有输出时默认展开，命令保留换行，输出在后', () => {
    const html = render({ ...command, output: 'result-1\nresult-2' }, 'detailed')
    expect(html).toContain('data-fold="open"')
    expect(html).toContain('aria-expanded="true"')
    const detail = html.slice(html.indexOf('<pre'))
    expect(detail).toContain('whitespace-pre-wrap')
    expect(detail).toContain('break-all select-text')
    expect(detail).toContain(tr('approvals.fullCommand'))
    expect(detail).toContain(command.command)
    expect(detail.indexOf('result-1\nresult-2')).toBeGreaterThan(detail.indexOf(command.command))
  })

  it('有外壳时只显示一份原始整行，只有带额外参数的外壳才在无输出时自动展开', () => {
    const wrapper = { shell: 'bash', line: 'bash -c "sample"', extra: [] }
    const item = { ...command, command: 'sample', wrapper }
    expect(render(item, 'detailed')).toContain('aria-expanded="false"')
    const wrapped = { ...wrapper, line: 'bash -l -c "sample"', extra: ['-l'] }
    const html = render({ ...item, wrapper: wrapped }, 'detailed')
    expect(html).toContain(tr('approvals.wrapped'))
    const detail = html.slice(html.indexOf('<pre'))
    expect(detail).toContain('bash -l -c &quot;sample&quot;')
    expect(detail.match(/sample/g)).toHaveLength(1)
  })

  it('只有外壳整行也能手动展开，只有外壳标记时不显示空详情', () => {
    const wrapper = { shell: 'bash', line: 'bash -c "example"', extra: [] }
    const item = { ...command, command: '', wrapper }
    expect(render(item, 'detailed')).toContain('data-fold="closed"')
    const empty = render({ ...item, wrapper: { ...wrapper, line: '', extra: ['-l'] } }, 'detailed')
    expect(empty).not.toContain('aria-expanded')
    expect(empty).not.toContain('<pre')
  })

  it('审核标记保留，只有输出时不添加空的命令标题', () => {
    const html = render({ ...command, command: '', output: 'result', review: { status: 'approved' } }, 'detailed')
    expect(html).toContain('data-review="approved"')
    expect(html).toContain('result</pre>')
    expect(html).not.toContain(tr('approvals.fullCommand'))
  })

  it('空命令和无输出的其他工具都没有空详情和展开入口', () => {
    const tool = {
      kind: 'tool',
      tool: 'read',
      name: 'Read',
      title: 'example',
      id: 'read',
      status: 'running',
      output: '',
    } as const
    for (const item of [{ ...command, command: '' }, tool]) {
      const html = render(item, 'detailed')
      expect(html).not.toContain('data-fold=')
      expect(html).not.toContain('aria-expanded')
      expect(html).not.toContain('<pre')
    }
  })
})
