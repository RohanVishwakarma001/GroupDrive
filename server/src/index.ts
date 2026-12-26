// Starts the API: database, web server, live updates and background work.
import { createServer } from 'node:http'
import { app } from './app.ts'
import { config } from './config.ts'
import { closeDatabase, connectDatabase } from './db.ts'
import { drainJobs, enqueue, every } from './lib/jobs.ts'
import { logger } from './lib/logger.ts'
import { saveMetrics } from './lib/metrics.ts'
import { startRealtime } from './lib/realtime.ts'
import { closeRedis } from './lib/redis.ts'
import { checkSpeed } from './services/monitoring.ts'
import './services/backup.ts' // Registers the backup job
import { deleteExpired } from './services/cleanup.ts'
import { sweepGroups } from './services/groups.ts'
import { sweepOrders } from './services/orders.ts'
import { stopTracing } from './tracing.ts'

await connectDatabase()
if (config.NODE_ENV === 'development' && !config.DATABASE_URL)
  await (await import('./seed.ts')).seedIfEmpty()

const server = createServer(app)
// Drops connections that send their request too slowly. Uploads need up to two minutes.
server.headersTimeout = 15_000
server.requestTimeout = 120_000
// Longer than the host's load balancer waits, so it never reuses a connection we just closed
server.keepAliveTimeout = 95_000
const io = startRealtime(server)
/**
 * Background work. Every server runs these timers. Jobs are locked in the database and stage
 * changes run in transactions, so several servers never do the same work twice.
 */
const stopTimers = [
  every(2_000, drainJobs),
  every(15_000, sweepGroups),
  every(60_000, sweepOrders),
  every(60_000, saveMetrics),
  every(5 * 60_000, checkSpeed),
  every(15 * 60_000, deleteExpired),
  // The dated key means each runs once a day, even after restarts or on several servers.
  every(10 * 60_000, async () => {
    const today = new Date().toISOString().slice(0, 10)
    await enqueue('reconcile', `reconcile:${today}`)
    if (config.DATABASE_URL) await enqueue('backup', `backup:${today}`)
  }),
]
server.listen(config.PORT, () => logger.info(`API running at http://localhost:${config.PORT}`))

let stopping = false
/** Finishes current work before stopping, but never waits longer than 25 seconds. */
async function shutdown() {
  if (stopping) return
  stopping = true
  logger.info('Shutting down')
  setTimeout(() => process.exit(1), 25_000).unref()
  await Promise.all(stopTimers.map((stop) => stop()))
  await io.close() // Also closes the HTTP server once open requests finish.
  await saveMetrics().catch(() => {})
  closeRedis()
  await closeDatabase()
  await stopTracing()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())
