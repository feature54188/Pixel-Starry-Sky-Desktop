import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Effort } from '@pixelsky/protocol'
import { I18nProvider } from '@/i18n/I18nProvider'
import { CodexSubagentCard } from './CodexSubagentCard'

const astra = 'gpt-6.3-astra'
const other = 'gpt-6.2-astra'
const setConfig = vi.fn().mockResolvedValue(undefined)
const selects: { disabled: boolean; options: { value: string; label: string }[]; onChange: (id: string) => void }[] = []
let model: string | null
let efforts: Effort[]

vi.mock('@/features/engine', () => ({
  bridge: { setConfig: (...args: unknown[]) => setConfig(...args) },
  useEngineState: (select: (state: unknown) => unknown) =>
    select({ config: { codex: { subagentModel: model, subagentEffort: 'persistent' } } }),
}))
vi.mock('@/features/engine/catalog', () => ({
  useEngineCatalog: () => ({
    models: [
      { id: astra, efforts },
      { id: other, efforts },
    ],
  }),
}))
vi.mock('@/ui', () => ({
  Select: (props: (typeof selects)[number]) => {
    selects.push(props)
    return null
  },
}))

function renderCard(id: string | null) {
  model = id
  selects.length = 0
  renderToStaticMarkup(
    <I18nProvider>
      <CodexSubagentCard onError={vi.fn()} />
    </I18nProvider>,
  )
  return selects[1]
}

describe('Codex 原生子模型', () => {
  beforeEach(() => {
    efforts = ['ultra', 'persistent']
    setConfig.mockClear()
  })

  it('只有明确支持的 6.3 才提供 Persistent，换模型时清空', () => {
    const selector = renderCard(astra)
    expect(selector.options.at(-1)).toEqual({ value: 'persistent', label: 'Persistent' })
    selector.onChange('persistent')
    expect(setConfig).toHaveBeenCalledWith('codex', { subagentEffort: 'persistent' })
    selects[0].onChange(other)
    expect(setConfig).toHaveBeenLastCalledWith('codex', expect.objectContaining({ subagentEffort: null }))
    expect(renderCard(other).options.map(option => option.value)).toEqual(['', 'ultra'])
  })

  it('不为旧目录补档，空档或未收录的模型禁用，跟随主会话不显示', () => {
    efforts = ['ultra']
    expect(renderCard(astra).options.map(option => option.value)).toEqual(['', 'ultra'])
    efforts = []
    expect(renderCard(astra).disabled).toBe(true)
    expect(renderCard(other).disabled).toBe(true)
    expect(renderCard('unknown').disabled).toBe(true)
    expect(renderCard(null)).toBeUndefined()
  })
})
