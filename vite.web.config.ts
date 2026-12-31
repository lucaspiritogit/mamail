import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { createServerModuleRunner, defineConfig, type Plugin } from 'vite'

const root = import.meta.dirname
const PORT = 5173
const target = `http://127.0.0.1:${process.env.MAMAIL_PORT ?? 8425}`

/** npm run dev:server: runs the mail server from source next to the web client with hot reload. */
const mailServer = (): Plugin => ({
  name: 'mamail-server',
  apply: 'serve',
  configureServer(vite) {
    process.env.MAMAIL_DATA_DIR ??= resolve(root, 'node_modules/.cache/mamail-dev')
    process.env.MAMAIL_PUBLIC_URL = `http://localhost:${PORT}`
    vite.httpServer?.once('listening', () => {
      void createServerModuleRunner(vite.environments.ssr).import(resolve(root, 'src/server/index.ts'))
    })
  }
})

/** The web client that the server delivers. The desktop app builds the same source in electron.vite.config.ts. */
export default defineConfig({
  root: resolve(root, 'src/renderer'),
  envDir: root,
  envPrefix: ['VITE_', 'MAIN_VITE_'],
  resolve: { alias: { '@shared': resolve(root, 'src/shared') } },
  plugins: [react(), mailServer()],
  build: { outDir: resolve(root, 'out/web'), emptyOutDir: true },
  server: {
    host: 'localhost',
    port: PORT,
    strictPort: true,
    // changeOrigin would replace the Host header, which the mail server checks.
    proxy: Object.fromEntries(['/api', '/mcp'].map((path) => [path, { target, changeOrigin: false }]))
  }
})
