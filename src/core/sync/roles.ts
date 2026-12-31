import type { ListResponse } from 'imapflow'
import type { FolderRole } from '@shared/types'

const SPECIAL_USE: Record<string, FolderRole> = {
  '\\sent': 'sent',
  '\\drafts': 'drafts',
  '\\archive': 'archive',
  '\\junk': 'junk',
  '\\trash': 'trash',
  '\\all': 'all'
}

/** Fallback for servers without SPECIAL-USE, on top of the names imapflow itself recognizes. */
const NAMES: Record<string, FolderRole> = {
  sent: 'sent',
  'sent items': 'sent',
  'sent mail': 'sent',
  'sent messages': 'sent',
  enviados: 'sent',
  drafts: 'drafts',
  draft: 'drafts',
  borradores: 'drafts',
  archive: 'archive',
  archives: 'archive',
  archivo: 'archive',
  junk: 'junk',
  'junk e-mail': 'junk',
  'junk email': 'junk',
  spam: 'junk',
  'bulk mail': 'junk',
  trash: 'trash',
  bin: 'trash',
  'deleted items': 'trash',
  'deleted messages': 'trash',
  papelera: 'trash'
}

export interface FolderEntry {
  path: string
  name: string
  role: FolderRole
}

/** Gmail shows these labels as folders, but they only repeat mail that is also in All Mail. */
const isVirtual = (flags: Set<string>): boolean => flags.has('\\flagged') || flags.has('\\important')

export function mapFolders(
  list: Pick<ListResponse, 'path' | 'name' | 'parentPath' | 'flags' | 'specialUse'>[],
  isGmail: boolean
): FolderEntry[] {
  const folders = list
    .map((entry) => ({ entry, flags: new Set([...entry.flags].map((flag) => flag.toLowerCase())) }))
    .filter(({ flags }) => !flags.has('\\noselect') && !flags.has('\\nonexistent') && !(isGmail && isVirtual(flags)))

  const roles = new Map<string, FolderRole>()
  const taken = new Set<FolderRole>()
  const claim = (path: string, role: FolderRole | undefined): void => {
    if (!role || taken.has(role) || roles.has(path)) return
    roles.set(path, role)
    taken.add(role)
  }

  // Strongest evidence first, so that a user folder called "Sent" cannot displace the real one.
  for (const { entry } of folders) if (entry.path.toUpperCase() === 'INBOX') claim(entry.path, 'inbox')
  for (const { entry, flags } of folders) for (const flag of flags) claim(entry.path, SPECIAL_USE[flag])
  for (const { entry } of folders) claim(entry.path, SPECIAL_USE[(entry.specialUse ?? '').toLowerCase()])
  for (const { entry } of folders) {
    if (entry.parentPath === '' || entry.parentPath.toUpperCase() === 'INBOX') {
      claim(entry.path, NAMES[entry.name.toLowerCase()])
    }
  }

  return folders.map(({ entry }) => ({
    path: entry.path,
    name: roles.get(entry.path) === 'inbox' ? 'Inbox' : entry.name,
    role: roles.get(entry.path) ?? 'other'
  }))
}
