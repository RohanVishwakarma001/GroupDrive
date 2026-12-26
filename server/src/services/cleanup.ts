// Deletes short-lived records once nobody needs them.
import { and, eq, lt, sql } from 'drizzle-orm'
import { db } from '../db.ts'
import { idempotency, jobs, metrics, otps, rates, sessions } from '../schema.ts'

const ago = (days: number) => sql`now() - ${days} * interval '1 day'`

/** Safe to run at any time and on several servers. Expired records are already ignored everywhere. */
export async function deleteExpired(): Promise<void> {
  await db.delete(sessions).where(lt(sessions.expiresAt, sql`now()`))
  await db.delete(otps).where(lt(otps.expiresAt, sql`now()`))
  await db.delete(rates).where(lt(rates.expiresAt, sql`now()`))
  await db.delete(idempotency).where(lt(idempotency.createdAt, ago(1)))
  await db.delete(metrics).where(lt(metrics.hour, ago(14)))
  await db.delete(jobs).where(and(eq(jobs.state, 'done'), lt(jobs.doneAt, ago(30))))
}
