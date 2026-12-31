import { resolve } from 'node:path'
import { defineConfig } from 'vite'

/** The Mamail server as one file for Node. Packages stay in node_modules. */
export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  // The same name as in the desktop build, so one .env serves both.
  envPrefix: 'MAIN_VITE_',
  publicDir: false,
  build: {
    ssr: 'src/server/index.ts',
    outDir: 'out/server',
    emptyOutDir: true,
    target: 'node24',
    rollupOptions: { output: { entryFileNames: 'index.mjs' } }
  }
})
