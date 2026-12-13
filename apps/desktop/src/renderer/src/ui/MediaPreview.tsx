import { useEffect, useRef, useState } from 'react'
import { MEDIA_CHUNK_BYTES, type MediaPreview as Media } from '@pixelsky/protocol'

interface PlayerProps {
  name: string
  playbackError: string
  autoPlay?: boolean
}

const stopOnUnmount = (player: HTMLMediaElement | null) => {
  if (player) return () => player.pause()
}

export function MediaPlayer({ src, mime, name, playbackError, autoPlay }: PlayerProps & { src: string; mime: string }) {
  const [failed, setFailed] = useState(false)
  const controls = {
    src,
    'aria-label': name,
    controls: true,
    autoPlay,
    preload: 'metadata',
    onError: () => setFailed(true),
    ref: stopOnUnmount,
  }
  if (failed) return <p role="alert">{playbackError}</p>
  return mime.startsWith('video/') ? (
    <video {...controls} playsInline className="max-h-[65vh] w-full" />
  ) : (
    <audio {...controls} className="w-full" />
  )
}

export function MediaPreview({
  media,
  name,
  readChunk,
  loading,
  playbackError,
  autoPlay,
}: PlayerProps & {
  media: Media
  readChunk: (offset: number) => Promise<string>
  loading: string
}) {
  const read = useRef(readChunk)
  read.current = readChunk
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState(0)
  useEffect(() => {
    let closed = false
    let url = ''
    const load = async () => {
      const parts: Blob[] = []
      for (let offset = 0; offset < media.bytes; offset += MEDIA_CHUNK_BYTES) {
        const encoded = await read.current(offset)
        if (closed) return
        const data = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
        if (data.length !== Math.min(MEDIA_CHUNK_BYTES, media.bytes - offset)) throw new Error(playbackError)
        parts.push(new Blob([data]))
        setProgress(Math.floor((100 * (offset + data.length)) / media.bytes))
      }
      url = URL.createObjectURL(new Blob(parts, { type: media.mime }))
      setSrc(url)
    }
    setSrc('')
    setError('')
    setProgress(0)
    void load().catch(e => {
      if (!closed) setError((e as Error).message)
    })
    return () => {
      closed = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [media.bytes, media.mime, media.version, playbackError])
  return (
    <div className="flex w-full flex-col items-center justify-center p-4">
      {error ? (
        <p role="alert">{error}</p>
      ) : !src ? (
        <p role="status">
          {loading} {progress}%
        </p>
      ) : (
        <MediaPlayer src={src} mime={media.mime} name={name} playbackError={playbackError} autoPlay={autoPlay} />
      )}
    </div>
  )
}
