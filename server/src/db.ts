// Database connection and transactions.
import path from 'node:path'
import { DrizzleQueryError, type ExtractTablesWithRelations } from 'drizzle-orm'
import { drizzle, type NodePgQueryResultHKT } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { PgDatabase } from 'drizzle-orm/pg-core'
import pg from 'pg'
import { config } from './config.ts'
import { logger } from './lib/logger.ts'
import * as schema from './schema.ts'

/** The database, or a transaction in progress. Both run the same queries. */
export type Db = PgDatabase<
  NodePgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>
/** The current transaction, plus a way to run work after it is saved. */
export interface Tx {
  db: Db
  after: (fn: () => unknown) => void
}

/** Opens connections only when they are needed. connectDatabase tells it where to connect. */
const pool = new pg.Pool({
  max: 20,
  connectionTimeoutMillis: 10_000,
  // A stuck query or a forgotten transaction must never block everyone else
  statement_timeout: 30_000,
  idle_in_transaction_session_timeout: 60_000,
})
// Without this, a dropped idle connection would stop the server
pool.on('error', (error) => logger.error({ err: error }, 'A database connection was lost'))
/** Must stay a constant: with tracing on, other files would never see a later change to it. */
export const db: Db = drizzle(pool, { schema, casing: 'snake_case' })
let stopLocal: (() => Promise<void>) | undefined

/** Any number works, as long as every server uses the same one. */
const MIGRATION_LOCK = 4_829_103

/** Applies new migration files. The lock makes servers that start together take turns. */
async function migrateDatabase(connectionString: string) {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK])
    await migrate(drizzle(client), {
      migrationsFolder: path.resolve(import.meta.dirname, '../migrations'),
    })
  } finally {
    await client.end() // Also releases the lock
  }
}

/** Connects to DATABASE_URL, or starts a local PostgreSQL that keeps its data in server/.data. */
export async function connectDatabase(url = config.DATABASE_URL): Promise<void> {
  if (!url) {
    const { startLocalPostgres } = await import('./local-postgres.ts')
    const local = await startLocalPostgres(path.resolve(import.meta.dirname, '../.data/postgres'))
    stopLocal = local.stop
    url = await local.database('groupdrive')
    logger.info('Using the local development database in server/.data/postgres')
  }
  await migrateDatabase(url)
  pool.options.connectionString = url
}

/** Disconnects, and stops the local database if one was started. Its data is kept. */
export async function closeDatabase(): Promise<void> {
  await pool.end()
  await stopLocal?.()
}

/** Can the database answer right now? */
export const databaseReady = () =>
  pool.query('select 1').then(
    () => true,
    () => false,
  )

/** The original PostgreSQL error inside a failed query, if there is one. */
export function databaseError(error: unknown): pg.DatabaseError | null {
  const cause = error instanceof DrizzleQueryError ? error.cause : error
  return cause instanceof pg.DatabaseError ? cause : null
}
/** True when PostgreSQL refused a write because a unique value already exists. */
export const isDuplicate = (error: unknown) => databaseError(error)?.code === '23505'

const MAX_TRIES = 5
/** Two transactions blocked each other, so PostgreSQL cancelled one. It is safe to run again. */
const canRetry = (error: unknown) => ['40001', '40P01'].includes(databaseError(error)?.code ?? '')

/** Runs work in a transaction. `after` callbacks run only once it has been saved. */
export async function transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    const callbacks: (() => unknown)[] = []
    let result: T
    try {
      result = await db.transaction((inner) =>
        work({ db: inner, after: (fn) => callbacks.push(fn) }),
      )
    } catch (error) {
      if (tries >= MAX_TRIES || !canRetry(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 50 * tries))
      continue
    }
    for (const fn of callbacks) {
      try {
        await fn()
      } catch (error) {
        logger.error({ err: error }, 'After-commit step failed')
      }
    }
    return result
  }
}
