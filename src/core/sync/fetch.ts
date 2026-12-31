import { createHash } from 'node:crypto'
import type {
  FetchMessageObject,
  FetchQueryObject,
  MessageAddressObject,
  MessageStructureObject
} from 'imapflow'
import type { EmailAddress } from '@shared/types'
import type { IncomingMessage } from '../db/store'
import type { ReadOnlyImapClient } from './client'
import { isRefusal } from './errors'
import { decodeCharset, decodeTransfer, htmlToText, toSnippet } from './text'

const DAY = 24 * 60 * 60 * 1000
const QUERY: FetchQueryObject = {
  uid: true,
  flags: true,
  envelope: true,
  internalDate: true,
  size: true,
  bodyStructure: true
}

/** [1,2,3,7] becomes "1:3,7". */
export function uidSet(uids: number[]): string {
  const sorted = [...uids].sort((a, b) => a - b)
  const ranges: string[] = []
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]!
    while (sorted[i + 1] === sorted[i]! + 1) i++
    ranges.push(start === sorted[i] ? `${start}` : `${start}:${sorted[i]}`)
  }
  return ranges.join(',')
}

/** Searches the open mailbox by UID range. Throws instead of returning a partial or refused answer. */
export async function searchUids(client: ReadOnlyImapClient, from: number, to: number | '*'): Promise<number[]> {
  const found = await client.search({ uid: `${from}:${to}` }, { uid: true, strict: true })
  if (!Array.isArray(found)) {
    throw Object.assign(new Error('UID SEARCH was refused'), { responseStatus: 'NO' })
  }
  // "n:*" always matches the newest message, even when its UID is below n.
  return found.filter((uid) => uid >= from && (to === '*' || uid <= to))
}

const address = (entry: MessageAddressObject | undefined): EmailAddress => ({
  name: entry?.name?.trim() ?? '',
  address: entry?.address?.trim() ?? ''
})

const timeOf = (value: Date | string | undefined): number | null => {
  const time = value === undefined ? NaN : new Date(value).getTime()
  return Number.isFinite(time) && time > 0 ? time : null
}

/** The Date header, unless it is missing or claims the future, which would pin the mail to the top. */
function pickDate(message: FetchMessageObject): number {
  const sent = timeOf(message.envelope?.date)
  const received = timeOf(message.internalDate)
  if (sent !== null && sent <= (received ?? Date.now()) + DAY) return sent
  return received ?? Date.now()
}

/**
 * Identifies the same mail across the folders of one account. A Message-ID alone is chosen by the
 * sender and sometimes reused, so the date and sender are included: otherwise a different mail with
 * a copied Message-ID would silently disappear.
 */
export function dedupeKey(message: FetchMessageObject, isGmail: boolean): string {
  if (isGmail && message.emailId) return `gm:${message.emailId}`
  const { envelope } = message
  const from = envelope?.from?.[0]?.address?.toLowerCase() ?? ''
  const sent = timeOf(envelope?.date) ?? ''
  const parts = envelope?.messageId
    ? ['mid', envelope.messageId.trim(), sent, from]
    : ['none', sent, from, envelope?.subject ?? '', timeOf(message.internalDate) ?? '', message.size ?? '']
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
}

function* leaves(node: MessageStructureObject): Generator<MessageStructureObject> {
  if (node.childNodes?.length && !node.type.startsWith('message/')) {
    for (const child of node.childNodes) yield* leaves(child)
  } else {
    yield node
  }
}

const isAttachment = (node: MessageStructureObject): boolean => {
  if (node.disposition?.toLowerCase() === 'attachment') return true
  if (node.type.startsWith('message/rfc822')) return true
  const named = Boolean(node.dispositionParameters?.filename || node.parameters?.name)
  return named && !node.id && !node.type.startsWith('text/')
}

interface TextPart {
  key: string
  html: boolean
  encoding: string | undefined
  charset: string | undefined
}

function textPart(structure: MessageStructureObject | undefined): TextPart | null {
  if (!structure) return null
  const candidates = [...leaves(structure)].filter((node) => !isAttachment(node))
  const node =
    candidates.find((leaf) => leaf.type === 'text/plain') ?? candidates.find((leaf) => leaf.type === 'text/html')
  return node
    ? {
        key: node.part ?? '1',
        html: node.type === 'text/html',
        encoding: node.encoding,
        charset: node.parameters?.charset
      }
    : null
}

const SNIPPET_BYTES = 2048

/** Downloads only the first bytes of each text part. BODY.PEEK, so nothing is marked as read. */
async function fetchSnippets(client: ReadOnlyImapClient, messages: FetchMessageObject[]): Promise<Map<number, string>> {
  const groups = new Map<string, { part: TextPart; uids: Map<number, TextPart> }>()
  for (const message of messages) {
    const part = textPart(message.bodyStructure)
    if (!part) continue
    const id = `${part.key} ${part.html}`
    const group = groups.get(id) ?? { part, uids: new Map<number, TextPart>() }
    group.uids.set(message.uid, part)
    groups.set(id, group)
  }

  const snippets = new Map<number, string>()
  for (const { part, uids } of groups.values()) {
    try {
      // HTML mail starts with a lot of styling before the first visible word.
      const maxLength = part.html ? 8 * SNIPPET_BYTES : SNIPPET_BYTES
      const query = { uid: true, bodyParts: [{ key: part.key, maxLength }] }
      for await (const row of client.fetch(uidSet([...uids.keys()]), query, { uid: true })) {
        const own = uids.get(row.uid)
        const data = row.bodyParts?.values().next().value
        if (!own || !data) continue
        const text = decodeCharset(decodeTransfer(data, own.encoding), own.charset)
        snippets.set(row.uid, toSnippet(own.html ? htmlToText(text) : text))
      }
    } catch (error) {
      // A preview is not worth failing a sync for, a dead connection is.
      if (!isRefusal(error)) throw error
    }
  }
  return snippets
}

async function collect(
  client: ReadOnlyImapClient,
  uids: number[],
  query: FetchQueryObject
): Promise<FetchMessageObject[]> {
  const wanted = new Set(uids)
  const rows: FetchMessageObject[] = []
  for await (const row of client.fetch(uidSet(uids), query, { uid: true })) {
    // Servers may add unsolicited rows for other messages, which lack the envelope.
    if (wanted.delete(row.uid)) rows.push(row)
  }
  return rows
}

/** One malformed message must not stop the folder it is in from ever syncing. */
async function collectOneByOne(client: ReadOnlyImapClient, uids: number[]): Promise<FetchMessageObject[]> {
  const rows: FetchMessageObject[] = []
  for (const uid of uids) {
    for (const query of [QUERY, { ...QUERY, bodyStructure: false }]) {
      try {
        rows.push(...(await collect(client, [uid], query)))
        break
      } catch (error) {
        if (!client.usable) throw error
      }
    }
  }
  return rows
}

export async function fetchMessages(
  client: ReadOnlyImapClient,
  uids: number[],
  isGmail: boolean,
  knownKeys: (keys: string[]) => Set<string>
): Promise<IncomingMessage[]> {
  if (uids.length === 0) return []
  let rows: FetchMessageObject[]
  try {
    rows = await collect(client, uids, QUERY)
  } catch (error) {
    if (!client.usable) throw error
    rows = await collectOneByOne(client, uids)
  }

  const keys = new Map(rows.map((row) => [row.uid, dedupeKey(row, isGmail)]))
  const known = knownKeys([...keys.values()])
  const snippets = await fetchSnippets(
    client,
    rows.filter((row) => !known.has(keys.get(row.uid)!))
  )

  return rows.map((row) => ({
    uid: row.uid,
    dedupeKey: keys.get(row.uid)!,
    messageId: row.envelope?.messageId ?? null,
    subject: row.envelope?.subject?.trim() ?? '',
    from: address(row.envelope?.from?.[0] ?? row.envelope?.sender?.[0]),
    to: (row.envelope?.to ?? []).map(address),
    cc: (row.envelope?.cc ?? []).map(address),
    date: pickDate(row),
    size: row.size ?? 0,
    snippet: snippets.get(row.uid) ?? '',
    hasAttachments: row.bodyStructure ? [...leaves(row.bodyStructure)].some(isAttachment) : false,
    flags: [...(row.flags ?? [])]
  }))
}
