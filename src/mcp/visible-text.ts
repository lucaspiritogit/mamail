/** Text of an HTML mail as a person would see it, for agents. Mail is hostile: everything here is best effort. */

export interface MailLink {
  text: string
  url: string
}

export interface VisibleText {
  text: string
  links: MailLink[]
  /** Text that a person would not have seen was left out. */
  hiddenRemoved: boolean
}

type Rgb = [number, number, number]
type Style = Map<string, string>

/** What an element passes on to its children. */
interface Frame {
  tag: string
  hidden: boolean
  invisible: boolean
  fontSize: number
  /** null = transparent. */
  color: Rgb | null
  /** null = unknown, for example an image. Then nothing is judged by its color. */
  background: Rgb | null
  link: { url: string; start: number } | null
}

const MAX_OUTPUT = 200_000
const MAX_DEPTH = 300
/** Far more than any real mail has. The rest of a longer one is left out, so that it cannot keep Mamail busy. */
const MAX_TAGS = 100_000
const MAX_LINKS = 200

const words = (list: string): Set<string> => new Set(list.split(' '))
const VOID = words('area base br col embed hr img input link meta param source track wbr')
/** Not parsed as HTML, and never shown as text. */
const RAW = words('script style title textarea xmp iframe noembed noframes')
const UNSEEN = words('head template object select datalist svg math audio video canvas noscript')
const BLOCK = words(
  'address article aside blockquote center dd div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr li ' +
    'main nav ol p pre section table tbody tfoot thead tr ul'
)
const CELL = words('td th')
/** A closing tag inside one of these does not close anything outside it. */
const SCOPE = words('td th table')
const TABLE = words('table')
const PARAGRAPH = words('p')
const ITEM = words('li')
const ITEM_SCOPE = words('ul ol td th table')
const CELL_SCOPE = words('tr table')
const ROW = words('tr')
const TABLE_PARTS = words('table tbody thead tfoot tr td th')

const COLORS: Record<string, string> = {
  white: '#ffffff', black: '#000000', snow: '#fffafa', ivory: '#fffff0', whitesmoke: '#f5f5f5', ghostwhite: '#f8f8ff',
  gray: '#808080', grey: '#808080', silver: '#c0c0c0', lightgray: '#d3d3d3', lightgrey: '#d3d3d3', red: '#ff0000',
  green: '#008000', blue: '#0000ff', yellow: '#ffff00', navy: '#000080', orange: '#ffa500', purple: '#800080'
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '', zwj: '', shy: '', hellip: '\u2026',
  mdash: '\u2014', ndash: '\u2013', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', euro: '\u20ac', pound: '\u00a3', middot: '\u00b7', bull: '\u2022',
  colon: ':', sol: '/', period: '.', lpar: '(', rpar: ')', tab: ' ', newline: ' '
}

const decode = (text: string): string =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));?/gi, (whole, dec, hex, name) => {
    if (name) return ENTITIES[(name as string).toLowerCase()] ?? whole
    const code = dec ? parseInt(dec as string, 10) : parseInt(hex as string, 16)
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : ''
  })

function parseColor(value: string | undefined): Rgb | 'transparent' | null {
  if (!value) return null
  const text = value.trim().toLowerCase()
  if (text === 'transparent') return 'transparent'
  const hex = /^#?([0-9a-f]{3,8})$/.exec(COLORS[text] ?? text)?.[1]
  if (hex && [3, 4, 6, 8].includes(hex.length)) {
    const full = hex.length < 6 ? [...hex].map((digit) => digit + digit).join('') : hex
    if (full.length === 8 && parseInt(full.slice(6), 16) < 13) return 'transparent'
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as Rgb
  }
  const parts = /^rgba?\(([^)]*)\)/.exec(text)?.[1]?.split(/[\s,/]+/).filter(Boolean)
  if (!parts || parts.length < 3) return null
  const alpha = parts[3] === undefined ? 1 : parseFloat(parts[3]) / (parts[3].endsWith('%') ? 100 : 1)
  if (alpha < 0.05) return 'transparent'
  const rgb = parts.slice(0, 3).map((part) => (part.endsWith('%') ? parseFloat(part) * 2.55 : parseFloat(part)))
  return rgb.some(Number.isNaN) ? null : (rgb as Rgb)
}

const alike = (a: Rgb, b: Rgb): boolean => a.every((channel, index) => Math.abs(channel - b[index]!) <= 12)

function parseStyle(source: string, into: Style): Style {
  for (const part of source.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').split(';')) {
    const colon = part.indexOf(':')
    if (colon < 1) continue
    const value = part.slice(colon + 1).replace('!important', '').trim().toLowerCase()
    into.set(part.slice(0, colon).trim().toLowerCase(), value)
  }
  return into
}

/** Rules for a single tag, class or id. Rules inside @media are left out: they often hide one of two variants. */
function parseSheets(html: string): Map<string, Style> {
  const rules = new Map<string, Style>()
  const css = [...html.matchAll(/<style\b[^>]{0,1000}>([\s\S]*?)(?:<\/style|$)/gi)]
    .map((match) => match[1]!)
    .join('\n')
    .slice(0, 300_000)
    .replace(/\/\*[\s\S]*?(?:\*\/|$)|<!--|-->/g, '')
  let depth = 0
  let start = 0
  let selector = ''
  for (let at = 0; at < css.length; at++) {
    if (css[at] === '{') {
      if (depth === 0) {
        selector = css.slice(start, at).split(';').pop()!.trim().toLowerCase()
        start = at + 1
      }
      depth++
    } else if (css[at] === '}' && depth > 0 && --depth === 0) {
      for (const single of selector.startsWith('@') ? [] : selector.split(',')) {
        const key = single.trim()
        if (/^(?:[a-z][a-z0-9]*|(?:[a-z][a-z0-9]*)?[.#][\w-]+)$/.test(key)) {
          rules.set(key, parseStyle(css.slice(start, at), rules.get(key) ?? new Map()))
        }
      }
      start = at + 1
    }
  }
  return rules
}

function parseAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const match of source.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    const name = match[1]!.toLowerCase()
    if (!attributes.has(name)) attributes.set(name, match[2] ?? match[3] ?? match[4] ?? '')
  }
  return attributes
}

/** Index of the > that ends a tag, ignoring those inside quoted attribute values. */
function tagEnd(html: string, from: number): number {
  for (let at = from; at < html.length; at++) {
    if (html[at] === '>') return at
    if (html[at] !== '=') continue
    let value = at + 1
    while (/\s/.test(html[value] ?? '')) value++
    const quote = html[value]
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, value + 1)
      if (close < 0) return html.length
      at = close
    }
  }
  return html.length
}

/** Nothing, or a single pixel. */
function tiny(value: string | undefined): boolean {
  const match = /^(\d*\.?\d+)\s*(px|pt|em|rem|%)?$/.exec(value ?? '')
  if (!match) return false
  const size = parseFloat(match[1]!)
  return size === 0 || (size <= 1 && [undefined, 'px', 'pt'].includes(match[2]))
}

function resolveFontSize(value: string | undefined, parent: number): number {
  const match = /^(\d*\.?\d+)\s*(px|pt|em|rem|%)?$/.exec(value ?? '')
  if (!match) return /^(?:x{0,2}-?(?:small|large)|medium)$/.test(value ?? '') ? 14 : parent
  const size = parseFloat(match[1]!)
  switch (match[2]) {
    case 'em': return size * parent
    case '%': return (size / 100) * parent
    case 'rem': return size * 16
    case 'pt': return size * 1.33
    default: return size
  }
}

const OFFSETS = ['left', 'top', 'right', 'bottom', 'text-indent', 'margin-left', 'margin-top']
const SIZES = ['height', 'max-height', 'width', 'max-width']

function isHidden(style: Style, attributes: Map<string, string>): boolean {
  const get = (name: string): string => style.get(name) ?? ''
  if (attributes.has('hidden') || get('display') === 'none' || get('mso-hide') === 'all') return true
  if (parseFloat(get('opacity')) < 0.05) return true
  if (/scale[xy]?\(\s*0(?:\.0+)?\s*[,)]/.test(get('transform'))) return true
  if (/rect\(\s*[01](?:px)?[\s,]+[01](?:px)?[\s,]+[01](?:px)?/.test(get('clip'))) return true
  if (/inset\(\s*(?:50|100)%/.test(get('clip-path'))) return true
  if (OFFSETS.some((name) => Math.abs(parseFloat(get(name))) >= 900)) return true
  const cut = /hidden|clip/.test(get('overflow') + get('overflow-x') + get('overflow-y'))
  return cut && SIZES.some((name) => tiny(style.get(name)))
}

/** Collects text with collapsed white space, without ever looking back at what it already has. */
class Output {
  readonly parts: string[] = []
  length = 0
  private space = false
  private newlines = 0

  private push(text: string): void {
    this.parts.push(text)
    this.length += text.length
  }

  gap(): void {
    if (this.length > 0 && this.newlines === 0) this.space = true
  }

  text(value: string): void {
    const flat = value.replace(/\s+/g, ' ')
    const core = flat.trim()
    if (flat.startsWith(' ')) this.gap()
    if (!core) return
    this.push(this.space ? ` ${core}` : core)
    this.newlines = 0
    this.space = flat.endsWith(' ')
  }

  breakLine(): void {
    this.space = false
    if (this.length === 0 || this.newlines >= 2) return
    this.push('\n')
    this.newlines++
  }

  block(lines: number): void {
    this.space = false
    while (this.length > 0 && this.newlines < lines) this.breakLine()
  }
}

export function visibleText(html: string): VisibleText {
  const rules = parseSheets(html)
  const links: MailLink[] = []
  const seen = new Set<string>()
  const out = new Output()
  let hiddenRemoved = false
  const stack: Frame[] = [
    { tag: '', hidden: false, invisible: false, fontSize: 16, color: [0, 0, 0], background: [255, 255, 255], link: null }
  ]

  /** How many of each tag are open, to know without searching that there is nothing to close. */
  const opened = new Map<string, number>()
  const top = (): Frame => stack[stack.length - 1]!
  const unseen = (frame: Frame): boolean =>
    frame.hidden ||
    frame.invisible ||
    frame.fontSize < 2 ||
    frame.color === null ||
    (frame.background !== null && alike(frame.color, frame.background))

  const write = (raw: string): void => {
    const text = decode(raw)
    if (!unseen(top())) out.text(text)
    else if (text.trim() && !UNSEEN.has(top().tag)) hiddenRemoved = true
  }

  const pop = (): void => {
    const frame = stack.pop()!
    opened.set(frame.tag, opened.get(frame.tag)! - 1)
    if (frame.tag === 'a' && frame.link && !unseen(frame) && links.length < MAX_LINKS) {
      const text = out.parts.slice(frame.link.start).join('').trim()
      const key = `${frame.link.url} ${text}`
      if (!seen.has(key)) links.push({ text, url: frame.link.url })
      seen.add(key)
    }
    if (top().hidden) return
    if (BLOCK.has(frame.tag)) out.block(frame.tag === 'p' ? 2 : 1)
    if (CELL.has(frame.tag)) out.gap()
  }

  /** Closes the nearest of these tags and everything inside it. */
  const close = (tags: Set<string>, stop: Set<string>): void => {
    let any = false
    for (const tag of tags) any ||= (opened.get(tag) ?? 0) > 0
    if (!any) return
    for (let at = stack.length - 1; at > 0; at--) {
      const { tag } = stack[at]!
      if (tags.has(tag)) {
        while (stack.length > at) pop()
        return
      }
      if (stop.has(tag)) return
    }
  }

  const open = (tag: string, source: string): void => {
    // Tags that people leave open.
    if (BLOCK.has(tag)) close(PARAGRAPH, SCOPE)
    if (tag === 'li') close(ITEM, ITEM_SCOPE)
    if (CELL.has(tag)) close(CELL, CELL_SCOPE)
    if (tag === 'tr') close(ROW, TABLE)

    const parent = top()
    if (tag === 'br') {
      if (!unseen(parent)) out.breakLine()
      return
    }

    const attributes = parseAttributes(source)
    const style: Style = new Map()
    const classes = (attributes.get('class') ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 20)
    const id = attributes.get('id')?.toLowerCase()
    const names = [...classes.map((name) => `.${name}`), ...(id ? [`#${id}`] : [])]
    for (const key of [tag, ...names.flatMap((name) => [name, tag + name])]) {
      for (const [name, value] of rules.get(key) ?? []) style.set(name, value)
    }
    parseStyle(decode(attributes.get('style') ?? ''), style)

    const frame: Frame = {
      ...parent,
      tag,
      hidden: parent.hidden || UNSEEN.has(tag) || isHidden(style, attributes),
      fontSize: resolveFontSize(style.get('font-size'), parent.fontSize)
    }
    const visibility = style.get('visibility')
    if (visibility) frame.invisible = visibility === 'hidden' || visibility === 'collapse'

    const background = style.get('background') ?? ''
    if (/url\(|gradient/.test(background + (style.get('background-image') ?? '')) || attributes.has('background')) {
      frame.background = null
    } else {
      const shorthand = /#[0-9a-f]{3,8}|rgba?\([^)]*\)|[a-z]+/.exec(background)?.[0]
      const own = parseColor(style.get('background-color') ?? shorthand ?? attributes.get('bgcolor'))
      if (own && own !== 'transparent') frame.background = own
    }
    if (tag === 'a' && attributes.has('href')) frame.color = [0, 0, 238]
    const color = parseColor(style.get('color') ?? (tag === 'font' ? attributes.get('color') : undefined))
    if (color) frame.color = color === 'transparent' ? null : color

    if (tag === 'img') {
      const alt = decode(attributes.get('alt') ?? '').trim()
      if (alt && !tiny(attributes.get('width')) && !tiny(attributes.get('height')) && !unseen(frame)) {
        out.text(` [image: ${alt.slice(0, 200)}] `)
      }
      return
    }
    if (BLOCK.has(tag) && !frame.hidden) out.block(tag === 'p' ? 2 : 1)
    if (tag === 'li' && !unseen(frame)) out.text('- ')
    if (VOID.has(tag)) return
    if (tag === 'a') {
      const url = decode(attributes.get('href') ?? '').replace(/[\s\u0000-\u001f]+/g, '')
      frame.link = /^(?:https?|mailto|tel):/i.test(url) ? { url, start: out.parts.length } : null
    }
    // Mail nested deeper than this is not normal; its text then keeps the look of the last level.
    if (stack.length < MAX_DEPTH) {
      stack.push(frame)
      opened.set(tag, (opened.get(tag) ?? 0) + 1)
    }
  }

  let at = 0
  let tags = 0
  while (at < html.length && out.length < MAX_OUTPUT && tags < MAX_TAGS) {
    const next = html.indexOf('<', at)
    if (next < 0) {
      write(html.slice(at))
      break
    }
    if (next > at) write(html.slice(at, next))
    const name = /^<(\/?)([a-z][a-z0-9:-]*)/i.exec(html.slice(next, next + 40))
    if (html.startsWith('<!--', next)) {
      const end = html.indexOf('-->', next + 4)
      at = end < 0 ? html.length : end + 3
    } else if (!name && /^<[!?/]/.test(html.slice(next, next + 2))) {
      const end = html.indexOf('>', next)
      at = end < 0 ? html.length : end + 1
    } else if (!name) {
      write('<')
      at = next + 1
    } else {
      tags++
      const tag = name[2]!.toLowerCase()
      const inside = next + name[0].length
      const end = tagEnd(html, inside)
      at = end + 1
      if (name[1]) {
        close(new Set([tag]), TABLE_PARTS.has(tag) ? TABLE : SCOPE)
      } else if (RAW.has(tag)) {
        const finish = new RegExp(`</${tag}\\s*>`, 'gi')
        finish.lastIndex = at
        at = finish.exec(html) ? finish.lastIndex : html.length
      } else {
        open(tag, html.slice(inside, end))
      }
    }
  }
  while (stack.length > 1) pop()
  return { text: out.parts.join('').trim(), links, hiddenRemoved }
}
