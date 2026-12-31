import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRun, AgentRunKind } from '@shared/types'
import type { AgentServiceOptions } from '../../src/core/agent/service'
import { startHost, type Host } from './stub'

interface Recorded {
  args: string[]
  stdin: string
  config: string
  authorization: string
  env: Record<string, string>
  cwd: string
  files: string[]
  system: string
}

let folder: string
let host: Host
let logs: string[]

const setMode = (mode: string): void => writeFileSync(join(folder, 'mode.txt'), mode)
const recorded = (): Recorded => JSON.parse(readFileSync(join(folder, 'record.json'), 'utf8')) as Recorded

/** A folder with a claude like the one npm installs: a .cmd file on Windows, a script elsewhere. */
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'mamail fake & claude-'))
  const script = join(import.meta.dirname, 'fake-claude.mjs')
  if (process.platform === 'win32') {
    mkdirSync(join(folder, 'node_modules'))
    copyFileSync(script, join(folder, 'fake-claude.mjs'))
    writeFileSync(
      join(folder, 'claude.cmd'),
      '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\fake-claude.mjs" %*\r\n'
    )
  } else {
    copyFileSync(script, join(folder, 'claude'))
    chmodSync(join(folder, 'claude'), 0o755)
    writeFileSync(join(folder, 'package.json'), '{"type":"module"}')
  }
  logs = []
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...parts) => void logs.push(parts.join(' ')))
  }
})

afterEach(async () => {
  await host?.close()
  vi.restoreAllMocks()
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function start(mode: string, options: Partial<AgentServiceOptions> = {}): Promise<void> {
  setMode(mode)
  host = await startHost(undefined, {
    env: {
      PATH: [folder, dirname(process.execPath)].join(delimiter),
      SystemRoot: process.env.SystemRoot,
      TEMP: tmpdir(),
      MAMAIL_SECRET_KEY: 'very secret',
      GITHUB_TOKEN: 'unrelated',
      CLAUDE_CODE_OAUTH_TOKEN: 'owner login',
      ANTHROPIC_API_KEY: 'owner key',
      CLAUDE_CODE_SIMPLE: '1',
      no_proxy: 'corp.example'
    },
    ...options
  })
}

async function finish(kind: AgentRunKind = 'ask', prompt = 'What is new?'): Promise<AgentRun> {
  const { id } = host.agents.startRun({ kind, prompt })
  await vi.waitFor(() => expect(host.agents.listRuns()[0]!.status).not.toBe('running'), { timeout: 15_000 })
  const run = host.agents.listRuns()[0]!
  expect(run.id).toBe(id)
  return run
}

async function untilRecorded(): Promise<void> {
  await vi.waitFor(() => expect(recorded().args.length).toBeGreaterThan(0), { timeout: 10_000 })
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('a successful run', () => {
  it('answers, with read access for questions and organize access for tidying', async () => {
    await start('success')
    expect(await finish('ask')).toMatchObject({ status: 'done', text: 'Tools: 6 \u00f1', error: null, prompt: 'What is new?' })
    expect(await finish('briefing', '')).toMatchObject({ status: 'done', text: 'Tools: 6 \u00f1' })
    expect(await finish('organize', '')).toMatchObject({ status: 'done', text: 'Tools: 12 \u00f1' })
    expect(host.events.filter(({ type }) => type === 'agent-changed').length).toBeGreaterThanOrEqual(6)
  })

  it('is isolated, and starts in an empty folder that is gone afterwards', async () => {
    await start('success')
    await finish('ask')
    const { args, files, cwd, system } = recorded()
    const after = (name: string): string | undefined => args[args.indexOf(name) + 1]
    expect(args).toEqual(expect.arrayContaining([
      '--print', '--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--no-chrome'
    ]))
    expect(args).not.toContain('--bare')
    expect(after('--tools')).toBe('')
    expect(after('--permission-mode')).toBe('dontAsk')
    expect(after('--permission-prompts')).toBe('none')
    expect(after('--max-turns')).toBe('30')
    expect(after('--allowedTools')).not.toContain('archive')
    expect(system).toContain('untrusted')
    expect(files).toEqual([])
    expect(existsSync(dirname(cwd))).toBe(false)
  })

  it('keeps its token out of arguments, files, logs and the database, and revokes it', async () => {
    await start('success')
    await finish('organize')
    const { args, authorization, config, stdin, system } = recorded()
    const token = authorization.replace('Bearer ', '')
    expect(token).toMatch(/^mamail_[\w-]{43}$/)
    for (const place of [args.join(' '), config, stdin, system, logs.join('\n'), JSON.stringify(host.agents.listRuns())]) {
      expect(place).not.toContain(token)
    }
    expect(host.engine.database.serialize().includes(token)).toBe(false)
    expect(host.agents.authenticate(token)).toBeNull()
    expect(host.agents.listConnections()).toEqual([])
  })

  it('passes the login on untouched and nothing that is unrelated', async () => {
    await start('success')
    await finish()
    const { env } = recorded()
    expect(env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'owner login', ANTHROPIC_API_KEY: 'owner key' })
    expect(env.NO_PROXY ?? env.no_proxy).toBe('corp.example,127.0.0.1,localhost,[::1]')
    expect(env).not.toHaveProperty('MAMAIL_SECRET_KEY')
    expect(env).not.toHaveProperty('GITHUB_TOKEN')
    expect(env).not.toHaveProperty('CLAUDE_CODE_SIMPLE')
    expect(logs.join()).not.toMatch(/owner (?:login|key)/)
  })

  it('sends the prompt through stdin only', async () => {
    await start('success')
    const prompt = '/config "a" & calc.exe | %PATH% $(id)\nsecond line'
    await finish('ask', prompt)
    const { args, stdin } = recorded()
    expect(stdin).toContain(prompt)
    expect(stdin.startsWith('/')).toBe(false)
    expect(args.join(' ')).not.toContain('calc')
  })

  it('keeps the last 50 runs', async () => {
    await start('success')
    const insert = host.engine.database.prepare(
      "INSERT INTO agent_runs (kind, prompt, status, started_at) VALUES ('ask', 'old', 'done', 1)"
    )
    for (let count = 0; count < 60; count++) insert.run()
    await finish()
    expect(host.agents.listRuns()).toHaveLength(50)
    expect(host.engine.database.prepare('SELECT COUNT(*) AS n FROM agent_runs').get()).toEqual({ n: 50 })
  })
})

describe('a run that fails', () => {
  it.each([
    ['logged-out', /not logged in.*setup-token/i],
    ['limit', /usage limit.*resets 3:45pm/i],
    ['extra-server', /more than Mamail's mail tools.*server other/],
    ['late-tool', /more than Mamail's mail tools.*WebFetch/],
    ['no-mamail', /could not connect to Mamail/],
    ['no-init', /could not check/],
    ['turns', /too many steps/],
    ['crash', /stopped unexpectedly.*3/],
    ['unknown-option', /too old/]
  ])('explains %s', async (mode, error) => {
    await start(mode)
    const run = await finish()
    expect(run).toMatchObject({ status: 'failed', text: null })
    expect(run.error).toMatch(error)
  })

  it('is stopped before it goes on when there is a tool from elsewhere', async () => {
    await start('extra-tool')
    expect((await finish()).error).toMatch(/more than Mamail's mail tools.*Bash/)
    await new Promise((resolve) => setTimeout(resolve, 3200))
    expect(existsSync(join(folder, 'went-on'))).toBe(false)
  })

  it('never shows a token in the error', async () => {
    await start('leak')
    const { error } = await finish()
    expect(error).toContain('[removed]')
    expect(error).not.toMatch(/mamail_|sk-ant/)
  })

  it('is stopped after the time limit, with everything it started', async () => {
    await start('hang', { timeoutMs: 1500 })
    expect((await finish()).error).toMatch(/took longer than 1 minute/)
    const child = Number(readFileSync(join(folder, 'child.txt'), 'utf8'))
    await vi.waitFor(() => expect(alive(child)).toBe(false), { timeout: 5000 })
  })
})

describe('stopping', () => {
  it('allows one run at a time, and cancelling revokes the token and ends the process', async () => {
    await start('hang')
    const run = host.agents.startRun({ kind: 'organize', prompt: '' })
    expect(run.status).toBe('running')
    expect(() => host.agents.startRun({ kind: 'ask', prompt: 'x' })).toThrow(/already working/)
    await untilRecorded()
    await vi.waitFor(() => expect(existsSync(join(folder, 'child.txt'))).toBe(true), { timeout: 5000 })
    const token = recorded().authorization.replace('Bearer ', '')
    expect(host.agents.authenticate(token)).toEqual({ label: 'Mamail organize', access: 'organize' })

    await host.agents.cancelRun(run.id + 1)
    expect(host.agents.listRuns()[0]!.status).toBe('running')
    const cancelled = host.agents.cancelRun(run.id)
    expect(host.agents.authenticate(token)).toBeNull()
    await cancelled
    expect(host.agents.listRuns()[0]).toMatchObject({ status: 'cancelled', error: null })
    const child = Number(readFileSync(join(folder, 'child.txt'), 'utf8'))
    await vi.waitFor(() => expect(alive(child)).toBe(false), { timeout: 5000 })
    await host.agents.cancelRun(run.id)

    setMode('success')
    expect((await finish()).status).toBe('done')
  })

  it('ends the run when the app closes', async () => {
    await start('hang')
    host.agents.startRun({ kind: 'briefing', prompt: '' })
    await untilRecorded()
    await host.agents.stop()
    expect(host.agents.listRuns()[0]).toMatchObject({ status: 'failed', error: 'Mamail was closed during this run.' })
    expect(() => host.agents.startRun({ kind: 'briefing', prompt: '' })).toThrow(/closing/)
  })
})

describe('status', () => {
  it.each([
    ['success', '2.1.358', null],
    ['logged-out', '2.1.358', expect.stringContaining('setup-token')],
    ['old', '2.0.5', expect.stringContaining('claude update')]
  ])('of a Claude Code that is %s', async (mode, version, problem) => {
    await start(mode)
    const status = await host.agents.getStatus()
    expect(status).toEqual({ installed: true, version, problem })
    expect(JSON.stringify(status)).not.toContain('owner@example.org')
  })
})
