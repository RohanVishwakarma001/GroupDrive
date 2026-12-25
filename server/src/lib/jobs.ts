// Background jobs kept in MongoDB, so a restart never loses one.
import type { ClientSession } from 'mongoose'
import { ServiceDown } from './breaker.ts'
import { isDuplicate } from '../db.ts'
import { Job } from '../models.ts'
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

/** Saves a job. The key makes it safe to call twice; pass the session to tie it to a transaction. */
export async function enqueue(
  type: string,
  key: string,
  data: Record<string, string> = {},
  options: { session?: ClientSession; runAt?: Date } = {},
) {
  try {
    await Job.updateOne(
      { key },
      { $setOnInsert: { type, key, data, runAt: options.runAt ?? new Date() } },
      { upsert: true, session: options.session },
    )
  } catch (error) {
    if (options.session || !isDuplicate(error)) throw error
  }
}

/** Saves several jobs of one type in one request. Must run inside a transaction. */
export async function enqueueMany(
  type: string,
  jobs: { key: string; data: Record<string, string> }[],
  session: ClientSession,
) {
  if (!jobs.length) return
  await Job.bulkWrite(
    jobs.map(({ key, data }) => ({
      updateOne: {
        filter: { key },
        update: { $setOnInsert: { type, key, data, runAt: new Date() } },
        upsert: true,
      },
    })),
    { session },
  )
}

/** Runs one due job. Returns false when nothing is due. */
async function runNext(): Promise<boolean> {
  const now = new Date()
  const job = await Job.findOneAndUpdate(
    { state: 'waiting', runAt: { $lte: now }, lockedUntil: { $lte: now } },
    { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
    { sort: { runAt: 1 }, returnDocument: 'after' },
  )
  if (!job) return false
  try {
    const handler = handlers.get(job.type)
    if (!handler) throw new Error(`No handler for job type ${job.type}`)
    await handler(job.data as Record<string, string>)
    await Job.updateOne(
      { _id: job._id },
      { $set: { state: 'done', doneAt: new Date() }, $unset: { lastError: 1 } },
    )
  } catch (error) {
    // A paused service is not the job's fault, so it does not use up an attempt
    const waitMs =
      error instanceof RetryLater
        ? error.delayMs
        : error instanceof ServiceDown
          ? error.retryInMs + 1_000
          : null
    if (waitMs !== null) {
      await Job.updateOne(
        { _id: job._id },
        {
          $set: {
            runAt: new Date(Date.now() + waitMs),
            lockedUntil: new Date(0),
            lastError: (error as Error).message,
          },
          $inc: { attempts: -1 },
        },
      )
      return true
    }
    const failed = job.attempts >= MAX_ATTEMPTS
    const wait = Math.min(2 ** job.attempts * 5_000, 60 * 60_000)
    logger.error(
      { err: error, job: job.type, key: job.key, attempts: job.attempts },
      failed ? 'Job failed permanently' : 'Job failed; will retry',
    )
    await Job.updateOne(
      { _id: job._id },
      {
        $set: {
          state: failed ? 'failed' : 'waiting',
          runAt: new Date(Date.now() + wait),
          lockedUntil: new Date(0),
          lastError: String((error as Error).message).slice(0, 500),
        },
      },
    )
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
export async function retryJob(id: string) {
  return Job.findOneAndUpdate(
    { _id: id, state: 'failed' },
    { $set: { state: 'waiting', attempts: 0, runAt: new Date(), lockedUntil: new Date(0) } },
  )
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
