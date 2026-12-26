// Idempotency keys: if a connection drops, the website can safely send the same change again.
import { and, eq, isNull, lte } from 'drizzle-orm'
import type { RequestHandler } from 'express'
import { db } from '../db.ts'
import { idempotency } from '../schema.ts'
import { keyedHash, sha256 } from './crypto.ts'
import { AppError, badRequest, conflict } from './errors.ts'
import { logger } from './logger.ts'

/** If a server stops partway through, the request can be tried again after this time. */
const LOCK_MS = 60_000
const busy = () => conflict('This request is still being processed.', 'in_progress')

/**
 * Runs a change once per key and repeats the saved answer after that.
 * Only successful answers are kept, so a refused request can be corrected and sent again.
 * Login routes are left out because their answers contain secrets.
 */
export const idempotent: RequestHandler = async (req, res, next) => {
  const sent = req.get('idempotency-key')
  if (!sent || !req.user || req.method === 'GET' || /^\/(auth|files)(\/|$)/.test(req.path))
    return next()
  if (!/^[\w-]{16,64}$/.test(sent)) throw badRequest('The idempotency key is not valid.')

  const key = sha256(`${req.user.id}:${req.method}:${req.path}:${sent}`)
  const mine = eq(idempotency.key, key)
  const bodyHash = keyedHash(JSON.stringify(req.body ?? null))
  const lockedUntil = new Date(Date.now() + LOCK_MS)
  const added = await db
    .insert(idempotency)
    .values({ key, bodyHash, lockedUntil })
    .onConflictDoNothing()
    .returning({ key: idempotency.key })
  if (!added.length) {
    const saved = await db.query.idempotency.findFirst({ where: mine })
    if (!saved) throw busy()
    if (saved.bodyHash !== bodyHash)
      throw new AppError(422, 'key_reused', 'This key was already used for a different request.')
    if (saved.status)
      return void res.status(saved.status).set('idempotency-replayed', 'true').json(saved.response)
    // Take over only if the first attempt died; the conditions let just one request win.
    const taken = await db
      .update(idempotency)
      .set({ lockedUntil })
      .where(and(mine, isNull(idempotency.status), lte(idempotency.lockedUntil, new Date())))
      .returning({ key: idempotency.key })
    if (!taken.length) throw busy()
  }

  const json = res.json.bind(res)
  res.json = (body) => {
    const saving =
      res.statusCode < 300
        ? db.update(idempotency).set({ status: res.statusCode, response: body }).where(mine)
        : db.delete(idempotency).where(mine)
    void Promise.resolve(saving)
      .catch((error) => logger.error({ err: error }, 'Could not save an idempotent answer'))
      .then(() => json(body))
    return res
  }
  next()
}
