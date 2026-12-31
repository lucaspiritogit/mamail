import { expect, it } from 'vitest'
import { discoverSettings, type DiscoveryDeps } from '../../src/core/discovery'

const config = (host: string, socket = 'SSL', authentication = 'password-cleartext'): string => `<?xml version="1.0"?>
<clientConfig version="1.1"><emailProvider id="x">
  <incomingServer type="pop3"><hostname>pop.wrong.example</hostname><port>995</port><socketType>SSL</socketType></incomingServer>
  <incomingServer type="imap"><hostname>${host}</hostname><port>993</port><socketType>${socket}</socketType>
    <authentication>${authentication}</authentication><username>%EMAILLOCALPART%</username></incomingServer>
  <outgoingServer type="smtp"><hostname>smtp.%EMAILDOMAIN%</hostname><port>587</port><socketType>STARTTLS</socketType></outgoingServer>
</emailProvider></clientConfig>`

function deps(
  pages: Record<string, string | Response>,
  mx: string[] = []
): DiscoveryDeps & { urls: string[]; lookups: string[] } {
  const urls: string[] = []
  const lookups: string[] = []
  return {
    urls,
    lookups,
    timeoutMs: 100,
    fetch: async (url) => {
      urls.push(url)
      const page = pages[url]
      if (page instanceof Response) return page
      return page === undefined ? new Response('', { status: 404 }) : new Response(page)
    },
    resolveMx: async (domain) => {
      lookups.push(domain)
      if (!mx.length) throw new Error('ENOTFOUND')
      return mx.map((exchange, index) => ({ exchange, priority: 10 - index }))
    }
  }
}

it.each([
  ['a@gmail.com', 'imap.gmail.com', 'https://support.google.com/accounts/answer/185833'],
  ['a@yahoo.com.ar', 'imap.mail.yahoo.com', 'https://help.yahoo.com/kb/SLN15241.html'],
  ['a@me.com', 'imap.mail.me.com', 'https://support.apple.com/en-us/102654']
])('knows %s without any request', async (email, host, helpUrl) => {
  const mock = deps({})
  const found = await discoverSettings(email, mock)
  expect(found).toMatchObject({ imap: { host, port: 993, secure: true }, supported: true, helpUrl })
  expect(found.hint).toMatch(/app password/)
  expect(mock.urls).toEqual([])
})

it.each(['a@outlook.com', 'a@hotmail.es', 'a@hotmail.co.uk', 'a@live.com', 'a@live.com.ar', 'a@msn.com'])(
  'sends %s to Microsoft sign-in',
  async (email) => {
    const mock = deps({})
    expect(await discoverSettings(email, mock)).toMatchObject({ provider: 'outlook', signIn: 'microsoft', supported: true })
    expect(mock.urls).toEqual([])
  }
)

it.each([
  ['aspmx.l.google.com', 'gmail', 'password'],
  ['mx1.hostinger.com', 'hostinger', 'password'],
  ['mx1.titan.email', 'titan', 'password'],
  ['acme-com.mail.protection.outlook.com', 'outlook', 'microsoft'],
  ['acme-com.a-v1.mx.microsoft', 'outlook', 'microsoft']
])('recognizes the mail exchanger %s', async (exchange, provider, signIn) => {
  expect(await discoverSettings('a@acme.com', deps({}, [exchange]))).toMatchObject({ provider, signIn, supported: true })
})

it("prefers the domain's own settings to the ISPDB", async () => {
  const mock = deps({
    'https://autoconfig.acme.com/mail/config-v1.1.xml': config('imap.acme.com'),
    'https://autoconfig.thunderbird.net/v1.1/acme.com': config('wrong.example.com')
  })
  expect(await discoverSettings('a@acme.com', mock)).toMatchObject({
    provider: 'generic',
    imap: { host: 'imap.acme.com', port: 993, secure: true },
    smtp: { host: 'smtp.acme.com', port: 587, secure: false },
    hint: expect.stringContaining('before the @')
  })
})

it('looks up the domain of the mail exchanger in the ISPDB', async () => {
  const mock = deps({ 'https://autoconfig.thunderbird.net/v1.1/host.example': config('imap.host.example') }, [
    'mx.eu.host.example'
  ])
  expect((await discoverSettings('a@acme.com', mock)).imap?.host).toBe('imap.host.example')
})

it('sends the domain only, never the address', async () => {
  const mock = deps({}, ['mx.host.example'])
  const found = await discoverSettings('very.private@acme.com', mock)
  expect(found).toMatchObject({ provider: 'generic', imap: null, smtp: null, supported: true })
  expect(mock.urls.length).toBeGreaterThan(2)
  expect([...mock.urls, ...mock.lookups].filter((entry) => /private|@|%40/.test(entry))).toEqual([])
  expect(mock.urls.every((url) => url.startsWith('https://'))).toBe(true)
})

it('ignores plaintext servers, oversized answers, downgrades and timeouts', async () => {
  const own = 'https://autoconfig.acme.com/mail/config-v1.1.xml'
  const cases: Record<string, string | Response>[] = [
    { [own]: config('imap.acme.com', 'plain') },
    { [own]: config('imap.acme.com') + ' '.repeat(300 * 1024) },
    { [own]: new Response(null, { status: 302, headers: { location: 'http://acme.com/config.xml' } }) }
  ]
  for (const pages of cases) expect((await discoverSettings('a@acme.com', deps(pages))).imap).toBeNull()

  const hanging: DiscoveryDeps = {
    timeoutMs: 30,
    fetch: (_url, init) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
    resolveMx: () => new Promise(() => {})
  }
  expect((await discoverSettings('a@acme.com', hanging)).imap).toBeNull()
})

it('reports providers that only offer a browser sign-in', async () => {
  const mock = deps({ 'https://autoconfig.thunderbird.net/v1.1/acme.com': config('imap.acme.com', 'SSL', 'OAuth2') })
  expect(await discoverSettings('a@acme.com', mock)).toMatchObject({ supported: false })
})
