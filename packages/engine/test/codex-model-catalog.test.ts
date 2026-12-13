import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionRecord } from '@pixelsky/protocol'
import { CodexCatalog, catalogWith } from '../src/codex/model-catalog'
import { codexLaunchConfig } from '../src/codex/session'
import { makeTmp, removeTmp } from './helpers/tmp'

const model = 'gpt-6.3-astra'
const sibling = { slug: 'gpt-6.2-astra', supported_reasoning_levels: [{ effort: 'high' }] }
const known = {
  slug: model,
  input_modalities: ['text', 'image', 'video'],
  base_instructions: 'Original prompt',
  context_window: 400_000,
  max_context_window: 600_000,
  auto_review_model_override: 'custom-review',
  service_tiers: [{ id: 'priority', name: 'Custom fast' }],
}
const launcher = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url))],
}
let root: string

beforeEach(() => {
  root = makeTmp('codex-model-catalog')
})
afterEach(() => removeTmp(root))

it('内置 Astra 只改本项的输入，保留完整参数和自定义审核，重复补齐不产生重复 audio', () => {
  const before = structuredClone(known)
  const catalog = catalogWith([sibling, known], model, null, null, null)!
  expect(catalog.models).toEqual([sibling, { ...known, input_modalities: [...known.input_modalities, 'audio'] }])
  expect(catalogWith(catalog.models, model, null, null, null)).toEqual(catalog)
  expect(known).toEqual(before)
  const wider = catalogWith([known], model, 800_000, null, null, {
    gateway: true,
    ultrafast: true,
    reviewModel: 'pixelsky-auto-review',
  })!
  expect(wider.models[0]).toMatchObject({
    context_window: 800_000,
    max_context_window: 800_000,
    service_tiers: [...known.service_tiers, expect.objectContaining({ id: 'ultrafast' })],
    auto_review_model_override: 'pixelsky-auto-review',
    input_modalities: [...known.input_modalities, 'audio'],
  })
})

it('缺省模态保留看图，显式只读文字不加图片；厂商前缀继承裸模型参数、不改裸模型', () => {
  const prefixed = `vendor/api/${model}`
  expect(catalogWith([known], prefixed, null, null, null)?.models).toEqual([
    known,
    { ...known, slug: prefixed, input_modalities: [...known.input_modalities, 'audio'] },
  ])
  expect(catalogWith([{ slug: model }], model, null, null, null)?.models).toEqual([
    { slug: model, input_modalities: ['text', 'image', 'audio'] },
  ])
  expect(catalogWith([{ slug: model, input_modalities: [] }], model, null, null, null)?.models).toEqual([
    { slug: model, input_modalities: ['text', 'image', 'audio'] },
  ])
  expect(catalogWith([{ slug: model, input_modalities: ['text'] }], model, null, null, null)?.models).toEqual([
    { slug: model, input_modalities: ['text', 'audio'] },
  ])
  const added = catalogWith([sibling], prefixed, null, 500_000, 'prompt', { images: false, gateway: true })!
  expect(added.models.at(-1)).toMatchObject({
    slug: prefixed,
    input_modalities: ['text', 'audio'],
    base_instructions: 'prompt',
    supported_reasoning_levels: sibling.supported_reasoning_levels,
    auto_review_model_override: prefixed,
  })
})

it.each(['gpt-6.2-astra', 'gpt-6.3-sol', `${model}-preview`, `not-${model}`, `../${model}`])('%s 不强开音频', other => {
  expect(catalogWith([{ slug: other }], other, null, null, null)).toBeNull()
  const catalog = catalogWith([known], other, null, null, 'prompt', { images: true })!
  expect(catalog.models[0]).toEqual(known)
  expect(catalog.models[1].input_modalities).toEqual(['text', 'image'])
})

it.each([
  ['-c', 'model_catalog_json="mine.json"'],
  ['--config', "model_catalog_json = 'mine.json'"],
  ['--config=model_catalog_json=mine.json'],
  ['-cmodel_catalog_json=mine.json'],
  [],
])('已有目录按原参数或 config/read 复制，不覆盖原文件，支持复用和刷新：%s', async (...flags) => {
  const path = join(root, 'mine.json')
  const original = { version: 123, models: [sibling, known] }
  const bytes = JSON.stringify(original, null, 2)
  writeFileSync(path, bytes)
  const catalog = new CodexCatalog(join(root, 'generated'))
  const args = ['-c', 'other="ok"', ...flags]
  const launch = async () => {
    const launched = await codexLaunchConfig(
      { cwd: root, model: null } as SessionRecord,
      {},
      {},
      {
        args,
        defaultModel: () => model,
        configuredCatalog: flags.length ? 'ignored.json' : path,
        modelCatalog: (slug, window, auto, extras) => catalog.file(launcher, null, {}, slug, window, auto, extras),
      },
      false,
    )
    expect(launched.audioModel).toBe(model)
    expect(launched.args).toContain('other="ok"')
    const overrides = launched.args.filter(arg => arg.includes('model_catalog_json'))
    expect(overrides).toHaveLength(1)
    return JSON.parse(overrides[0].slice('model_catalog_json='.length)) as string
  }
  const copy = await launch()
  expect(copy).not.toBe(path)
  expect(JSON.parse(readFileSync(copy, 'utf8'))).toEqual({
    ...original,
    models: [sibling, { ...known, input_modalities: [...known.input_modalities, 'audio'] }],
  })
  expect(await launch()).toBe(copy)
  expect(readFileSync(path, 'utf8')).toBe(bytes)
  expect(args).toEqual(['-c', 'other="ok"', ...flags])
  writeFileSync(path, JSON.stringify({ models: [{ ...known, input_modalities: ['text'] }] }))
  const refreshed = await launch()
  expect(refreshed).not.toBe(copy)
  expect(JSON.parse(readFileSync(refreshed, 'utf8')).models[0].input_modalities).toEqual(['text', 'audio'])
})

it('自有非目标保持原目录，不发起目录生成', async () => {
  const args = ['-c', 'model_catalog_json="mine.json"']
  const modelCatalog = vi.fn()
  const launched = await codexLaunchConfig(
    { cwd: root, model: sibling.slug } as SessionRecord,
    {},
    {},
    { args, modelCatalog },
    false,
  )
  expect(launched.args).toEqual(args)
  expect(launched.audioModel).toBeNull()
  expect(modelCatalog).not.toHaveBeenCalled()
})
