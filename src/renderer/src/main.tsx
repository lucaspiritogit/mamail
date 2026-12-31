import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { MamailApi } from '@shared/types'
import { App } from './App'
import { ApiContext } from './api'
import { WebGate } from './components/WebGate'
import { installDither } from './lib/dither'
import { blockFileDrops } from './lib/fileDrop'
import { createHttpClient, type WebSession } from './lib/httpApi'
import './styles.css'

interface Client {
  api: MamailApi
  /** Only in the web client. */
  session: WebSession | null
}

async function findClient(): Promise<Client | null> {
  const bridge = (window as unknown as { mamail?: MamailApi }).mamail
  if (bridge) return { api: bridge, session: null }
  // import.meta.env.DEV is false in builds, so the bundler removes the mock completely.
  if (import.meta.env.DEV) {
    const { createMockApi, createMockSession } = await import('./mock/mockApi')
    const options = new URLSearchParams(location.search)
    const web = options.get('web')
    return { api: createMockApi(options.get('mock'), web !== null), session: web === null ? null : createMockSession(web) }
  }
  // Without the bridge, a page from the disk is a broken desktop app and not a web client.
  return /^https?:$/.test(location.protocol) ? createHttpClient() : null
}

installDither()
blockFileDrops()

const root = createRoot(document.getElementById('root')!)
void findClient().then((client) => {
  const app = client && <ApiContext value={client.api}><App /></ApiContext>
  root.render(
    <StrictMode>
      {client?.session ? <WebGate session={client.session}>{app}</WebGate> : app ?? (
        <div className="screen" role="alert">
          <h1>Mamail could not start</h1>
          <p>The mail engine did not load. Restart the app, and reinstall it if this keeps happening.</p>
        </div>
      )}
    </StrictMode>
  )
})