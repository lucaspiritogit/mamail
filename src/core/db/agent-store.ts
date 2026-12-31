import type { Database } from 'better-sqlite3'
import type { AgentAccess, AgentConnection, AgentRun, AgentRunKind } from '@shared/types'

const KEEP_RUNS = 50

const CONNECTION = 'id, label, access, created_at AS createdAt, last_used_at AS lastUsedAt'
const RUN = 'id, kind, prompt, status, started_at AS startedAt, finished_at AS finishedAt, text, error'

/** Agent connections and runs. Tokens only ever arrive here as hashes, and those of runs never do. */
export class AgentStore {
  constructor(private readonly db: Database) {}

  listConnections(): AgentConnection[] {
    return this.db.prepare(`SELECT ${CONNECTION} FROM agent_connections ORDER BY id`).all() as AgentConnection[]
  }

  addConnection(label: string, access: AgentAccess, tokenHash: Buffer, now: number): AgentConnection {
    return this.db
      .prepare(
        `INSERT INTO agent_connections (label, access, token_hash, created_at) VALUES (?, ?, ?, ?) RETURNING ${CONNECTION}`
      )
      .get(label, access, tokenHash, now) as AgentConnection
  }

  findConnection(tokenHash: Buffer): AgentConnection | undefined {
    return this.db.prepare(`SELECT ${CONNECTION} FROM agent_connections WHERE token_hash = ?`).get(tokenHash) as
      | AgentConnection
      | undefined
  }

  touchConnection(id: number, now: number): void {
    this.db.prepare('UPDATE agent_connections SET last_used_at = ? WHERE id = ?').run(now, id)
  }

  removeConnection(id: number): boolean {
    return this.db.prepare('DELETE FROM agent_connections WHERE id = ?').run(id).changes > 0
  }

  listRuns(): AgentRun[] {
    return this.db.prepare(`SELECT ${RUN} FROM agent_runs ORDER BY id DESC LIMIT ${KEEP_RUNS}`).all() as AgentRun[]
  }

  addRun(kind: AgentRunKind, prompt: string, now: number): AgentRun {
    return this.db.transaction(() => {
      const run = this.db
        .prepare(`INSERT INTO agent_runs (kind, prompt, status, started_at) VALUES (?, ?, 'running', ?) RETURNING ${RUN}`)
        .get(kind, prompt, now) as AgentRun
      this.db
        .prepare(`DELETE FROM agent_runs WHERE id NOT IN (SELECT id FROM agent_runs ORDER BY id DESC LIMIT ${KEEP_RUNS})`)
        .run()
      return run
    })()
  }

  finishRun(id: number, result: Pick<AgentRun, 'status' | 'text' | 'error'>, now: number): void {
    this.db
      .prepare('UPDATE agent_runs SET status = ?, text = ?, error = ?, finished_at = ? WHERE id = ?')
      .run(result.status, result.text, result.error, now, id)
  }

  /** For runs that were cut off because the app or the computer stopped. */
  failRunning(error: string, now: number): void {
    this.db
      .prepare("UPDATE agent_runs SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running'")
      .run(error, now)
  }
}
