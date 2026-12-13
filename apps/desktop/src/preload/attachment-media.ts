import { webUtils } from 'electron'
import { mediaMime, type IpcChannelName, type MessageInput, type SendReceipt } from '@pixelsky/protocol'
import type { AttachmentMediaBridge } from '../shared/types/attachment-media'

export type { AttachmentMediaBridge }

type Call = <Result>(channel: IpcChannelName, ...args: unknown[]) => Promise<Result>

export async function sendWithMedia(call: Call, sessionId: string, input: string | MessageInput): Promise<SendReceipt> {
  const receipt: SendReceipt = await call('engine:send', sessionId, input)
  if (
    receipt.status !== 'cancelled' &&
    typeof input !== 'string' &&
    input.files?.some(file => file.pathOnly && !file.staged && mediaMime(file.name))
  )
    await call('attachmentMedia:bind', sessionId, receipt.queueId).catch(() => undefined)
  return receipt
}

export function attachmentMediaBridge(call: Call): AttachmentMediaBridge {
  return {
    async remember(file, fileId) {
      const path = webUtils.getPathForFile(file)
      if (!path) throw new Error('请选择本机媒体文件')
      await call('attachmentMedia:remember', fileId, path, file.size, file.lastModified)
    },
    info: (sessionId, itemId, fileId) => call('attachmentMedia:info', sessionId, itemId, fileId),
    chunk: (sessionId, itemId, fileId, version, offset) =>
      call('attachmentMedia:chunk', sessionId, itemId, fileId, version, offset),
  }
}
