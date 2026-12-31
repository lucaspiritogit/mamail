import PostalMime from 'postal-mime'
import type { StoredBody } from '../db/store'
import { htmlToText, toSnippet } from './text'

const MAX_INLINE_IMAGE = 5 * 1024 * 1024
const MAX_INLINE_TOTAL = 15 * 1024 * 1024
/** Enough to find a mail by its content without indexing megabytes of quoted text. */
const MAX_SEARCH_TEXT = 200_000
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp'])

export interface ParsedBody {
  body: StoredBody
  snippet: string
  searchText: string
}

const toBuffer = (content: ArrayBuffer | Uint8Array | string): Buffer => {
  if (typeof content === 'string') return Buffer.from(content)
  return content instanceof Uint8Array
    ? Buffer.from(content.buffer, content.byteOffset, content.byteLength)
    : Buffer.from(content)
}

const normalizeCid = (value: string): string => {
  const plain = value.trim().replace(/^<|>$/g, '').replace(/&amp;/gi, '&')
  try {
    return decodeURIComponent(plain).toLowerCase()
  } catch {
    return plain.toLowerCase()
  }
}

/** The returned html is untrusted and unsanitized; the renderer is responsible for that. */
export async function parseBody(source: Buffer): Promise<ParsedBody> {
  const email = await PostalMime.parse(source)
  const parts = email.attachments.map((part) => ({ part, data: toBuffer(part.content), inlined: false }))
  const byCid = new Map(
    parts.filter(({ part }) => part.contentId).map((entry) => [normalizeCid(entry.part.contentId!), entry])
  )

  let total = 0
  const html =
    email.html?.replace(/(["'(=]\s*)cid:([^"'\s)>]+)/gi, (whole: string, prefix: string, cid: string) => {
      const entry = byCid.get(normalizeCid(cid))
      if (!entry || !INLINE_TYPES.has(entry.part.mimeType)) return whole
      // Counted per use, so that one image referenced a thousand times cannot blow up the result.
      if (entry.data.length > MAX_INLINE_IMAGE || total + entry.data.length > MAX_INLINE_TOTAL) return whole
      total += entry.data.length
      entry.inlined = true
      return `${prefix}data:${entry.part.mimeType};base64,${entry.data.toString('base64')}`
    }) ?? null

  const text = email.text ?? null
  const plain = text?.trim() ? text : html ? htmlToText(email.html!.slice(0, MAX_SEARCH_TEXT * 2)) : ''
  return {
    body: {
      html,
      text,
      attachments: parts
        .filter((entry) => !entry.inlined)
        .map(({ part, data }) => ({
          filename: part.filename || 'attachment',
          mimeType: part.mimeType || 'application/octet-stream',
          size: data.length
        }))
    },
    snippet: toSnippet(plain.slice(0, 5000)),
    searchText: plain.slice(0, MAX_SEARCH_TEXT)
  }
}
