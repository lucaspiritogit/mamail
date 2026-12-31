import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import Database from 'better-sqlite3'
import type { ActivityEntry, ApplyActionInput, MailEvent, MessageDetail, MessagePage } from '@shared/types'
import type { AgentMail } from '../../src/core/agent/access'
import { AgentService, type AgentServiceOptions } from '../../src/core/agent/service'
import { migrate } from '../../src/core/db/migrations'
import { UserError } from '../../src/core/user-error'
import { createMcpHandler } from '../../src/mcp/handler'

export const message = (id: number, overrides: Partial<MessageDetail> = {}): MessageDetail => ({
  id,
  accountId: 1,
  folderId: 1,
  subject: `Subject ${id}`,
  fromName: 'Ana',
  fromAddress: 'ana@example.org',
  date: Date.UTC(2026, 0, 1) + id * 1000,
  snippet: `Preview ${id}`,
  seen: false,
  flagged: false,
  hasAttachments: false,
  to: [{ name: 'Me', address: 'me@example.org' }],
  cc: [],
  html: null,
  text: `Text ${id}`,
  attachments: [],
  ...overrides
})

/** Fake mail, and a record of the changes that were asked for. */
export class StubEngine implements AgentMail {
  readonly database = new Database(':memory:')
  readonly applied: { input: ApplyActionInput; actor: ActivityEntry['actor'] }[] = []
  readonly undone: number[] = []
  activity: ActivityEntry[] = []

  constructor(public messages: MessageDetail[] = [message(3), message(2), message(1)]) {
    migrate(this.database)
  }

  listAccounts(): ReturnType<AgentMail['listAccounts']> {
    return [
      {
        id: 1, email: 'me@example.org', label: 'Me', provider: 'generic', signIn: 'password', color: '#fff',
        senderName: '', sending: 'no-server', smtp: null,
        status: 'idle', lastError: 'secret server detail', lastSyncAt: 1000
      }
    ]
  }

  listFolders(): ReturnType<AgentMail['listFolders']> {
    return Array.from({ length: 250 }, (_, index) => ({
      id: index + 1, accountId: index < 240 ? 1 : 2, path: `F${index}`, name: `F${index}`,
      role: index === 0 ? ('inbox' as const) : ('other' as const), unread: 0
    }))
  }

  private page(messages: MessageDetail[], limit: number, before?: { id: number }): MessagePage {
    const rest = messages.filter(({ id }) => !before || id < before.id)
    const found = rest.slice(0, limit)
    const last = found.at(-1)
    return { messages: found, next: last && rest.length > limit ? { date: last.date, id: last.id } : null }
  }

  listMessages: AgentMail['listMessages'] = ({ limit, before }) => this.page(this.messages, limit, before)
  searchMessages: AgentMail['searchMessages'] = ({ text, limit, before }) =>
    this.page(this.messages.filter(({ subject }) => subject.includes(text)), limit, before)
  listActivity: AgentMail['listActivity'] = () => this.activity

  async getMessage(id: number): Promise<MessageDetail> {
    const found = this.messages.find((entry) => entry.id === id)
    if (id === 666) throw new Error('internal detail about ana@example.org')
    if (!found) throw new UserError('This message no longer exists.')
    return found
  }

  async applyAction(input: ApplyActionInput, actor: ActivityEntry['actor']): ReturnType<AgentMail['applyAction']> {
    this.applied.push({ input, actor })
    return { activityId: this.applied.length, changed: input.messageIds.length, failed: [] }
  }

  async undoAction(id: number): ReturnType<AgentMail['undoAction']> {
    this.undone.push(id)
    return { activityId: null, changed: 1, failed: [] }
  }
}

export interface Host {
  engine: StubEngine
  agents: AgentService
  events: MailEvent[]
  url: string
  close: () => Promise<void>
}

/** The MCP endpoint behind a real HTTP server, like in the app. */
export async function startHost(
  engine = new StubEngine(),
  options: Partial<AgentServiceOptions> = {}
): Promise<Host> {
  const events: MailEvent[] = []
  let url = ''
  const agents = new AgentService({ engine, onEvent: (event) => events.push(event), mcpUrl: () => url, ...options })
  const handle = createMcpHandler({ engine, agents })
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(chunk as Buffer)
    const abort = new AbortController()
    outgoing.on('close', () => abort.abort())
    const response = await handle(
      new Request(url, {
        method: incoming.method!,
        headers: Object.entries(incoming.headers).map(([name, value]) => [name, String(value)] as [string, string]),
        signal: abort.signal,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {})
      })
    )
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    try {
      for await (const chunk of response.body ?? []) outgoing.write(chunk)
    } catch {
      // The client went away.
    }
    outgoing.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  return {
    engine,
    agents,
    events,
    url,
    close: async () => {
      await agents.stop()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      engine.database.close()
    }
  }
}
