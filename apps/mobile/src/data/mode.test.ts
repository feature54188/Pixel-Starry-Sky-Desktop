import { afterEach, describe, expect, it, vi } from 'vitest'
import { EFFORTS, ENGINES } from '@pixelsky/protocol'
import { setLangPreference } from '@/i18n'
import {
  canKeepEffort,
  effortOptions,
  fastStatus,
  modeChip,
  modelLabel,
  permissionOptions,
  saveEngineDefaults,
} from './mode'

describe('modeChip', () => {
  it('names the four permission modes', () => {
    const text = (permissionMode: 'ask' | 'edits' | 'plan' | 'full') =>
      modeChip({ permissionMode, model: null, effort: null }).permission
    expect([text('ask'), text('edits'), text('plan'), text('full')]).toEqual([
      '每步问我',
      '自动改文件',
      '只规划',
      '完全放行',
    ])
  })

  it('hides model and effort when null', () => {
    expect(modeChip({ permissionMode: 'ask', model: null, effort: null })).toEqual({
      permission: '每步问我',
      model: null,
      effort: null,
    })
  })

  it('shows simplified model and effort labels', () => {
    expect(modeChip({ permissionMode: 'edits', model: 'claude-sonnet-4-5-20250929', effort: 'medium' })).toEqual({
      permission: '自动改文件',
      model: 'Sonnet 4.5',
      effort: '中',
    })
    const e = (effort: 'low' | 'high' | 'xhigh' | 'max') =>
      modeChip({ permissionMode: 'ask', model: null, effort }).effort
    expect([e('low'), e('high'), e('xhigh'), e('max')]).toEqual(['低', '高', '超高', '最高'])
  })
})

describe('Codex persistent', () => {
  const astra = 'gpt-6.3-astra'
  const levels = [...EFFORTS]
  const legacy = ENGINES.codex.caps.efforts
  afterEach(() => setLangPreference('zh'))

  it('shows the seven reported levels and localizes the option and chip', () => {
    for (const id of [astra, `openai/${astra}`, `router_1/acme-cn.v2/${astra}`]) {
      const model = { id, efforts: levels }
      const options = effortOptions('codex', model, null)
      expect(options.map(option => option.value)).toEqual(['', ...legacy, 'persistent'])
      expect(options.at(-1)).toEqual({ value: 'persistent', label: '持久' })
      expect(canKeepEffort('codex', model, 'persistent')).toBe(true)
    }
    const chip = () => modeChip({ permissionMode: 'ask', model: astra, effort: 'persistent' }).effort
    expect(chip()).toBe('持久')
    setLangPreference('en')
    expect(chip()).toBe('Persistent')
    expect(effortOptions('codex', { id: astra, efforts: levels }, 'persistent').at(-1)?.label).toBe('Persistent')
  })

  it('keeps persistent on the session but blocks the entire defaults write with a notice', ({ onTestFinished }) => {
    const notice = vi.fn()
    vi.stubGlobal('alert', notice)
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const save = vi.fn()
    const selection = { model: astra, effort: 'persistent', fast: true } as const
    saveEngineDefaults(selection.effort, save)
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('仅用于当前会话'))
    setLangPreference('en')
    saveEngineDefaults(selection.effort, save)
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('only to this conversation'))
    expect(save).not.toHaveBeenCalled()
    expect(canKeepEffort('codex', { id: selection.model, efforts: levels }, selection.effort)).toBe(true)
    saveEngineDefaults('ultra', save)
    saveEngineDefaults(null, save)
    expect(save).toHaveBeenCalledTimes(2)
    expect(notice).toHaveBeenCalledTimes(2)
  })

  it('does not add or carry persistent into a default, old or unrelated model', () => {
    for (const model of [
      undefined,
      { id: astra, efforts: [] },
      { id: astra, efforts: legacy },
      ...['gpt-6.2-astra', `${astra}-mini`, `../${astra}`, `vendor//${astra}`].map(id => ({ id, efforts: levels })),
    ]) {
      expect(effortOptions('codex', model, 'persistent').map(option => option.value)).toEqual(['', ...legacy])
      expect(canKeepEffort('codex', model, 'persistent')).toBe(false)
    }
    const model = { id: astra, efforts: levels }
    expect(effortOptions('pixel', model, null).some(option => option.value === 'persistent')).toBe(false)
    expect(canKeepEffort('pixel', model, 'persistent')).toBe(false)
    expect(canKeepEffort('codex', undefined, 'ultra')).toBe(true)
    expect(canKeepEffort('codex', { id: astra, efforts: ['high'] }, 'ultra')).toBe(false)
    expect(effortOptions('codex', { id: astra, efforts: ['high'] }, 'ultra').at(-1)?.label).toBe('极致')
  })
})

describe('permissionOptions', () => {
  it.each(['claude', 'pixel', 'antigravity'] as const)(
    'offers %s auto-review when the paired phone may change desktop permissions',
    engine => {
      const auto = (allowed: boolean) => permissionOptions(engine, 'ask', allowed).find(o => o.value === 'auto')
      expect(auto(true)).toMatchObject({ value: 'auto', label: '自动审核' })
      expect(auto(true)?.disabled).toBeFalsy()
      expect(auto(false)).toBeUndefined()
    },
  )

  it('lists the current full / auto mode as disabled so the sheet has a selected row', () => {
    for (const current of ['full', 'auto'] as const) {
      expect(permissionOptions('codex', current).at(-1)).toEqual({
        value: current,
        label: current === 'full' ? '完全放行' : '自动审核',
        hint: '只能在电脑上打开',
        disabled: true,
      })
    }
    expect(permissionOptions('codex', 'ask').some(o => o.disabled)).toBe(false)
  })
})

describe('modelLabel', () => {
  it('simplifies claude names', () => {
    expect(modelLabel('claude-opus-4-1-20250805')).toBe('Opus 4.1')
    expect(modelLabel('claude-sonnet-4-20250514')).toBe('Sonnet 4')
    expect(modelLabel('claude-3-5-haiku-20241022')).toBe('Haiku 3.5')
    expect(modelLabel('sonnet')).toBe('Sonnet')
    expect(modelLabel('claude-opus-4-1[1m]')).toBe('Opus 4.1')
  })

  it('falls back to the raw name, truncated when long', () => {
    expect(modelLabel('gpt-5')).toBe('gpt-5')
    expect(modelLabel('my-custom-model-with-a-long-name')).toBe('my-custom-model-…')
  })
})

describe('fastStatus', () => {
  const flags = (
    fastAvailable: boolean | null,
    fastState: 'off' | 'on' | 'cooldown' | null,
    fastBlocked: string | null,
  ) => ({
    fastAvailable,
    fastState,
    fastBlocked,
  })

  it('can turn on by default, with the price hint', () => {
    expect(fastStatus(null)).toEqual({
      available: true,
      hint: '回复更快，按更高的价格计费',
      warn: false,
      cooldown: false,
    })
    expect(fastStatus(flags(true, 'off', null)).available).toBe(true)
  })

  it('names why it cannot turn on', () => {
    expect(fastStatus(flags(false, null, 'preference'))).toMatchObject({
      available: false,
      hint: '暂时不可用：账号没有开启 Fast 模式',
      warn: true,
    })
    expect(fastStatus(flags(false, null, 'something_new')).hint).toBe('暂时不可用：原因未知')
  })

  it('shows cooldown and the Codex hints', () => {
    expect(fastStatus(flags(true, 'cooldown', null))).toMatchObject({ available: true, cooldown: true, warn: true })
    expect(fastStatus(flags(true, 'on', 'codex_gateway')).hint).toBe('接口支持 Fast 时生效，不支持的打开了也没有效果')
  })
})
