import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { describe, expect, it } from 'vitest'
import { buildEmailDocument, EMAIL_FRAME_SANDBOX, emailCsp } from '../../src/renderer/src/lib/emailDocument'

const page = readFileSync(resolve(__dirname, '../../src/renderer/index.html'), 'utf8')
const policy = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(page)![1]!
const directives = new Map(policy.split(';').map((part) => {
  const [name, ...values] = part.trim().split(/\s+/)
  return [name!, values]
}))

describe('email frame', () => {
  it('never allows scripts, popups, forms or top navigation', () => {
    expect(EMAIL_FRAME_SANDBOX).toBe('allow-same-origin')
  })

  it('allows only inline images and styles, plus https images on request', () => {
    expect(emailCsp(false)).toMatch(/^default-src 'none'; img-src data:; style-src 'unsafe-inline'/)
    expect(emailCsp(true)).toMatch(/^default-src 'none'; img-src data: https:; style-src 'unsafe-inline'/)
  })

  it('puts the policy before any content from the message', () => {
    const doc = buildEmailDocument({ body: 'BODY', bodyAttributes: '', css: 'CSS', blockedRemote: 0 }, false)
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('CSS'))
    expect(doc).toMatch(/^<!doctype html><html><head><meta http-equiv="Content-Security-Policy"/)
  })
})

describe('app window', () => {
  it('blocks by default and never allows arbitrary inline or evaluated scripts', () => {
    expect(directives.get('default-src')).toEqual(["'none'"])
    expect(directives.get('script-src')).toHaveLength(2)
    expect(directives.get('script-src')![0]).toBe("'self'")
    for (const name of ['frame-src', 'object-src', 'base-uri', 'form-action']) {
      expect(directives.get(name)).toEqual(["'none'"])
    }
  })

  it('permits what the email frame inherits', () => {
    expect(directives.get('img-src')).toEqual(["'self'", 'data:', 'https:'])
    expect(directives.get('style-src')).toContain("'unsafe-inline'")
  })

  it('contains the hash of the current React refresh preamble', () => {
    const { preambleCode } = react as unknown as { preambleCode: string }
    const hash = createHash('sha256').update(preambleCode.replace('__BASE__', '/')).digest('base64')
    expect(directives.get('script-src')![1]).toBe(`'sha256-${hash}'`)
  })
})
