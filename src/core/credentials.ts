import type { SignInMethod } from '@shared/types'

/** Encrypts secrets with the operating system's key store. Injectable so that tests run without Electron. */
export interface SecretBox {
  isAvailable(): Promise<boolean>
  encrypt(plain: string): Promise<Buffer>
  decrypt(encrypted: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }>
}

interface SecretStorage {
  getSecret(accountId: number): Buffer | null
  saveSecret(accountId: number, secret: Buffer): void
}

export class CredentialError extends Error {}

export class Credentials {
  constructor(
    private readonly box: SecretBox,
    private readonly storage: SecretStorage
  ) {}

  async assertAvailable(): Promise<void> {
    if (!(await this.box.isAvailable().catch(() => false))) {
      throw new CredentialError(
        "Your system's secure password storage is not available, so Mamail will not save this sign-in."
      )
    }
  }

  async encrypt(secret: string): Promise<Buffer> {
    await this.assertAvailable()
    return this.box.encrypt(secret)
  }

  save(accountId: number, encrypted: Buffer): void {
    this.storage.saveSecret(accountId, encrypted)
  }

  /** The password, or the refresh token of a Microsoft account. */
  async load(accountId: number, kind: SignInMethod = 'password'): Promise<string> {
    const [what, fix] = kind === 'microsoft' ? ['sign-in', 'Sign in again.'] : ['password', 'Enter it again.']
    const secret = this.storage.getSecret(accountId)
    if (!secret) throw new CredentialError(`The saved ${what} is missing. ${fix}`)
    let result: { value: string; shouldReEncrypt: boolean }
    try {
      result = await this.box.decrypt(secret)
    } catch {
      throw new CredentialError(`The saved ${what} could not be unlocked. ${fix}`)
    }
    if (result.shouldReEncrypt) {
      try {
        const renewed = await this.box.encrypt(result.value)
        // The secret may have been replaced in the meantime, and the new one must win.
        if (this.storage.getSecret(accountId)?.equals(secret)) this.storage.saveSecret(accountId, renewed)
      } catch {
        // The old ciphertext still works; try again next time.
      }
    }
    return result.value
  }
}
