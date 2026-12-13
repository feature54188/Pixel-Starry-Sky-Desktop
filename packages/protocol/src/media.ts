/** Metadata for a media preview. Bytes travel in separate requests to fit encrypted phone frames. */
export interface MediaPreview {
  kind: 'media'
  mime: string
  bytes: number
  version: string
}

export const MEDIA_CHUNK_BYTES = 384 * 1024

export { isAstraAudioModel } from './model-capabilities'

const types: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  flac: 'audio/flac',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  weba: 'audio/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
}

export function mediaMime(path: string): string | undefined {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1].toLowerCase()
  return ext && Object.hasOwn(types, ext) ? types[ext] : undefined
}
