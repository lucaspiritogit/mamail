import DOMPurify from 'dompurify'
import { safeLinkUrl } from './links'

export interface SanitizedEmail {
  /** Contents of the body element. */
  body: string
  /** Serialized attributes of the body element, with a leading space, or ''. */
  bodyAttributes: string
  /** Sanitized style sheets, safe to place inside one style element. */
  css: string
  /** How many remote resources were left out. */
  blockedRemote: number
}

/** Removed together with everything inside them. */
const DROP_WITH_CONTENT = [
  'script', 'style', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'svg', 'math', 'audio', 'video', 'canvas', 'select', 'textarea', 'datalist', 'title',
  'meta', 'base', 'link'
]

/** Removed, but text inside is kept so the message stays readable. */
const DROP_TAG_ONLY = [
  'form', 'input', 'button', 'option', 'optgroup', 'fieldset', 'legend', 'label', 'output',
  'source', 'track', 'dialog', 'slot'
]

const DROP_ATTRIBUTES = [
  'srcset', 'sizes', 'imagesrcset', 'poster', 'ping', 'action', 'formaction', 'srcdoc', 'data', 'cite',
  'longdesc', 'lowsrc', 'dynsrc', 'profile', 'manifest', 'xlink:href', 'target', 'download', 'autofocus',
  'tabindex', 'accesskey', 'contenteditable', 'popover', 'popovertarget', 'popovertargetaction'
]

// SVG is left out on purpose: raster formats cannot carry markup.
const INLINE_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)[;,]/i

type ResourceKind = { kind: 'keep'; url: string } | { kind: 'remote' } | { kind: 'drop' }

function classifyResource(raw: string, allowRemote: boolean): ResourceKind {
  const value = raw.trim()
  if (INLINE_IMAGE.test(value)) return { kind: 'keep', url: value }
  // Browsers ignore tabs and newlines inside URLs and read "\" as "/".
  const compact = value.replace(/[\t\n\r]/g, '').replace(/^[\\/]{2}/, 'https://')
  if (!/^https?:/i.test(compact)) return { kind: 'drop' }
  if (!allowRemote) return { kind: 'remote' }
  try {
    const url = new URL(compact)
    // The frame's CSP only allows https, so try the secure version of http images.
    if (url.protocol === 'http:') url.protocol = 'https:'
    return { kind: 'keep', url: url.href }
  } catch {
    return { kind: 'drop' }
  }
}

function decodeCssEscapes(css: string): string {
  return css.replace(/\\(?:([0-9a-f]{1,6})\s?|(\r\n|[\s\S]))/gi, (_all, hex?: string, char?: string) => {
    if (hex) {
      const code = parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    return char && !/[\r\n]/.test(char) ? char : ''
  })
}

/** Removes everything in CSS that can load a resource. The frame's CSP is the second barrier. */
export function sanitizeCss(css: string, allowRemote: boolean): { css: string; blockedRemote: number } {
  let blockedRemote = 0
  const countRemote = (text: string): void => {
    if (/https?:|["'(]\s*\/\//i.test(text)) blockedRemote++
  }

  // Comments and escapes can hide keywords such as u\72l( from the patterns below.
  let out = decodeCssEscapes(css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ''))
    .replace(/\/\*|\*\//g, '')
    .replace(/<!--|-->/g, '')
    // Without "<" the text can never close its own style element.
    .replace(/</g, '')

  out = out.replace(/@import\b[^;]*(?:;|$)/gi, (rule) => {
    countRemote(rule)
    return ''
  })
  out = out.replace(/@font-face\s*\{[^}]*(?:\}|$)/gi, '')
  out = out.replace(/@(?:namespace|charset)\b[^;]*(?:;|$)/gi, '')
  // These accept plain strings as addresses, so url() filtering would miss them.
  out = out.replace(/(?:-webkit-)?(?:image-set|cross-fade)\s*\(|\b(?:image|src)\s*\(/gi, (_fn, offset: number) => {
    countRemote(out.slice(offset, offset + 300))
    return 'blocked('
  })
  out = out.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)?/gi, (_all, a?: string, b?: string, c?: string) => {
    const result = classifyResource((a ?? b ?? c ?? '').trim(), allowRemote)
    if (result.kind === 'keep') return `url("${result.url.replace(/["\\\r\n]/g, encodeURIComponent)}")`
    if (result.kind === 'remote') blockedRemote++
    return 'none'
  })
  // Messages always get a light background, so their dark variants must not apply.
  out = out.replace(/prefers-color-scheme\s*:\s*dark/gi, 'prefers-color-scheme: disabled')
  return { css: out, blockedRemote }
}

/**
 * Turns hostile email HTML into inert markup. This is one of three layers: the result must only
 * be shown through buildEmailDocument (strict CSP) in a sandboxed frame without scripts.
 */
export function sanitizeEmailHtml(html: string, allowRemote: boolean): SanitizedEmail {
  let blockedRemote = 0
  // DOMParser documents are inert: nothing loads and nothing runs.
  const source = new DOMParser().parseFromString(html, 'text/html')

  const sheets: string[] = []
  for (const style of source.querySelectorAll('style')) {
    const result = sanitizeCss(style.textContent ?? '', allowRemote)
    blockedRemote += result.blockedRemote
    const media = style.getAttribute('media')?.trim()
    if (!media || /^(?:all|screen)$/i.test(media)) sheets.push(result.css)
    else if (/^[\w\s(),:.-]+$/.test(media) && !/prefers-color-scheme/i.test(media)) {
      sheets.push(`@media ${media} {\n${result.css}\n}`)
    }
  }
  for (const element of source.querySelectorAll('video[poster], video[src], audio[src], source, svg image, svg use')) {
    const raw = ['poster', 'src', 'srcset', 'href', 'xlink:href'].map((name) => element.getAttribute(name) ?? '')
    if (raw.some((value) => /^\s*(?:https?:)?\/\//i.test(value))) blockedRemote++
  }
  for (const element of source.querySelectorAll(DROP_WITH_CONTENT.join(','))) element.remove()

  const root = DOMPurify.sanitize(source.documentElement.outerHTML, {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    USE_PROFILES: { html: true },
    FORBID_TAGS: [...DROP_WITH_CONTENT, ...DROP_TAG_ONLY],
    FORBID_ATTR: DROP_ATTRIBUTES.filter((name) => name !== 'srcset'),
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false
  }) as HTMLElement
  const body = root.querySelector('body')
  if (!body) return { body: '', bodyAttributes: '', css: sheets.join('\n'), blockedRemote }

  for (const element of [body, ...body.querySelectorAll('*')]) {
    blockedRemote += cleanElement(element, allowRemote)
  }

  const shell = body.cloneNode(false) as Element
  const bodyAttributes = shell.outerHTML.replace(/^<body/i, '').replace(/><\/body>$/i, '')
  return { body: body.innerHTML, bodyAttributes, css: sheets.join('\n'), blockedRemote }
}

function cleanElement(element: Element, allowRemote: boolean): number {
  let blocked = 0
  const tag = element.tagName.toLowerCase()

  const style = element.getAttribute('style')
  if (style !== null) {
    const result = sanitizeCss(style, allowRemote)
    blocked += result.blockedRemote
    element.setAttribute('style', result.css)
  }

  const srcset = element.getAttribute('srcset')
  const hadSrc = element.hasAttribute('src')
  for (const name of ['src', 'background']) {
    const value = element.getAttribute(name)
    if (value === null) continue
    const result = name === 'src' && tag !== 'img' ? { kind: 'drop' as const } : classifyResource(value, allowRemote)
    if (result.kind === 'keep') element.setAttribute(name, result.url)
    else {
      element.removeAttribute(name)
      if (result.kind === 'remote') blocked++
    }
  }
  if (srcset !== null) {
    // src is enough, so srcset is never kept. Without a src, promote its first candidate.
    element.removeAttribute('srcset')
    const first = srcset.trim().split(/[\s,]/)[0] ?? ''
    if (!hadSrc && tag === 'img') {
      const result = classifyResource(first, allowRemote)
      if (result.kind === 'keep') element.setAttribute('src', result.url)
      else if (result.kind === 'remote') blocked++
    }
  }
  for (const name of DROP_ATTRIBUTES) element.removeAttribute(name)

  const href = element.getAttribute('href')
  if (href !== null) {
    const isLink = tag === 'a' || tag === 'area'
    const url = isLink ? safeLinkUrl(href) : null
    if (url) element.setAttribute('href', url)
    else if (!(isLink && /^#[\w.:-]+$/.test(href))) element.removeAttribute('href')
    // A tooltip could claim a different destination than the real one.
    element.removeAttribute('title')
  }
  return blocked
}
