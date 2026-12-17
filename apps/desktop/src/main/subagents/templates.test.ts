import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_DELEGATION_SETTINGS,
  sameTarget,
  type DelegationSettings,
  type DelegationTemplate,
} from '../../shared/types/delegation'
import { availableTemplates, DelegationStore, selectTemplate } from './templates'

const review: DelegationTemplate = {
  id: 'code-review',
  name: '审查',
  description: '复核代码，排查逻辑错误，review changes for regressions',
  enabled: true,
  engine: 'codex',
  model: 'shared-model',
  source: { kind: 'custom', providerId: 'first' },
}
const design: DelegationTemplate = {
  ...review,
  id: 'design',
  name: '美术',
  description: '前端页面、交互动效，UI design and animations',
  source: { kind: 'custom', providerId: 'second' },
}
const platform: DelegationTemplate = {
  ...review,
  id: 'platform',
  source: { kind: 'platform', groupId: '7', account: 'one@example.test' },
}
const settings: DelegationSettings = {
  codexDispatch: 'gateway',
  templates: [review, design, platform],
  maxConcurrent: 8,
  timeoutMinutes: 180,
}

describe('DelegationStore', () => {
  let directory: string
  let store: DelegationStore
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'pixelsky-delegation-'))
    store = new DelegationStore(directory)
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('默认空模板，存盘和读取只保留约定字段，不影响原生子智能体', () => {
    expect(store.get()).toEqual({ codexDispatch: 'gateway', templates: [], maxConcurrent: 2, timeoutMinutes: 30 })
    const nativeFile = join(directory, 'subagents.json')
    writeFileSync(nativeFile, 'original')
    const raw = {
      ...settings,
      token: 'private',
      templates: settings.templates.map(template => ({
        ...template,
        label: 'site',
        inputModalities: ['text', 'image', 'audio'],
        apiKey: 'private',
        source: { ...template.source, headers: { authorization: 'private' } },
      })),
    }
    const saved = store.set(raw)
    expect(saved).toEqual(settings)
    saved.templates[0].name = 'changed'
    raw.templates.length = 0
    store.get().templates.pop()
    expect(store.get()).toEqual(settings)
    expect(new DelegationStore(directory).get()).toEqual(settings)
    expect(JSON.parse(readFileSync(join(directory, 'delegation.json'), 'utf8'))).toEqual(settings)
    expect(readFileSync(nativeFile, 'utf8')).toBe('original')
  })

  it('旧文件和缺省写入使用 gateway，三种模式都可持久化，临时标识不能写入', () => {
    const legacy = { templates: [review], maxConcurrent: 3, timeoutMinutes: 15 }
    writeFileSync(join(directory, 'delegation.json'), JSON.stringify(legacy))
    expect(new DelegationStore(directory).get()).toEqual({ ...legacy, codexDispatch: 'gateway' })
    for (const codexDispatch of ['all', 'off', 'gateway']) {
      const input = { ...legacy, codexDispatch }
      expect(store.set(input)).toEqual(input)
      expect(new DelegationStore(directory).get()).toEqual(input)
    }
    expect(store.set(legacy)).toEqual({ ...legacy, codexDispatch: 'gateway' })
    for (const codexDispatch of [true, null, '', 'auto', 'ALL', 1])
      expect(() => store.set({ ...legacy, codexDispatch })).toThrow(/调度模式/)
    const fake = { ...review, id: '_codex_' + 'a'.repeat(43) }
    expect(() => store.set({ ...legacy, templates: [fake] })).toThrow(/标识/)
    expect(new DelegationStore(directory).get()).toEqual({ ...legacy, codexDispatch: 'gateway' })
  })

  it('接受 UUID、短标识和上下限，保留来源、模型和顺序', () => {
    const templates = Array.from({ length: 32 }, (_, index) => ({
      ...review,
      id: index ? randomUUID() : '1',
      name: '名'.repeat(60),
      description: '能力'.repeat(500),
      source: { kind: 'self' },
      model: 'one/site:model[1m]',
    }))
    const input = { codexDispatch: 'all', templates, maxConcurrent: 1, timeoutMinutes: 1 }
    expect(store.set(input)).toEqual(input)
    expect(new DelegationStore(directory).get()).toEqual(input)
  })

  it('拒绝错误结构、重复标识、缺字段和越界值，拒绝后内存和文件保留原值', () => {
    store.set(settings)
    const invalid = [
      null,
      [],
      {},
      { ...settings, templates: {} },
      { ...settings, templates: [review, review] },
      { ...settings, templates: Array.from({ length: 33 }, (_, index) => ({ ...review, id: String(index) })) },
      ...[0, -1, 9, 1.5, NaN, '2'].map(maxConcurrent => ({ ...settings, maxConcurrent })),
      ...[0, 181, 1.5, Infinity, '30'].map(timeoutMinutes => ({ ...settings, timeoutMinutes })),
    ]
    for (const input of invalid) expect(() => store.set(input)).toThrow()
    for (const patch of [
      { id: '../unsafe' },
      { id: '' },
      { name: '   ' },
      { name: '名'.repeat(61) },
      { description: '\t' },
      { description: '名'.repeat(1001) },
      { enabled: 1 },
      { model: '' },
      { model: 'bad\0model' },
      { engine: 'dot' },
      { engine: 'unknown' },
      { source: null },
      { source: { kind: 'unknown' } },
      { source: { kind: 'custom', providerId: 'a/b' } },
      { source: { kind: 'platform', groupId: '7' } },
      { source: { kind: 'platform', groupId: 'x', account: 'one@example.test' } },
      { source: { kind: 'platform', groupId: '7', account: ' ' } },
    ]) {
      expect(() => store.set({ ...settings, templates: [{ ...review, ...patch }] })).toThrow()
    }
    expect(store.get()).toEqual(settings)
    expect(new DelegationStore(directory).get()).toEqual(settings)
  })

  it('写入失败不发布新值', () => {
    store.set(settings)
    mkdirSync(join(directory, 'delegation.json.tmp'))
    expect(() => store.set(DEFAULT_DELEGATION_SETTINGS)).toThrow()
    expect(store.get()).toEqual(settings)
  })

  it.each(['{bad', JSON.stringify({ ...settings, templates: [review, null] })])(
    '坏 JSON 和无效设置均须修好再读，不能静默覆盖 %#',
    text => {
      const file = join(directory, 'delegation.json')
      writeFileSync(file, text)
      const invalid = new DelegationStore(directory)
      expect(invalid.snapshot()).toEqual(DEFAULT_DELEGATION_SETTINGS)
      expect(invalid.canDispatch).toBe(false)
      expect(() => invalid.get()).toThrow(/修复.*重试/)
      expect(() => invalid.set(DEFAULT_DELEGATION_SETTINGS)).toThrow(/修复.*重试/)
      expect(readFileSync(file)).toEqual(Buffer.from(text))
      writeFileSync(file, JSON.stringify(settings))
      expect(invalid.canDispatch).toBe(false)
      expect(invalid.get()).toEqual(settings)
      expect(invalid.canDispatch).toBe(true)
      expect(invalid.snapshot()).toEqual(settings)
      expect(invalid.set(DEFAULT_DELEGATION_SETTINGS)).toEqual(DEFAULT_DELEGATION_SETTINGS)
    },
  )

  it('正常读取后磁盘文件损坏，保存前复核并保留原始字节', () => {
    store.set(settings)
    expect(store.get()).toEqual(settings)
    const file = join(directory, 'delegation.json')
    const damaged = Buffer.from('{broken')
    writeFileSync(file, damaged)
    expect(() => store.set(DEFAULT_DELEGATION_SETTINGS)).toThrow(/修复.*重试/)
    expect(readFileSync(file)).toEqual(damaged)
    expect(store.canDispatch).toBe(false)
    expect(store.snapshot()).toEqual(DEFAULT_DELEGATION_SETTINGS)
    writeFileSync(file, JSON.stringify(settings))
    expect(store.get()).toEqual(settings)
  })
})

describe('子会话模板选路', () => {
  it('只信实时目录的输入类型，不继承旧模板或同模型其他来源的能力', () => {
    const old = { ...review, inputModalities: ['image', 'audio'] }
    const config = { ...settings, templates: [old, design] }
    const options = [
      { ...design, label: '第二站', inputModalities: ['text', 'image'] },
      { ...review, label: '第一站', inputModalities: ['text'] },
    ]
    const available = availableTemplates(config, options)
    expect(available[0].inputModalities).toEqual(['text'])
    expect(selectTemplate(available, '复核代码', undefined, ['image', 'text'])).toMatchObject({ id: design.id })
    expect(selectTemplate(available, '复核代码', undefined, ['text'])).toMatchObject({ id: review.id })
    expect(() => selectTemplate(available, '复核代码', review.id, ['image'])).toThrow(/不支持/)
    expect(availableTemplates(config, [{ ...review, label: '第一站' }])[0]).not.toHaveProperty('inputModalities')
  })

  it('先筛全部输入能力再匹配专长，显式选择不支持的目标不能换成同名模型', () => {
    const audio = { ...platform, model: 'gpt-6.3-astra', inputModalities: ['text', 'image'] }
    const other = {
      ...design,
      engine: 'claude' as const,
      model: audio.model,
      inputModalities: ['text', 'image', 'audio'],
    }
    const templates = [other, audio]
    expect(selectTemplate(templates, '设计前端', undefined, ['image', 'audio'])).toBe(audio)
    expect(() => selectTemplate(templates, '设计前端', other.id, ['audio'])).toThrow(/不支持/)
    expect(() => selectTemplate([other], '设计前端', undefined, ['audio'])).toThrow(/不支持/)
    expect(() =>
      selectTemplate([{ ...audio, inputModalities: ['text'] }], '任务', undefined, ['audio', 'image']),
    ).toThrow(/不支持/)
  })

  it('同名模型在不同站点、引擎、平台账号或分组之间不能互替', () => {
    const options = [{ ...design, label: '同名' }]
    const available = availableTemplates(settings, options)
    expect(available).toEqual([design])
    expect(() => selectTemplate(available, '前端', review.id)).toThrow(/templateId/)
    expect(sameTarget(review, { ...review, engine: 'pixel' })).toBe(false)
    expect(sameTarget(review, { ...review, model: 'Shared-model' })).toBe(false)
    expect(sameTarget(review, { ...review, source: { kind: 'self' } })).toBe(false)
    for (const source of [
      { kind: 'platform' as const, groupId: '8', account: 'one@example.test' },
      { kind: 'platform' as const, groupId: '7', account: 'two@example.test' },
    ]) {
      expect(availableTemplates(settings, [{ ...platform, source, label: '同名' }])).toEqual([])
    }
    const reversed = [...settings.templates].reverse().map(template => ({ ...template, label: '同名' }))
    expect(availableTemplates(settings, reversed)).toEqual(settings.templates)
  })

  it('显式选择只认启用的原标识，不用另一个可用来源兜底', () => {
    const disabled = { ...review, enabled: false }
    expect(availableTemplates({ ...settings, templates: [disabled] }, [{ ...review, label: '接口' }])).toEqual([])
    expect(selectTemplate([review, design], '设计前端', review.id)).toBe(review)
    expect(selectTemplate([disabled, design], '任务')).toBe(design)
    for (const templateId of [review.id, 'missing', '']) {
      expect(() => selectTemplate([disabled, design], '设计前端', templateId)).toThrow(/templateId/)
    }
    expect(() => selectTemplate([disabled], '任务')).toThrow(/没有可用/)
  })

  it('中英文按专长匹配，忽略大小写、重复词和模板先后，后面的更高分可消除并列', () => {
    expect(selectTemplate([review, design], '请帮我完善前端交互动效')).toBe(design)
    expect(selectTemplate([design, review], '帮忙排查这段代码里的逻辑错误')).toBe(review)
    expect(selectTemplate([review, design], 'Please DESIGN the UI animation')).toBe(design)
    expect(selectTemplate([design, review], 'REVIEW these changes for regressions')).toBe(review)
    expect(selectTemplate([review, platform, design], 'review review review UI design')).toBe(design)
  })

  it('多个模板零匹配或并列，要求看列表并显式选择，避免误用付费来源', () => {
    for (const prompt of ['分析海洋污染', 'please do this', 'UI review']) {
      expect(() => selectTemplate([review, design], prompt)).toThrow(/列表.*templateId/)
    }
    expect(() => selectTemplate([review, platform], '复核代码')).toThrow(/列表.*templateId/)
    const general = { ...design, description: '负责前端，help with UI' }
    expect(() => selectTemplate([review, general], '请负责翻译')).toThrow(/list_subagent_templates/)
    expect(() => selectTemplate([review, general], 'Please help me with translation')).toThrow(
      /list_subagent_templates/,
    )
  })
})
