import type { MediaPreview } from '@pixelsky/protocol'

export interface AttachmentMediaBridge {
  remember(file: File, fileId: string): Promise<void>
  info(sessionId: string, itemId: string, fileId: string): Promise<MediaPreview>
  chunk(sessionId: string, itemId: string, fileId: string, version: string, offset: number): Promise<string>
}
