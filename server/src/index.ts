// Starts the API: database, web server, live updates and background work.
import { createServer } from 'node:http'
import { app } from './app.ts'
import { config } from './config.ts'
import { closeDatabase, connectDatabase } from './db.ts'
import { drainJobs, enqueue, every } from './lib/jobs.ts'
import { logger } from './lib/logger.ts'
import { startRealtime } from './lib/realtime.ts'
import { sweepGroups } from './services/groups.ts'
import { sweepOrders } from './services/orders.ts'

await connectDatabase()
if (config.NODE_ENV === 'development' && !config.MONGODB_URI)
  await (await import('./seed.ts')).seedIfEmpty()

const server = createServer(app)
const io = startRealtime(server)
/** Background work: jobs, group deadlines, overdue orders and the daily payment check. */
const stopTimers = [
  every(2_000, drainJobs),
  every(15_000, sweepGroups),
  every(60_000, sweepOrders),
  // The dated key means it runs once a day, even after restarts.
  every(10 * 60_000, () =>
    enqueue('reconcile', `reconcile:${new Date().toISOString().slice(0, 10)}`),
  ),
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
  await closeDatabase()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())
