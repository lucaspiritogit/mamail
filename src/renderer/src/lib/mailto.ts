import { cleanText } from './format'

export interface MailtoFields {
  to: string
  cc: string
  subject: string
  text: string
}

export const isMailto = (url: string): boolean => /^mailto:/i.test(url)

function decode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

const decodeList = (text: string): string[] => text.split(',').map((part) => cleanText(decode(part))).filter(Boolean)

/** Keeps line breaks, and drops everything invisible that could hide text from the person who sends it. */
const cleanBody = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')

/**
 * What a mailto: link asks for. The link comes from a stranger, so only fields that everybody sees at
 * once are taken: never bcc, and never attachments.
 */
export function parseMailto(url: string): MailtoFields {
  const [path = '', query = ''] = url.replace(/^mailto:/i, '').replace(/#.*$/s, '').split(/\?(.*)/s)
  const to = decodeList(path)
  const cc: string[] = []
  let subject = ''
  let text = ''
  for (const part of query.replace(/&amp;/gi, '&').split('&')) {
    const [name = '', value = ''] = part.split(/=(.*)/s)
    switch (decode(name).toLowerCase()) {
      case 'to': to.push(...decodeList(value)); break
      case 'cc': cc.push(...decodeList(value)); break
      case 'subject': subject = cleanText(decode(value)); break
      case 'body': text = cleanBody(decode(value)); break
    }
  }
  return { to: to.join(', '), cc: cc.join(', '), subject, text }
}
