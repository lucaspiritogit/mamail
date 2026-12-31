import { Menu, type MenuItemConstructorOptions } from 'electron'
import type { Mode } from './settings'

export interface MenuActions {
  useThisComputer: () => void
  useServer: () => void
}

/** Hidden until Alt is pressed, except on a Mac. */
export function setMenu(mode: Mode, { useThisComputer, useServer }: MenuActions): void {
  const source: MenuItemConstructorOptions[] = [
    { label: '&This computer', type: 'radio', checked: mode.kind === 'local', click: useThisComputer },
    {
      label: mode.kind === 'server' ? `Mamail &server (${new URL(mode.origin).host})…` : 'Mamail &server…',
      type: 'radio',
      checked: mode.kind === 'server',
      click: useServer
    }
  ]
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as const] : []),
      {
        label: '&Mail from',
        submenu: [...source, { type: 'separator' }, { role: process.platform === 'darwin' ? 'close' : 'quit' }]
      },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' }
    ])
  )
}
