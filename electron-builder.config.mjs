import { join } from 'node:path'
import { listPackage } from '@electron/asar'

const ALLOWED = /^(package\.json|(out|node_modules)(\/.*)?)$/
const FORBIDDEN = /(^|\/)\.env|^out\/(web|server)(\/|$)/

/** Stops the build when anything but the built app is in it, such as an .env file. */
function checkContents({ appOutDir }) {
  const wrong = listPackage(join(appOutDir, 'resources/app.asar'), { isPack: false })
    .map((file) => file.replaceAll('\\', '/').replace(/^\//, ''))
    .filter((file) => !ALLOWED.test(file) || FORBIDDEN.test(file))
  if (wrong.length) throw new Error(`These files must not be in the installer: ${wrong.slice(0, 10).join(', ')}`)
}

/**
 * The Windows installer: npm run dist. It ends up in dist/.
 * electron-builder does not find this file by itself and would then pack the whole folder, so always pass --config.
 */
export default {
  appId: 'io.github.lucaspiritogit.mamail',
  productName: 'Mamail',
  copyright: 'Copyright (C) 2026 lucaspiritogit, AGPL-3.0-only',
  directories: { output: 'dist' },
  files: [
    'out/{main,preload,renderer}/**',
    // The compiled SQLite for this platform is enough.
    '!node_modules/better-sqlite3/{build,deps,src}{,/**}',
    '!node_modules/better-sqlite3/prebuilds/!(${platform}-${arch}.node)'
  ],
  extraResources: [
    { from: 'LICENSE', to: 'licenses/Mamail.txt' },
    { from: 'src/renderer/src/assets/fonts', to: 'licenses', filter: '*.txt' }
  ],
  // better-sqlite3 brings ready-made binaries that work in every Electron version.
  npmRebuild: false,
  publish: null,
  afterPack: checkContents,
  // The installed program can only be Mamail: not a plain Node, and not with other code in place of ours.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true
  },
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'src/renderer/public/favicon.ico'
  },
  // For the current user only, so it needs no administrator. Uninstalling keeps the mail and accounts.
  nsis: { artifactName: 'Mamail-Setup-${version}.${ext}', deleteAppDataOnUninstall: false }
}
