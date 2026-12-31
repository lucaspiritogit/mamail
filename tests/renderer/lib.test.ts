import { describe, expect, it } from 'vitest'
import { cleanText, formatAgo, formatListDate, formatSize } from '../../src/renderer/src/lib/format'
import { linkify, safeLinkUrl, splitUrl } from '../../src/renderer/src/lib/links'
import { plainError } from '../../src/renderer/src/lib/result'

describe('formatListDate', () => {
  const now = new Date(2026, 2, 18, 15, 30).getTime()
  const at = (...parts: [number, number, number, number?, number?]) =>
    formatListDate(new Date(...parts).getTime(), now, 'en-US').replace(/\s/g, ' ')

  it('shows the time today, including just after midnight', () => {
    expect(at(2026, 2, 18, 9, 5)).toBe('9:05 AM')
    expect(at(2026, 2, 18, 0, 0)).toBe('12:00 AM')
  })
  it('goes by calendar day, not by 24 hours', () => expect(at(2026, 2, 17, 23, 59)).toBe('Yesterday'))
  it('shows the weekday within a week', () => {
    expect(at(2026, 2, 16)).toBe('Monday')
    expect(at(2026, 2, 12)).toBe('Thursday')
  })
  it('shows day and month, and the year only when it differs', () => {
    expect(at(2026, 2, 11)).toBe('Mar 11')
    expect(at(2025, 11, 31)).toBe('Dec 31, 2025')
  })
  it('shows a date for wrong clocks in the future', () => expect(at(2026, 2, 20)).toBe('Mar 20'))
})

it('formats ages and sizes', () => {
  expect(formatAgo(0, 30_000)).toBe('just now')
  expect(formatAgo(0, 5 * 60_000)).toBe('5 min ago')
  expect(formatAgo(0, 3 * 3_600_000)).toBe('3 hr ago')
  expect(formatSize(900)).toBe('900 B')
  expect(formatSize(84_212)).toBe('82 KB')
  expect(formatSize(5_500_000)).toBe('5.2 MB')
})

it('removes direction overrides that disguise file names', () => {
  expect(cleanText('invoice\u202efdp.exe')).toBe('invoice fdp.exe')
})

describe('links', () => {
  it('accepts only http, https and mailto', () => {
    expect(safeLinkUrl('https://a.test')).toBe('https://a.test/')
    for (const url of ['javascript:x', 'file:///c:/', 'data:text/html,x', '/a', '', null]) expect(safeLinkUrl(url)).toBeNull()
  })

  it('highlights the real host', () => {
    expect(splitUrl('https://bank.test@evil.test/bank.test')).toEqual({ before: 'https://bank.test@', host: 'evil.test', after: '/bank.test' })
    expect(splitUrl('mailto:a@b.test').host).toBe('mailto:a@b.test')
  })

  it('finds links in text without trailing punctuation', () => {
    const urls = (text: string) => linkify(text).filter((part) => part.url).map((part) => part.url)
    expect(urls('See https://a.test/x. Or (www.b.test/y), or write me@c.test!')).toEqual([
      'https://a.test/x', 'https://www.b.test/y', 'mailto:me@c.test'
    ])
    expect(urls('https://a.test/wiki/X_(y)')).toEqual(['https://a.test/wiki/X_(y)'])
    expect(urls('javascript:alert(1) file:///etc')).toEqual([])
  })

  it('returns every character of the text', () => {
    const text = '<b>https://a.test</b>, then\nmore'
    expect(linkify(text).map((part) => part.text).join('')).toBe(text)
  })

  it('stays fast on long unbroken text', () => {
    const start = performance.now()
    linkify('a.'.repeat(200_000))
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

it('explains technical errors and keeps readable ones', () => {
  expect(plainError('getaddrinfo ENOTFOUND imap.x')).toContain('could not be found')
  expect(plainError('AUTHENTICATIONFAILED')).toContain('did not accept')
  expect(plainError('This mailbox is full.')).toBe('This mailbox is full.')
})
