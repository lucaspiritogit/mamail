import { dialog, type BrowserWindow } from 'electron'
import { LEAVE_EVENT } from '@shared/types'

const SAVE_TIMEOUT = 3000

/** Works for the page of this app and for one from a Mamail server. Any other page has nothing to save. */
const SAVE = `(async () => {
  const event = new CustomEvent(${JSON.stringify(LEAVE_EVENT)}, { detail: [] })
  window.dispatchEvent(event)
  return (await Promise.all(event.detail)).every((saved) => saved !== false)
})()`

async function isSaved({ webContents }: BrowserWindow): Promise<boolean> {
  // A page that crashed or never loaded cannot answer.
  if (webContents.isCrashed() || webContents.isLoadingMainFrame()) return true
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), SAVE_TIMEOUT)))
  try {
    return await Promise.race([webContents.executeJavaScript(SAVE) as Promise<boolean>, timeout])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** Whether the window may close: the open draft is saved, or the user gives up its last changes. */
export async function mayLeave(window: BrowserWindow): Promise<boolean> {
  if (window.isDestroyed() || (await isSaved(window)) || window.isDestroyed()) return true
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: 'The open draft could not be saved',
    detail: 'If you close Mamail now, your last changes to it are lost.',
    buttons: ['Keep Mamail open', 'Close without saving'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return response === 1
}