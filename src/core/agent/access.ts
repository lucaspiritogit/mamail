import type {
  Account,
  ActionResult,
  ActivityEntry,
  AgentAccess,
  ApplyActionInput,
  Folder,
  MessageDetail,
  MessagePage,
  MessageQuery,
  SearchInput
} from '@shared/types'

/** The part of MailEngine that agents get. Sending, accounts, passwords and settings are not in it on purpose. */
export interface AgentMail {
  listAccounts(): Account[]
  listFolders(): Folder[]
  listMessages(query: MessageQuery): MessagePage
  searchMessages(input: SearchInput): MessagePage
  getMessage(messageId: number): Promise<MessageDetail>
  listActivity(): ActivityEntry[]
  applyAction(input: ApplyActionInput, actor: ActivityEntry['actor']): Promise<ActionResult>
  undoAction(activityId: number, actor: ActivityEntry['actor']): Promise<ActionResult>
}

export interface AgentIdentity {
  label: string
  access: AgentAccess
}

export const MCP_SERVER_NAME = 'mamail'

export const READ_TOOLS = [
  'list_accounts', 'list_folders', 'list_messages', 'search_messages', 'read_message', 'list_activity'
] as const

export const ORGANIZE_TOOLS = [
  'mark_messages', 'star_messages', 'archive_messages', 'move_messages', 'trash_messages', 'undo_activity'
] as const

export type AgentTool = (typeof READ_TOOLS)[number] | (typeof ORGANIZE_TOOLS)[number]

/** The names under which Claude Code lists the tools of this access level. */
export const claudeToolNames = (access: AgentAccess): string[] =>
  [...READ_TOOLS, ...(access === 'organize' ? ORGANIZE_TOOLS : [])].map((name) => `mcp__${MCP_SERVER_NAME}__${name}`)
