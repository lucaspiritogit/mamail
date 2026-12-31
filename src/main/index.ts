import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { IPC } from '@shared/types'
import { MailEngine } from '../core/engine'
import { registerIpc } from './ipc'
import { microsoftClientId } from '../core/oauth/config'
import { electronSecretBox } from './secret-box'
import { createWindow, denyPermissions, isTrustedSender, lockDownNavigation } from './window'

const SHUTDOWN_TIMEOUT = 3000

let window: BrowserWindow | null = null
let engine: MailEngine | null = null

function showWindow(): void {
  if (!window || window.isDestroyed()) {
    window = createWindow()
    window.on('closed', () => (window = null))
    return
  }
  if (window.isMinimized()) window.restore()
  window.focus()
}

function startEngine(): MailEngine {
  const started = new MailEngine({
    databaseFile: join(app.getPath('userData'), 'mamail.db'),
    secretBox: electronSecretBox,
    microsoft: { clientId: microsoftClientId(), openBrowser: (url) => shell.openExternal(url) },
    onEvent: (event) => {
      if (window && !window.isDestroyed()) window.webContents.send(IPC.event, event)
    }
  })
  registerIpc(ipcMain, {
    engine: started,
    openExternal: (url) => shell.openExternal(url),
    isTrusted: (event) => isTrustedSender(event, window)
  })
  started.start()
  return started
}

// Before the lock, which is per userData folder.
if (process.env.MAMAIL_USER_DATA) {
  const folder = resolve(process.env.MAMAIL_USER_DATA)
  mkdirSync(folder, { recursive: true })
  app.setPath('userData', folder)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  lockDownNavigation()
  app.on('second-instance', showWindow)
  app.on('activate', () => {
    if (app.isReady()) showWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // Close the connections and the database properly, but never keep the user waiting for it.
  app.on('before-quit', (event) => {
    if (!engine) return
    event.preventDefault()
    const stopping = engine.stop().catch(() => undefined)
    engine = null
    void Promise.race([stopping, new Promise((done) => setTimeout(done, SHUTDOWN_TIMEOUT))]).then(() => app.exit())
  })

  void app
    .whenReady()
    .then(() => {
      denyPermissions()
      engine = startEngine()
      powerMonitor.on('resume', () => engine?.syncNow())
      showWindow()
    })
    .catch((error: unknown) => {
      dialog.showErrorBox(
        'Mamail could not start',
        `The local mail database could not be opened.\n\n${error instanceof Error ? error.message : ''}`
      )
      app.exit(1)
    })
}
