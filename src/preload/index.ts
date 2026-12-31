import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { API_METHODS, IPC_EVENT, ipcChannel, type MailEvent, type MamailApi, type Result } from '@shared/types'

async function call(channel: string, argument: unknown): Promise<Result<unknown>> {
  try {
    return (await ipcRenderer.invoke(channel, argument)) as Result<unknown>
  } catch {
    return { ok: false, error: 'Something went wrong. Please try again.' }
  }
}

const methods = Object.fromEntries(
  API_METHODS.map((method) => [method, (argument?: unknown) => call(ipcChannel(method), argument)])
) as unknown as Omit<MamailApi, 'onEvent'>

const api: MamailApi = {
  ...methods,
  onEvent: (listener) => {
    // The Electron event object stays on this side: it would give the page access to ipcRenderer.
    const forward = (_event: IpcRendererEvent, event: MailEvent): void => listener(event)
    ipcRenderer.on(IPC_EVENT, forward)
    return () => {
      ipcRenderer.removeListener(IPC_EVENT, forward)
    }
  }
}

contextBridge.exposeInMainWorld('mamail', api)
