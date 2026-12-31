import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentService } from '../../src/core/agent/service'
import { UserError } from '../../src/core/user-error'
import { StubEngine } from './stub'

let engine: StubEngine
let agents: AgentService
let events: number

const create = (options = {}): AgentService =>
  new AgentService({ engine, onEvent: () => events++, mcpUrl: () => 'http://127.0.0.1:1/mcp', env: {}, ...options })

beforeEach(() => {
  events = 0
  engine = new StubEngine()
  agents = create()
})
afterEach(() => {
  vi.useRealTimers()
  engine.database.close()
})

describe('connections', () => {
  it('shows a random token once and stores only its hash', () => {
    const first = agents.createConnection({ label: ' Laptop ', access: 'read' })
    const second = agents.createConnection({ label: 'Desk', access: 'organize' })
    expect(first.token).toMatch(/^mamail_[\w-]{43}$/)
    expect(second.token).not.toBe(first.token)
    expect(first.url).toBe('http://127.0.0.1:1/mcp')
    expect(first.connection).toMatchObject({ label: 'Laptop', access: 'read', lastUsedAt: null })
    expect(agents.listConnections().map(({ label }) => label)).toEqual(['Laptop', 'Desk'])
    expect(JSON.stringify(agents.listConnections())).not.toContain(first.token)
    const file = engine.database.serialize()
    expect(file.includes(first.token)).toBe(false)
    expect(file.includes(first.token.slice(7))).toBe(false)
    expect(events).toBe(2)
  })

  it('authenticates only valid tokens, and stops at once when revoked', () => {
    const { token, connection } = agents.createConnection({ label: 'Laptop', access: 'organize' })
    expect(agents.authenticate(token)).toEqual({ label: 'Laptop', access: 'organize' })
    for (const wrong of ['', 'x', token.slice(0, -1), `${token}a`, token.toUpperCase(), `mamail_${'a'.repeat(43)}`]) {
      expect(agents.authenticate(wrong)).toBeNull()
    }
    agents.revokeConnection(connection.id)
    expect(agents.authenticate(token)).toBeNull()
    expect(() => agents.revokeConnection(connection.id)).toThrow(UserError)
  })

  it('updates the time of last use at most once a minute', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    const { token } = agents.createConnection({ label: 'Laptop', access: 'read' })
    const lastUsed = (): number | null => agents.listConnections()[0]!.lastUsedAt
    agents.authenticate(token)
    expect(lastUsed()).toBe(1_000_000)
    vi.setSystemTime(1_059_000)
    agents.authenticate(token)
    expect(lastUsed()).toBe(1_000_000)
    vi.setSystemTime(1_060_000)
    agents.authenticate(token)
    expect(lastUsed()).toBe(1_060_000)
  })

  it('refuses bad input and names that would be confused', () => {
    agents.createConnection({ label: 'Laptop', access: 'read' })
    for (const input of [
      null, 'x', {}, { label: '', access: 'read' }, { label: 'a'.repeat(61), access: 'read' },
      { label: 'a\nb', access: 'read' }, { label: 'a', access: 'admin' }, { label: 'laptop', access: 'read' },
      { label: 'Mamail Organize', access: 'read' }
    ]) {
      expect(() => agents.createConnection(input), JSON.stringify(input)).toThrow(UserError)
    }
    expect(() => agents.revokeConnection('1')).toThrow(UserError)
  })
})

describe('stored runs', () => {
  const insert = (status: string): void => {
    engine.database
      .prepare("INSERT INTO agent_runs (kind, prompt, status, started_at) VALUES ('ask', 'x', ?, 1)")
      .run(status)
  }

  it('marks runs as failed that an app exit cut off', () => {
    insert('done')
    insert('running')
    const [cut, done] = create().listRuns()
    expect(cut).toMatchObject({ status: 'failed', error: 'Mamail was closed during this run.' })
    expect(cut!.finishedAt).not.toBeNull()
    expect(done!.status).toBe('done')
  })

  it('refuses bad input, and says when Claude Code is not installed', async () => {
    for (const input of [
      null, { kind: 'delete', prompt: '' }, { kind: 'toString', prompt: '' }, { kind: 'ask', prompt: ' ' },
      { kind: 'ask' }, { kind: 'briefing', prompt: 'x'.repeat(4001) }
    ]) {
      expect(() => agents.startRun(input), JSON.stringify(input)).toThrow(UserError)
    }
    expect(() => agents.startRun({ kind: 'briefing', prompt: '' })).toThrow(/not installed/)
    expect(agents.listRuns()).toEqual([])
    expect(await agents.getStatus()).toEqual({
      installed: false, version: null, problem: expect.stringContaining('not installed')
    })
  })
})
