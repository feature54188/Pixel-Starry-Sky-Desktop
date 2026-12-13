import { MAX_AUDIO_BYTES, isNativeAudioPath, mediaMime, validateFiles, type FileAttachment } from '@pixelsky/protocol'
import { pathReference, withinTime } from './files'

const sources = new WeakMap<FileAttachment, File>()
export const draftMedia = (attachment: FileAttachment): File | undefined => sources.get(attachment)

export function validateDraftFiles(value: unknown): FileAttachment[] {
  const files = validateFiles(value)
  if (Array.isArray(value)) {
    files.forEach((file, index) => {
      const source = sources.get(value[index])
      if (source) sources.set(file, source)
    })
  }
  return files
}

const BARS = 24

async function decodeAudio(file: File): Promise<NonNullable<FileAttachment['audio']>> {
  const context = new OfflineAudioContext(1, 1, 16000)
  const buffer = await context.decodeAudioData(await file.arrayBuffer())
  const peaks = Array<number>(BARS).fill(0)
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel)
    for (let bar = 0; bar < BARS; bar++) {
      const end = Math.floor(((bar + 1) * samples.length) / BARS)
      let peak = peaks[bar]
      for (let sample = Math.floor((bar * samples.length) / BARS); sample < end; sample++) {
        peak = Math.max(peak, Math.abs(samples[sample]))
      }
      peaks[bar] = Number.isFinite(peak) ? peak : 0
    }
  }
  const top = Math.max(...peaks) || 1
  return {
    durationMs: Math.round(buffer.duration * 1000),
    peaks: peaks.map(peak => Math.round((peak / top) * 100) / 100),
  }
}

async function remember(file: File, id: string): Promise<void> {
  await window.pixelsky?.attachmentMedia?.remember(file, id)
}

export async function mediaReference(
  file: File,
  path: string,
  stage: (file: File) => Promise<string>,
): Promise<FileAttachment> {
  const target = path || (await stage(file))
  const attachment = pathReference(file, target, !path)
  if (path) void remember(file, attachment.id).catch(() => undefined)
  if (
    file.size > 0 &&
    file.size <= MAX_AUDIO_BYTES &&
    isNativeAudioPath(file.name) &&
    mediaMime(target) === mediaMime(file.name)
  ) {
    const audio = await withinTime(decodeAudio(file), 10000).catch(() => undefined)
    if (audio && Number.isFinite(audio.durationMs) && audio.durationMs >= 0) attachment.audio = audio
  }
  sources.set(attachment, file)
  return attachment
}
