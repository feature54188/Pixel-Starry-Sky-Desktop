import { describe, expect, it } from 'vitest'
import { composerMedia, hasMessageImages } from './composerMedia'

const astra = 'gpt-6.3-astra'
const textOnly = 'deepseek-v4-pro'
const own = { engine: { id: 'codex' }, source: 'self', model: null, providerId: null } as const
const catalog = {
  currentModel: astra,
  models: [
    { id: astra, inputModalities: ['text', 'image'] },
    { id: textOnly, inputModalities: ['text'] },
  ],
}

describe('输入框媒体能力', () => {
  it('跟随当前默认模型，显式选择优先，不把目录第一项当默认', () => {
    expect(composerMedia(own, catalog, [])).toEqual({ imageInput: true, nativeAudio: true })
    expect(composerMedia(own, { ...catalog, currentModel: textOnly }, [])).toEqual({
      imageInput: false,
      nativeAudio: false,
    })
    expect(composerMedia({ ...own, model: textOnly }, catalog, []).nativeAudio).toBe(false)
    expect(composerMedia({ ...own, model: astra }, null, []).nativeAudio).toBe(true)
    expect(composerMedia(own, { models: catalog.models }, []).nativeAudio).toBeNull()
    expect(composerMedia(own, null, []).nativeAudio).toBeNull()
    expect(composerMedia({ ...own, engine: { id: 'claude' } }, catalog, []).nativeAudio).toBe(false)
  })

  it('平台 Codex 按 Responses 推断，不借同名自有目录能力，也不影响自有来源', () => {
    const visual = { models: [{ id: textOnly, inputModalities: ['image'] }] }
    const selected = { ...own, model: textOnly }
    expect(composerMedia({ ...selected, source: 'platform' }, visual, []).imageInput).toBe(false)
    expect(composerMedia(selected, visual, []).imageInput).toBe(true)
    expect(composerMedia({ ...own, source: 'platform', model: 'unknown-model' }, null, []).imageInput).toBe(true)
  })

  it('自定义只取当前站点的图片选项，无显式选项时才按协议推断', () => {
    const selected = { ...own, source: 'custom', providerId: 'team', model: textOnly } as const
    const providers = [
      { id: 'other', protocol: 'responses' as const, models: [{ id: textOnly, images: false }] },
      { id: 'team', protocol: 'responses' as const, models: [{ id: textOnly, images: true }] },
    ]
    expect(composerMedia(selected, catalog, providers).imageInput).toBe(true)
    expect(composerMedia({ ...selected, providerId: 'other' }, catalog, providers).imageInput).toBe(false)
    expect(composerMedia(selected, null, [{ id: 'team', protocol: 'responses', models: [] }]).imageInput).toBe(false)
  })

  it('仅批注截图也触发受限提示，纯文字、未合并的斜杠批注和生图除外', () => {
    const { imageInput } = composerMedia({ ...own, source: 'platform', model: textOnly }, null, [])
    expect(hasMessageImages(0, 1, '', false) && imageInput === false).toBe(true)
    expect(hasMessageImages(1, 0, '', false)).toBe(true)
    expect(hasMessageImages(0, 0, '批注', false)).toBe(false)
    expect(hasMessageImages(0, 1, ' /help', false)).toBe(false)
    expect(hasMessageImages(1, 1, '生图', true)).toBe(false)
  })
})
