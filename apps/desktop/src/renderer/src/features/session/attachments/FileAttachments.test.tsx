// 输入框里的文本文件标签：截断了、但有本机路径的文本文件标「可按路径读全文」，悬停写路径；没路径的照旧「已截断」
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
vi.hoisted(() => {
  ;(globalThis as { window?: unknown }).window ??= {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }
})
import type { FileAttachment } from '@pixelsky/protocol'
import { I18nProvider } from '@/i18n/I18nProvider'
import { FileAttachments } from './FileAttachments'

const log = (patch: Partial<FileAttachment> = {}): FileAttachment => ({
  id: 'f1',
  name: 'latest.log',
  bytes: 457 * 1024,
  lines: 3094,
  encoding: 'utf-8',
  text: 'a\nb\n',
  tail: 'y\nz\n',
  omitted: 3090,
  ...patch,
})

const render = (file: FileAttachment): string =>
  renderToStaticMarkup(
    <I18nProvider>
      <FileAttachments files={[file]} onRemove={() => undefined} />
    </I18nProvider>,
  )

describe('FileAttachments', () => {
  const voice = log({
    name: 'voice.wav',
    path: '/voice.wav',
    pathOnly: true,
    text: '',
    lines: 0,
    tail: undefined,
    omitted: undefined,
    audio: { durationMs: 83000, peaks: [0.1, 0.7, 1] },
  })
  it('直传取决于当前输入框选项及文件资格，波形和时长不依赖模型', () => {
    const html = render(voice)
    expect(html).toContain('路径引用')
    expect(html).toContain('仅发送文件路径')
    expect(html).toContain('data-waveform')
    expect(html).toContain('1:23')
    const enabled = renderToStaticMarkup(
      <I18nProvider>
        <FileAttachments files={[voice]} onRemove={() => undefined} nativeAudio />
      </I18nProvider>,
    )
    expect(enabled).toContain('原生音频')
    expect(enabled).toContain('实际以提供商为准')
    expect(enabled).not.toContain('data-file-by-path')
  })
  it('默认模型未知时不承诺直传，也不误报只发送路径', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <FileAttachments files={[voice]} onRemove={() => undefined} nativeAudio={null} />
      </I18nProvider>,
    )
    expect(html).toContain('直传待确认')
    expect(html).toContain('取决于发送时的模型')
    expect(html).not.toMatch(/原生音频|路径引用|data-file-by-path|仅发送文件路径/)
  })
  it('文件不符合直传条件时仍能打开预览，提示只发送路径', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <FileAttachments files={[{ ...voice, audio: undefined }]} onRemove={() => undefined} nativeAudio />
      </I18nProvider>,
    )
    expect(html).toContain('试听音频 voice.wav')
    expect(html).toContain('仅发送文件路径')
    expect(html).not.toContain('原生音频')
  })
  it('视频在 Astra 也只有路径；历史不猜测曾用模型，不自动加载媒体', () => {
    const video = { ...voice, id: 'movie', name: 'film.mp4', path: '/film.mp4', audio: undefined }
    const html = renderToStaticMarkup(
      <I18nProvider>
        <FileAttachments files={[video]} onRemove={() => undefined} nativeAudio />
      </I18nProvider>,
    )
    expect(html).toContain('播放视频 film.mp4')
    expect(html).toContain('路径引用')
    expect(html).toContain('仅发送文件路径')
    expect(html).not.toContain('原生音频')
    const history = renderToStaticMarkup(
      <I18nProvider>
        <FileAttachments itemId="sent" files={[voice, video]} />
      </I18nProvider>,
    )
    expect(history).toContain('Astra 可直传')
    expect(history).not.toContain('仅发送文件路径')
    expect(history).not.toMatch(/<(audio|video)\b|blob:/)
  })
  it('截断、没有路径（远程会话、粘贴的）：已截断', () => {
    const html = render(log())
    expect(html).toContain('已截断')
    expect(html).not.toContain('data-file-by-path')
  })
  it('截断、有本机路径：可按路径读全文，悬停写路径，不再标已截断', () => {
    const html = render(log({ path: 'D:\\logs\\latest.log' }))
    expect(html).toContain('data-file-by-path')
    expect(html).toContain('可按路径读全文')
    expect(html).toContain('中间省略的部分智能体可以按路径读完整文件：D:\\logs\\latest.log')
    expect(html).not.toContain('已截断')
  })
  it('没截断、有路径：悬停写路径；文档有路径照旧算截断', () => {
    const whole = render(log({ path: 'D:\\a.log', tail: undefined, omitted: undefined, lines: 2, bytes: 4 }))
    expect(whole).toContain('路径：D:\\a.log')
    expect(whole).not.toContain('已截断')
    const doc = render(log({ path: 'D:\\spec.docx', source: 'docx', tail: '', omitted: 3090 }))
    expect(doc).toContain('已截断')
    expect(doc).not.toContain('data-file-by-path')
  })
})
