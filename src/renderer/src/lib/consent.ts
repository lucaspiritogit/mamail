const KEY = 'mamail.agent-consent'

/** For browsers that block storage: at least do not ask twice in one session. */
let givenNow = false

/** Whether the owner agreed that mail read during a run goes to the model provider. */
export function hasConsent(): boolean {
  try {
    return givenNow || localStorage.getItem(KEY) === 'yes'
  } catch {
    return givenNow
  }
}

export function giveConsent(): void {
  givenNow = true
  try {
    localStorage.setItem(KEY, 'yes')
  } catch {
    // Asked again next time.
  }
}

/** For tests. */
export function forgetConsent(): void {
  givenNow = false
  localStorage.removeItem(KEY)
}