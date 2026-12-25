// Idempotency keys: if a connection drops, the website can safely send the same change again.
import type { RequestHandler } from 'express'
import { isDuplicate } from '../db.ts'
import { Idempotency } from '../models.ts'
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
  const key = req.get('idempotency-key')
  if (!key || !req.user || req.method === 'GET' || /^\/(auth|files)(\/|$)/.test(req.path))
    return next()
  if (!/^[\w-]{16,64}$/.test(key)) throw badRequest('The idempotency key is not valid.')

  const _id = sha256(`${req.user.id}:${req.method}:${req.path}:${key}`)
  const bodyHash = keyedHash(JSON.stringify(req.body ?? null))
  const lockedUntil = new Date(Date.now() + LOCK_MS)
  try {
    await Idempotency.create({ _id, bodyHash, lockedUntil })
  } catch (error) {
    if (!isDuplicate(error)) throw error
    const saved = await Idempotency.findById(_id)
    if (!saved) throw busy()
    if (saved.bodyHash !== bodyHash)
      throw new AppError(422, 'key_reused', 'This key was already used for a different request.')
    if (saved.status)
      return void res.status(saved.status).set('idempotency-replayed', 'true').json(saved.response)
    // Take over only if the first attempt died; the filter lets just one request win.
    const taken = await Idempotency.updateOne(
      { _id, status: null, lockedUntil: { $lte: new Date() } },
      { $set: { lockedUntil } },
    )
    if (!taken.modifiedCount) throw busy()
  }

  const json = res.json.bind(res)
  res.json = (body) => {
    const saving =
      res.statusCode < 300
        ? Idempotency.updateOne({ _id }, { $set: { status: res.statusCode, response: body } })
        : Idempotency.deleteOne({ _id })
    void Promise.resolve(saving)
      .catch((error) => logger.error({ err: error }, 'Could not save an idempotent answer'))
      .then(() => json(body))
    return res
  }
  next()
}
