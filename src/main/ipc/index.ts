import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { IPC, type Result } from '@shared/types'
import { CredentialError } from '../../core/credentials'
import type { MailEngine } from '../../core/engine'
import { UserError } from '../../core/user-error'
import {
  addAccountInput,
  email,
  externalUrl,
  id,
  messageQuery,
  microsoftSignInInput,
  optionalId,
  signInAgainInput,
  updatePasswordInput
} from '../../core/validate'

export interface IpcDeps {
  engine: Pick<
    MailEngine,
    | 'discoverSettings'
    | 'addAccount'
    | 'signInWithMicrosoft'
    | 'confirmMicrosoftSignIn'
    | 'cancelMicrosoftSignIn'
    | 'signInAgain'
    | 'updatePassword'
    | 'removeAccount'
    | 'listAccounts'
    | 'listFolders'
    | 'listMessages'
    | 'getMessage'
    | 'syncNow'
  >
  openExternal: (url: string) => Promise<void>
  /** True only for the top frame of the app's own window. */
  isTrusted: (event: IpcMainInvokeEvent) => boolean
}

const toMessage = (error: unknown): string =>
  error instanceof UserError || error instanceof CredentialError
    ? error.message
    : 'Something went wrong. Please try again.'

export function registerIpc(ipcMain: Pick<IpcMain, 'handle'>, { engine, openExternal, isTrusted }: IpcDeps): void {
  const handle = (channel: string, action: (argument: unknown) => unknown): void => {
    ipcMain.handle(channel, async (event, argument: unknown): Promise<Result<unknown>> => {
      if (!isTrusted(event)) return { ok: false, error: 'This request is not allowed.' }
      try {
        return { ok: true, value: await action(argument) }
      } catch (error) {
        // Only the type: a message could contain addresses or other mail data.
        if (!(error instanceof UserError)) console.error(`${channel} failed:`, (error as Error)?.name)
        return { ok: false, error: toMessage(error) }
      }
    })
  }

  handle(IPC.discoverSettings, (value) => engine.discoverSettings(email(value)))
  handle(IPC.addAccount, (value) => engine.addAccount(addAccountInput(value)))
  handle(IPC.signInWithMicrosoft, (value) => engine.signInWithMicrosoft(microsoftSignInInput(value)))
  handle(IPC.confirmMicrosoftSignIn, () => engine.confirmMicrosoftSignIn())
  handle(IPC.cancelMicrosoftSignIn, () => engine.cancelMicrosoftSignIn())
  handle(IPC.signInAgain, (value) => engine.signInAgain(signInAgainInput(value)))
  handle(IPC.updatePassword, (value) => engine.updatePassword(updatePasswordInput(value)))
  handle(IPC.removeAccount, (value) => engine.removeAccount(id(value)))
  handle(IPC.listAccounts, () => engine.listAccounts())
  handle(IPC.listFolders, () => engine.listFolders())
  handle(IPC.listMessages, (value) => engine.listMessages(messageQuery(value)))
  handle(IPC.getMessage, (value) => engine.getMessage(id(value)))
  handle(IPC.syncNow, (value) => engine.syncNow(optionalId(value)))
  handle(IPC.openExternal, async (value) => {
    await openExternal(externalUrl(value))
    return null
  })
}
