import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_METHODS } from '@shared/types'
import { createHandlers, type HandlerDeps } from '../../src/core/handlers'
import { readMode, saveMode, serverOrigin } from '../../src/main/settings'
import { startMcpServer } from '../../src/server/mcp-only'
import { tempDir } from '../core/helpers'
import { ask } from './helpers'

describe('MCP only', () => {
  it('has /mcp for this computer and nothing else', async () => {
    const mcp = vi.fn(async (request: Request) => Response.json({ body: await request.text() }))
    const { url, close } = await startMcpServer(mcp, [0])
    const port = Number(new URL(url).port)
    const post = (path: string, headers: Record<string, string> = {}, body = '{}') =>
      ask(port, path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })

    expect(url).toBe(`http://127.0.0.1:${port}/mcp`)
    expect((await post('/mcp')).json).toEqual({ body: '{}' })
    expect((await post('/mcp', { origin: `http://127.0.0.1:${port}` })).status).toBe(200)
    expect((await post('/mcp', { origin: 'https://evil.test' })).status).toBe(403)
    expect((await post('/mcp', { host: `evil.test:${port}` })).status).toBe(403)
    // Only announced: the server hangs up without reading it, which can cut off a client that is still sending.
    expect((await post('/mcp', { 'content-length': String(2 * 1024 * 1024) }, '')).status).toBe(413)
    expect(mcp).toHaveBeenCalledTimes(2)
    for (const path of ['/', '/index.html', '/healthz', '/api/session', '/api/events']) {
      expect((await ask(port, path)).status).toBe(404)
    }
    for (const method of [...API_METHODS, 'login', 'setup']) expect((await post(`/api/${method}`)).status).toBe(404)
    await close()
  })

  it('takes the next port when one is in use, and fails cleanly when none is free', async () => {
    const other = createServer()
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const { port } = other.address() as AddressInfo
    const { url, close } = await startMcpServer(async () => new Response(), [port, 0])
    expect(Number(new URL(url).port)).not.toBe(port)
    await expect(startMcpServer(async () => new Response(), [port])).rejects.toMatchObject({ code: 'EADDRINUSE' })
    await close()
    await new Promise((resolve) => other.close(resolve))
  })
})

it('has a handler for every method of the contract', () => {
  const handlers = createHandlers({ engine: {}, agents: {}, openExternal: async () => {} } as unknown as HandlerDeps)
  expect(Object.keys(handlers).sort()).toEqual([...API_METHODS].sort())
})

describe('where the mail lives', () => {
  let dir: ReturnType<typeof tempDir>
  let file: string
  beforeEach(() => {
    dir = tempDir()
    file = join(dir.path, 'settings.json')
  })
  afterEach(() => dir.remove())

  it('is this computer unless a valid server was chosen', () => {
    expect(readMode(file)).toEqual({ kind: 'local' })
    for (const content of ['', '{', 'null', '{}', '{"server":5}', '{"server":"http://mail.example.com"}', '{"server":"file:///x"}']) {
      writeFileSync(file, content)
      expect(readMode(file)).toEqual({ kind: 'local' })
    }
    saveMode(file, { kind: 'server', origin: 'https://mail.example.com' })
    expect(readMode(file)).toEqual({ kind: 'server', origin: 'https://mail.example.com' })
    saveMode(file, { kind: 'local' })
    expect(readMode(file)).toEqual({ kind: 'local' })
  })

  it('needs https, except on this computer', () => {
    expect(serverOrigin(' mail.example.com ')).toBe('https://mail.example.com')
    expect(serverOrigin('https://mail.example.com:8443/')).toBe('https://mail.example.com:8443')
    expect(serverOrigin('http://localhost:8425')).toBe('http://localhost:8425')
    expect(serverOrigin('http://127.0.0.1:8425')).toBe('http://127.0.0.1:8425')
    for (const bad of [
      '', 'http://mail.example.com', 'http://127.evil.test', 'http://localhost.evil.test', 'file:///c:/x',
      'javascript:alert(1)', 'https://user:pass@example.com', 'https://example.com/path', 'https://example.com/?a'
    ]) {
      expect(serverOrigin(bad), bad).toBeNull()
    }
  })
})
