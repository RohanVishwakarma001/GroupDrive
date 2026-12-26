// Response times. Each server counts requests in memory and adds its counts to the database
// every minute, so the figures cover all servers.
import { gte, sql } from 'drizzle-orm'
import type { RequestHandler } from 'express'
import { db } from '../db.ts'
import { metrics } from '../schema.ts'

/** Upper limits in milliseconds. Requests are counted by range, which keeps storage tiny. */
const LIMITS = [25, 50, 100, 200, 300, 400, 500, 750, 1000, 2000, 5000, 30_000]
/** 95% of requests should finish within this time. */
export const P95_TARGET_MS = 500

let pending = new Map<string, { counts: number[]; errors: number }>()

/** Records how long each API request took, grouped by route so no personal IDs are stored. */
export const measure: RequestHandler = (req, res, next) => {
  const started = performance.now()
  res.on('finish', () => {
    const pattern: unknown = req.route?.path
    if (typeof pattern !== 'string' || req.method === 'OPTIONS') return
    const route = `${req.method} ${req.baseUrl}${pattern}`
    const ms = performance.now() - started
    const entry = pending.get(route) ?? { counts: LIMITS.map(() => 0), errors: 0 }
    const range = LIMITS.findIndex((limit) => ms <= limit)
    entry.counts[range === -1 ? LIMITS.length - 1 : range]! += 1
    if (res.statusCode >= 500) entry.errors += 1
    pending.set(route, entry)
  })
  next()
}

/** Adds this server's counts to the shared totals for the current hour. */
export async function saveMetrics(): Promise<void> {
  if (!pending.size) return
  const batch = pending
  pending = new Map()
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000)
  // Always in the same order, so two servers saving together never block each other
  const rows = [...batch]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([route, { counts, errors }]) => ({ hour, route, counts, errorCount: errors }))
  await db
    .insert(metrics)
    .values(rows)
    .onConflictDoUpdate({
      target: [metrics.hour, metrics.route],
      set: {
        errorCount: sql`${metrics.errorCount} + excluded.error_count`,
        // Adds the two lists together, position by position
        counts: sql`(
          select array_agg(coalesce(a, 0) + coalesce(b, 0) order by position)
          from unnest(${metrics.counts}, excluded.counts) with ordinality as pair (a, b, position)
        )`,
      },
    })
}

/** The time that 95% of requests stayed within, estimated inside the matching range. */
export function p95(counts: number[]): number {
  const total = counts.reduce((sum, n) => sum + n, 0)
  if (!total) return 0
  const target = total * 0.95
  let seen = 0
  for (const [i, n] of counts.entries()) {
    if (n && seen + n >= target) {
      const from = LIMITS[i - 1] ?? 0
      return Math.round(from + ((LIMITS[i]! - from) * (target - seen)) / n)
    }
    seen += n
  }
  return LIMITS.at(-1)!
}

/** Totals since a time, overall and for each route, slowest first. */
export async function speedReport(since: Date) {
  const rows = await db.select().from(metrics).where(gte(metrics.hour, since))
  const routes = new Map<string, { counts: number[]; errors: number }>()
  const all = { counts: LIMITS.map(() => 0), errors: 0 }
  for (const row of rows) {
    const route = routes.get(row.route) ?? { counts: LIMITS.map(() => 0), errors: 0 }
    for (const entry of [route, all]) {
      for (const [i, n] of row.counts.entries()) entry.counts[i]! += n
      entry.errors += row.errorCount
    }
    routes.set(row.route, route)
  }
  const view = (e: typeof all) => ({
    requests: e.counts.reduce((sum, n) => sum + n, 0),
    p95Ms: p95(e.counts),
    errors: e.errors,
  })
  return {
    ...view(all),
    targetMs: P95_TARGET_MS,
    routes: [...routes]
      .map(([route, e]) => ({ id: route, route, ...view(e) }))
      .sort((a, b) => b.p95Ms - a.p95Ms),
  }
}
