import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type MailEvent, type MamailApi, type Result } from '@shared/types'

async function call<T>(channel: string, argument?: unknown): Promise<Result<T>> {
  try {
    return (await ipcRenderer.invoke(channel, argument)) as Result<T>
  } catch {
    return { ok: false, error: 'Something went wrong. Please try again.' }
  }
}

const api: MamailApi = {
  discoverSettings: (email) => call(IPC.discoverSettings, email),
  addAccount: (input) => call(IPC.addAccount, input),
  signInWithMicrosoft: (input) => call(IPC.signInWithMicrosoft, input),
  confirmMicrosoftSignIn: () => call(IPC.confirmMicrosoftSignIn),
  cancelMicrosoftSignIn: () => call(IPC.cancelMicrosoftSignIn),
  signInAgain: (input) => call(IPC.signInAgain, input),
  updatePassword: (input) => call(IPC.updatePassword, input),
  removeAccount: (accountId) => call(IPC.removeAccount, accountId),
  listAccounts: () => call(IPC.listAccounts),
  listFolders: () => call(IPC.listFolders),
  listMessages: (query) => call(IPC.listMessages, query),
  getMessage: (messageId) => call(IPC.getMessage, messageId),
  syncNow: (accountId) => call(IPC.syncNow, accountId),
  openExternal: (url) => call(IPC.openExternal, url),
  onEvent: (listener) => {
    // The Electron event object stays on this side: it would give the page access to ipcRenderer.
    const forward = (_event: IpcRendererEvent, event: MailEvent): void => listener(event)
    ipcRenderer.on(IPC.event, forward)
    return () => {
      ipcRenderer.removeListener(IPC.event, forward)
    }
  }
}

contextBridge.exposeInMainWorld('mamail', api)
