import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, nativeTheme, session, type IpcMainInvokeEvent } from 'electron'

const PAGE = join(__dirname, '../renderer/index.html')
const DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL

const isAppPage = (value: string): boolean => {
  try {
    const url = new URL(value)
    if (DEV_URL) return url.origin === new URL(DEV_URL).origin
    url.hash = ''
    url.search = ''
    return url.href === pathToFileURL(PAGE).href
  } catch {
    return false
  }
}

/** The mail view may live in an iframe, but it must never call the engine: only our top frame may. */
export function isTrustedSender(event: IpcMainInvokeEvent, window: BrowserWindow | null): boolean {
  const frame = event.senderFrame
  return (
    window !== null &&
    !window.isDestroyed() &&
    frame !== null &&
    frame === window.webContents.mainFrame &&
    isAppPage(frame.url)
  )
}

export function denyPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setDevicePermissionHandler(() => false)
}

/** Applies to every page the app ever creates, not only to the main window. */
export function lockDownNavigation(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-attach-webview', (event) => event.preventDefault())
    contents.on('will-frame-navigate', (event) => {
      // A reload of our own page, and the empty documents an iframe starts with, are fine.
      const allowed = event.isMainFrame ? isAppPage(event.url) : /^about:(blank|srcdoc)$/.test(event.url)
      if (!allowed) event.preventDefault()
    })
    contents.on('will-redirect', (event) => event.preventDefault())
  })
}

export function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 480,
    show: false,
    // Matches --bg in styles.css, so the window does not flash while loading.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181a' : '#ffffff',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false
    }
  })
  window.once('ready-to-show', () => window.show())
  void (DEV_URL ? window.loadURL(DEV_URL) : window.loadFile(PAGE))
  return window
}
