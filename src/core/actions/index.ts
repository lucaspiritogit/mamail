import type { ActionResult, ActivityEntry, ApplyActionInput } from '@shared/types'
import type { FolderPlace, MailStore, MessageCopy, MessageIdentity } from '../db/store'
import { UserError } from '../user-error'
import { GONE, isFatal, type AccountActions, type Identity, type Item, type Place } from './account-actions'
import type { WritableFlag } from './client'

type FolderRef = Pick<Place, 'id' | 'path'>

type UndoItem = { accountId: number; message: Identity } & (
  | { kind: 'flag'; flag: WritableFlag; on: boolean; folder: FolderRef; uid: number; uidValidity: string | null }
  | {
      kind: 'move'
      from: FolderRef
      to: FolderRef
      uid: number | null
      uidValidity: string | null
      /** Gmail: labels that the trash took away. */
      labels: FolderRef[]
    }
)
type FlagUndo = Extract<UndoItem, { kind: 'flag' }>
type MoveUndo = Extract<UndoItem, { kind: 'move' }>

type FlagAction = 'mark-read' | 'mark-unread' | 'star' | 'unstar'
const FLAGS: Record<FlagAction, { flag: WritableFlag; on: boolean }> = {
  'mark-read': { flag: '\\Seen', on: true },
  'mark-unread': { flag: '\\Seen', on: false },
  star: { flag: '\\Flagged', on: true },
  unstar: { flag: '\\Flagged', on: false }
}

const NO_LONGER_EXISTS = 'This message no longer exists.'
const NO_ACCOUNT = 'This account no longer exists.'
const NO_ARCHIVE =
  'This account has no archive folder. Create a folder called "Archive" in the mailbox, or move the message to another folder.'
const NO_ALL_MAIL =
  'Gmail hides "All Mail" from mail apps, so Mamail cannot archive. In Gmail on the web, open Settings > Labels and turn on "Show in IMAP" for All Mail.'
const NO_TRASH = 'Mamail found no trash folder in this account, so it left the message where it is.'

/** Where a message is taken from when it is in no inbox: the places a person files mail in come first. */
const MOVE_ORDER = ['inbox', 'other', 'archive', 'junk', 'trash', 'drafts', 'sent', 'all']
const byMoveOrder = (a: MessageCopy, b: MessageCopy): number => MOVE_ORDER.indexOf(a.role) - MOVE_ORDER.indexOf(b.role)

/**
 * Which copies of a message leave their folder. One message can be in several folders: as copies on most
 * servers, as labels on Gmail.
 *
 * - Trash: every copy, so that the message is really gone from view. On Gmail one move does that.
 * - Archive and move: its inbox copies. When it is in no inbox, the one copy that is found first in
 *   MOVE_ORDER, unless the message is already where it should go. Other copies and labels stay.
 *
 * Copies that are in the target already are never touched. Gmail's own Sent and Drafts are not labels that
 * can be taken off, so there the message is taken from All Mail instead.
 */
export function copiesToMove(copies: MessageCopy[], target: Pick<Place, 'id' | 'role'>, isGmail: boolean): MessageCopy[] {
  const fixed = isGmail && copies.some((copy) => copy.role === 'all') ? ['sent', 'drafts'] : []
  const elsewhere = copies
    .filter((copy) => copy.folderId !== target.id && !fixed.includes(copy.role))
    .sort(byMoveOrder)
  const alreadyThere = copies.some((copy) => copy.folderId === target.id)
  if (target.role === 'trash' && !isGmail) return elsewhere
  // In Gmail's trash or spam a message is nowhere else, whatever the local list still says.
  if (isGmail && target.role === 'trash') return alreadyThere ? [] : elsewhere.slice(0, 1)
  const inbox = elsewhere.filter((copy) => copy.role === 'inbox')
  if (inbox.length > 0) return inbox
  return alreadyThere ? [] : elsewhere.slice(0, 1)
}

const toPlace = (copy: MessageCopy): Place => ({
  id: copy.folderId,
  path: copy.path,
  role: copy.role,
  uidValidity: copy.uidValidity
})
const ref = ({ id, path }: Place): FolderRef => ({ id, path })
const identity = ({ id, dedupeKey, messageId }: MessageIdentity): Identity => ({ id, dedupeKey, messageId })

function groupBy<T>(items: T[], key: (item: T) => number | string): T[][] {
  const groups = new Map<number | string, T[]>()
  for (const item of items) {
    const group = groups.get(key(item))
    if (group) group.push(item)
    else groups.set(key(item), [item])
  }
  return [...groups.values()]
}

/** What became of each message. A copy that is gone only counts when no other copy was there either. */
class Tally {
  private readonly changedIds = new Set<number>()
  private readonly present = new Set<number>()
  private readonly missing = new Set<number>()
  private readonly errors = new Map<number, string>()

  changed(id: number): void {
    this.changedIds.add(id)
  }
  same(id: number): void {
    this.present.add(id)
  }
  gone(id: number): void {
    this.missing.add(id)
  }
  failed(id: number, error: string): void {
    if (!this.errors.has(id)) this.errors.set(id, error)
  }

  result(activityId: number | null): ActionResult {
    for (const id of this.missing) if (!this.changedIds.has(id) && !this.present.has(id)) this.failed(id, GONE)
    return {
      activityId: this.changedIds.size > 0 ? activityId : null,
      changed: this.changedIds.size,
      failed: [...this.errors].map(([messageId, error]) => ({ messageId, error }))
    }
  }
}

/** Writes the log while the action runs, so that it is complete even if the app is closed halfway. */
class Recorder {
  id: number | null = null
  private readonly items: UndoItem[] = []
  private readonly messages = new Map<number, MessageIdentity>()

  constructor(
    private readonly store: MailStore,
    private readonly begin: () => number
  ) {}

  add(message: MessageIdentity, item: UndoItem): void {
    this.messages.set(message.id, message)
    this.items.push(item)
  }

  save(): void {
    if (this.items.length === 0) return
    this.id ??= this.begin()
    // An account can be removed while another one is still working.
    const exists = new Set(this.store.listAccounts().map((account) => account.id))
    const messages = [...this.messages.values()].filter((message) => exists.has(message.accountId))
    this.store.updateActivity(this.id, this.messages.size, messages.slice(0, 3).map((message) => message.subject), {
      accounts: [...new Set(messages.map((message) => message.accountId))],
      items: this.items.filter((item) => exists.has(item.accountId))
    })
  }
}

export interface MailActionsDeps {
  store: MailStore
  account: (accountId: number) => AccountActions | undefined
  onMessages: (accountId: number) => void
  onActivity: () => void
}

/** Splits an action over its accounts, which work at the same time and fail on their own, and keeps the log. */
export class MailActions {
  /** Entries that are being written or undone right now. */
  private readonly busy = new Set<number>()

  constructor(private readonly deps: MailActionsDeps) {}

  list(): ActivityEntry[] {
    return this.deps.store.listActivity().map((entry) => (this.busy.has(entry.id) ? { ...entry, canUndo: false } : entry))
  }

  async apply({ messageIds, action }: ApplyActionInput, actor: ActivityEntry['actor']): Promise<ActionResult> {
    const { store } = this.deps
    const target = action.kind === 'move' ? store.folder(action.folderId) : null
    if (action.kind === 'move' && !target) throw new UserError('This folder no longer exists.')

    const tally = new Tally()
    const recorder = new Recorder(store, () => {
      const id = store.addActivity(actor, action.kind, target?.name ?? null)
      this.busy.add(id)
      return id
    })
    const messages = [...new Set(messageIds)].flatMap((id) => {
      const message = store.identity(id)
      if (!message) tally.failed(id, NO_LONGER_EXISTS)
      return message ?? []
    })
    try {
      await this.perAccount(messages, tally, (message) => message.id, async (account, own) => {
        if (action.kind === 'archive' || action.kind === 'trash' || action.kind === 'move') {
          await this.moveAll(account, own, action.kind, target, tally, recorder)
        } else {
          await this.flagAll(account, own, FLAGS[action.kind], tally, recorder)
        }
      })
    } finally {
      if (recorder.id !== null) this.busy.delete(recorder.id)
    }
    if (recorder.id !== null) this.deps.onActivity()
    return tally.result(recorder.id)
  }

  /** Partial success keeps the rest open, so that it can be tried again. */
  async undo(activityId: number, actor: ActivityEntry['actor']): Promise<ActionResult> {
    const { store } = this.deps
    const entry = store.getUndo<UndoItem>(activityId)
    if (!entry) throw new UserError('This entry is no longer in the activity log.')
    // The log has no place for who undid something, so an agent may only take back its own changes.
    if (actor.kind === 'agent' && !(entry.actor.kind === 'agent' && entry.actor.label === actor.label)) {
      throw new UserError('An agent can only undo its own changes.')
    }
    if (entry.undone) throw new UserError('This was already undone.')
    if (this.busy.has(activityId)) throw new UserError('This change is still being made. Try again in a moment.')
    if (entry.undo.items.length === 0) throw new UserError('This cannot be undone.')

    const tally = new Tally()
    const done = new Set<string>()
    const finish = (items: UndoItem[]): void => {
      for (const item of items) done.add(JSON.stringify(item))
      // Read again, because removing an account may have shortened the list.
      const undo = store.getUndo<UndoItem>(activityId)?.undo
      if (undo) store.saveUndo(activityId, { ...undo, items: undo.items.filter((item) => !done.has(JSON.stringify(item))) })
    }
    this.busy.add(activityId)
    try {
      await this.perAccount(entry.undo.items, tally, (item) => item.message.id, async (account, items) => {
        await this.undoFlags(account, items.filter((item) => item.kind === 'flag'), tally, finish)
        await this.undoMoves(account, items.filter((item) => item.kind === 'move'), tally, finish)
      })
    } finally {
      this.busy.delete(activityId)
    }
    this.deps.onActivity()
    return tally.result(activityId)
  }

  private async perAccount<T extends { accountId: number }>(
    items: T[],
    tally: Tally,
    messageId: (item: T) => number,
    work: (account: AccountActions, items: T[]) => Promise<void>
  ): Promise<void> {
    await Promise.all(
      groupBy(items, (item) => item.accountId).map(async (own) => {
        const { accountId } = own[0]!
        const account = this.deps.account(accountId)
        try {
          if (!account) throw new UserError(NO_ACCOUNT)
          await account.run(() => work(account, own))
        } catch (error) {
          const text = error instanceof UserError || !account ? NO_ACCOUNT : account.explain(error)
          for (const item of own) tally.failed(messageId(item), text)
        }
        this.deps.onMessages(accountId)
      })
    )
  }

  /** One refused folder does not stop the others. A dead connection does, and is reported for all that is left. */
  private async perGroup<T>(
    account: AccountActions,
    groups: T[][],
    fail: (item: T, error: string) => void,
    work: (group: T[]) => Promise<void>
  ): Promise<void> {
    let fatal: string | null = null
    for (const group of groups) {
      if (fatal === null) {
        try {
          await work(group)
          continue
        } catch (error) {
          const text = account.explain(error)
          if (isFatal(error)) fatal = text
          for (const item of group) fail(item, text)
          continue
        }
      }
      for (const item of group) fail(item, fatal)
    }
  }

  /** Every copy gets the flag, so that the message looks the same in every folder. Gmail shares flags anyway. */
  private async flagAll(
    account: AccountActions,
    messages: MessageIdentity[],
    { flag, on }: { flag: WritableFlag; on: boolean },
    tally: Tally,
    recorder: Recorder
  ): Promise<void> {
    const { store } = this.deps
    const isGmail = await account.isGmail()
    const work = messages.flatMap((message) => {
      const copies = store.copies(message.id)
      if (copies.length === 0) tally.gone(message.id)
      return (isGmail ? copies.slice(0, 1) : copies).map((copy) => ({ message, copy }))
    })
    await this.perGroup(
      account,
      groupBy(work, ({ copy }) => copy.folderId),
      ({ message }, error) => tally.failed(message.id, error),
      async (group) => {
        const place = toPlace(group[0]!.copy)
        const outcomes = await account.changeFlag(place, group.map(({ copy }) => copy.uid), flag, on)
        for (const { message, copy } of group) {
          const outcome = outcomes.get(copy.uid)!
          if (outcome.kind === 'failed') tally.failed(message.id, outcome.error)
          else tally[outcome.kind](message.id)
          if (outcome.kind === 'changed' || outcome.kind === 'same') {
            store.setFlag(message.id, isGmail ? null : { folderId: place.id, uid: copy.uid }, flag, on)
          }
          if (outcome.kind === 'changed') {
            recorder.add(message, {
              kind: 'flag',
              accountId: message.accountId,
              message: identity(message),
              flag,
              on: !on,
              folder: ref(place),
              uid: copy.uid,
              uidValidity: place.uidValidity
            })
          }
        }
        recorder.save()
      }
    )
  }

  private async moveAll(
    account: AccountActions,
    messages: MessageIdentity[],
    kind: 'archive' | 'trash' | 'move',
    chosen: FolderPlace | null,
    tally: Tally,
    recorder: Recorder
  ): Promise<void> {
    const { store } = this.deps
    const isGmail = await account.isGmail()
    const accountId = messages[0]!.accountId
    let target = chosen
    if (kind !== 'move') target = store.folderByRole(accountId, kind === 'trash' ? 'trash' : isGmail ? 'all' : 'archive')
    if (!target || target.accountId !== accountId) {
      const reason =
        kind === 'move'
          ? 'A message can only be moved to a folder of its own account.'
          : kind === 'trash'
            ? NO_TRASH
            : isGmail
              ? NO_ALL_MAIL
              : NO_ARCHIVE
      for (const { id } of messages) tally.failed(id, reason)
      return
    }

    const place = target
    const work = messages.flatMap((message) => {
      const copies = store.copies(message.id)
      if (copies.length === 0) tally.gone(message.id)
      const leaving = copiesToMove(copies, place, isGmail)
      const labels =
        isGmail && (place.role === 'trash' || place.role === 'junk')
          ? copies.filter((copy) => !['all', 'sent', 'drafts'].includes(copy.role) && copy.folderId !== leaving[0]?.folderId).map(toPlace).map(ref)
          : []
      return leaving.map((copy) => ({ message, copy, labels }))
    })
    await this.perGroup(
      account,
      groupBy(work, ({ copy }) => copy.folderId),
      ({ message }, error) => tally.failed(message.id, error),
      async (group) => {
        const source = toPlace(group[0]!.copy)
        const items: Item[] = group.map(({ message, copy }) => ({ uid: copy.uid, message: identity(message) }))
        const outcomes = await account.move(source, place, items)
        group.forEach(({ message, copy, labels }, index) => {
          const outcome = outcomes.get(copy.uid)!
          if (outcome.kind === 'failed') tally.failed(message.id, outcome.error)
          else if (outcome.kind === 'gone') tally.gone(message.id)
          else {
            tally.changed(message.id)
            recorder.add(message, {
              kind: 'move',
              accountId,
              message: items[index]!.message,
              from: ref(source),
              to: ref(place),
              uid: outcome.uid,
              uidValidity: outcome.uidValidity,
              labels
            })
          }
        })
        recorder.save()
      }
    )
  }

  private async undoFlags(
    account: AccountActions,
    items: FlagUndo[],
    tally: Tally,
    finish: (items: UndoItem[]) => void
  ): Promise<void> {
    if (items.length === 0) return
    const { store } = this.deps
    const isGmail = await account.isGmail()
    const work = items.flatMap((item) => {
      const messageId = this.currentId(item)
      const copies = messageId === null ? [] : store.copies(messageId)
      const same = copies.find(
        (copy) => copy.folderId === item.folder.id && copy.uid === item.uid && copy.uidValidity === item.uidValidity
      )
      // Moved since. With other copies around it would be a guess which one was changed.
      const copy = same ?? (isGmail || copies.length === 1 ? copies[0] : undefined)
      if (copy && messageId !== null) return [{ item, copy, messageId }]
      if (copies.length === 0) tally.gone(item.message.id)
      else tally.failed(item.message.id, 'This message was moved since, so Mamail left it as it is.')
      return []
    })
    await this.perGroup(
      account,
      groupBy(work, ({ item, copy }) => `${copy.folderId} ${item.flag} ${item.on}`),
      ({ item }, error) => tally.failed(item.message.id, error),
      async (group) => {
        const place = toPlace(group[0]!.copy)
        const { flag, on } = group[0]!.item
        const outcomes = await account.changeFlag(place, group.map(({ copy }) => copy.uid), flag, on)
        const settled: UndoItem[] = []
        for (const { item, copy, messageId } of group) {
          const outcome = outcomes.get(copy.uid)!
          if (outcome.kind === 'failed') tally.failed(item.message.id, outcome.error)
          else tally[outcome.kind](item.message.id)
          if (outcome.kind !== 'changed' && outcome.kind !== 'same') continue
          store.setFlag(messageId, isGmail ? null : { folderId: place.id, uid: copy.uid }, flag, on)
          settled.push(item)
        }
        finish(settled)
      }
    )
  }

  private async undoMoves(
    account: AccountActions,
    items: MoveUndo[],
    tally: Tally,
    finish: (items: UndoItem[]) => void
  ): Promise<void> {
    if (items.length === 0) return
    const { store } = this.deps
    const isGmail = await account.isGmail()
    await this.perGroup(
      account,
      groupBy(items, ({ from, to }) => `${to.path}\n${from.path}`),
      (item, error) => tally.failed(item.message.id, error),
      async (group) => {
        const { accountId, from, to } = group[0]!
        const source = store.folderAt(accountId, to)
        const target = store.folderAt(accountId, from)
        if (!source || !target) {
          const error = `The folder "${(source ? from : to).path}" no longer exists.`
          for (const item of group) tally.failed(item.message.id, error)
          return
        }
        const { uids, uidValidity } = await account.resolve(source, group)
        const found = group.flatMap((item, index) => {
          const uid = uids[index]
          if (uid === null || uid === undefined) {
            tally.failed(item.message.id, `This message is no longer in "${source.name}", so Mamail left it where it is.`)
            return []
          }
          return [{ item, uid, message: { ...item.message, id: this.currentId(item) ?? item.message.id } }]
        })
        if (found.length === 0) return
        const outcomes = await account.move({ ...source, uidValidity }, target, found)
        const settled: typeof found = []
        for (const entry of found) {
          const outcome = outcomes.get(entry.uid)!
          const { id } = entry.item.message
          if (outcome.kind === 'failed') tally.failed(id, outcome.error)
          else if (outcome.kind === 'gone') tally.gone(id)
          else {
            tally.changed(id)
            settled.push(entry)
          }
        }
        finish(settled.map(({ item }) => item))
        if (isGmail) await this.restoreLabels(account, settled, tally)
      }
    )
  }

  /** Gmail may or may not remember the labels of a message that was in the trash, so each one is checked. */
  private async restoreLabels(
    account: AccountActions,
    entries: { item: MoveUndo; message: Identity }[],
    tally: Tally
  ): Promise<void> {
    const { store } = this.deps
    const wanted = entries.flatMap(({ item, message }) => item.labels.map((label) => ({ item, message, label })))
    for (const group of groupBy(wanted, ({ label }) => label.path)) {
      const { item, label } = group[0]!
      let missing = group
      try {
        const folder = store.folderAt(item.accountId, label)
        const all = store.folderByRole(item.accountId, 'all')
        if (folder) {
          const lookup = group.map(({ message }) => ({ uid: null, uidValidity: null, message }))
          const present = await account.resolve(folder, lookup)
          missing = group.filter((_, index) => present.uids[index] === null)
          if (missing.length > 0 && all) {
            const source = await account.resolve(all, missing.map(({ message }) => ({ uid: null, uidValidity: null, message })))
            const movable = missing.flatMap((entry, index) => {
              const uid = source.uids[index]
              return uid === null || uid === undefined ? [] : [{ ...entry, uid }]
            })
            if (movable.length > 0) {
              // Out of All Mail, a move only adds the label.
              const outcomes = await account.move({ ...all, uidValidity: source.uidValidity }, folder, movable)
              const back = new Set(movable.filter(({ uid }) => outcomes.get(uid)?.kind === 'moved').map((entry) => entry.message))
              missing = missing.filter(({ message }) => !back.has(message))
            }
          }
        }
      } catch {
        // Whatever is still in `missing` is reported.
      }
      for (const { item: lost } of missing) {
        tally.failed(lost.message.id, `The message is back, but its label "${label.path}" could not be restored.`)
      }
    }
    if (entries.length > 0) account.refresh()
  }

  /** A sync may have dropped and downloaded the message again in the meantime. */
  private currentId({ accountId, message }: UndoItem): number | null {
    return this.deps.store.messageByKey(accountId, message.dedupeKey)
  }
}
