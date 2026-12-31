import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'

export type Environment = Record<string, string | undefined>

/** Start `file` with `args` in front of its own arguments. Never goes through a shell. */
export interface Executable {
  file: string
  args: string[]
}

const WINDOWS = process.platform === 'win32'

/** Windows names are not case sensitive, but a copied environment is. */
export function variable(env: Environment, name: string): string | undefined {
  if (env[name] !== undefined || !WINDOWS) return env[name]
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase())
  return key && env[key]
}

function isProgram(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** Only absolute folders, so that nothing is ever started from the current one. */
const pathFolders = (env: Environment): string[] =>
  (variable(env, 'PATH') ?? '')
    .split(delimiter)
    .map((folder) => folder.replace(/^"|"$/g, ''))
    .filter(isAbsolute)

/** Apps started from the desktop often get a shorter PATH than a terminal. */
function usualFolders(env: Environment): string[] {
  const home = variable(env, WINDOWS ? 'USERPROFILE' : 'HOME')
  const appData = variable(env, 'APPDATA')
  return [
    ...(home ? [join(home, '.local', 'bin')] : []),
    ...(WINDOWS ? (appData ? [join(appData, 'npm')] : []) : ['/opt/homebrew/bin', '/usr/local/bin'])
  ].filter(isAbsolute)
}

/**
 * npm installs a .cmd file that starts the real program. Running it would need cmd.exe, which has its own ideas about
 * quoting, so this finds out what it starts instead.
 */
function fromShim(shim: string, folders: string[]): Executable | null {
  let content: string
  try {
    content = readFileSync(shim, 'utf8')
  } catch {
    return null
  }
  const folder = dirname(shim)
  const targets = [...content.matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|[cm]?js))"/gi)]
    .map((match) => resolve(folder, match[1]!))
    .filter((target) => !/[\\/]node\.exe$/i.test(target) && isProgram(target))
  const target = targets.at(-1)
  if (!target) return null
  if (extname(target).toLowerCase() === '.exe') return { file: target, args: [] }
  const node = [folder, ...folders].map((candidate) => join(candidate, 'node.exe')).find(isProgram)
  return node ? { file: node, args: [target] } : null
}

/** Finds the Claude Code that the owner installed. Mamail does not bring its own. */
export function findClaude(env: Environment): Executable | null {
  const folders = [...pathFolders(env), ...usualFolders(env)]
  for (const folder of folders) {
    if (!WINDOWS) {
      const file = join(folder, 'claude')
      if (isProgram(file)) return { file, args: [] }
      continue
    }
    const file = join(folder, 'claude.exe')
    if (isProgram(file)) return { file, args: [] }
    const shim = join(folder, 'claude.cmd')
    const found = isProgram(shim) ? fromShim(shim, folders) : null
    if (found) return found
  }
  return null
}
