// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { checkNewPassword, WebGate } from '../../src/renderer/src/components/WebGate'
import type { SessionState, WebSession } from '../../src/renderer/src/lib/httpApi'
import { fail, mount, ok, summary, type Page } from './harness'

let page: Page
let end: () => Promise<void>
beforeEach(() => void (page = mount()))
afterEach(() => page.close())

function session(state: SessionState, change: Partial<WebSession> = {}): WebSession {
  let signedOut = () => {}
  end = async () => {
    signedOut()
    await page.settle()
  }
  return {
    check: async () => ok(state),
    setup: async () => ok(null),
    login: async () => ok(null),
    logout: async () => ok(null),
    onSignedOut: (listener) => {
      signedOut = listener
      return () => {}
    },
    onConnection: () => () => {},
    ...change
  }
}
const open = (value: WebSession, api = page.api({ listMessages: async () => ok({ messages: [summary(1)], next: null }) })) =>
  page.render(api, <WebGate session={value}><App /></WebGate>)
const input = (name: string) => page.container.querySelector<HTMLInputElement>(`input[name=${name}]`)

describe('login', () => {
  it('asks for the password and opens the app', async () => {
    const login = vi.fn(async () => ok(null))
    await open(session('login', { login }))
    expect(page.row(1)).toBeNull()
    expect(input('password')!.autocomplete).toBe('current-password')
    expect(input('username')!.autocomplete).toBe('username')
    await page.type(input('password'), 'my long password')
    await page.submit()
    expect(login).toHaveBeenCalledWith('my long password')
    expect(page.row(1)).not.toBeNull()
  })

  it('empties the field after a wrong password and says so', async () => {
    await open(session('login', { login: async () => fail('This password is not right.') }))
    await page.type(input('password'), 'wrong')
    await page.submit()
    expect(page.container.querySelector('[role=alert]')!.textContent).toBe('This password is not right.')
    expect(input('password')!.value).toBe('')
    expect(document.activeElement).toBe(input('password'))
  })

  it('offers another try when the server does not answer', async () => {
    const check = vi.fn<WebSession['check']>(async () => ok('login'))
    check.mockResolvedValueOnce(fail('offline'))
    await open(session('login', { check }))
    expect(page.container.textContent).toContain('Mamail is not answering')
    await page.click(page.button('Try again'))
    expect(input('password')).not.toBeNull()
  })

  it('covers the app when the session ends and gives it back unchanged', async () => {
    await open(session('ready'))
    await page.click(page.row(1), {}, 90)
    const message = page.container.querySelector('.message')
    await end()
    expect(page.container.querySelector('dialog.cover')!.hasAttribute('open')).toBe(true)
    expect(page.container.textContent).toContain('Your login has ended')
    await page.type(input('password'), 'x')
    await page.submit()
    expect(page.container.querySelector('dialog.cover')).toBeNull()
    expect(message).not.toBeNull()
    expect(page.container.querySelector('.message')).toBe(message)
  })

  it('logs out and takes the mail off the page', async () => {
    const logout = vi.fn(async () => ok(null))
    await open(session('ready', { logout }))
    await page.click(page.button('[×]Log out'))
    expect(logout).toHaveBeenCalledTimes(1)
    expect(page.row(1)).toBeNull()
    expect(input('password')).not.toBeNull()
  })

  it('has no log out button in the desktop app', async () => {
    await page.render(page.api(), <App />)
    expect(page.container.textContent).not.toContain('Log out')
  })
})

describe('setup', () => {
  it('checks the new password', () => {
    expect(checkNewPassword('short', 'short')).toContain('at least 12')
    expect(checkNewPassword('123456789012', '123456789013')).toContain('not the same')
    expect(checkNewPassword('123456789012', '123456789012')).toBeNull()
  })

  it('sends the code only with a good password, then opens the app', async () => {
    const setup = vi.fn(async () => ok(null))
    let state: SessionState = 'setup'
    await open(session('setup', { setup, check: async () => ok(state) }))
    expect(page.container.textContent).toContain('console where you started the server')
    expect(input('new-password')!.autocomplete).toBe('new-password')
    await page.type(input('setup-code'), ' ABCDE-12345 ')
    await page.type(input('new-password'), 'a long password')
    await page.type(input('repeat-password'), 'a long passwort')
    await page.submit()
    expect(setup).not.toHaveBeenCalled()
    expect(page.container.querySelector('[role=alert]')!.textContent).toContain('not the same')
    await page.type(input('repeat-password'), 'a long password')
    state = 'ready'
    await page.submit()
    expect(setup).toHaveBeenCalledWith('ABCDE-12345', 'a long password')
    expect(page.row(1)).not.toBeNull()
  })

  it('shows a wrong code without losing the passwords', async () => {
    await open(session('setup', { setup: async () => fail('This setup code is not right.') }))
    await page.type(input('setup-code'), 'NOPE')
    await page.type(input('new-password'), 'a long password')
    await page.type(input('repeat-password'), 'a long password')
    await page.submit()
    expect(page.container.querySelector('[role=alert]')!.textContent).toContain('not right')
    expect(input('new-password')!.value).toBe('a long password')
  })
})