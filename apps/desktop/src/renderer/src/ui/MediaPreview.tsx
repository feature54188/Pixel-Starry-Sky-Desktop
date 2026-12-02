import { useEffect, useEffectEvent, useState } from 'react'
import { MEDIA_CHUNK_BYTES, type MediaPreview as Media } from '@pixelsky/protocol'

export function MediaPreview({
  media,
  name,
  readChunk,
  loading,
  playbackError,
}: {
  media: Media
  name: string
  readChunk: (offset: number) => Promise<string>
  loading: string
  playbackError: string
}) {
  const read = useEffectEvent(readChunk)
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState(0)
  useEffect(() => {
    let closed = false
    let url = ''
    const load = async () => {
      const parts: Blob[] = []
      for (let offset = 0; offset < media.bytes; offset += MEDIA_CHUNK_BYTES) {
        const encoded = await read(offset)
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
      ) : media.mime.startsWith('video/') ? (
        <video
          src={src}
          aria-label={name}
          controls
          playsInline
          preload="metadata"
          className="max-h-[65vh] w-full"
          onError={() => setError(playbackError)}
        />
      ) : (
        <audio
          src={src}
          aria-label={name}
          controls
          preload="metadata"
          className="w-full"
          onError={() => setError(playbackError)}
        />
      )}
    </div>
  )
}
