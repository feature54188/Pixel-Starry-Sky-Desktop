import { useContext, useEffect, useState } from 'react'
import { AudioLines, Film, Play } from 'lucide-react'
import { audioFiles, type FileAttachment, type MediaPreview as Media } from '@pixelsky/protocol'
import { useCapabilityText } from '@/features/delegation/i18n/capabilities'
import { tr } from '@/i18n/core'
import { cn } from '@/ui'
import { MediaPlayer, MediaPreview } from '@/ui/MediaPreview'
import { fileSize, looksSecret } from './files'
import { ImageSessionContext } from './imageSource'
import { draftMedia } from './media'

export interface CardMedia {
  mime: string
  video: boolean
  draft: boolean
  itemId?: string
  url?: string
  label: string
  byPath: boolean | null
}

export function useCardMedia(
  file: FileAttachment,
  mime: string | undefined,
  itemId: string | undefined,
  nativeAudio: boolean | null | undefined,
  draft: boolean,
): CardMedia | undefined {
  const text = useCapabilityText()
  const source = mime && draft ? draftMedia(file) : undefined
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!source || !URL.createObjectURL) return
    const local = URL.createObjectURL(source)
    setUrl(local)
    return () => {
      URL.revokeObjectURL(local)
      setUrl(undefined)
    }
  }, [source])
  if (!mime) return
  const eligible = audioFiles([file]).length > 0
  const byPath = eligible && draft && nativeAudio === null ? null : !eligible || (draft && !nativeAudio)
  const label =
    byPath === null
      ? text('audioUnknown')
      : byPath
        ? tr('composer.file.pathOnly')
        : tr(draft ? 'composer.media.native' : 'composer.media.eligible')
  return { mime, video: mime.startsWith('video/'), draft, itemId, url, label, byPath }
}

function durationText(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

interface MediaProps {
  file: FileAttachment
  media: CardMedia
}

export function MediaButton({ file, media, onOpen }: MediaProps & { onOpen: () => void }) {
  const [duration, setDuration] = useState<number>()
  const { url, video, label, byPath } = media
  const secret = media.draft && looksSecret(file.name)
  const time = file.audio?.durationMs ?? duration
  const peaks = file.audio?.peaks
  const play = tr(video ? 'composer.media.playVideo' : 'composer.media.playAudio', { p0: file.name })
  const metadata = {
    src: url,
    preload: 'metadata',
    muted: true,
    'aria-hidden': true,
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      const seconds = event.currentTarget.duration
      if (Number.isFinite(seconds)) setDuration(seconds * 1000)
    },
  }
  return (
    <button
      type="button"
      data-media-attachment={video ? 'video' : 'audio'}
      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
      aria-label={`${play} · ${label}`}
      title={[
        play,
        byPath === null ? label : byPath ? tr('composer.file.referencePreviewHint') : tr('composer.media.routing'),
        file.path,
        file.staged && tr('composer.file.staged'),
        secret && tr('composer.file.secretHint'),
      ]
        .filter(Boolean)
        .join('\n')}
      onClick={onOpen}
    >
      <span
        className={cn(
          'relative grid shrink-0 place-items-center overflow-hidden',
          video ? 'h-14 w-24 rounded-md bg-selected' : 'size-9 rounded-full bg-accent-soft text-accent-fg',
        )}
      >
        {video && url && <video {...metadata} playsInline className="absolute inset-0 size-full object-cover" />}
        {!video && url && !file.audio && <audio {...metadata} />}
        <span className={cn('relative grid size-8 place-items-center rounded-full', video && 'bg-black/60 text-white')}>
          <Play size={14} fill="currentColor" aria-hidden />
        </span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-list font-medium text-fg">{file.name}</span>
        <span className="flex h-4 items-center gap-1.5 text-label text-fg-muted tabular-nums">
          {peaks?.length ? (
            <span data-waveform className="flex h-full min-w-0 flex-1 items-center justify-between gap-px" aria-hidden>
              {peaks.map((peak, index) => (
                <span
                  key={index}
                  className="max-w-1 flex-1 rounded-full bg-accent-fg"
                  style={{ height: `${Math.max(12, peak * 100)}%` }}
                />
              ))}
            </span>
          ) : video ? (
            <Film size={14} />
          ) : (
            <AudioLines size={14} />
          )}
          {!peaks?.length && <span className="uppercase">{file.name.split('.').at(-1)}</span>}
          {time !== undefined && <span className="shrink-0">{durationText(time)}</span>}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-label text-fg-muted">
          <span
            data-file-by-path={byPath || undefined}
            className={cn('shrink-0', byPath === false && media.draft && 'text-accent-fg')}
          >
            {label}
          </span>
          <span className="truncate">{fileSize(file.bytes)}</span>
          {secret && <span className="shrink-0 text-warn">{tr('composer.file.secret')}</span>}
        </span>
      </span>
    </button>
  )
}

export function MediaContent({ file, media }: MediaProps) {
  const sessionId = useContext(ImageSessionContext)
  const { itemId, url } = media
  const bridge = window.pixelsky?.attachmentMedia
  const [info, setInfo] = useState<Media | null>()
  const unavailable = tr('composer.media.unavailable')
  const playbackError = tr('files.mediaPlaybackError')
  useEffect(() => {
    if (url || !sessionId || !itemId || !bridge) return
    let closed = false
    void bridge.info(sessionId, itemId, file.id).then(
      result => {
        if (!closed) setInfo(result)
      },
      () => {
        if (!closed) setInfo(null)
      },
    )
    return () => {
      closed = true
    }
  }, [url, sessionId, itemId, file.id, bridge])
  if (url) {
    return (
      <div className="p-4">
        <MediaPlayer src={url} name={file.name} mime={media.mime} playbackError={playbackError} autoPlay />
      </div>
    )
  }
  if (!sessionId || !itemId || !bridge || info === null) {
    return (
      <p role="alert" className="p-4 text-ui">
        {media.draft ? tr('composer.media.reselect') : unavailable}
      </p>
    )
  }
  if (!info)
    return (
      <p role="status" className="p-4 text-ui">
        {tr('projectTools.loading')}
      </p>
    )
  return (
    <MediaPreview
      media={info}
      name={file.name}
      autoPlay
      loading={tr('projectTools.loading')}
      playbackError={playbackError}
      readChunk={offset =>
        bridge.chunk(sessionId, itemId, file.id, info.version, offset).catch(() => {
          throw new Error(unavailable)
        })
      }
    />
  )
}
