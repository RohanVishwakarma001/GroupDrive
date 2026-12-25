// Stops slow requests from keeping people waiting.
import type { RequestHandler } from 'express'
import { logger } from './logger.ts'

const LIMIT_MS = 30_000
/** Uploads can be slow on a phone, so they get longer. */
const UPLOAD_LIMIT_MS = 120_000

/**
 * Answers with an error if a request takes too long. Work already started may still finish,
 * so the website sends the same idempotency key again to find out what happened.
 */
export const timeLimit =
  (limitMs = LIMIT_MS): RequestHandler =>
  (req, res, next) => {
    const json = res.json.bind(res)
    let timedOut = false
    const timer = setTimeout(
      () => {
        if (res.headersSent) return
        logger.error({ requestId: req.id, path: req.path }, 'Request timed out')
        const message = 'This is taking too long. Please try again.'
        res.status(503)
        json({ error: { code: 'timeout', message, requestId: req.id } })
        timedOut = true
      },
      req.path === '/files' ? UPLOAD_LIMIT_MS : limitMs,
    )
    res.on('close', () => clearTimeout(timer))
    // A late answer has nowhere to go, so it is dropped
    res.json = (body) => (timedOut ? res : json(body))
    next()
  }
