import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, nativeTheme, session, shell, type IpcMainInvokeEvent, type Session, type WebContents } from 'electron'
import { externalUrl } from '../core/validate'
import type { Mode } from './settings'

const PAGE = join(__dirname, '../renderer/index.html')
const DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL

/** Cookies and storage of a Mamail server, apart from everything the local app keeps. */
const SERVER_PARTITION = 'persist:mamail-server'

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

function denyAll(target: Session): void {
  target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  target.setPermissionCheckHandler(() => false)
  target.setDevicePermissionHandler(() => false)
}

export function denyPermissions(): void {
  denyAll(session.defaultSession)
  const server = session.fromPartition(SERVER_PARTITION)
  denyAll(server)
  // The web client offers no downloads, so nothing should start one.
  server.on('will-download', (event) => event.preventDefault())
}

const isOrigin = (value: string, origin: string): boolean => URL.canParse(value) && new URL(value).origin === origin

/** Links of the web client open in the system browser, where the web client would open them too. */
function openLink(value: string): void {
  try {
    void shell.openExternal(externalUrl(value)).catch(() => {})
  } catch {
    // Not a web or mail link.
  }
}

/** Applies to every page the app ever creates, not only to the main window. */
export function lockDownNavigation(mode: Mode): void {
  const isAllowedPage = (contents: WebContents, url: string): boolean =>
    mode.kind === 'local'
      ? isAppPage(url)
      : contents.session === session.fromPartition(SERVER_PARTITION) && isOrigin(url, mode.origin)

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      // Mail itself cannot get here: its iframe has no scripts and may not open windows.
      if (mode.kind === 'server') openLink(url)
      return { action: 'deny' }
    })
    contents.on('will-attach-webview', (event) => event.preventDefault())
    contents.on('will-frame-navigate', (event) => {
      // A reload of our own page, and the empty documents an iframe starts with, are fine.
      const allowed = event.isMainFrame ? isAllowedPage(contents, event.url) : /^about:(blank|srcdoc)$/.test(event.url)
      if (!allowed) event.preventDefault()
      // The web client opens mailto: links in the same window.
      if (!allowed && event.isMainFrame && mode.kind === 'server' && event.url.startsWith('mailto:')) openLink(event.url)
    })
    contents.on('will-redirect', (event) => event.preventDefault())
  })
}

export interface WindowOptions {
  mode: Mode
  /** The Mamail server did not answer. */
  onUnreachable: (window: BrowserWindow) => void
}

export function createWindow({ mode, onUnreachable }: WindowOptions): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 480,
    show: false,
    // Matches --bg in styles.css, so the window does not flash while loading.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181a' : '#ffffff',
    autoHideMenuBar: true,
    // The installed program has the icon built in.
    ...(!app.isPackaged && process.platform === 'win32' && { icon: join(app.getAppPath(), 'src/renderer/public/favicon.ico') }),
    webPreferences: {
      // A server's page is an ordinary web page: no preload, so there is nothing it could call.
      ...(mode.kind === 'local' ? { preload: join(__dirname, '../preload/index.js') } : { partition: SERVER_PARTITION }),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false
    }
  })
  window.once('ready-to-show', () => window.show())
  if (mode.kind === 'server') {
    window.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      // -3 = replaced by another load, which is not a failure.
      if (!isMainFrame || code === -3) return
      window.show()
      onUnreachable(window)
    })
    // The failure is handled above.
    window.loadURL(mode.origin).catch(() => {})
  } else {
    void (DEV_URL ? window.loadURL(DEV_URL) : window.loadFile(PAGE))
  }
  return window
}
