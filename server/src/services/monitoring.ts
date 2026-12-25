// Watches response times and errors, and tells admins when they get worse.
import { transaction } from '../db.ts'
import { P95_TARGET_MS, saveMetrics, speedReport } from '../lib/metrics.ts'
import { notifyAdmins } from './notify.ts'

/** Too few requests say nothing useful about speed. */
const MIN_REQUESTS = 100
const MAX_ERROR_SHARE = 0.05

/** Checks the current hour. The dated key means at most one alert of each kind an hour. */
export async function checkSpeed(): Promise<void> {
  await saveMetrics()
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000)
  const { requests, p95Ms, errors, routes } = await speedReport(hour)
  if (requests < MIN_REQUESTS) return
  const alerts: { kind: string; title: string; body: string }[] = []
  if (p95Ms > P95_TARGET_MS)
    alerts.push({
      kind: 'slow',
      title: 'The API is slow',
      body: `5% of requests this hour took longer than ${p95Ms} ms. The target is ${P95_TARGET_MS} ms. Slowest: ${routes[0]!.route}.`,
    })
  if (errors / requests > MAX_ERROR_SHARE)
    alerts.push({
      kind: 'errors',
      title: 'The API is failing often',
      body: `${errors} of ${requests} requests failed this hour. Check the server logs.`,
    })
  for (const { kind, title, body } of alerts)
    await transaction((session, after) =>
      notifyAdmins(
        { session, after },
        { key: `${kind}:${hour.toISOString()}`, title, body, link: '/admin/system' },
      ),
    )
}
