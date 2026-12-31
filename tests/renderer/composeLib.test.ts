// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { localDeadline } from '../../src/renderer/src/components/UndoBar'
import {
  defaultSender, forgotten, hasOthers, mentionsAttachment, ownText, rememberSender, whyNotSent
} from '../../src/renderer/src/lib/composeChecks'
import { parseMailto } from '../../src/renderer/src/lib/mailto'
import { completeEntry, entryAt, formatRecipient, hasRecipient, queryFor, splitEntries } from '../../src/renderer/src/lib/recipients'
import { account, folders } from './harness'

describe('recipients', () => {
  const entries = (value: string) => splitEntries(value).map(({ text }) => text.trim())
  const marta = { name: 'Oliveira, Marta', address: 'marta@a.test' }

  it('splits at commas and semicolons, but not inside a quoted name', () => {
    expect(entries('a@a.test, "Weber, Jonas; Dr." <j@a.test>; c@a.test')).toEqual(['a@a.test', '"Weber, Jonas; Dr." <j@a.test>', 'c@a.test'])
    expect(entries(String.raw`"a \", b" <x@a.test>, c`)).toEqual([String.raw`"a \", b" <x@a.test>`, 'c'])
    expect(entries('"open, end')).toEqual(['"open, end'])
    for (const value of ['', ',', '"', '\\', '"\\', 'a,']) expect(splitEntries(value).at(-1)!.end).toBe(value.length)
    expect(hasRecipient(' , ;')).toBe(false)
  })

  it('completes only the entry at the caret', () => {
    const value = '"Weber, Jonas" <j@a.test>, mar, z@a.test'
    const caret = value.indexOf('mar') + 3
    expect(queryFor(entryAt(value, caret))).toBe('mar')
    const next = completeEntry(value, entryAt(value, caret), marta)
    expect(next.value).toBe('"Weber, Jonas" <j@a.test>, "Oliveira, Marta" <marta@a.test>, z@a.test')
    expect(next.value.slice(0, next.caret)).toMatch(/marta@a\.test>$/)
    expect(completeEntry('mar', entryAt('mar', 3), { name: '', address: 'm@a.test' }).value).toBe('m@a.test, ')
  })

  it('looks up a half-typed quoted name, and nothing for a finished entry', () => {
    expect(queryFor(entryAt('"Weber, Jo', 10))).toBe('Weber, Jo')
    expect(queryFor(entryAt('Jonas <j@a.test>', 16))).toBeNull()
    expect(queryFor(entryAt('a@a.test, ', 10))).toBeNull()
  })

  it('writes names so that they stay one entry', () => {
    expect(formatRecipient({ name: 'Ana López', address: 'a@a.test' })).toBe('Ana López <a@a.test>')
    expect(formatRecipient({ name: 'a@a.test', address: 'a@a.test' })).toBe('a@a.test')
    const hostile = formatRecipient({ name: 'x" <evil@b.test>, "\u202ey\n\\', address: 'a@a.test' })
    expect(splitEntries(hostile)).toHaveLength(1)
    expect(hostile).toMatch(/ <a@a\.test>$/)
    expect(hostile).not.toMatch(/[\u202e\n]/)
  })
})

describe('mailto links', () => {
  it('fills in what everybody sees', () => {
    expect(parseMailto('mailto:a@a.test,b%40a.test?cc=c@a.test&subject=Hi%20there&body=One%0D%0Atwo+2&to=d@a.test')).toEqual({
      to: 'a@a.test, b@a.test, d@a.test', cc: 'c@a.test', subject: 'Hi there', text: 'One\ntwo+2'
    })
  })
  it('ignores bcc, attachments and everything else', () => {
    const fields = parseMailto('mailto:a@a.test?bcc=spy@b.test&BCC=spy@b.test&attach=/etc/passwd&attachment=x&from=y')
    expect(fields).toEqual({ to: 'a@a.test', cc: '', subject: '', text: '' })
  })
  it('survives broken escapes and drops invisible characters', () => {
    expect(parseMailto('mailto:?subject=100%&body=%E2%80%AEhidden%00%0Ax')).toEqual({ to: '', cc: '', subject: '100%', text: 'hidden\nx' })
    expect(parseMailto('mailto:?subject=a%0D%0ABcc:%20spy@b.test').subject).not.toMatch(/[\r\n]/)
  })
})

describe('what may have been forgotten', () => {
  it('knows attachments in English and Spanish', () => {
    for (const text of ['See attached.', 'The attachment has it', 'I am attaching the plan', 'Te adjunto el contrato', 'Van adjuntas las fotos', 'Adjunté todo', 'the enclosed file']) {
      expect(mentionsAttachment(text), text).toBe(true)
    }
    for (const text of ['', 'Hello', 'coadjunto', 'We reattached nothing', 'junto a la casa']) expect(mentionsAttachment(text), text).toBe(false)
  })
  it('does not look at quoted or forwarded text', () => {
    expect(mentionsAttachment('Thanks!\n\nOn Monday, Ana wrote:\n> see attached')).toBe(false)
    expect(mentionsAttachment('FYI\n\n---------- Forwarded message ----------\nThe invoice is attached')).toBe(false)
    expect(mentionsAttachment('> question\nThe answer is attached.')).toBe(true)
    expect(ownText('> a\nmine\nEl lunes, Ana escribió:\n> b')).toBe('mine')
  })
  it('asks about everything at once', () => {
    expect(forgotten({ subject: ' ', text: 'attached' }, 0)).toEqual(['subject', 'attachment'])
    expect(forgotten({ subject: 'x', text: 'attached' }, 1)).toEqual([])
  })
})

it('offers to reply to all only when that reaches someone else', () => {
  const people = (...addresses: string[]) => addresses.map((address) => ({ name: '', address }))
  const message = { fromAddress: 'ana@a.test', to: people('ME@a.test'), cc: people() }
  const own = ['me@a.test', 'studio@a.test']
  expect(hasOthers(message, own)).toBe(false)
  expect(hasOthers({ ...message, cc: people('ana@a.test', 'Studio@a.test') }, own)).toBe(false)
  expect(hasOthers({ ...message, cc: people('leo@a.test') }, own)).toBe(true)
  expect(hasOthers({ ...message, fromAddress: 'me@a.test', to: people('ana@a.test') }, own)).toBe(false)
})

describe('the account for a new mail', () => {
  beforeEach(() => localStorage.clear())
  const other = { ...account, id: 2 }
  const mute = { ...account, id: 3, sending: 'no-server' as const }
  it('is the one of the folder, the last one used, or the first that can send', () => {
    expect(defaultSender([mute, account, other], undefined)?.id).toBe(1)
    rememberSender(2)
    expect(defaultSender([mute, account, other], undefined)?.id).toBe(2)
    expect(defaultSender([mute, account, other], { ...folders[0]!, accountId: 3 })?.id).toBe(3)
    rememberSender(3)
    expect(defaultSender([mute, account, other], undefined)?.id).toBe(1)
    expect(defaultSender([], undefined)).toBeUndefined()
  })
})

it('shows the reason of a failure once, and as the engine wrote it', () => {
  expect(whyNotSent('This mail was not sent. The mail server refused timeout@a.test.')).toBe('The mail server refused timeout@a.test.')
  expect(whyNotSent(null)).toContain('Try again')
})

it('counts down sensibly when the clock of the server is wrong', () => {
  expect(localDeadline(18_000, 10_000)).toBe(18_000)
  expect(localDeadline(5_000_000, 10_000)).toBe(20_000)
  expect(localDeadline(1, 10_000)).toBe(20_000)
})
