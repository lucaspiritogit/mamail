import { isIPv6, type BlockList } from 'node:net'

const WINDOW = 15 * 60_000
export const MAX_PER_CLIENT = 5
/** Against guessing from many addresses. Sessions that are already open are not affected. */
export const MAX_TOTAL = 100

/** Counts login attempts in memory. An attempt counts before it is checked, so parallel ones cannot slip through. */
export class LoginLimiter {
  private readonly attempts = new Map<string, number[]>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Returns the seconds to wait, or 0 when this attempt may go ahead. */
  take(client: string): number {
    const since = this.now() - WINDOW
    for (const [key, times] of this.attempts) {
      const recent = times.filter((time) => time > since)
      if (recent.length > 0) this.attempts.set(key, recent)
      else this.attempts.delete(key)
    }
    const own = this.attempts.get(client) ?? []
    const all = [...this.attempts.values()].flat()
    const blocking = own.length >= MAX_PER_CLIENT ? own : all.length >= MAX_TOTAL ? all : null
    if (blocking) return Math.max(1, Math.ceil((Math.min(...blocking) - since) / 1000))
    this.attempts.set(client, [...own, this.now()])
    return 0
  }

  succeeded(client: string): void {
    this.attempts.delete(client)
  }
}

/** Without the IPv6 form that IPv4 connections have on a socket for both. */
export const plainAddress = (address: string): string => address.trim().replace(/^::ffff:(?=\d+\.)/i, '')
const contains = (list: BlockList, address: string): boolean => {
  try {
    return list.check(address, isIPv6(address) ? 'ipv6' : 'ipv4')
  } catch {
    return false
  }
}

/** One IPv6 customer has at least a /64, so single addresses mean nothing. */
function group(address: string): string {
  if (!isIPv6(address)) return address
  const [head = '', tail] = address.toLowerCase().split('%')[0]!.split('::')
  const start = head ? head.split(':') : []
  const end = tail ? tail.split(':') : []
  const full = tail === undefined ? start : [...start, ...Array<string>(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end]
  return full.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':')
}

/**
 * Who is asking. X-Forwarded-For counts only when the connection comes from a trusted proxy, and only
 * up to the first address that is not one: everything further left was written by the client.
 */
export function clientAddress(remote: string | undefined, forwardedFor: string | undefined, trusted: BlockList | null): string {
  let client = plainAddress(remote ?? '')
  if (trusted && forwardedFor) {
    const hops = forwardedFor.split(',').map(plainAddress)
    while (hops.length > 0 && contains(trusted, client)) client = hops.pop()!
  }
  return group(client)
}
