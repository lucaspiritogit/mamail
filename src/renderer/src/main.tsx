import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { MamailApi } from '@shared/types'
import { App } from './App'
import { ApiContext } from './api'
import { installDither } from './lib/dither'
import './styles.css'

async function findApi(): Promise<MamailApi | null> {
  const bridge = (window as unknown as { mamail?: MamailApi }).mamail
  if (bridge) return bridge
  // import.meta.env.DEV is false in builds, so the bundler removes the mock completely.
  if (import.meta.env.DEV) {
    const { createMockApi } = await import('./mock/mockApi')
    return createMockApi(new URLSearchParams(location.search).get('mock'))
  }
  return null
}

installDither()

const root = createRoot(document.getElementById('root')!)
void findApi().then((api) => {
  root.render(
    <StrictMode>
      {api ? (
        <ApiContext value={api}>
          <App />
        </ApiContext>
      ) : (
        <div className="screen" role="alert">
          <h1>Mamail could not start</h1>
          <p>The mail engine did not load. Restart the app, and reinstall it if this keeps happening.</p>
        </div>
      )}
    </StrictMode>
  )
})
