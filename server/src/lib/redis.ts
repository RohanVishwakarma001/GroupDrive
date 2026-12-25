// Optional Redis connection. It is used for caching and for live updates across several servers.
// Nothing important is stored only in Redis, so the app keeps working if it is missing or down.
import { Redis, type RedisOptions } from 'ioredis'
import { config } from '../config.ts'
import { logger } from './logger.ts'

const connections: Redis[] = []

/** Opens a connection and logs problems, at most once a minute so an outage can't flood the logs. */
function open(options: RedisOptions = {}): Redis {
  const connection = new Redis(config.REDIS_URL!, {
    protocol: 2, // The version the Socket.IO adapter was built for
    ...options,
  })
  let lastLogged = 0
  connection.on('error', (error: Error) => {
    if (Date.now() - lastLogged < 60_000) return
    lastLogged = Date.now()
    logger.warn({ err: error }, 'Redis is not available')
  })
  // Socket.IO ignores the result of its Redis commands. Without this, one failed command
  // during an outage would be an unhandled error and stop the whole API.
  const send = connection.sendCommand.bind(connection)
  connection.sendCommand = (...args) => {
    const result = send(...args)
    if (result instanceof Promise) result.catch(() => {})
    return result
  }
  connections.push(connection)
  return connection
}

/** For caching. Commands fail quickly instead of waiting, because the database can always answer. */
export const redis = config.REDIS_URL
  ? open({ enableOfflineQueue: false, commandTimeout: 500, maxRetriesPerRequest: 1 })
  : undefined

/**
 * A separate pair for live updates: one sends, one listens. While Redis is down, events reach only
 * people on the same server; everyone else's page still refreshes itself on a timer.
 */
export const openPubSub = () => [open({ enableOfflineQueue: false }), open()] as const

/** Closes every connection. */
export function closeRedis() {
  for (const connection of connections) connection.disconnect()
}
