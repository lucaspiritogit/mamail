import { safeStorage } from 'electron'
import type { SecretBox } from '../core/credentials'

export const electronSecretBox: SecretBox = {
  async isAvailable() {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false
    // On Linux without a password manager Electron "encrypts" with a key that is public.
    return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'
  },
  encrypt: (plain) => safeStorage.encryptStringAsync(plain),
  async decrypt(encrypted) {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted)
    return { value: result, shouldReEncrypt }
  }
}
