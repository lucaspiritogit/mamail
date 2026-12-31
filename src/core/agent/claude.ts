import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentAccess, AgentStatus } from '@shared/types'
import { claudeToolNames, MCP_SERVER_NAME } from './access'
import { claudeEnvironment, TOKEN_VARIABLE } from './environment'
import { findClaude, variable, type Environment, type Executable } from './executable'
import { explainFailure, LOGIN_HELP, RunStream, type Outcome } from './stream'

export const NOT_INSTALLED =
  'Claude Code is not installed on this computer, or Mamail cannot find it. Install it from https://code.claude.com, ' +
  'run "claude" once to log in, and restart Mamail.'

/** --permission-prompts is the newest flag used here. */
const OLDEST = [2, 1, 259] as const
const MAX_ERROR_TEXT = 20_000
const WINDOWS = process.platform === 'win32'

export interface RunOptions {
  systemPrompt: string
  /** Contains the owner's words, so it only goes in through stdin. */
  prompt: string
  access: AgentAccess
  maxTurns: number
  mcpUrl: string
  token: string
  timeoutMs: number
}

export interface Run {
  /** Never rejects. Settles once the process is gone and its files are deleted. */
  done: Promise<Outcome>
  kill: () => void
}

/** An own folder, only for this user, with an empty working directory inside. */
function createFolder(): { path: string; empty: string; remove: () => Promise<void> } {
  const path = mkdtempSync(join(tmpdir(), 'mamail-run-'))
  const empty = join(path, 'empty')
  mkdirSync(empty, { mode: 0o700 })
  const remove = (): Promise<void> =>
    rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  return { path, empty, remove }
}

function start({ file, args }: Executable, more: string[], cwd: string, env: Record<string, string>): ChildProcess {
  return spawn(file, [...args, ...more], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    // Its own process group, so that everything it starts can be stopped with it.
    detached: !WINDOWS,
    stdio: ['pipe', 'pipe', 'pipe']
  })
}

function killTree(child: ChildProcess, env: Environment): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (WINDOWS) {
    const taskkill = join(variable(env, 'SYSTEMROOT') ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
      if (error) child.kill('SIGKILL')
    })
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

/** Resolves with the exit code. Does not wait for ever on a pipe that some grandchild still holds. */
const ended = (child: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => {
    child.once('close', (code) => resolve(code))
    child.once('error', () => resolve(null))
    child.once('exit', (code) => setTimeout(() => resolve(code), 2000).unref())
  })

export function runArguments(files: { config: string; system: string }, options: Pick<RunOptions, 'access' | 'maxTurns'>): string[] {
  return [
    '--print',
    '--output-format', 'stream-json',
    '--verbose',
    // No user or project settings, hooks, plugins, skills or memory. Unlike --bare it keeps every way to log in, and
    // unlike --safe-mode it keeps the MCP server that is named here.
    '--restricted',
    '--disable-slash-commands',
    '--no-chrome',
    // No built-in tools at all, and no other MCP server.
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', files.config,
    // Mamail's tools run without asking; anything else is refused, because nobody is there to ask.
    '--allowedTools', claudeToolNames(options.access).join(','),
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--no-session-persistence',
    '--max-turns', String(options.maxTurns),
    '--system-prompt-file', files.system
  ]
}

/** Starts the owner's Claude Code with nothing but Mamail's tools. Its login is its own business. */
export function runClaude(program: Executable, source: Environment, options: RunOptions): Run {
  const folder = createFolder()
  let child: ChildProcess | undefined
  let killed = false
  const kill = (): void => {
    killed = true
    if (child) killTree(child, source)
  }

  const run = async (): Promise<Outcome> => {
    const files = { config: join(folder.path, 'mcp.json'), system: join(folder.path, 'system.txt') }
    const server = {
      type: 'http',
      url: options.mcpUrl,
      headers: { Authorization: `Bearer \${${TOKEN_VARIABLE}}` },
      alwaysLoad: true
    }
    writeFileSync(files.config, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: server } }), { mode: 0o600 })
    writeFileSync(files.system, options.systemPrompt, { mode: 0o600 })

    const env = { ...claudeEnvironment(source), [TOKEN_VARIABLE]: options.token }
    child = start(program, runArguments(files, options), folder.empty, env)
    const stream = new RunStream(kill)
    let errors = ''
    let failedToStart = false
    let timedOut = false
    child.on('error', () => {
      failedToStart = child!.pid === undefined
    })
    child.stdout!.on('data', (chunk: Buffer) => stream.write(chunk))
    child.stderr!.on('data', (chunk: Buffer) => {
      if (errors.length < MAX_ERROR_TEXT) errors += chunk.toString()
    })
    // It may be gone before it has read everything.
    child.stdin!.on('error', () => undefined)
    child.stdin!.end(options.prompt)

    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, options.timeoutMs)
    const code = await ended(child)
    clearTimeout(timer)
    stream.end()

    if (failedToStart) return { ok: false, error: 'Claude Code could not be started. Check that "claude" works in a terminal.' }
    if (stream.outcome) return stream.outcome
    if (timedOut) {
      const minutes = Math.max(1, Math.round(options.timeoutMs / 60_000))
      return { ok: false, error: `Claude took longer than ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} and was stopped.` }
    }
    if (killed) return { ok: false, error: 'The run was stopped.' }
    const reason = explainFailure(errors)
    return { ok: false, error: errors.trim() || code === null ? reason : `${reason} (Exit code ${code}.)` }
  }

  const done = run()
    .catch((): Outcome => ({ ok: false, error: 'Claude Code could not be started.' }))
    .finally(() => folder.remove())
  return { done, kill }
}

/** Output of a short command, or null when it fails to run. The exit code does not matter. */
async function capture(program: Executable, args: string[], source: Environment): Promise<string | null> {
  const folder = createFolder()
  try {
    const child = start(program, args, folder.empty, claudeEnvironment(source))
    let output = ''
    child.stdout!.on('data', (chunk: Buffer) => {
      if (output.length < MAX_ERROR_TEXT) output += chunk.toString()
    })
    child.stderr!.resume()
    child.stdin!.on('error', () => undefined)
    child.stdin!.end()
    const timer = setTimeout(() => killTree(child, source), 15_000)
    await ended(child)
    clearTimeout(timer)
    return child.pid === undefined ? null : output
  } finally {
    await folder.remove()
  }
}

function tooOld(version: string): boolean {
  const parts = version.split('.').map(Number)
  const at = OLDEST.findIndex((part, index) => parts[index] !== part)
  return at >= 0 && (parts[at] ?? 0) < OLDEST[at]!
}

/** `claude auth status` also prints the account. Only the yes or no is taken from it. */
function isLoggedIn(output: string | null): boolean | null {
  try {
    const { loggedIn } = JSON.parse(output ?? '') as { loggedIn?: unknown }
    return typeof loggedIn === 'boolean' ? loggedIn : null
  } catch {
    return null
  }
}

export async function claudeStatus(source: Environment): Promise<AgentStatus> {
  const program = findClaude(source)
  if (!program) return { installed: false, version: null, problem: NOT_INSTALLED }
  const [versionText, authText] = await Promise.all([
    capture(program, ['--version'], source),
    capture(program, ['auth', 'status', '--json'], source)
  ])
  const version = /\d+\.\d+\.\d+/.exec(versionText ?? '')?.[0] ?? null
  if (!version) {
    return { installed: true, version: null, problem: 'Claude Code does not start. Check that "claude" works in a terminal.' }
  }
  if (tooOld(version)) {
    return {
      installed: true,
      version,
      problem: `Mamail needs Claude Code ${OLDEST.join('.')} or newer. Run "claude update".`
    }
  }
  return { installed: true, version, problem: isLoggedIn(authText) === false ? LOGIN_HELP : null }
}
