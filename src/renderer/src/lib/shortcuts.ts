export type Command =
  | 'next' | 'previous' | 'archive' | 'trash' | 'star' | 'unread' | 'move' | 'select' | 'undo' | 'search' | 'help' | 'clear'
  | 'compose' | 'reply' | 'reply-all' | 'forward'

const KEYS: Record<string, Command> = {
  j: 'next', k: 'previous', e: 'archive', '#': 'trash', Delete: 'trash', s: 'star', u: 'unread', m: 'move', x: 'select',
  c: 'compose', r: 'reply', a: 'reply-all', f: 'forward', z: 'undo', '/': 'search', '?': 'help', Escape: 'clear'
}

export const SHORTCUTS: [keys: string[], meaning: string][] = [
  [['j', 'k'], 'Next or previous message'],
  [['c'], 'Write a mail'],
  [['r', 'a'], 'Reply, or reply to all'],
  [['f'], 'Forward'],
  [['Ctrl Enter'], 'Send the mail you are writing'],
  [['e'], 'Archive'],
  [['#'], 'Move to trash'],
  [['s'], 'Star, or remove the star'],
  [['u'], 'Mark as unread, or as read'],
  [['m'], 'Move to a folder'],
  [['x'], 'Select the open message'],
  [['Esc'], 'Clear the selection'],
  [['z'], 'Undo the last change, or stop a mail that waits to be sent'],
  [['/', 'Ctrl K'], 'Search'],
  [['?'], 'Show these shortcuts']
]

/** Holding these down must not run through the whole inbox. */
const REPEATABLE = new Set<Command>(['next', 'previous'])

const isTyping = (target: EventTarget | null): boolean =>
  !!(target as Element | null)?.closest?.('input, select, textarea, dialog, [contenteditable]')

/** The command behind a key press, or null when the key belongs to something else. */
export function commandFor(event: KeyboardEvent): Command | null {
  if (event.defaultPrevented || event.isComposing) return null
  const { key, ctrlKey, metaKey, altKey } = event
  if ((ctrlKey || metaKey) && !altKey && !event.shiftKey && key.toLowerCase() === 'k') {
    return (event.target as Element | null)?.closest?.('dialog') ? null : 'search'
  }
  // Many keyboards need AltGr for "#", which Windows reports as Ctrl and Alt.
  if (!event.getModifierState('AltGraph') && (ctrlKey || altKey || metaKey)) return null
  if (isTyping(event.target)) return null
  const command = Object.hasOwn(KEYS, key) ? KEYS[key]! : null
  return command && event.repeat && !REPEATABLE.has(command) ? null : command
}
