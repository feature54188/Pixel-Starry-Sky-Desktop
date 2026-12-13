import { ipcRenderer } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { delegationBridge } from '../preload/delegation'
import { DEFAULT_DELEGATION_SETTINGS } from './types/delegation'

vi.mock('electron', async () => ({ ipcRenderer: new (await import('node:events')).EventEmitter() }))

describe('调度预加载桥', () => {
  it('按约定的本机通道和参数顺序转发设置、目录和任务请求', async () => {
    const settings = { ...DEFAULT_DELEGATION_SETTINGS, maxConcurrent: 3 }
    const options = [{ label: '构建检查' }]
    const task = { id: 'task', parentId: 'owner', status: 'queued' }
    const stopped = { ...task, status: 'stopped' }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(DEFAULT_DELEGATION_SETTINGS)
      .mockResolvedValueOnce(settings)
      .mockResolvedValueOnce(options)
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce(stopped)
    const bridge = delegationBridge(invoke)
    expect(await bridge.get()).toEqual(DEFAULT_DELEGATION_SETTINGS)
    expect(await bridge.set(settings)).toEqual(settings)
    expect(await bridge.catalog()).toEqual(options)
    expect(await bridge.list('owner')).toEqual([task])
    expect(await bridge.stop('owner', 'task')).toEqual(stopped)
    expect(invoke.mock.calls).toEqual([
      ['delegation:get'],
      ['delegation:set', settings],
      ['delegation:catalog'],
      ['delegation:list', 'owner'],
      ['delegation:stop', 'owner', 'task'],
    ])
    invoke.mockRejectedValueOnce(new Error('无效设置'))
    await expect(bridge.set({ ...settings, maxConcurrent: 0 })).rejects.toThrow('无效设置')
  })

  it('只通知变更，不透传 Electron 事件，退订不影响其他监听者', () => {
    const bridge = delegationBridge(vi.fn())
    const changed = vi.fn()
    const other = vi.fn()
    const unsubscribe = bridge.onChange(changed)
    const removeOther = bridge.onChange(other)
    ipcRenderer.emit('delegation:changed', {}, 'ignored')
    expect(changed).toHaveBeenCalledExactlyOnceWith()
    unsubscribe()
    changed.mockClear()
    ipcRenderer.emit('delegation:changed', {})
    expect(changed).not.toHaveBeenCalled()
    expect(other).toHaveBeenCalledTimes(2)
    removeOther()
    expect(ipcRenderer.listenerCount('delegation:changed')).toBe(0)
  })
})
