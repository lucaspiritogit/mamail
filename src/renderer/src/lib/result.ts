import type { Result } from '@shared/types'

/** The contract says calls always resolve, but a broken IPC channel can still reject. */
export async function settle<T>(call: Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await call
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const PLAIN: [RegExp, string][] = [
  [/AUTHENTICATIONFAILED|invalid credentials|invalid login|\bauthentication failed/i,
    'The server did not accept this email and password. Check both, and use an app password if your provider requires one.'],
  [/ENOTFOUND|EAI_AGAIN|getaddrinfo/i,
    'The mail server could not be found. Check the server name and your internet connection.'],
  [/ECONNREFUSED/i, 'The mail server refused the connection. Check the server name, port and security setting.'],
  [/ETIMEDOUT|ESOCKETTIMEDOUT|timed? ?out/i,
    'The mail server took too long to answer. Check your connection, the server name and the port.'],
  [/ECONNRESET|EPIPE|socket hang up/i, 'The connection to the mail server was interrupted. Try again.'],
  [/self[- ]signed|certificate|CERT_/i,
    'The mail server’s security certificate could not be verified, so the connection was stopped.'],
  [/wrong version number|SSL routines|EPROTO/i,
    'A secure connection could not be set up. The port and the security setting probably do not match.']
]

/** Turns technical failures into plain language and leaves readable messages alone. */
export function plainError(error: string | null | undefined): string {
  const text = error?.trim()
  if (!text) return 'Something went wrong. Try again.'
  return PLAIN.find(([pattern]) => pattern.test(text))?.[1] ?? text
}
