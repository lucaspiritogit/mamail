import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { API_METHODS, ipcChannel, type Result } from '@shared/types'
import { dispatch, type ApiHandlers } from '../../core/api'

export interface IpcDeps {
  handlers: ApiHandlers
  /** True only for the top frame of the app's own window. */
  isTrusted: (event: IpcMainInvokeEvent) => boolean
}

export function registerIpc(ipcMain: Pick<IpcMain, 'handle'>, { handlers, isTrusted }: IpcDeps): void {
  for (const method of API_METHODS) {
    ipcMain.handle(ipcChannel(method), async (event, argument: unknown): Promise<Result<unknown>> => {
      if (!isTrusted(event)) return { ok: false, error: 'This request is not allowed.' }
      return dispatch(handlers, method, argument)
    })
  }
}
