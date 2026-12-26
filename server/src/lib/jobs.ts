// Background jobs kept in PostgreSQL, so a restart never loses one.
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { ServiceDown } from './breaker.ts'
import { databaseError, db, type Db } from '../db.ts'
import { jobs } from '../schema.ts'
import { emit } from './realtime.ts'
import { logger } from './logger.ts'

type Handler = (data: Record<string, string>) => Promise<void>
/** The function that runs each type of job. */
const handlers = new Map<string, Handler>()
/** After this many failures, the job waits for an admin to retry it. */
const MAX_ATTEMPTS = 8
/** If a server stops partway through a job, another can take it after this time. */
const LOCK_MS = 60_000

/** Registers the function for a type of job. */
export const onJob = (type: string, handler: Handler) => handlers.set(type, handler)

/** Throw this to try again later without counting it as an error, e.g. while a gateway is still working. */
export class RetryLater extends Error {
  delayMs: number
  constructor(message: string, delayMs: number) {
    super(message)
    this.delayMs = delayMs
  }
}

/** Saves a job. The key makes it safe to call twice; pass a transaction to save both together. */
export const enqueue = (
  type: string,
  key: string,
  data: Record<string, string> = {},
  on: Db = db,
) => enqueueMany(type, [{ key, data }], on)

/** Saves several jobs of one type in one request. */
export async function enqueueMany(
  type: string,
  list: { key: string; data: Record<string, string> }[],
  on: Db = db,
) {
  if (!list.length) return
  await on
    .insert(jobs)
    .values(list.map((job) => ({ type, ...job })))
    .onConflictDoNothing()
}

/** Takes one due job. "Skip locked" lets several servers take different jobs at the same moment. */
async function takeNext() {
  const due = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.state, 'waiting'),
        lte(jobs.runAt, sql`now()`),
        or(isNull(jobs.lockedUntil), lte(jobs.lockedUntil, sql`now()`)),
      ),
    )
    .orderBy(jobs.runAt)
    .limit(1)
    .for('update', { skipLocked: true })
  const [job] = await db
    .update(jobs)
    .set({ lockedUntil: later(LOCK_MS), attempts: sql`${jobs.attempts} + 1` })
    .where(eq(jobs.id, sql`(${due})`))
    .returning()
  return job
}
/** A time from now, by the database's clock. */
const later = (ms: number) => sql`now() + ${ms} * interval '1 millisecond'`

/** Runs one due job. Returns false when nothing is due. */
async function runNext(): Promise<boolean> {
  const job = await takeNext()
  if (!job) return false
  const update = (values: PgUpdateSetSource<typeof jobs>) =>
    db.update(jobs).set(values).where(eq(jobs.id, job.id))
  try {
    const handler = handlers.get(job.type)
    if (!handler) throw new Error(`No handler for job type ${job.type}`)
    await handler(job.data)
    await update({ state: 'done', doneAt: new Date(), lastError: null })
  } catch (error) {
    // Admins see this text, so it must not contain the values from a failed query
    const lastError = (databaseError(error)?.message ?? String((error as Error).message)).slice(
      0,
      500,
    )
    // A paused service is not the job's fault, so it does not use up an attempt
    const waitMs =
      error instanceof RetryLater
        ? error.delayMs
        : error instanceof ServiceDown
          ? error.retryInMs + 1_000
          : null
    if (waitMs !== null) {
      await update({
        runAt: later(waitMs),
        lockedUntil: null,
        lastError,
        attempts: sql`${jobs.attempts} - 1`,
      })
      return true
    }
    const failed = job.attempts >= MAX_ATTEMPTS
    logger.error(
      { err: error, job: job.type, key: job.key, attempts: job.attempts },
      failed ? 'Job failed permanently' : 'Job failed; will retry',
    )
    await update({
      state: failed ? 'failed' : 'waiting',
      runAt: later(Math.min(2 ** job.attempts * 5_000, 60 * 60_000)),
      lockedUntil: null,
      lastError,
    })
    if (failed) emit('admin', 'ops.changed')
  }
  return true
}

let queue: Promise<void> = Promise.resolve()
/** Runs everything that is due. Runs take turns, so when this resolves, all jobs due at the time are finished. */
export function drainJobs(): Promise<void> {
  const run = queue.then(async () => {
    while (await runNext());
  })
  queue = run.catch(() => {})
  return run
}

/** Lets an admin run a failed job again. */
export async function retryJob(id: string): Promise<boolean> {
  const updated = await db
    .update(jobs)
    .set({ state: 'waiting', attempts: 0, runAt: sql`now()`, lockedUntil: null })
    .where(and(eq(jobs.id, id), eq(jobs.state, 'failed')))
    .returning({ id: jobs.id })
  return updated.length > 0
}

/** Repeats work on a timer without overlapping itself. Returns a stop function that waits for it to finish. */
export function every(ms: number, work: () => Promise<void>): () => Promise<void> {
  let stopped = false
  let current: Promise<void> = Promise.resolve()
  let timer: NodeJS.Timeout
  const tick = () => {
    current = work()
      .catch((error) => logger.error({ err: error }, 'Scheduled work failed'))
      .then(() => {
        if (!stopped) timer = setTimeout(tick, ms)
      })
  }
  timer = setTimeout(tick, ms)
  return async () => {
    stopped = true
    clearTimeout(timer)
    await current
  }
}
