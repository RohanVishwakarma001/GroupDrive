// Random values, hashing, encryption and authenticator codes.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto'
import { config } from '../config.ts'

/** A long random value for sessions and one-time links. */
export const randomToken = () => randomBytes(32).toString('base64url')
/** For long random values only. Use keyedHash for short or guessable ones. */
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
/** Keyed hash, so short values such as OTPs and phone numbers can't be guessed from the database. */
export const keyedHash = (value: string) =>
  createHmac('sha256', config.JWT_SECRET).update(value).digest('hex')
/** A 6-digit login code, including codes that start with zero. */
export const randomOtp = () => String(randomInt(0, 1_000_000)).padStart(6, '0')

/** Compares secrets in constant time, so response times reveal nothing. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const key = Buffer.from(config.ENCRYPTION_KEY, 'hex')
/** Encrypts with AES-256-GCM. The result holds the IV, the tag and the data. */
export function encrypt(text: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}
/** Reverses encrypt. Throws if the value was changed. */
export function decrypt(value: string): string {
  const raw = Buffer.from(value, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}

// Authenticator codes (RFC 6238: SHA-1, 30 seconds, 6 digits).
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
/** A new secret for an authenticator app. */
export function newTotpSecret(): string {
  return [...randomBytes(32)].map((b) => ALPHABET[b % 32]).join('')
}
/** Turns the secret text back into bytes. */
function decodeBase32(secret: string): Buffer {
  let bits = ''
  for (const char of secret) bits += ALPHABET.indexOf(char).toString(2).padStart(5, '0')
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)))
}
/** The 6-digit code for a 30-second step. */
export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', decodeBase32(secret)).update(counter).digest()
  const offset = digest.at(-1)! & 0xf
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
/** The number of 30-second steps since 1970. */
export const currentStep = () => Math.floor(Date.now() / 30_000)
/** Returns the matched time step, or null. Callers store it so a code can't be used twice. */
export function verifyTotp(secret: string, code: string, lastStep = 0): number | null {
  for (const step of [currentStep(), currentStep() - 1, currentStep() + 1]) {
    if (step > lastStep && safeEqual(totpAt(secret, step), code)) return step
  }
  return null
}
