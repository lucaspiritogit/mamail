import { beforeAll } from 'vitest'

/** Tests talk to servers they start themselves. A request to anywhere else, such as Microsoft, is a bug. */
beforeAll(() => {
  const real = globalThis.fetch
  globalThis.fetch = async (target, init) => {
    const { hostname, href } = new URL(target instanceof Request ? target.url : target)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new Error(`Tests must not contact ${href}`)
    return real(target, init)
  }
})
