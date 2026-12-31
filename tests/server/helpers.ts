import { mkdirSync, writeFileSync } from 'node:fs'
import { request, type IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import type { EngineOptions } from '../../src/core/engine'
import type { ServerConfig } from '../../src/server/config'
import { startServer, type RunningServer } from '../../src/server/server'
import { tempDir } from '../core/helpers'

export const PASSWORD = 'correct horse battery'

export interface Answer {
  status: number
  headers: IncomingHttpHeaders
  text: string
  json: any
}

export interface Ask {
  method?: string
  headers?: Record<string, string>
  body?: string
}

/** Plain HTTP, because fetch does not let a test set headers such as Host. */
export const ask = (port: number, path: string, { method = 'GET', headers = {}, body }: Ask = {}): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const all = { host: `127.0.0.1:${port}`, ...headers }
    const sent = request({ host: '127.0.0.1', port, path, method, headers: all, agent: false }, (response) => {
      let text = ''
      response.setEncoding('utf8').on('data', (chunk) => (text += chunk))
      response.on('end', () => {
        let json: unknown = null
        try {
          json = JSON.parse(text)
        } catch {
          // Not every answer is JSON.
        }
        resolve({ status: response.statusCode!, headers: response.headers, text, json })
      })
    })
    sent.on('error', reject)
    sent.end(body)
  })

export const testConfig = (dataDir: string, change: Partial<ServerConfig> = {}): ServerConfig => ({
  dataDir, host: '127.0.0.1', port: 0, publicUrl: null, trustedProxies: null, secretKey: null,
  allowPrivateImap: false, insecure: false, ...change
})

export interface TestServer {
  server: RunningServer
  dir: string
  /** Like the web client: same origin, JSON, and the cookie from the last login. */
  post: (path: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer>
  get: (path: string, headers?: Record<string, string>) => Promise<Answer>
  cookie: () => string
  setUp: () => Promise<void>
  stop: () => Promise<void>
}

export async function testServer(
  change: Partial<ServerConfig> = {},
  engine: Partial<EngineOptions> = {}
): Promise<TestServer> {
  const dir = tempDir()
  const webDir = join(dir.path, 'web')
  mkdirSync(join(webDir, 'assets'), { recursive: true })
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Mamail</title>')
  writeFileSync(join(webDir, 'assets', 'app-1234.js'), 'console.log(1)')
  writeFileSync(join(webDir, 'assets', 'app-1234.js.map'), '{}')
  const server = await startServer(testConfig(join(dir.path, 'data'), change), { webDir, warn: () => {}, engine })
  const origin = change.publicUrl?.origin ?? `http://127.0.0.1:${server.port}`
  const host = new URL(origin).host
  let cookie = ''
  const get: TestServer['get'] = (path, headers) => ask(server.port, path, { headers: { host, cookie, ...headers } })
  const post: TestServer['post'] = async (path, body = {}, headers) => {
    const answer = await ask(server.port, path, {
      method: 'POST',
      headers: { host, origin, 'content-type': 'application/json', cookie, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    })
    const set = answer.headers['set-cookie']?.[0]
    if (set) cookie = set.split(';')[0]!
    return answer
  }
  return {
    server,
    dir: dir.path,
    get,
    post,
    cookie: () => cookie,
    setUp: async () => {
      const answer = await post('/api/setup', { setupCode: server.setupCode, password: PASSWORD })
      if (answer.status !== 200) throw new Error(`Setup failed: ${answer.text}`)
    },
    stop: async () => {
      await server.close()
      dir.remove()
    }
  }
}
