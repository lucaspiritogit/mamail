import { expect, it } from 'vitest'
import { parseBody } from '../../src/main/sync/body'
import { imapOptions } from '../../src/main/sync/client'
import { uidSet } from '../../src/main/sync/fetch'
import { decodeCharset, decodeTransfer, htmlToText, toSnippet } from '../../src/main/sync/text'

const PNG = 'iVBORw0KGgo='

const mail = (html: string): Buffer =>
  Buffer.from(
    [
      'From: a@example.org',
      'MIME-Version: 1.0',
      'Content-Type: multipart/related; boundary=b',
      '',
      '--b',
      'Content-Type: text/html; charset=utf-8',
      '',
      html,
      '--b',
      'Content-Type: image/png',
      'Content-ID: <logo@x>',
      'Content-Transfer-Encoding: base64',
      '',
      PNG,
      '--b',
      'Content-Type: image/svg+xml',
      'Content-ID: <vector@x>',
      '',
      '<svg/>',
      '--b',
      'Content-Type: application/pdf; name=a.pdf',
      'Content-Disposition: attachment; filename=a.pdf',
      '',
      'pdf',
      '--b--',
      ''
    ].join('\r\n')
  )

it('inlines cid images, lists real attachments and keeps the html raw', async () => {
  const { body, snippet } = await parseBody(
    mail('<style>p{}</style><p>Hi &amp; bye</p><script>x</script><img src="cid:logo@x"><img src="cid:vector@x">')
  )
  expect(body.html).toContain(`src="data:image/png;base64,${PNG}"`)
  expect(body.html).toContain('src="cid:vector@x"')
  expect(body.html).toContain('<script>')
  expect(body.attachments.map((entry) => entry.filename)).toContain('a.pdf')
  expect(body.attachments.map((entry) => entry.mimeType)).not.toContain('image/png')
  expect(snippet).toBe('Hi & bye')
})

it('makes snippets from partial and encoded text', () => {
  expect(toSnippet(htmlToText('<head><style>a{b:c}'))).toBe('')
  expect(toSnippet(htmlToText('<p>One<br>two</p><a href="htt'))).toBe('One two')
  expect(toSnippet('a\u200b\u00ad  b\r\n')).toBe('a b')
  expect(decodeCharset(decodeTransfer(Buffer.from('caf=E9 =\r\nok='), 'QUOTED-PRINTABLE'), 'iso-8859-1')).toBe('café ok')
  expect(decodeCharset(decodeTransfer(Buffer.from('aG9s\r\nYQ=='), 'base64'), 'no-such-charset')).toBe('hola')
})

it('writes compact UID sets', () => {
  expect(uidSet([7, 3, 2, 1, 9, 10])).toBe('1:3,7,9:10')
})

it('always verifies certificates and requires encryption', () => {
  const login = { username: 'u', password: 'p' }
  const secure = imapOptions({ ...login, server: { host: 'h', port: 993, secure: true } })
  const upgrade = imapOptions({ ...login, server: { host: 'h', port: 143, secure: false } })
  expect(secure).toMatchObject({ secure: true, logger: false, tls: { rejectUnauthorized: true } })
  expect(upgrade).toMatchObject({ secure: false, doSTARTTLS: true, tls: { rejectUnauthorized: true } })
})
