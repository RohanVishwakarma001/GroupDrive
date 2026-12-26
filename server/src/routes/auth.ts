// Login, logout, account setup and the buyer's own profile.
import { and, eq, inArray, ne, notInArray } from 'drizzle-orm'
import { Router } from 'express'
import { toDataURL } from 'qrcode'
import { z } from 'zod'
import { db, transaction } from '../db.ts'
import { conflict, unauthorized } from '../lib/errors.ts'
import { clearLogin, requireRole, setLogin, text } from '../lib/http.ts'
import { disconnectUser } from '../lib/realtime.ts'
import { cases, interests, members, notifications, orders, users, type User } from '../schema.ts'
import {
  beginSetup,
  endAllSessions,
  endSession,
  finishSetup,
  limit,
  refreshSession,
  requestOtp,
  sendSetupLink,
  staffLogin,
  startSession,
  verifyOtp,
} from '../services/auth.ts'
import { audit } from '../services/notify.ts'

export const authRouter = Router()
/** Accepts common ways of writing an Indian mobile number and keeps the 10 digits. */
const phone = z
  .string()
  .transform((v) => v.replace(/[\s-]/g, '').replace(/^(\+?91|0)(?=\d{10}$)/, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number.'))
const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address.'))
const password = z.string().min(12, 'Use at least 12 characters.').max(200)
const ip = (req: { ip?: string }) => req.ip ?? 'unknown'

/** The user details that are safe to send to the browser. */
export const publicUser = (user: User) => ({
  id: user.id,
  role: user.role,
  name: user.name,
  phone: user.phone,
  email: user.email,
  city: user.city,
  profileComplete:
    user.role !== 'buyer' || Boolean(user.name && user.adultConfirmedAt && user.termsAcceptedAt),
})

/** Sends a login code to a phone. */
authRouter.post('/otp/request', async (req, res) => {
  const body = z.object({ phone }).parse(req.body)
  const testCode = await requestOtp(body.phone, ip(req))
  res.json({ ok: true, testCode })
})
/** Checks the code and logs the buyer in. */
authRouter.post('/otp/verify', async (req, res) => {
  const body = z
    .object({ phone, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code.') })
    .parse(req.body)
  const user = await verifyOtp(body.phone, body.code, ip(req))
  setLogin(res, await startSession(user, req.headers['user-agent']))
  res.json({ user: publicUser(user) })
})
/** Logs in a dealer or admin. */
authRouter.post('/staff/login', async (req, res) => {
  const body = z
    .object({
      email,
      password: z.string().min(1).max(200),
      code: z.string().trim().min(6, 'Enter your authenticator or recovery code.').max(20),
    })
    .parse(req.body)
  const user = await staffLogin(body.email, body.password, body.code, ip(req))
  setLogin(res, await startSession(user, req.headers['user-agent']))
  if (user.role !== 'dealer') await audit(user, 'admin.login')
  res.json({ user: publicUser(user) })
})
/** Sends a reset link. */
authRouter.post('/staff/forgot', async (req, res) => {
  const body = z.object({ email }).parse(req.body)
  await limit(`forgot:${ip(req)}`, 10, 3600)
  const user = await db.query.users.findFirst({
    where: and(
      eq(users.email, body.email),
      ne(users.role, 'buyer'),
      inArray(users.status, ['active', 'invited']),
    ),
  })
  if (user) await sendSetupLink(user, 'reset')
  res.json({ ok: true }) // The same answer either way, so emails can't be discovered.
})
/** Opens a setup link. */
authRouter.post('/staff/setup/begin', async (req, res) => {
  await limit(`setup-ip:${ip(req)}`, 30, 3600)
  const setup = await beginSetup(z.object({ token: text(100) }).parse(req.body).token)
  res.json(
    setup.needsAuthenticator
      ? {
          email: setup.email,
          needsAuthenticator: true,
          secret: setup.secret,
          qr: await toDataURL(setup.uri, { margin: 1, width: 220 }),
        }
      : setup,
  )
})
/** Saves the new password and authenticator. */
authRouter.post('/staff/setup/finish', async (req, res) => {
  const body = z
    .object({
      token: text(100),
      password,
      code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code.'),
    })
    .parse(req.body)
  res.json(await finishSetup(body.token, body.password, body.code))
})
/** Renews an expired login. */
authRouter.post('/refresh', async (req, res) => {
  const cookie = req.cookies?.gd_refresh
  if (!cookie) throw unauthorized()
  try {
    setLogin(res, await refreshSession(cookie))
  } catch (error) {
    clearLogin(res)
    throw error
  }
  res.json({ ok: true })
})
/** Ends this login. */
authRouter.post('/logout', async (req, res) => {
  if (req.sessionId) await endSession(req.sessionId)
  if (req.user) disconnectUser(req.user.id)
  clearLogin(res)
  res.json({ ok: true })
})
/** The current user, or null for a visitor. */
authRouter.get('/me', (req, res) => {
  res.json({ user: req.user ? publicUser(req.user) : null })
})
/** Updates the buyer's profile. */
authRouter.patch('/me', requireRole('buyer'), async (req, res) => {
  const body = z
    .object({
      name: text(80, 2),
      email: z.union([email, z.literal('')]).optional(),
      city: z.literal('Dehradun').default('Dehradun'),
      adult: z.literal(true, 'You must be 18 or over to use GroupDrive.'),
      terms: z.literal(true, 'Accept the terms to continue.'),
    })
    .parse(req.body)
  const user = req.user!
  if (
    body.email &&
    (await db.$count(users, and(eq(users.email, body.email), ne(users.id, user.id))))
  )
    throw conflict('That email address is already in use.')
  const [updated] = await db
    .update(users)
    .set({
      name: body.name,
      email: body.email || null,
      city: body.city,
      adultConfirmedAt: user.adultConfirmedAt ?? new Date(),
      termsAcceptedAt: user.termsAcceptedAt ?? new Date(),
    })
    .where(eq(users.id, user.id))
    .returning()
  res.json({ user: publicUser(updated!) })
})
/** Gives buyers a copy of their data. */
authRouter.get('/me/export', requireRole('buyer'), async (req, res) => {
  const { id } = req.user!
  const [memberships, ownOrders, ownInterests, ownCases] = await Promise.all([
    db.query.members.findMany({ where: eq(members.buyerId, id) }),
    db.query.orders.findMany({ where: eq(orders.buyerId, id) }),
    db.query.interests.findMany({ where: eq(interests.buyerId, id) }),
    db.query.cases.findMany({ where: eq(cases.openedById, id) }),
  ])
  res.setHeader('content-disposition', 'attachment; filename="groupdrive-my-data.json"')
  res.json({
    profile: publicUser(req.user!),
    memberships,
    orders: ownOrders,
    interests: ownInterests,
    cases: ownCases,
  })
})
/** Erases the buyer's personal details. Refused while they are in a group or a token is held. */
authRouter.delete('/me', requireRole('buyer'), async (req, res) => {
  const user = req.user!
  await transaction(async (tx) => {
    // Joining a group also locks the buyer, so neither can slip in between these checks
    await tx.db.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update')
    const places = await tx.db.query.members.findMany({ where: eq(members.buyerId, user.id) })
    if (places.some((m) => ['waitlisted', 'reserved', 'paid'].includes(m.state)))
      throw conflict('Leave your groups before deleting your account.')
    if (places.some((m) => m.holdsToken))
      throw conflict(
        'You have a token being held. You can delete your account once it is refunded or released.',
      )
    if (
      await tx.db.$count(
        orders,
        and(eq(orders.buyerId, user.id), notInArray(orders.step, ['completed', 'cancelled'])),
      )
    )
      throw conflict('You have an active order. You can delete your account once it is finished.')
    // Payment and order records are kept without personal details.
    await tx.db
      .update(users)
      .set({ status: 'deleted', name: 'Deleted user', phone: null, email: null })
      .where(eq(users.id, user.id))
    await tx.db.delete(interests).where(eq(interests.buyerId, user.id))
    await tx.db.delete(notifications).where(eq(notifications.userId, user.id))
  })
  await endAllSessions(user.id)
  disconnectUser(user.id)
  clearLogin(res)
  res.json({ ok: true })
})
