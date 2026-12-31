import { linkify, safeLinkUrl } from './links'

/**
 * A small, safe subset of Markdown for texts written by a model that has read hostile mail. The result
 * is plain data, and components/Markdown.tsx turns it into React elements. HTML stays visible text and
 * images are never loaded. Every pattern is bounded, so no text can make the parser slow.
 */
export type Inline =
  | { kind: 'text' | 'code'; text: string }
  | { kind: 'strong' | 'em'; children: Inline[] }
  | { kind: 'link'; url: string; label: string }

export interface ListItem {
  children: Inline[]
  list: Block | null
}

export type Block =
  | { kind: 'heading'; level: number; children: Inline[] }
  | { kind: 'paragraph'; children: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }

const MAX_LENGTH = 100_000
const MAX_DEPTH = 4

const ESCAPE = /\\([\\`*_{}[\]()#+\-.!|<>~])/y
const CODE = /`([^`\n]{1,1000})`/y
const IMAGE = /!\[([^\]\n]{0,300})\]\([^()\n]{0,2000}\)/y
const LINK = /\[([^\]\n]{1,300})\]\(\s{0,3}<?([^()\s<>]{1,2000})>?(?:\s{1,3}["'][^"'\n]{0,300}["'])?\s{0,3}\)/y
const STRONG = /\*\*(?=\S)([^\n]{1,1000}?)\*\*|__(?=\S)([^\n]{1,1000}?)__(?!\w)/y
const EM = /\*(?=[^\s*])([^*\n]{1,1000})\*/y

export function parseInline(text: string, depth = 0): Inline[] {
  const parts: Inline[] = []
  let plain = ''
  const flush = (): void => {
    // Bare addresses become links too, and always with themselves as the label.
    for (const part of linkify(plain)) {
      parts.push(part.url ? { kind: 'link', url: part.url, label: part.text } : { kind: 'text', text: part.text })
    }
    plain = ''
  }
  const match = (pattern: RegExp, at: number): RegExpExecArray | null => {
    pattern.lastIndex = at
    return pattern.exec(text)
  }

  for (let at = 0; at < text.length; ) {
    const char = text[at]!
    let found: RegExpExecArray | null = null
    if (char === '\\' && (found = match(ESCAPE, at))) plain += found[1]
    else if (char === '`' && (found = match(CODE, at))) {
      flush()
      parts.push({ kind: 'code', text: found[1]! })
    } else if (char === '!' && (found = match(IMAGE, at))) plain += found[1] || 'image'
    else if (char === '[' && (found = match(LINK, at))) {
      const url = safeLinkUrl(found[2])
      if (url) {
        flush()
        parts.push({ kind: 'link', url, label: found[1]! })
      } else plain += found[1]
    } else if (depth < MAX_DEPTH && (char === '*' || (char === '_' && !/\w/.test(text[at - 1] ?? ''))) &&
      (found = match(STRONG, at))) {
      flush()
      parts.push({ kind: 'strong', children: parseInline(found[1] ?? found[2]!, depth + 1) })
    } else if (depth < MAX_DEPTH && char === '*' && (found = match(EM, at))) {
      flush()
      parts.push({ kind: 'em', children: parseInline(found[1]!, depth + 1) })
    } else plain += char
    at += found ? found[0].length : 1
  }
  flush()
  return parts
}

interface OpenItem {
  text: string
  indent: number
  ordered: boolean
  start: number
}

/** Builds nested lists from items and how far each one is indented. */
function buildList(items: OpenItem[], depth = 0): Block {
  const [first] = items as [OpenItem]
  const list: Block = { kind: 'list', ordered: first.ordered, start: first.start, items: [] }
  for (let index = 0; index < items.length; ) {
    let end = index + 1
    while (end < items.length && depth < MAX_DEPTH && items[end]!.indent >= first.indent + 2) end++
    const nested = items.slice(index + 1, end)
    list.items.push({ children: parseInline(items[index]!.text), list: nested.length ? buildList(nested, depth + 1) : null })
    index = end
  }
  return list
}

export function parseMarkdown(source: string): Block[] {
  const lines = source
    .slice(0, MAX_LENGTH)
    .replace(/\r\n?/g, '\n')
    // Invisible direction controls could disguise where a link goes.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .split('\n')
  const blocks: Block[] = []
  let paragraph: string[] = []
  let items: OpenItem[] = []
  const close = (): void => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', children: parseInline(paragraph.join('\n')) })
    if (items.length) blocks.push(buildList(items))
    paragraph = []
    items = []
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      close()
      const code: string[] = []
      while (++index < lines.length && !lines[index]!.trimStart().startsWith(fence[1]!)) code.push(lines[index]!)
      blocks.push({ kind: 'code', text: code.join('\n') })
      continue
    }
    const heading = /^ {0,3}(#{1,6})\s+(\S.*)$/.exec(line)
    if (heading) {
      close()
      blocks.push({ kind: 'heading', level: heading[1]!.length, children: parseInline(heading[2]!.replace(/\s#+\s*$/, '')) })
      continue
    }
    if (/^ {0,3}([-*_])(?: {0,3}\1){2,} *$/.test(line)) {
      close()
      continue
    }
    const item = /^(\s{0,40})(?:[-*+]|(\d{1,9})[.)])\s+(\S.*)$/.exec(line)
    if (item) {
      if (paragraph.length) close()
      const ordered = item[2] !== undefined
      const indent = item[1]!.replace(/\t/g, '    ').length
      const outer = items[0]
      if (outer && indent < outer.indent + 2 && outer.ordered !== ordered) close()
      items.push({ text: item[3]!, indent, ordered, start: ordered ? Number(item[2]) : 1 })
      continue
    }
    if (!line.trim()) {
      // A blank line between two items keeps them in one list.
      const following = lines[index + 1] ?? ''
      if (!items.length || !/^\s*(?:[-*+]|\d{1,9}[.)])\s+\S/.test(following)) close()
      continue
    }
    if (items.length) items.at(-1)!.text += `\n${line.trim()}`
    else paragraph.push(line.trim().replace(/^>\s?/, ''))
  }
  close()
  return blocks
}
