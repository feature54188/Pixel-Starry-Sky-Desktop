import { ipcRenderer } from 'electron'
import type { IpcChannelName } from '@pixelsky/protocol'
import type { DelegationBridge } from '../shared/types/delegation'

export type { DelegationBridge }

export function delegationBridge(
  call: <Result>(channel: IpcChannelName, ...args: unknown[]) => Promise<Result>,
): DelegationBridge {
  return {
    get: () => call('delegation:get'),
    set: settings => call('delegation:set', settings),
    catalog: () => call('delegation:catalog'),
    list: parentId => call('delegation:list', parentId),
    stop: (parentId, taskId) => call('delegation:stop', parentId, taskId),
    onChange: callback => {
      const listener = (): void => callback()
      ipcRenderer.on('delegation:changed', listener)
      return () => ipcRenderer.removeListener('delegation:changed', listener)
    },
  }
}
