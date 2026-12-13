import { useI18n } from '@/i18n/I18nProvider'

const messages = {
  scope: {
    zh: '子会话只在本机运行，仅可转发本轮明确选中的附件。同一项目共用工作目录，避免同时改写同一文件。',
    en: 'Child sessions run on this device only. Only explicitly selected attachments from this turn can be forwarded. Sessions in one project share a folder. Avoid editing the same file in parallel.',
  },
  approval: {
    zh: '默认「问我」。仅当主会话开启自动审核、明确指定统一审核目标且子会话支持时，才继承自动审核。',
    en: 'Children default to Ask. They inherit auto-review only if the parent uses it, a shared reviewer is explicitly selected and the child supports it.',
  },
  askOnly: { zh: '请在子会话中手动审批。', en: 'Review requests manually in the child session.' },
  estimate: {
    zh: '能力按引擎和模型估算，实际以提供商为准。可预览不代表模型能识别，视频不支持原生输入。',
    en: 'Capabilities are estimated from the engine and model and depend on the provider. Previewing a file does not imply model support. Native video input is not supported.',
  },
  disabled: { zh: '已停用', en: 'Disabled' },
  images: { zh: '支持图片', en: 'Image input' },
  noImages: { zh: '不支持图片', en: 'No image input' },
  audio: { zh: '原生音频', en: 'Native audio' },
  noAudio: { zh: '无原生音频', en: 'No native audio' },
  readAudio: { zh: '支持 read_audio 工具', en: 'Supports the read_audio tool' },
  native: { zh: '原生自动审核', en: 'Native auto-review' },
  external: { zh: '外部自动审核', en: 'External auto-review' },
  none: { zh: '不支持自动审核', en: 'No auto-review' },
  imagePreview: {
    zh: '图片可预览，但当前模型不支持图片输入。',
    en: 'You can preview images, but the selected model does not support image input.',
  },
  audioUnknown: { zh: '直传待确认', en: 'Input unconfirmed' },
  mediaUnknown: {
    zh: '尚未确认当前模型。音频能否直传取决于发送时的模型，视频仅发送路径。',
    en: 'Audio input depends on the model used at send time, which is not yet known. Videos are sent as paths only.',
  },
  mediaPath: {
    zh: '预览不代表模型能识别音视频。当前仅发送文件路径。',
    en: 'Previewing audio or video does not imply model support. Only file paths are sent.',
  },
  mediaNative: {
    zh: '只有标为「原生音频」的文件可直传，实际以提供商为准。视频仅发送路径。',
    en: 'Only files labeled Native audio can be sent directly, subject to provider support. Videos are sent as paths only.',
  },
} as const

export function useCapabilityText() {
  const { locale } = useI18n()
  return (key: keyof typeof messages) => messages[key][locale === 'en-US' ? 'en' : 'zh']
}
