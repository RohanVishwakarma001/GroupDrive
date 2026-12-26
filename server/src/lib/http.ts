// Shared middleware and input checks for all routes.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { CookieOptions, ErrorRequestHandler, RequestHandler, Response } from 'express'
import { z, ZodError } from 'zod'
import { config, isProduction } from '../config.ts'
import { databaseError, db } from '../db.ts'
import { dealers, type Dealer, type User } from '../schema.ts'
import { userFromAccessToken } from '../services/auth.ts'
import { AppError, forbidden, unauthorized } from './errors.ts'
import { recordId } from './ids.ts'
import { logger } from './logger.ts'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id: string
      user?: User
      sessionId?: string
      dealer?: Dealer
    }
  }
}

/** Trimmed text with length limits. */
export const text = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min, min > 1 ? `Use at least ${min} characters.` : 'This is required.')
    .max(max, `Use at most ${max} characters.`)
/** Reads and checks the :id part of an address. */
export const idParam = (params: unknown) => z.object({ id: recordId }).parse(params).id
export const pageQuery = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) })
const PAGE_SIZE = 25
/** The part of a list to load for a page number. */
export const pageOf = (page: number) => ({ limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE })

/** Gives each request an ID, which appears in the logs and in error messages. */
export const requestId: RequestHandler = (req, res, next) => {
  req.id = randomUUID()
  res.setHeader('x-request-id', req.id)
  const started = Date.now()
  res.on('finish', () =>
    logger.info(
      {
        requestId: req.id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Date.now() - started,
      },
      'request',
    ),
  )
  next()
}

/** Blocks other websites from making changes with a visitor's cookies. */
export const sameSiteOnly: RequestHandler = (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  if (req.headers.origin && req.headers.origin !== config.WEB_ORIGIN)
    throw forbidden('This request came from another website.')
  if (req.headers['x-groupdrive'] !== '1')
    throw forbidden('This request is missing a required header.')
  next()
}

// ---------- Login cookies ----------
/** Page scripts can't read these cookies, and production only sends them over HTTPS. */
const cookie = (path: string): CookieOptions => ({
  httpOnly: true,
  secure: isProduction,
  sameSite: 'lax',
  path,
  domain: config.COOKIE_DOMAIN,
})
const REFRESH_PATH = '/api/v1/auth'
/** Saves a login: a short access token, and a longer refresh token sent only to the login routes. */
export function setLogin(
  res: Response,
  login: { access: string; refresh: string | null; expiresAt: Date },
) {
  res.cookie('gd_access', login.access, { ...cookie('/'), maxAge: 15 * 60_000 })
  if (login.refresh)
    res.cookie('gd_refresh', login.refresh, { ...cookie(REFRESH_PATH), expires: login.expiresAt })
}
/** Removes both login cookies. */
export function clearLogin(res: Response) {
  res.clearCookie('gd_access', cookie('/'))
  res.clearCookie('gd_refresh', cookie(REFRESH_PATH))
}

/** Finds out who is asking. Visitors continue without a user. */
export const identify: RequestHandler = async (req, _res, next) => {
  const token = req.cookies?.gd_access
  const found = token ? await userFromAccessToken(token) : null
  if (found) Object.assign(req, found)
  next()
}
/** Allows only the given roles, and loads the dealership for dealers. */
export const requireRole =
  (...roles: User['role'][]): RequestHandler =>
  async (req, _res, next) => {
    if (!req.user) throw unauthorized()
    if (!roles.includes(req.user.role)) throw forbidden()
    if (req.user.role === 'dealer') {
      req.dealer = await db.query.dealers.findFirst({ where: eq(dealers.userId, req.user.id) })
      if (!req.dealer) throw forbidden()
    }
    next()
  }

/** Answers any address that no route handled. */
export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: 'Not found.', requestId: req.id } })
}

/** Turns every error into the same JSON shape. Unexpected details go to the log only. */
export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error)
  const send = (status: number, code: string, message: string, fields?: Record<string, string>) =>
    res.status(status).json({ error: { code, message, fields, requestId: req.id } })
  if (error instanceof AppError) return send(error.status, error.code, error.message, error.fields)
  if (error instanceof ZodError) {
    const fields = Object.fromEntries(
      error.issues.map((i) => [i.path.join('.') || 'form', i.message]),
    )
    return send(400, 'invalid_input', 'Please check the highlighted details.', fields)
  }
  const refused = databaseError(error)?.code
  if (refused === '23505') return send(409, 'duplicate', 'That already exists.')
  // A linked record is missing, or a value has the wrong form or breaks a check
  if (refused && ['23503', '23514', '22P02', '22003'].includes(refused)) {
    logger.warn({ err: error, requestId: req.id }, 'The database refused a change')
    return send(400, 'invalid_input', 'Please check the details and try again.')
  }
  if (error?.status >= 400 && error?.status < 500)
    return send(
      error.status,
      'bad_request',
      error.status === 413
        ? 'That file or request is too large.'
        : 'The request could not be read.',
    )
  logger.error({ err: error, requestId: req.id }, 'Unexpected error')
  send(500, 'server_error', 'Something went wrong on our side. Please try again.')
}
