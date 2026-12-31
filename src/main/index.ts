import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { IPC_EVENT, type MailEvent } from '@shared/types'
import { AgentService } from '../core/agent/service'
import { MailEngine } from '../core/engine'
import { createHandlers } from '../core/handlers'
import { microsoftClientId } from '../core/oauth/config'
import { UserError } from '../core/user-error'
import { createMcpHandler } from '../mcp/handler'
import { startMcpServer, type McpServer } from '../server/mcp-only'
import { askForServer } from './connect'
import { registerIpc } from './ipc'
import { mayLeave } from './leave'
import { setMenu } from './menu'
import { electronSecretBox } from './secret-box'
import { readMode, saveMode, type Mode } from './settings'
import { createWindow, denyPermissions, isTrustedSender, lockDownNavigation } from './window'

const SHUTDOWN_TIMEOUT = 3000

let window: BrowserWindow | null = null
let mode: Mode = { kind: 'local' }
/** Closes the local mail engine. Null in server mode, which has none. */
let stopLocal: (() => Promise<unknown>) | null = null
let leaving: Promise<boolean> | null = null
let stopping = false

const settingsFile = (): string => join(app.getPath('userData'), 'mamail-settings.json')

/** Closes the window once the open draft is safe. False when the user wants to keep it open. */
function closeWindow(): Promise<boolean> {
  leaving ??= (async () => {
    const closing = window
    if (!closing || closing.isDestroyed()) return true
    if (!(await mayLeave(closing))) return false
    if (!closing.isDestroyed()) closing.destroy()
    return true
  })().finally(() => (leaving = null))
  return leaving
}

function showWindow(): void {
  if (!window || window.isDestroyed()) {
    window = createWindow({ mode, onUnreachable: (failed) => void explainUnreachable(failed) })
    window.on('close', (event) => {
      event.preventDefault()
      void closeWindow()
    })
    window.on('closed', () => (window = null))
    return
  }
  if (window.isMinimized()) window.restore()
  window.focus()
}

/** Starts the app over, so that one process only ever is one of the two: local mail with IPC, or a web page without. */
function switchTo(next: Mode): void {
  try {
    saveMode(settingsFile(), next)
  } catch {
    dialog.showErrorBox('Mamail could not save this', 'The settings file could not be written. Nothing was changed.')
    return
  }
  app.relaunch()
  app.quit()
}

async function chooseServer(): Promise<void> {
  const origin = await askForServer(window, mode.kind === 'server' ? mode.origin : '')
  if (origin && !(mode.kind === 'server' && mode.origin === origin)) return switchTo({ kind: 'server', origin })
  // The click has already moved the mark in the menu.
  updateMenu()
}

function updateMenu(): void {
  setMenu(mode, {
    useThisComputer: () => {
      if (mode.kind !== 'local') switchTo({ kind: 'local' })
    },
    useServer: () => void chooseServer()
  })
}

async function explainUnreachable(failed: BrowserWindow): Promise<void> {
  if (mode.kind !== 'server') return
  const { response } = await dialog.showMessageBox(failed, {
    type: 'warning',
    message: 'The Mamail server cannot be reached',
    detail: `${mode.origin} does not answer. Check that it is running and that you are online.`,
    buttons: ['Try again', 'Change server…', 'Use this computer'],
    defaultId: 0,
    // Escape leaves the window as it is; the menu (Alt) offers the same choices.
    cancelId: 3,
    noLink: true
  })
  if (response === 0 && !failed.isDestroyed()) failed.loadURL(mode.origin).catch(() => {})
  if (response === 1) await chooseServer()
  if (response === 2) switchTo({ kind: 'local' })
}

function startLocal(): void {
  const send = (event: MailEvent): void => {
    if (window && !window.isDestroyed()) window.webContents.send(IPC_EVENT, event)
  }
  const openExternal = (url: string): Promise<void> => shell.openExternal(url)
  let mcp: McpServer | null = null

  const engine = new MailEngine({
    databaseFile: join(app.getPath('userData'), 'mamail.db'),
    secretBox: electronSecretBox,
    microsoft: { clientId: microsoftClientId(), openBrowser: openExternal },
    onEvent: send
  })
  const agents = new AgentService({
    engine,
    onEvent: send,
    mcpUrl: () => {
      if (!mcp) throw new UserError('Agents cannot connect right now, because Mamail could not open a port on this computer. Restart Mamail.')
      return mcp.url
    }
  })
  registerIpc(ipcMain, {
    handlers: createHandlers({ engine, agents, openExternal }),
    isTrusted: (event) => isTrustedSender(event, window)
  })
  engine.start()
  powerMonitor.on('resume', () => engine.syncNow())

  // Mail works without it, so nothing waits for this and a failure stops nothing.
  const starting = startMcpServer(createMcpHandler({ engine, agents })).then(
    (server) => (mcp = server),
    (error: NodeJS.ErrnoException) => {
      console.error('The MCP endpoint could not start:', error.code ?? error.name)
      return null
    }
  )
  stopLocal = async () => {
    powerMonitor.removeAllListeners('resume')
    const closing = starting.then((server) => server?.close())
    await agents.stop().catch(() => undefined)
    await Promise.allSettled([closing, engine.stop()])
  }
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
  mode = readMode(settingsFile())
  lockDownNavigation(mode)
  app.on('second-instance', showWindow)
  app.on('activate', () => {
    if (app.isReady()) showWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // Close the connections and the database properly, but never keep the user waiting for it.
  app.on('before-quit', (event) => {
    if (window && !window.isDestroyed()) {
      event.preventDefault()
      void closeWindow().then((closed) => {
        if (closed) app.quit()
      })
      return
    }
    // Asked again while it is closing: app.exit() below ends it.
    if (stopping) return event.preventDefault()
    if (!stopLocal) return
    event.preventDefault()
    stopping = true
    const stopped = stopLocal().catch(() => undefined)
    void Promise.race([stopped, new Promise((done) => setTimeout(done, SHUTDOWN_TIMEOUT))]).then(() => app.exit())
  })

  void app
    .whenReady()
    .then(() => {
      denyPermissions()
      updateMenu()
      if (mode.kind === 'local') startLocal()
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
