// Database connection and transactions.
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import mongoose, { type ClientSession } from 'mongoose'
import { config } from './config.ts'
import { logger } from './lib/logger.ts'

let localDatabase: { stop: (options?: { doCleanup?: boolean }) => Promise<boolean> } | undefined

mongoose.set('strictQuery', 'throw')
mongoose.set('sanitizeFilter', false) // Every request is validated with Zod before it reaches a query.

/** Connects to MONGODB_URI, or starts a local database that keeps its data in server/.data. */
export async function connectDatabase(): Promise<void> {
  let uri = config.MONGODB_URI
  if (!uri) {
    const { MongoMemoryReplSet } = await import('mongodb-memory-server')
    const persist = config.NODE_ENV === 'development'
    const dbPath = path.resolve(import.meta.dirname, '../.data/mongo')
    if (persist) mkdirSync(dbPath, { recursive: true })
    const instance = persist
      ? { dbPath, storageEngine: 'wiredTiger' as const, port: 27027 }
      : { storageEngine: 'wiredTiger' as const }
    // A fixed location, so MongoDB is downloaded once wherever the server is started from.
    const downloadDir = path.resolve(
      import.meta.dirname,
      '../node_modules/.cache/mongodb-memory-server',
    )
    const replica = await MongoMemoryReplSet.create({
      binary: { downloadDir },
      replSet: { count: 1, storageEngine: 'wiredTiger' },
      instanceOpts: [instance],
    })
    localDatabase = replica
    uri = replica.getUri('groupdrive')
    logger.info(
      persist
        ? 'Using the local development database in server/.data'
        : 'Using a temporary test database',
    )
  }
  await mongoose.connect(uri, {
    maxPoolSize: 20,
    serverSelectionTimeoutMS: 10_000,
    socketTimeoutMS: 60_000,
  })
  // Collections and unique indexes must exist before the first transaction.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()))
}

/** Disconnects, and stops the local database if one was started. Development data is kept. */
export async function closeDatabase(): Promise<void> {
  await mongoose.disconnect()
  await localDatabase?.stop({ doCleanup: config.NODE_ENV !== 'development' })
}

type AfterCommit = () => unknown
/** Runs work in a transaction. `after` callbacks run only once it has committed. */
export async function transaction<T>(
  work: (session: ClientSession, after: (fn: AfterCommit) => void) => Promise<T>,
): Promise<T> {
  const session = await mongoose.startSession()
  let callbacks: AfterCommit[] = []
  try {
    const result = await session.withTransaction(async () => {
      callbacks = []
      return work(session, (fn) => callbacks.push(fn))
    })
    for (const fn of callbacks) {
      try {
        await fn()
      } catch (error) {
        logger.error({ err: error }, 'After-commit step failed')
      }
    }
    return result
  } finally {
    await session.endSession()
  }
}

/** True when MongoDB refused a write because a unique value already exists. */
export const isDuplicate = (error: unknown) => (error as { code?: number })?.code === 11000
