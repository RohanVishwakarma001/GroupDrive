// Login, sessions and account setup. Buyers use a phone code; staff use a password and an authenticator.
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2'
import { and, arrayContains, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { SignJWT, jwtVerify } from 'jose'
import { config } from '../config.ts'
import { db } from '../db.ts'
import {
  decrypt,
  encrypt,
  keyedHash,
  newTotpSecret,
  randomOtp,
  randomToken,
  safeEqual,
  sha256,
  verifyTotp,
} from '../lib/crypto.ts'
import { badRequest, conflict, forbidden, tooMany, unauthorized } from '../lib/errors.ts'
import { isId } from '../lib/ids.ts'
import { sendEmail, sendOtp } from '../providers/messages.ts'
import { otps, rates, sessions, users, type User } from '../schema.ts'

const ACCESS_SECONDS = 15 * 60
const DAY = 86_400_000
/** How long a login lasts for each role. */
const SESSION_MS: Record<string, number> = {
  buyer: 30 * DAY,
  dealer: 7 * DAY,
  admin: DAY / 2,
  owner: DAY / 2,
}
const jwtKey = new TextEncoder().encode(config.JWT_SECRET)

/** Counts an attempt and refuses once the limit is passed. Shared by all servers through the database. */
export async function limit(
  name: string,
  max: number,
  seconds: number,
  message = 'Too many attempts. Please wait and try again.',
) {
  const now = Date.now()
  const [rate] = await db
    .insert(rates)
    .values({
      key: `${name}:${Math.floor(now / (seconds * 1000))}`,
      expiresAt: new Date(now + seconds * 2000),
    })
    .onConflictDoUpdate({ target: rates.key, set: { count: sql`${rates.count} + 1` } })
    .returning({ count: rates.count })
  if (rate!.count > max) throw tooMany(message)
}

// ---------- Sessions ----------
/** A signed token that proves the login for 15 minutes. */
async function accessToken(user: User, sessionId: string) {
  return new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_SECONDS}s`)
    .sign(jwtKey)
}

/** Creates a login. Only a hash of the refresh token is stored. */
export async function startSession(user: User, device = '') {
  const refresh = randomToken()
  const [created] = await db
    .insert(sessions)
    .values({
      userId: user.id,
      hash: sha256(refresh),
      expiresAt: new Date(Date.now() + SESSION_MS[user.role]!),
      device: device.slice(0, 200),
    })
    .returning()
  const session = created!
  return {
    access: await accessToken(user, session.id),
    refresh: `${session.id}.${refresh}`,
    expiresAt: session.expiresAt,
  }
}

/** The condition for a login that has not ended or expired. */
const isLive = (id: string) =>
  and(eq(sessions.id, id), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date()))
const activeUser = (id: string) =>
  db.query.users.findFirst({ where: and(eq(users.id, id), eq(users.status, 'active')) })

/** Swaps the refresh token for a new one. An old token being reused may mean theft, so the session ends. */
export async function refreshSession(cookie: string) {
  const [sessionId, token] = cookie.split('.')
  if (!token || !isId(sessionId)) throw unauthorized()
  const session = await db.query.sessions.findFirst({ where: isLive(sessionId) })
  if (!session) throw unauthorized()
  const user = await activeUser(session.userId)
  if (!user) throw unauthorized()
  const hash = sha256(token)
  if (!safeEqual(hash, session.hash)) {
    // Two tabs may refresh at the same moment, so the previous token works briefly.
    const recent = session.rotatedAt && Date.now() - session.rotatedAt.getTime() < 30_000
    if (recent && session.previousHash && safeEqual(hash, session.previousHash))
      return {
        access: await accessToken(user, session.id),
        refresh: null,
        expiresAt: session.expiresAt,
      }
    await endSession(session.id)
    throw unauthorized('Your session has ended. Please log in again.')
  }
  const next = randomToken()
  const rotated = await db
    .update(sessions)
    .set({ hash: sha256(next), previousHash: hash, rotatedAt: new Date() })
    .where(and(eq(sessions.id, session.id), eq(sessions.hash, hash)))
    .returning({ id: sessions.id })
  return {
    access: await accessToken(user, session.id),
    refresh: rotated.length ? `${session.id}.${next}` : null,
    expiresAt: session.expiresAt,
  }
}

/** Returns the user only if the token, the session and the account are all still valid. */
export async function userFromAccessToken(
  token: string,
): Promise<{ user: User; sessionId: string } | null> {
  const payload = await jwtVerify(token, jwtKey, { algorithms: ['HS256'] }).then(
    (r) => r.payload,
    () => null,
  )
  const { sub, sid } = payload ?? {}
  if (!isId(sub) || !isId(sid)) return null
  const [user, live] = await Promise.all([activeUser(sub), db.$count(sessions, isLive(sid))])
  return user && live ? { user, sessionId: sid } : null
}

/** Logs out one device. */
export const endSession = (sessionId: string) =>
  db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId))
/** Logs out every device. */
export const endAllSessions = (userId: string) =>
  db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))

// ---------- Buyers ----------
/** Sends a login code, with limits per internet address, per phone and overall to control SMS costs. */
export async function requestOtp(phone: string, ip: string) {
  await limit(`otp-ip:${ip}`, 20, 3600)
  await limit(
    `otp-minute:${keyedHash(phone)}`,
    1,
    30,
    'Please wait 30 seconds before asking for another code.',
  )
  await limit(
    `otp-day:${keyedHash(phone)}`,
    8,
    86_400,
    'Too many codes requested today. Please try again tomorrow.',
  )
  await limit(
    'otp-all',
    3000,
    86_400,
    'Login codes are temporarily unavailable. Please try again later.',
  )
  const code = randomOtp()
  const otp = {
    codeHash: keyedHash(`${phone}:${code}`),
    attempts: 0,
    expiresAt: new Date(Date.now() + 5 * 60_000),
  }
  await db
    .insert(otps)
    .values({ phoneHash: keyedHash(phone), ...otp })
    .onConflictDoUpdate({ target: otps.phoneHash, set: otp })
  await sendOtp(phone, code)
  // Shown on the login page only while no real SMS service is connected; production refuses to start that way.
  return config.SMS_PROVIDER === 'console' && config.NODE_ENV !== 'production' ? code : undefined
}

/** Checks a login code and creates the buyer's account on first use. Each code allows 5 attempts and works once. */
export async function verifyOtp(phone: string, code: string, ip: string): Promise<User> {
  await limit(`otp-verify:${ip}`, 40, 3600)
  const phoneHash = keyedHash(phone)
  const [otp] = await db
    .update(otps)
    .set({ attempts: sql`${otps.attempts} + 1` })
    .where(and(eq(otps.phoneHash, phoneHash), gt(otps.expiresAt, new Date()), lt(otps.attempts, 5)))
    .returning()
  if (!otp) throw badRequest('This code has expired. Please ask for a new one.', 'otp_expired')
  if (!safeEqual(otp.codeHash, keyedHash(`${phone}:${code}`)))
    throw badRequest('That code is not correct.', 'otp_wrong')
  const used = await db
    .delete(otps)
    .where(and(eq(otps.phoneHash, phoneHash), eq(otps.codeHash, otp.codeHash)))
    .returning({ phoneHash: otps.phoneHash })
  if (!used.length) throw badRequest('This code has already been used.', 'otp_expired')
  await db.insert(users).values({ phone, role: 'buyer' }).onConflictDoNothing()
  const user = await db.query.users.findFirst({ where: eq(users.phone, phone) })
  if (user!.status !== 'active')
    throw forbidden('This account is suspended. Please contact support.')
  return user!
}

// ---------- Dealers and admins ----------
/** Checked when no account matches, so response times don't reveal which emails exist. */
const DUMMY_HASH = await argonHash('not-a-real-password')

/** Needs the password plus an authenticator code or an unused recovery code. */
export async function staffLogin(
  email: string,
  password: string,
  code: string,
  ip: string,
): Promise<User> {
  await limit(`staff-ip:${ip}`, 30, 900)
  await limit(`staff:${keyedHash(email)}`, 8, 900)
  const user = await db.query.users.findFirst({
    where: and(eq(users.email, email), ne(users.role, 'buyer')),
  })
  const passwordOk = await argonVerify(user?.passwordHash ?? DUMMY_HASH, password)
  const wrong = unauthorized('The email, password or code is not correct.', 'login_failed')
  if (!user || !passwordOk || user.status !== 'active' || !user.totpEnabled) throw wrong
  if (await useTotp(user, code)) return user
  const recovery = sha256(code.replace(/\W/g, '').toUpperCase())
  const used = await db
    .update(users)
    .set({ recoveryHashes: sql`array_remove(${users.recoveryHashes}, ${recovery})` })
    .where(and(eq(users.id, user.id), arrayContains(users.recoveryHashes, [recovery])))
    .returning({ id: users.id })
  if (!used.length) throw wrong
  return user
}

/** Checks an authenticator code and marks it as used. */
async function useTotp(user: User, code: string): Promise<boolean> {
  if (!user.totpSecret || !/^\d{6}$/.test(code)) return false
  const step = verifyTotp(decrypt(user.totpSecret), code, user.totpLastStep)
  if (step === null) return false
  const updated = await db
    .update(users)
    .set({ totpLastStep: step })
    .where(and(eq(users.id, user.id), lt(users.totpLastStep, step)))
    .returning({ id: users.id })
  return updated.length === 1
}

/** Sensitive actions need a fresh authenticator code, even when logged in. */
export async function requireFreshCode(user: User, code: string) {
  await limit(`fresh:${user.id}`, 10, 900)
  if (!(await useTotp(user, code)))
    throw badRequest(
      'That authenticator code is not correct or was already used. Wait for the next code.',
      'code_wrong',
    )
}

/** Emails a one-time link for setting a password (and an authenticator, when it is new or reset). */
export async function sendSetupLink(user: User, reason: 'invite' | 'reset') {
  const token = randomToken()
  await db
    .update(users)
    .set({
      setupHash: sha256(token),
      setupExpiresAt: new Date(Date.now() + (reason === 'invite' ? 7 * DAY : DAY / 24)),
    })
    .where(eq(users.id, user.id))
  const link = `${config.WEB_ORIGIN}/staff/setup#${token}`
  await sendEmail(
    user.email!,
    reason === 'invite' ? 'Set up your GroupDrive account' : 'Reset your GroupDrive password',
    `Open this link to continue:\n${link}\n\nIf you did not expect this email, you can ignore it.`,
  )
  return link
}

/** Finds the account for a setup link that is still valid. */
async function userFromSetupToken(token: string) {
  const user = await db.query.users.findFirst({
    where: and(
      eq(users.setupHash, sha256(token)),
      gt(users.setupExpiresAt, new Date()),
      inArray(users.status, ['invited', 'active']),
    ),
  })
  if (!user)
    throw badRequest(
      'This link has expired or was already used. Ask for a new one.',
      'link_expired',
    )
  return user
}

/** Starts setup. A new authenticator secret is shown only if the account has none. */
export async function beginSetup(token: string) {
  const user = await userFromSetupToken(token)
  if (user.totpEnabled) return { email: user.email!, needsAuthenticator: false as const }
  const secret = newTotpSecret()
  await db
    .update(users)
    .set({ totpSecret: encrypt(secret) })
    .where(eq(users.id, user.id))
  const uri = `otpauth://totp/GroupDrive:${encodeURIComponent(user.email!)}?secret=${secret}&issuer=GroupDrive`
  return { email: user.email!, needsAuthenticator: true as const, secret, uri }
}

/** Saves the password and ends old logins. Recovery codes are shown once and stored as hashes. */
export async function finishSetup(token: string, password: string, code: string) {
  const user = await userFromSetupToken(token)
  await limit(`setup:${user.id}`, 10, 900)
  if (!(await useTotp(user, code)))
    throw badRequest(
      'That authenticator code is not correct. Wait for the next code and try again.',
      'code_wrong',
    )
  const recoveryCodes = user.totpEnabled
    ? []
    : Array.from({ length: 8 }, () => randomToken().replace(/\W/g, '').slice(0, 10).toUpperCase())
  const done = await db
    .update(users)
    .set({
      passwordHash: await argonHash(password),
      totpEnabled: true,
      status: 'active',
      ...(recoveryCodes.length ? { recoveryHashes: recoveryCodes.map(sha256) } : {}),
      setupHash: null,
      setupExpiresAt: null,
    })
    .where(and(eq(users.id, user.id), eq(users.setupHash, sha256(token))))
    .returning({ id: users.id })
  if (!done.length) throw conflict('This link was already used.')
  await endAllSessions(user.id)
  return { recoveryCodes }
}
