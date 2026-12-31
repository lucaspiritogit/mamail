import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretBox } from '../core/credentials'
import { ConfigError } from './config'

const VERSION = 1
const IV_BYTES = 12
const TAG_BYTES = 16
const HEADER = 1 + IV_BYTES + TAG_BYTES
const CONTEXT = Buffer.from('mamail secret v1')

/** Format: version (1 byte), IV (12), authentication tag (16), AES-256-GCM ciphertext. */
export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error('The key must have 32 bytes')
  return {
    isAvailable: async () => true,
    async encrypt(plain) {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES }).setAAD(CONTEXT)
      const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      return Buffer.concat([Buffer.of(VERSION), iv, cipher.getAuthTag(), data])
    },
    async decrypt(encrypted) {
      if (encrypted[0] !== VERSION || encrypted.length < HEADER) throw new Error('Unknown secret format')
      const iv = encrypted.subarray(1, 1 + IV_BYTES)
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
        .setAAD(CONTEXT)
        .setAuthTag(encrypted.subarray(1 + IV_BYTES, HEADER))
      const value = Buffer.concat([decipher.update(encrypted.subarray(HEADER)), decipher.final()]).toString('utf8')
      return { value, shouldReEncrypt: false }
    }
  }
}

function parseKey(text: string, source: string): Buffer {
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64')
  if (!/^[\w+/-]+=*$/.test(text) || key.length !== 32) {
    throw new ConfigError(`${source} must be 32 random bytes in base64 or hex, for example from: openssl rand -base64 32`)
  }
  return key
}

export const KEY_FILE = 'secret.key'

/** The key from the environment, or from a file in the data directory that is created on the first start. */
export function loadSecretKey(dataDir: string, fromEnv: string | null, warn: (text: string) => void): Buffer {
  if (fromEnv) return parseKey(fromEnv, 'MAMAIL_SECRET_KEY')
  const file = join(dataDir, KEY_FILE)
  if (!existsSync(file)) {
    if (existsSync(join(dataDir, 'mamail.db'))) {
      warn(`${KEY_FILE} was missing next to an existing database, so a new key was created. Saved mail logins must be entered again.`)
    }
    // 'wx' never replaces a key that appeared in the meantime. On Windows the folder's permissions apply instead of the mode.
    writeFileSync(file, `${randomBytes(32).toString('base64')}\n`, { flag: 'wx', mode: 0o600 })
  } else if (process.platform !== 'win32' && statSync(file).mode & 0o077) {
    warn(`Other users of this computer may be able to read ${KEY_FILE}. Run: chmod 600 ${KEY_FILE}`)
  }
  return parseKey(readFileSync(file, 'utf8').trim(), KEY_FILE)
}
