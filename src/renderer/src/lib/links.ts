const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/** Returns the normalized URL if it is safe to hand to the system, otherwise null. */
export function safeLinkUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    // No base: relative URLs would otherwise resolve against the app itself.
    const url = new URL(raw.trim())
    return ALLOWED_PROTOCOLS.has(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

/** Splits a URL so the part that decides where it really goes can be emphasized. */
export function splitUrl(url: string): { before: string; host: string; after: string } {
  try {
    const { host } = new URL(url)
    if (host) {
      // Search after any user info, so https://bank.com@evil.com highlights evil.com.
      const authorityStart = url.indexOf('//') + 2
      const pathStart = url.slice(authorityStart).search(/[/?#]/)
      const authorityEnd = pathStart < 0 ? url.length : authorityStart + pathStart
      const at = url.lastIndexOf(host, authorityEnd)
      if (at >= 0) return { before: url.slice(0, at), host, after: url.slice(at + host.length) }
    }
  } catch {
    // Fall through and show it unsplit.
  }
  return { before: '', host: url, after: '' }
}

export type TextPart = { text: string; url: string | null }

// Bounded repetitions keep this linear on very long unbroken strings.
const LINK_PATTERN =
  /\bhttps?:\/\/[^\s<>"]+|\bwww\.[^\s<>"]+|\b[\w.+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,6}/gi

function trimTrailing(match: string): string {
  let end = match.length
  while (end > 0) {
    const char = match[end - 1]!
    if (/[.,;:!?'*\]}]/.test(char)) end--
    else if (char === ')') {
      const body = match.slice(0, end)
      if (body.split(')').length > body.split('(').length) end--
      else break
    } else break
  }
  return match.slice(0, end)
}

/** Splits plain text into literal text and links. The caller renders the parts as text nodes. */
export function linkify(text: string): TextPart[] {
  const parts: TextPart[] = []
  let last = 0
  for (const match of text.matchAll(LINK_PATTERN)) {
    const label = trimTrailing(match[0])
    const candidate = /^https?:/i.test(label)
      ? label
      : /^www\./i.test(label)
        ? `https://${label}`
        : `mailto:${label}`
    const url = safeLinkUrl(candidate)
    if (!url) continue
    if (match.index > last) parts.push({ text: text.slice(last, match.index), url: null })
    parts.push({ text: label, url })
    last = match.index + label.length
  }
  if (last < text.length) parts.push({ text: text.slice(last), url: null })
  return parts
}
