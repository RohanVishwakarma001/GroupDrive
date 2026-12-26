// Builds the Express app. The order of the middleware below matters for security.
import compression from 'compression'
import cookieParser from 'cookie-parser'
import { and, eq } from 'drizzle-orm'
import express, { Router } from 'express'
import helmet from 'helmet'
import { constants } from 'node:zlib'
import { z } from 'zod'
import { config, isProduction } from './config.ts'
import { databaseReady, db } from './db.ts'
import { clearCacheOnChange } from './lib/cache.ts'
import { conflict, notFound } from './lib/errors.ts'
import {
  errorHandler,
  identify,
  notFoundHandler,
  requestId,
  requireRole,
  sameSiteOnly,
} from './lib/http.ts'
import { idempotent } from './lib/idempotency.ts'
import { drainJobs } from './lib/jobs.ts'
import { logger } from './lib/logger.ts'
import { measure } from './lib/metrics.ts'
import { timeLimit } from './lib/timeout.ts'
import { payments as gateway, signedTestWebhook } from './providers/payments.ts'
import { payments } from './schema.ts'
import { limit } from './services/auth.ts'
import { receiveWebhook } from './services/payments.ts'
import { accountRouter } from './routes/account.ts'
import { adminRouter } from './routes/admin.ts'
import { authRouter } from './routes/auth.ts'
import { dealerRouter } from './routes/dealer.ts'
import { publicRouter } from './routes/public.ts'

export const app = express()
app.disable('x-powered-by')
// The host sits in front of the API in production, so take the visitor's address from it
if (isProduction) app.set('trust proxy', 1)
app.use(requestId, helmet())
// Brotli where the browser supports it, otherwise gzip. Level 4 is fast enough for live answers.
app.use(compression({ brotli: { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } } }))
// Only our own website may call the API from a browser
app.use((req, res, next) => {
  if (req.headers.origin === config.WEB_ORIGIN) {
    res.set({
      'access-control-allow-origin': config.WEB_ORIGIN,
      'access-control-allow-credentials': 'true',
      vary: 'Origin',
    })
    if (req.method === 'OPTIONS')
      return void res
        .set({
          'access-control-allow-headers': 'content-type,x-groupdrive,idempotency-key',
          'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE',
        })
        .sendStatus(204)
  }
  next()
})

// For the hosting service: is the API ready for visitors?
app.get('/api/health', async (_req, res) => {
  const ready = await databaseReady()
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'starting',
    version: config.RENDER_GIT_COMMIT ?? 'local',
  })
})

/** Everything under /api/v1. */
const api = Router()
api.use(measure, timeLimit())

// The gateway signs the exact bytes, so this must run before any JSON parsing.
api.post(
  '/webhooks/payments',
  express.raw({ type: () => true, limit: '200kb' }),
  async (req, res) => {
    const event = Buffer.isBuffer(req.body) ? gateway.readWebhook(req.body, req.headers) : null
    if (!event)
      return void res
        .status(401)
        .json({ error: { code: 'bad_signature', message: 'Signature check failed.' } })
    await receiveWebhook(event)
    res.json({ ok: true })
    void drainJobs().catch((error) => logger.error({ err: error }, 'Could not process jobs'))
  },
)

// Answers can be private, so nothing is cached
api.use((_req, res, next) => {
  res.setHeader('cache-control', 'no-store')
  next()
})
api.use(cookieParser(), sameSiteOnly)
// At most 300 changes a minute from one address
api.use(async (req, _res, next) => {
  if (req.method !== 'GET') await limit(`write:${req.ip}`, 300, 60)
  next()
})
api.use(identify)
// File uploads read their own raw body.
const json = express.json({ limit: '200kb' })
api.use((req, res, next) => (req.path === '/files' ? next() : json(req, res, next)))
// Runs after the body is read, because a key only matches the same body
api.use(idempotent)

if (config.PAYMENT_PROVIDER === 'test' && !isProduction) {
  /** The local test payment page. It sends a signed message through the real webhook route. */
  api.post('/test-payments/:orderId', requireRole('buyer'), async (req, res) => {
    const { success } = z.object({ success: z.boolean() }).parse(req.body)
    const payment = await db.query.payments.findFirst({
      where: and(
        eq(payments.orderId, String(req.params.orderId)),
        eq(payments.buyerId, req.user!.id),
      ),
    })
    if (!payment) throw notFound('Payment')
    if (payment.state !== 'created') throw conflict('This test payment is already finished.')
    const message = signedTestWebhook(payment.orderId, payment.amountPaise, success)
    const event = gateway.readWebhook(message.body, message.headers)
    if (!event) throw new Error('Test webhook could not be read')
    await receiveWebhook(event)
    await drainJobs()
    res.json({ paymentId: payment.id })
  })
}

// The staff areas check roles before any of their routes run
api.use('/auth', authRouter)
api.use('/dealer', clearCacheOnChange, dealerRouter)
api.use('/admin', clearCacheOnChange, adminRouter)
api.use(publicRouter)
api.use(accountRouter)
app.use('/api/v1', api)
app.use(notFoundHandler)
app.use(errorHandler)
