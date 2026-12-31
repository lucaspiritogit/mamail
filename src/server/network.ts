import { lookup as dnsLookup } from 'node:dns'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import type { LookupAddress } from 'node:dns'
import type { DiscoveryDeps } from '../core/discovery'
import { createSmtpClient, type SmtpClientFactory } from '../core/sending/smtp'
import { createImapClient, type ImapClientFactory } from '../core/sync/client'

/** https://www.iana.org/assignments/iana-ipv4-special-registry */
const SPECIAL_V4 = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) SPECIAL_V4.addSubnet(network, bits, 'ipv4')

/** Only 2000::/3 is in public use. Parts of it wrap IPv4 addresses or are reserved. */
const PUBLIC_V6 = new BlockList()
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6')
const SPECIAL_V6 = new BlockList()
for (const [network, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  SPECIAL_V6.addSubnet(network, bits, 'ipv6')
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !SPECIAL_V4.check(address, 'ipv4')
  return family === 6 && PUBLIC_V6.check(address, 'ipv6') && !SPECIAL_V6.check(address, 'ipv6')
}

export type ResolveAll = (host: string) => Promise<LookupAddress[]>

const resolveAll: ResolveAll = (host) =>
  new Promise((resolve, reject) =>
    dnsLookup(host, { all: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)))
  )

/** Looks like a name that does not exist, so nobody can use Mamail to find out what is in the network. */
const notFound = (): Error => Object.assign(new Error('Not a public address'), { code: 'ENOTFOUND' })

/** Every address has to be public: a name with a mix of both is not an honest mail provider. */
async function publicAddresses(host: string, resolve: ResolveAll): Promise<LookupAddress[]> {
  const family = isIP(host)
  const addresses = family ? [{ address: host, family }] : await resolve(host)
  if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) throw notFound()
  return addresses
}

/**
 * Downloads for the search of server settings. The domain comes from what the user typed and from
 * redirects, so it must not lead into the server's own network. The connection uses exactly the
 * addresses that were checked; looking them up again could give different ones.
 */
export const createPublicFetch =
  (resolve: ResolveAll = resolveAll, request: typeof httpsRequest = httpsRequest): DiscoveryDeps['fetch'] =>
  async (target, init) => {
    const url = new URL(target)
    if (url.protocol !== 'https:' || url.port || url.username || url.password) throw notFound()
    const addresses = await publicAddresses(url.hostname.replace(/^\[|\]$/g, ''), resolve)
    const lookup: LookupFunction = (_host, options, callback) =>
      options.all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family)
    return new Promise<Response>((done, fail) => {
      request(
        url,
        {
          lookup,
          agent: false,
          signal: init.signal ?? undefined,
          headers: { ...Object.fromEntries(new Headers(init.headers)), 'user-agent': 'Mamail' }
        },
        (response) => {
          const headers = new Headers()
          const { location } = response.headers
          if (location) headers.set('location', location)
          response.on('error', () => {})
          const status = response.statusCode ?? 0
          if (status < 200 || status > 599) {
            response.destroy()
            return fail(notFound())
          }
          const empty = [204, 205, 304].includes(status)
          if (empty) response.resume()
          done(new Response(empty ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), { status, headers }))
        }
      )
        .on('error', fail)
        .end()
    })
  }

/** IMAP connections to public addresses only. The host stays the name for the certificate check. */
export const createPublicImapClient =
  (create: ImapClientFactory = createImapClient, resolve: ResolveAll = resolveAll): ImapClientFactory =>
  (login) => {
    const client = create(login)
    const connect = client.connect.bind(client)
    client.connect = async () => {
      const addresses = await publicAddresses(login.server.host, resolve)
      // imapflow took the name for the certificate from the host when it was created.
      ;(client as unknown as { host: string }).host = (addresses.find(({ family }) => family === 4) ?? addresses[0]!).address
      await connect()
    }
    return client
  }

/** The same for sending. The name is looked up once, and the connection goes to the address that was checked. */
export const createPublicSmtpClient =
  (create: SmtpClientFactory = createSmtpClient, resolve: ResolveAll = resolveAll): SmtpClientFactory =>
  async (login) => {
    const addresses = await publicAddresses(login.server.host, resolve)
    return create({ ...login, address: (addresses.find(({ family }) => family === 4) ?? addresses[0]!).address })
  }
