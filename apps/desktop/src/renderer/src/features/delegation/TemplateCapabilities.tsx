import { AudioLines, Image, ImageOff, ShieldCheck, ShieldOff, VolumeX } from 'lucide-react'
import { resolveModelCapabilities } from '@pixelsky/protocol'
import type { DelegationOption } from '../../../../shared/types/delegation'
import { useCapabilityText } from './i18n/capabilities'

export function TemplateCapabilities({ option, details = false }: { option: DelegationOption; details?: boolean }) {
  const text = useCapabilityText()
  const { imageInput, audioInput, readAudio, review } = resolveModelCapabilities(option)
  const ImageIcon = imageInput ? Image : ImageOff
  const AudioIcon = audioInput ? AudioLines : VolumeX
  const ReviewIcon = review === 'none' ? ShieldOff : ShieldCheck
  const row = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-label">
      <span className="inline-flex items-center gap-1">
        <ImageIcon size={13} aria-hidden />
        {text(imageInput ? 'images' : 'noImages')}
      </span>
      <span className="inline-flex items-center gap-1">
        <AudioIcon size={13} aria-hidden />
        {text(audioInput ? 'audio' : 'noAudio')}
      </span>
      <span className="inline-flex items-center gap-1">
        <ReviewIcon size={13} aria-hidden />
        {text(review)}
      </span>
      {details && readAudio && <span>{text('readAudio')}</span>}
    </div>
  )
  if (!details) return row
  return (
    <div role="status" className="grid gap-1.5 rounded-md bg-subtle px-3 py-2 text-label text-fg-secondary">
      {row}
      <p className="text-fg-muted">{text('estimate')}</p>
      <p className="text-fg-muted">{text(review === 'none' ? 'askOnly' : 'approval')}</p>
    </div>
  )
}
