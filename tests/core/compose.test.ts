import PostalMime from 'postal-mime'
import { describe, expect, it } from 'vitest'
import { formatAddress, MAX_RECIPIENTS, parseRecipients, readRecipients } from '../../src/core/sending/addresses'
import { composeFrom, prefixed, referencesOf } from '../../src/core/sending/compose'
import { safeFilename, safeMimeType } from '../../src/core/sending/files'
import { buildMessage, newMessageId, type OutgoingMail } from '../../src/core/sending/message'

const own = ['me@example.org', 'Work@Example.com']
const source = (headers: string[], body = 'Hello\r\nthere', type = 'text/plain; charset=utf-8'): Buffer =>
  Buffer.from([...headers, `Content-Type: ${type}`, '', body].join('\r\n'))
const compose = (kind: 'reply' | 'reply-all' | 'forward', headers: string[], body?: string, type?: string) =>
  composeFrom(kind, source(headers, body, type), { accountId: 1, own })

const mail = [
  'From: Ann Lee <ann@example.net>',
  'To: me@example.org, "Doe, Bob" <bob@example.net>',
  'Cc: WORK@example.com, carl@example.net, BOB@example.net',
  'Subject: Plan',
  'Date: Thu, 01 Jan 2026 10:00:00 +0000',
  'Message-ID: <3@example.net>',
  'In-Reply-To: <2@example.net>',
  'References: <1@example.net> <2@example.net>'
]

describe('reading recipients', () => {
  it.each([
    ['a@example.org', ['a@example.org']],
    ['a@example.org, b@example.org; c@example.org;', ['a@example.org', 'b@example.org', 'c@example.org']],
    ['"Lee, Ann" <a@example.org>, José Ñandú <j@example.org>', ['a@example.org', 'j@example.org']],
    ['<a@example.org>', ['a@example.org']],
    ['a@bücher.example', ['a@xn--bcher-kva.example']],
    [' , ', []]
  ])('%s', (field, expected) => {
    expect(parseRecipients(field).map(({ address }) => address)).toEqual(expected)
  })

  it.each([
    ['a@example.org, nobody', /"nobody" is not a complete/],
    ['a@example.org b@example.org', /not a complete/],
    ['Ann <a@>', /not a complete/],
    ['a@b@example.org', /not a complete/],
    ['jösé@example.org', /special letters/],
    ['a@example.org>\r\nRCPT TO:<x@example.org', /not a complete/],
    ['"a\r\nDATA"@example.org', /not a complete/],
    ['a\u0000b@example.org', /not a complete/]
  ])('names what is wrong in %j', (field, message) => {
    expect(() => parseRecipients(field)).toThrow(message)
  })

  it('needs one recipient, counts each once, and has a limit', () => {
    const field = (count: number): string => Array.from({ length: count }, (_, i) => `p${i}@example.org`).join(',')
    expect(() => readRecipients({ to: ' ', cc: '', bcc: '' })).toThrow(/at least one recipient/)
    expect(readRecipients({ to: 'a@example.org', cc: 'A@example.org', bcc: 'b@example.org' }).all).toHaveLength(2)
    expect(readRecipients({ to: field(MAX_RECIPIENTS), cc: '', bcc: '' }).all).toHaveLength(MAX_RECIPIENTS)
    expect(() => readRecipients({ to: field(MAX_RECIPIENTS), cc: '', bcc: 'x@example.org' })).toThrow(/at most 100/)
  })

  it.each([
    { name: 'Lee, "Ann" \\ Co; (x)', address: 'a@example.org' },
    { name: 'José Ñandú', address: 'a@example.org' },
    { name: 'evil@example.net', address: 'a@example.org' },
    { name: '', address: 'a@example.org' }
  ])('reads back what it writes: $name', (person) => {
    expect(parseRecipients(`${formatAddress(person)}, b@example.org`)[0]).toEqual(person)
  })
})

describe('answering', () => {
  it('goes to the sender and quotes the text', async () => {
    expect(await compose('reply', mail)).toEqual({
      kind: 'reply', accountId: 1, to: 'Ann Lee <ann@example.net>', cc: '', bcc: '', subject: 'Re: Plan',
      text: '\n\nOn Thu, 1 Jan 2026 at 10:00 UTC, Ann Lee <ann@example.net> wrote:\n> Hello\n> there\n',
      inReplyTo: '<3@example.net>',
      references: ['<1@example.net>', '<2@example.net>', '<3@example.net>'],
      attachments: []
    })
  })

  it('goes to everybody once, but not to any own address', async () => {
    const { to, cc } = await compose('reply-all', mail)
    expect({ to, cc }).toEqual({ to: 'Ann Lee <ann@example.net>, "Doe, Bob" <bob@example.net>', cc: 'carl@example.net' })
  })

  it('prefers Reply-To', async () => {
    const headers = [...mail, 'Reply-To: List <list@example.net>']
    expect((await compose('reply', headers)).to).toBe('List <list@example.net>')
    expect((await compose('reply-all', headers)).to).toBe('List <list@example.net>, "Doe, Bob" <bob@example.net>')
  })

  it('answers own mail to the people it was sent to', async () => {
    const headers = ['From: Work@example.com', 'To: ann@example.net, me@example.org', 'Cc: bob@example.net']
    expect(await compose('reply', headers)).toMatchObject({ to: 'ann@example.net, me@example.org', cc: '' })
    expect(await compose('reply-all', headers)).toMatchObject({ to: 'ann@example.net', cc: 'bob@example.net' })
    const note = ['From: me@example.org', 'To: me@example.org']
    expect(await compose('reply-all', note)).toMatchObject({ to: 'me@example.org' })
  })

  it.each([
    ['reply', 'RE: re : Plan', 'Re: Plan'],
    ['reply', 'Re[2]: Plan', 'Re: Plan'],
    ['reply', 'Fwd: Plan', 'Re: Fwd: Plan'],
    ['reply', 'Regarding: x', 'Re: Regarding: x'],
    ['forward', 'FW: fwd: Plan', 'Fwd: Plan'],
    ['forward', 'Re: a\r\nBcc: x', 'Fwd: Re: a Bcc: x'],
    ['reply', '', 'Re:']
  ] as const)('%s: %j', (kind, subject, expected) => {
    expect(prefixed(kind, subject)).toBe(expected)
  })

  it('never quotes hidden text', async () => {
    const html = '<p>Shown</p><div style="display:none">secret</div><p style="font-size:0">tiny</p><!-- comment --><p>End\u200b\u{e0041}</p>'
    const { text } = await compose('reply', mail, html, 'text/html; charset=utf-8')
    expect(text).toMatch(/> Shown/)
    expect(text).toMatch(/> End$/m)
    expect(text).not.toMatch(/secret|tiny|comment|\u200b|\u{e0041}/u)
  })

  it('limits the quote and the list of earlier messages', async () => {
    const { text } = await compose('reply', mail, 'x'.repeat(200_000))
    expect(text.length).toBeLessThan(51_000)
    expect(text).toContain('[...]')
    const ids = Array.from({ length: 50 }, (_, i) => `<${i}@x>`)
    const references = referencesOf({ messageId: '<last@x>', inReplyTo: '', references: ids.join(' ') })
    expect(references).toHaveLength(20)
    expect([references[0], references.at(-1)]).toEqual(['<0@x>', '<last@x>'])
  })
})

describe('forwarding', () => {
  const withFile = (name: string, size = 3): [string, string] => [
    ['--b', 'Content-Type: text/plain', '', 'Look', '--b', `Content-Type: application/pdf; name="${name}"`,
      `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '',
      Buffer.alloc(size, 1).toString('base64').replace(/.{76}/g, '$&\r\n'), '--b--', ''].join('\r\n'),
    'multipart/mixed; boundary=b'
  ]

  it('takes the text, a header block and the attachments along, and has no recipients', async () => {
    const draft = await compose('forward', mail, ...withFile('../../etc/plan.pdf'))
    expect(draft).toMatchObject({ to: '', cc: '', subject: 'Fwd: Plan', inReplyTo: null })
    expect(draft.text).toBe(
      '\n\n---------- Forwarded message ----------\nFrom: Ann Lee <ann@example.net>\nDate: Thu, 1 Jan 2026 at 10:00 UTC\n' +
        'Subject: Plan\nTo: me@example.org, "Doe, Bob" <bob@example.net>\n' +
        'Cc: WORK@example.com, carl@example.net, BOB@example.net\n\nLook\n'
    )
    expect(draft.attachments).toEqual([{ filename: 'plan.pdf', mimeType: 'application/pdf', data: Buffer.alloc(3, 1) }])
  })

  it('says so when the attachments are too large', async () => {
    await expect(compose('forward', mail, ...withFile('big.pdf', 19 * 1024 * 1024))).rejects.toThrow(
      /cannot be forwarded.*19 MB.*18 MB/
    )
  })
})

describe('files', () => {
  it.each([
    ['C:\\Users\\me\\a.txt', 'a.txt'],
    ['../a.txt', 'a.txt'],
    ['a\r\nX: y\u0000.txt', 'a X: y .txt'],
    ['exe\u202etxt.pdf', 'exe txt.pdf'],
    ['..', 'attachment'],
    ['', 'attachment'],
    [`${'x'.repeat(300)}.pdf`, `${'x'.repeat(196)}.pdf`]
  ])('%j', (name, expected) => expect(safeFilename(name)).toBe(expected))

  it('takes only plain types', () => {
    expect(safeMimeType('Text/Plain; charset=utf-8')).toBe('text/plain')
    expect(safeMimeType('text/plain\r\nX: y')).toBe('application/octet-stream')
    expect(safeMimeType('')).toBe('application/octet-stream')
  })
})

describe('the message', () => {
  const build = async (change: Partial<OutgoingMail> = {}): Promise<string> =>
    (
      await buildMessage({
        messageId: '<id@example.org>', from: { name: 'José, Me', address: 'me@example.org' },
        to: [{ name: 'Ann', address: 'ann@example.net' }], cc: [], subject: 'Señal', text: 'ñandú\n.\n> quote  \n',
        inReplyTo: null, references: [], attachments: [], ...change
      })
    ).toString('latin1')

  it('is plain text in UTF-8 and says nothing about the computer', async () => {
    const raw = await build()
    const parsed = await PostalMime.parse(raw)
    expect(parsed).toMatchObject({
      from: { name: 'José, Me', address: 'me@example.org' }, subject: 'Señal', messageId: '<id@example.org>'
    })
    expect(parsed.text).toBe('ñandú\n.\n> quote  \n')
    expect(parsed.html).toBeUndefined()
    const names = parsed.headers.map(({ key }) => key).sort()
    expect(names).toEqual([
      'content-transfer-encoding', 'content-type', 'date', 'from', 'message-id', 'mime-version', 'subject', 'to'
    ])
    expect(raw).not.toMatch(/[^\r]\n/)
    expect(newMessageId('me@example.org')).toMatch(/^<[0-9a-f-]{36}@example\.org>$/)
  })

  it('cannot be given other headers', async () => {
    const raw = await build({
      subject: 'a\r\nBcc: x@example.org',
      from: { name: 'Me\r\nX-Evil: 1', address: 'me@example.org' },
      attachments: [{ filename: 'a"\r\nX-Evil: 1.txt', mimeType: 'text/plain', data: Buffer.from('hi') }]
    })
    expect(raw).not.toMatch(/^(Bcc|X-Evil):/im)
  })

  it('names nobody when all recipients are hidden', async () => {
    expect(await build({ to: [] })).toMatch(/^To: "?undisclosed-recipients"?:;\r$/m)
  })
})
