import type { ActionResult, ActivityEntry, MessagePage } from '@shared/types'
import type { AgentService } from './agent/service'
import type { ApiHandlers } from './api'
import type { MailEngine } from './engine'
import {
  addAccountInput,
  applyActionInput,
  email,
  externalUrl,
  id,
  messageQuery,
  microsoftSignInInput,
  optionalId,
  searchInput,
  signInAgainInput,
  updatePasswordInput
} from './validate'

export interface HandlerDeps {
  engine: Pick<
    MailEngine,
    | 'discoverSettings'
    | 'addAccount'
    | 'signInWithMicrosoft'
    | 'confirmMicrosoftSignIn'
    | 'cancelMicrosoftSignIn'
    | 'signInAgain'
    | 'updatePassword'
    | 'removeAccount'
    | 'listAccounts'
    | 'listFolders'
    | 'listMessages'
    | 'getMessage'
    | 'syncNow'
    | 'applyAction'
    | 'undoAction'
    | 'listActivity'
    | 'searchMessages'
  >
  /** Validates its own arguments. */
  agents: Pick<
    AgentService,
    'listConnections' | 'createConnection' | 'revokeConnection' | 'getStatus' | 'startRun' | 'cancelRun' | 'listRuns'
  >
  /** Gets a checked http, https or mailto link. */
  openExternal: (url: string) => Promise<void>
}

/** Every method of the contract, for the person at the keyboard. Agents come in through src/mcp instead. */
export function createHandlers({ engine, agents, openExternal }: HandlerDeps): ApiHandlers {
  const user = { kind: 'user' } as const
  return {
    discoverSettings: (value) => engine.discoverSettings(email(value)),
    addAccount: (value) => engine.addAccount(addAccountInput(value)),
    signInWithMicrosoft: (value) => engine.signInWithMicrosoft(microsoftSignInInput(value)),
    confirmMicrosoftSignIn: () => engine.confirmMicrosoftSignIn(),
    cancelMicrosoftSignIn: () => engine.cancelMicrosoftSignIn(),
    signInAgain: (value) => engine.signInAgain(signInAgainInput(value)),
    updatePassword: (value) => engine.updatePassword(updatePasswordInput(value)),
    removeAccount: (value) => engine.removeAccount(id(value)),
    listAccounts: () => engine.listAccounts(),
    listFolders: () => engine.listFolders(),
    listMessages: (value) => engine.listMessages(messageQuery(value)),
    getMessage: (value) => engine.getMessage(id(value)),
    syncNow: (value) => engine.syncNow(optionalId(value)),
    applyAction: (value): Promise<ActionResult> => engine.applyAction(applyActionInput(value), user),
    undoAction: (value): Promise<ActionResult> => engine.undoAction(id(value), user),
    listActivity: (): ActivityEntry[] => engine.listActivity(),
    searchMessages: (value): MessagePage => engine.searchMessages(searchInput(value)),
    listAgentConnections: () => agents.listConnections(),
    createAgentConnection: (value) => agents.createConnection(value),
    revokeAgentConnection: async (value) => {
      await agents.revokeConnection(value)
      return null
    },
    getAgentStatus: () => agents.getStatus(),
    startAgentRun: (value) => agents.startRun(value),
    cancelAgentRun: async (value) => {
      await agents.cancelRun(value)
      return null
    },
    listAgentRuns: () => agents.listRuns(),
    openExternal: async (value) => {
      await openExternal(externalUrl(value))
      return null
    }
  }
}
