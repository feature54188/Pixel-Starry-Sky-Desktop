import { webUtils } from 'electron'
import { IPC_CONTRACT } from '@pixelsky/protocol'
import { describe, expect, it, vi } from 'vitest'
import { attachmentMediaBridge, sendWithMedia } from '../preload/attachment-media'

vi.mock('electron', () => ({ webUtils: { getPathForFile: vi.fn() } }))

describe('历史媒体预加载桥', () => {
  it('只暴露三个方法，登记只信任 Electron 返回的本机路径，读取只传标识和版本', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ version: 'version' })
      .mockResolvedValueOnce('YWJj')
    const bridge = attachmentMediaBridge(invoke)
    const file = new File(['abc'], 'clip.mp4', { lastModified: 123 })
    Object.assign(file, { path: '/fake/clip.mp4' })
    vi.mocked(webUtils.getPathForFile).mockReturnValueOnce('/local/clip.mp4')
    expect(Object.keys(bridge).sort()).toEqual(['chunk', 'info', 'remember'])
    await bridge.remember(file, 'file')
    expect(webUtils.getPathForFile).toHaveBeenCalledWith(file)
    const info = await bridge.info('session', 'item', 'file')
    expect(await bridge.chunk('session', 'item', 'file', info.version, 42)).toBe('YWJj')
    expect(invoke.mock.calls).toEqual([
      ['attachmentMedia:remember', 'file', '/local/clip.mp4', 3, 123],
      ['attachmentMedia:info', 'session', 'item', 'file'],
      ['attachmentMedia:chunk', 'session', 'item', 'file', 'version', 42],
    ])
    for (const action of ['remember', 'bind', 'info', 'chunk'] as const)
      expect(IPC_CONTRACT[`attachmentMedia:${action}`]).toEqual({ kind: 'invoke', route: 'local', trust: 'window' })
  })

  it('网页构造的 File、伪造的路径对象均不能登记', async () => {
    const invoke = vi.fn()
    const bridge = attachmentMediaBridge(invoke)
    vi.mocked(webUtils.getPathForFile)
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => {
        throw new TypeError('not a File')
      })
    await expect(bridge.remember(new File([], 'fake.wav'), 'file')).rejects.toThrow()
    await expect(bridge.remember({ path: '/fake.wav' } as unknown as File, 'file')).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('仅按成功发送回执绑定，绑定失败不让用户重复发送，普通消息不变', async () => {
    const receipt = { queueId: 'actual', status: 'queued' }
    const invoke = vi.fn().mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('unavailable'))
    const file = {
      id: 'file',
      name: 'clip.mp4',
      pathOnly: true,
      bytes: 1,
      encoding: 'utf-8' as const,
      text: '',
      lines: 0,
    }
    const input = { text: '', clientMessageId: 'request', files: [file] }
    expect(await sendWithMedia(invoke, 'session', input)).toBe(receipt)
    expect(invoke.mock.calls).toEqual([
      ['engine:send', 'session', input],
      ['attachmentMedia:bind', 'session', 'actual'],
    ])
    invoke.mockClear().mockResolvedValue(receipt)
    await sendWithMedia(invoke, 'session', 'hello')
    await sendWithMedia(invoke, 'session', { ...input, files: [{ ...file, name: 'note.txt' }] })
    await sendWithMedia(invoke, 'session', { ...input, files: [{ ...file, staged: true }] })
    invoke.mockResolvedValueOnce({ ...receipt, status: 'cancelled' })
    await sendWithMedia(invoke, 'session', input)
    invoke.mockRejectedValueOnce(new Error('send failed'))
    await expect(sendWithMedia(invoke, 'session', input)).rejects.toThrow('send failed')
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(Array(5).fill('engine:send'))
  })
})
