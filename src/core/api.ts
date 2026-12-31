import type { ApiMethod, Result } from '@shared/types'
import { CredentialError } from './credentials'
import { UserError } from './user-error'

/** Each handler validates its one untrusted argument and runs the method. */
export type ApiHandlers = Record<ApiMethod, (argument: unknown) => unknown>

const toMessage = (error: unknown): string =>
  error instanceof UserError || error instanceof CredentialError
    ? error.message
    : 'Something went wrong. Please try again.'

/** The one way into the core for IPC and HTTP. Never rejects. */
export async function dispatch(handlers: ApiHandlers, method: ApiMethod, argument: unknown): Promise<Result<unknown>> {
  try {
    return { ok: true, value: await handlers[method](argument) }
  } catch (error) {
    // Only the type: a message could contain addresses or other mail data.
    if (!(error instanceof UserError)) console.error(`${method} failed:`, (error as Error)?.name)
    return { ok: false, error: toMessage(error) }
  }
}
