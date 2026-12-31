import { createApp, loopbackOrigins } from './app'
import { DEFAULT_PORT } from './config'
import { listen } from './listen'

const PORTS = Array.from({ length: 20 }, (_, i) => DEFAULT_PORT + i)

export interface McpServer {
  url: string
  close: () => Promise<void>
}

/** For the desktop app: /mcp and nothing else, reachable from this computer only. */
export async function startMcpServer(
  mcp: (request: Request) => Promise<Response>,
  ports: number[] = PORTS
): Promise<McpServer> {
  let origins: string[] = []
  const { port, close } = await listen(createApp({ origins: () => [...origins], mcp }), '127.0.0.1', ports)
  origins = loopbackOrigins(port)
  return { url: `http://127.0.0.1:${port}/mcp`, close }
}
