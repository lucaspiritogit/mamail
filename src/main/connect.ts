import { BrowserWindow, net } from 'electron'
import { serverOrigin } from './settings'

/** Never contacted: .invalid does not exist. The form "opens" it, and the app reads the address and stops it. */
const ANSWER = 'https://connect.mamail.invalid/'

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)

export const connectPage = (address: string, error: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Connect to a Mamail server</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${ANSWER}; base-uri 'none'">
<style>
  :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif }
  body { margin: 24px } h1 { font-size: 18px; margin: 0 0 4px } p { margin: 0 0 16px }
  label { display: block; font-weight: 600; margin-bottom: 4px }
  input { box-sizing: border-box; width: 100%; font: inherit; padding: 8px }
  button { font: inherit; padding: 6px 16px; margin-top: 16px } [role=alert] { color: light-dark(#a11, #f99); margin: 8px 0 0 }
</style></head><body>
<h1>Connect to a Mamail server</h1>
<p>The mail on this computer stays here, and you can switch back in the menu at any time.</p>
<form action="${ANSWER}" method="get">
  <label for="address">Server address</label>
  <input id="address" name="address" value="${escape(address)}" placeholder="https://mail.example.com" required autofocus
    autocomplete="off" spellcheck="false"${error ? ' aria-describedby="error" aria-invalid="true"' : ''}>
  ${error ? `<p id="error" role="alert">${escape(error)}</p>` : ''}
  <button>Connect</button>
</form></body></html>`

async function isMamail(origin: string): Promise<boolean> {
  try {
    const response = await net.fetch(`${origin}/api/session`, {
      redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10_000)
    })
    const { state } = (await response.json()) as { state?: unknown }
    return response.ok && ['setup', 'login', 'ready'].includes(state as string)
  } catch {
    return false
  }
}

let open: BrowserWindow | null = null

/** Asks for the address in a small window without scripts, preload or IPC. Null = closed without an answer. */
export function askForServer(parent: BrowserWindow | null, current: string): Promise<string | null> {
  if (open) {
    open.focus()
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    let result: string | null = null
    const prompt = new BrowserWindow({
      width: 480,
      height: 330,
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      ...(parent ? { parent, modal: true } : {}),
      webPreferences: {
        javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
        partition: 'connect'
      }
    })
    open = prompt
    prompt.setMenu(null)
    const show = (address: string, error: string): void => {
      if (prompt.isDestroyed()) return
      void prompt.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(connectPage(address, error))}`).catch(() => {})
    }
    prompt.webContents.on('before-input-event', (_event, input) => {
      if (input.key === 'Escape') prompt.close()
    })
    // The rule in window.ts has already stopped the navigation itself, and after that Electron sends no 'will-navigate'.
    prompt.webContents.on('will-frame-navigate', (event) => {
      if (!event.isMainFrame || !event.url.startsWith(`${ANSWER}?`)) return
      const address = new URL(event.url).searchParams.get('address') ?? ''
      const origin = serverOrigin(address)
      if (!origin) {
        return show(address, 'Enter an address that starts with https://. Only a server on this computer may use http://.')
      }
      void isMamail(origin).then((found) => {
        if (!found) return show(address, 'There was no answer from a Mamail server at this address. Check the address and that the server is running.')
        result = origin
        if (!prompt.isDestroyed()) prompt.close()
      })
    })
    prompt.on('closed', () => {
      open = null
      resolve(result)
    })
    show(current, '')
  })
}
