import { domainToASCII } from 'node:url'

/** A DNS name with at least two labels and no IP address. Expects ASCII (punycode). */
export function isHostname(value: string): boolean {
  return (
    value.length <= 253 &&
    /^([a-z0-9_]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/i.test(value)
  )
}

/** Lowercase punycode form of a host name typed by a person, or null when it is not one. */
export function normalizeHostname(value: string): string | null {
  // domainToASCII parses like a URL and would silently cut "host/path" down to "host".
  if (/[\s/\\?#:@%[\]]/.test(value)) return null
  const ascii = domainToASCII(value).toLowerCase()
  return isHostname(ascii) ? ascii : null
}
