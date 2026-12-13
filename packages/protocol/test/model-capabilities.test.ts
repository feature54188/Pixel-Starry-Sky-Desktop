import { describe, expect, it } from 'vitest'
import {
  EFFORTS,
  ENGINES,
  SUBAGENT_EFFORTS,
  modelEfforts,
  resolveModelCapabilities,
  supportsPersistentEffort,
} from '../src'

const astra = 'gpt-6.3-astra'

describe('persistent 推理强度', () => {
  it('仅为精确 Codex Astra 的未上报目录补档，保留普通引擎和子智能体上限', () => {
    expect(EFFORTS.slice(-2)).toEqual(['ultra', 'persistent'])
    for (const model of [astra, `openai/${astra}`, `router_1/acme-cn.v2/${astra}`]) {
      expect(supportsPersistentEffort('codex', model)).toBe(true)
      expect(modelEfforts('codex', model)).toEqual([...ENGINES.codex.caps.efforts, 'persistent'])
      expect(modelEfforts('codex', model, null, ['high', 'ultra', 'persistent'])).toEqual([
        'high',
        'ultra',
        'persistent',
      ])
    }
    expect(ENGINES.codex.caps.efforts.at(-1)).toBe('ultra')
    expect(SUBAGENT_EFFORTS).not.toContain('persistent')
  })

  it('上报优先，包括空列表和旧目录，不改原数组', () => {
    const reported = Object.freeze(['high', 'ultra'] as const)
    expect(modelEfforts('codex', astra, reported, EFFORTS)).toEqual(['high', 'ultra'])
    expect(modelEfforts('codex', astra, [], EFFORTS)).toEqual([])
    expect(modelEfforts('codex', astra, ['low', 'persistent'])).toEqual(['low', 'persistent'])
    expect(modelEfforts('codex', astra, null, reported)).toEqual(['high', 'ultra', 'persistent'])
    expect(modelEfforts('codex', astra, reported)).not.toBe(reported)
  })

  it('非 Codex、未知模型、相邻版本和伪前缀不能从上报或后备列表取得该档', () => {
    const levels = ['high', 'persistent'] as const
    for (const engine of ['claude', 'pixel', 'antigravity', 'dot', 'omp'] as const) {
      expect(supportsPersistentEffort(engine, astra)).toBe(false)
      expect(modelEfforts(engine, astra, levels)).toEqual(['high'])
      expect(modelEfforts(engine, astra, null, levels)).toEqual(['high'])
    }
    for (const model of [
      null,
      undefined,
      '',
      'gpt-6.2-astra',
      'gpt-6.3-sol',
      `${astra}-mini`,
      `../${astra}`,
      `a//${astra}`,
    ]) {
      expect(supportsPersistentEffort('codex', model)).toBe(false)
      expect(modelEfforts('codex', model, levels)).toEqual(['high'])
      expect(modelEfforts('codex', model, null, levels)).toEqual(['high'])
    }
  })
})

describe('模型能力', () => {
  it.each([
    ['claude', true, false, true, true, 'external'],
    ['codex', true, true, true, true, 'native'],
    ['pixel', true, false, true, true, 'external'],
    ['antigravity', true, false, true, true, 'external'],
    ['omp', true, false, false, true, 'none'],
    ['dot', false, false, false, false, 'none'],
  ] as const)(
    '%s：目录声明不能越过引擎限制',
    (engine, imageInput, audioInput, delegationParent, delegationTarget, review) => {
      expect(resolveModelCapabilities({ engine, model: astra, inputModalities: ['text', 'image', 'audio'] })).toEqual({
        imageInput,
        audioInput,
        readAudio: audioInput,
        delegationParent,
        delegationTarget,
        review,
      })
      for (const inputModalities of [undefined, null, []] as const)
        expect(resolveModelCapabilities({ engine, inputModalities }).imageInput).toBe(imageInput)
      expect(resolveModelCapabilities({ engine, model: astra, inputModalities: ['text'] }).imageInput).toBe(false)
    },
  )

  it('只为精确的 Codex Astra 补音频，不改变目录明确的纯文本图片限制', () => {
    const inputModalities = Object.freeze(['text'])
    for (const model of [astra, `openai/${astra}`, `router_1/acme-cn.v2/${astra}`])
      expect(resolveModelCapabilities({ engine: 'codex', model, inputModalities })).toMatchObject({
        imageInput: false,
        audioInput: true,
        readAudio: true,
      })
  })

  it('未解析的默认模型、相邻型号和伪别名即使声明 audio 也不启用原生音频或工具', () => {
    for (const model of [undefined, null, '', 'gpt-6.2-astra', `${astra}-mini`, `../${astra}`, `vendor//${astra}`])
      expect(resolveModelCapabilities({ engine: 'codex', model, inputModalities: ['text', 'audio'] })).toMatchObject({
        imageInput: false,
        audioInput: false,
        readAudio: false,
        review: 'native',
      })
  })
})
