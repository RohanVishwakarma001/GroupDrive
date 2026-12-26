// Tests for repeated requests, outages, timeouts, paging, photos, monitoring, backups and rollback.
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { and, eq, like, sql } from 'drizzle-orm'
import express from 'express'
import pg from 'pg'
import sharp from 'sharp'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { app } from '../src/app.ts'
import { db, transaction } from '../src/db.ts'
import { breaker, ServiceDown } from '../src/lib/breaker.ts'
import { enqueue, onJob } from '../src/lib/jobs.ts'
import { p95, saveMetrics, speedReport } from '../src/lib/metrics.ts'
import { timeLimit } from '../src/lib/timeout.ts'
import { putFile } from '../src/providers/storage.ts'
import {
  audits,
  groups,
  jobs,
  metrics,
  notifications,
  otps,
  sessions,
  users,
} from '../src/schema.ts'
import { startSession } from '../src/services/auth.ts'
import { backupKeys, restoreBackup, runBackup } from '../src/services/backup.ts'
import { deleteExpired } from '../src/services/cleanup.ts'
import { checkSpeed } from '../src/services/monitoring.ts'
import { audit, notify } from '../src/services/notify.ts'
import {
  client,
  drainJobs,
  filledGroup,
  loadGroup,
  market,
  newBuyer,
  newBuyers,
  newStaff,
  useDatabase,
} from './helpers.ts'

useDatabase()

describe('Idempotency keys', () => {
  it('runs a repeated change once and repeats the answer', async () => {
    const m = await market()
    const buyer = await newBuyer()
    const key = 'a-key-used-for-this-test'
    const body = { carId: m.car.id, variantId: m.variants[0]!.id }
    const send = (b = body) => buyer.post('/groups', b).set('idempotency-key', key)
    const both = await Promise.all([send(), send()])
    // One of two simultaneous requests may be told to wait, but only one group is made
    expect(both.map((r) => r.status)).toContain(201)
    const again = await send().expect(201)
    expect(again.headers['idempotency-replayed']).toBe('true')
    expect(await db.$count(groups, eq(groups.carId, m.car.id))).toBe(1)
    await send({ ...body, variantId: m.variants[1]!.id }).expect(422)
    // Another person using the same key never sees the first answer
    const other = await newBuyer()
    const theirs = await other.post('/groups', body).set('idempotency-key', key)
    expect(theirs.headers['idempotency-replayed']).toBeUndefined()
  })
  it('does not keep refusals, so the request can be tried again', async () => {
    const m = await market()
    const buyer = await newBuyer()
    const id = await filledGroup(m, [await newBuyer()])
    const rename = (name: string) =>
      db.update(users).set({ name }).where(eq(users.id, buyer.user.id))
    await rename('')
    const join = () =>
      buyer
        .post(`/groups/${id}/join`, { variantId: m.variants[0]!.id })
        .set('idempotency-key', 'another-key-for-this-test')
    await join().expect(400)
    await rename('Buyer')
    await join().expect(200)
  })
})

describe('Outages', () => {
  it('stops calling a service that keeps failing, then tries again', async () => {
    let calls = 0
    let up = false
    const run = breaker('test', (e) => e.message !== 'refused', { failures: 2, restMs: 100 })
    const call = () =>
      run(async () => {
        calls += 1
        if (!up) throw new Error('down')
        return 'ok'
      })
    await expect(call()).rejects.toThrow('down')
    await expect(call()).rejects.toThrow('down')
    await expect(call()).rejects.toBeInstanceOf(ServiceDown)
    expect(calls).toBe(2)
    up = true
    await new Promise((r) => setTimeout(r, 120))
    expect(await call()).toBe('ok')
    // A refusal means the service is working
    for (let i = 0; i < 5; i++)
      await expect(run(() => Promise.reject(new Error('refused')))).rejects.toThrow('refused')
    expect(await call()).toBe('ok')
  })
  it('does not use up a job’s attempts while a service is paused', async () => {
    onJob('test-paused', () => Promise.reject(new ServiceDown('test', 5_000)))
    await enqueue('test-paused', 'test-paused')
    await drainJobs()
    expect(await db.query.jobs.findFirst({ where: eq(jobs.key, 'test-paused') })).toMatchObject({
      state: 'waiting',
      attempts: 0,
    })
  })
  it('answers slow requests in time and ignores the late answer', async () => {
    const slow = express()
    slow.use(timeLimit(50))
    slow.get('/', async (_req, res) => {
      await new Promise((r) => setTimeout(r, 120))
      res.json({ ok: true })
    })
    const res = await request(slow).get('/').expect(503)
    expect(res.body.error.code).toBe('timeout')
    await new Promise((r) => setTimeout(r, 120))
  })
})

describe('Speed', () => {
  it('compresses answers with Brotli', async () => {
    await market()
    const res = await request(app).get('/api/v1/cars').set('accept-encoding', 'br, gzip')
    expect(res.headers['content-encoding']).toBe('br')
  })
  it('sends lists one page at a time', async () => {
    const buyer = await newBuyer()
    await db.insert(notifications).values(
      Array.from({ length: 30 }, (_, i) => ({
        userId: buyer.user.id,
        title: `Alert ${i}`,
        dedupeKey: `page-${i}`,
      })),
    )
    const first = (await buyer.get('/notifications')).body
    const second = (await buyer.get('/notifications?page=2')).body
    expect([first.notifications.length, second.notifications.length]).toEqual([25, 5])
    expect(first).toMatchObject({ total: 30, unread: 30 })
    const cars = (await buyer.get('/cars?page=99')).body
    expect(cars.cars).toEqual([])
    expect(cars.total).toBeGreaterThan(0)
  })
  it('uses the same number of queries however many cars or people there are', async () => {
    const queries = vi.spyOn(pg.Client.prototype, 'query')
    const count = async (work: () => PromiseLike<unknown>) => {
      queries.mockClear()
      await work()
      return queries.mock.calls.length
    }
    try {
      const visitor = await client()
      const carsBefore = await count(() => visitor.get('/cars'))
      expect(carsBefore).toBeGreaterThan(0)
      const alert = (ids: string[], key: string) => () =>
        transaction((tx) => notify(tx, ids, { key, title: 'Hi' }))
      const people = (await newBuyers(10)).map((b) => b.user.id)
      const one = await count(alert(people.slice(0, 1), 'one'))
      const ten = await count(alert(people, 'ten'))
      expect(ten).toBe(one)
      await market()
      await market()
      expect(await count(() => visitor.get('/cars'))).toBe(carsBefore)
    } finally {
      queries.mockRestore()
    }
    // Sending the same alert again adds nothing
    const user = await newBuyer()
    for (let i = 0; i < 2; i++)
      await transaction((tx) => notify(tx, [user.user.id], { key: 'same', title: 'Hi', sms: true }))
    const key = `same:${user.user.id}`
    expect(await db.$count(notifications, eq(notifications.dedupeKey, key))).toBe(1)
    expect(await db.$count(jobs, like(jobs.key, `%${key}`))).toBe(2)
  })
  it('turns car photos into small WebP files but keeps receipts unchanged', async () => {
    const photo = await sharp({
      create: { width: 3000, height: 2000, channels: 3, background: '#336699' },
    })
      .jpeg()
      .toBuffer()
    const send = async (user: Awaited<ReturnType<typeof newBuyer>>, query: string) =>
      request(app)
        .post(`/api/v1/files${query}`)
        .set('x-groupdrive', '1')
        .set('content-type', 'image/jpeg')
        .set('cookie', `gd_access=${(await startSession(user.user)).access}`)
        .send(photo)
    const admin = await newStaff('admin')
    const uploaded = await send(admin, '?public=1')
    const file = await admin.get(`/files/${uploaded.body.id}`)
    expect(file.headers['content-type']).toBe('image/webp')
    expect((await sharp(file.body as Buffer).metadata()).width).toBe(1280)
    const receipt = await send(await newBuyer(), '')
    const original = await admin.get(`/files/${receipt.body.id}`)
    expect((original.body as Buffer).equals(photo)).toBe(true)
  })
})

describe('Monitoring', () => {
  it('works out the 95th percentile', () => {
    expect(p95([0, 0, 0])).toBe(0)
    expect(p95([100])).toBe(24) // 95% of the way through 0 to 25 ms
    expect(p95([90, 0, 0, 0, 0, 0, 0, 0, 10])).toBe(875) // Halfway through 750 to 1000 ms
  })
  it('groups requests by route and warns admins once when the API is slow', async () => {
    const admin = await newStaff('admin')
    const buyer = await newBuyer()
    const m = await market()
    const id = await filledGroup(m, [buyer])
    await buyer.get(`/groups/${id}`).expect(200)
    await saveMetrics()
    const report = await speedReport(new Date(Date.now() - 3_600_000))
    expect(report.routes.map((r) => r.route)).toContain('GET /api/v1/groups/:id')
    expect(JSON.stringify(report)).not.toContain(id)
    const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000)
    const counts = [0, 0, 0, 0, 0, 0, 0, 0, 0, 5000, 0, 0]
    await db.insert(metrics).values({ hour, route: 'GET /slow', counts })
    await checkSpeed()
    await checkSpeed()
    const warning = and(
      eq(notifications.userId, admin.user.id),
      like(notifications.title, '%slow%'),
    )
    expect(await db.$count(notifications, warning)).toBe(1)
    const system = (await admin.get('/admin/system').expect(200)).body
    expect(system.speed.p95Ms).toBeGreaterThan(1000)
    expect(system.cache).toBe('off')
    await db.delete(metrics)
  })
  it('adds up the counts of several servers', async () => {
    const buyer = await newBuyer()
    const total = async () =>
      (await speedReport(new Date(Date.now() - 3_600_000))).routes.find(
        (r) => r.route === 'GET /api/v1/account',
      )?.requests
    await buyer.get('/account').expect(200)
    await saveMetrics()
    await buyer.get('/account').expect(200)
    await buyer.get('/account').expect(200)
    await saveMetrics()
    expect(await total()).toBe(3)
  })
})

describe('Records', () => {
  it('never lets the audit log be changed or deleted', async () => {
    const admin = await newStaff('admin')
    await audit(admin.user, 'test.action')
    const refused = { cause: { message: expect.stringContaining('audits') } }
    await expect(db.update(audits).set({ action: 'edited' })).rejects.toMatchObject(refused)
    await expect(db.delete(audits)).rejects.toMatchObject(refused)
  })
  it('deletes expired records and keeps current ones', async () => {
    const { user } = await newBuyer()
    const old = new Date(Date.now() - 40 * 86_400_000)
    const soon = new Date(Date.now() + 60_000)
    await db.insert(sessions).values([
      { userId: user.id, hash: 'old', expiresAt: old },
      { userId: user.id, hash: 'current', expiresAt: soon },
    ])
    await db.insert(otps).values([
      { phoneHash: 'old', codeHash: 'x', expiresAt: old },
      { phoneHash: 'current', codeHash: 'x', expiresAt: soon },
    ])
    await db.insert(jobs).values([
      { type: 'test', key: 'old-done', data: {}, state: 'done', doneAt: old },
      { type: 'test', key: 'old-failed', data: {}, state: 'failed', createdAt: old },
    ])
    await deleteExpired()
    const left = async (query: Promise<{ value: string }[]>) => (await query).map((r) => r.value)
    const hashes = await left(db.select({ value: sessions.hash }).from(sessions).execute())
    expect(hashes).toContain('current')
    expect(hashes).not.toContain('old')
    expect(await left(db.select({ value: otps.phoneHash }).from(otps).execute())).toEqual([
      'current',
    ])
    const keys = await left(db.select({ value: jobs.key }).from(jobs).execute())
    expect(keys).toContain('old-failed')
    expect(keys).not.toContain('old-done')
  })
})

describe('Rollback', () => {
  /** Runs the real deployment script against a pretend Render. */
  async function deploy(brokenVersion: boolean, status = 'live') {
    const calls: string[] = []
    let running = 'old'
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const url = req.url!.replace('/services/srv', '')
        if (req.method === 'POST') calls.push(`${url} ${body}`)
        const reply = (data: unknown, code = 200) => res.writeHead(code).end(JSON.stringify(data))
        if (url.startsWith('/deploys?')) return reply([{ deploy: { id: 'dep-old' } }])
        if (url === '/deploys') {
          if (status === 'live') running = 'new'
          return reply({ id: 'dep-new' }, 201)
        }
        if (url === '/deploys/dep-new') return reply({ status })
        if (url === '/deploys/dep-back') return reply({ status: 'live' })
        if (url === '/rollback') {
          running = 'old'
          return reply({ id: 'dep-back' }, 201)
        }
        if (url === '/api/health') return reply({ version: running })
        return reply({}, brokenVersion && running === 'new' ? 500 : 200)
      })
    })
    await new Promise<void>((r) => server.listen(0, r))
    const base = `http://localhost:${(server.address() as AddressInfo).port}`
    const code = await new Promise<number>((resolve) =>
      execFile(
        process.execPath,
        [path.resolve(import.meta.dirname, '../../scripts/deploy.mjs')],
        {
          env: {
            ...process.env,
            RENDER_API: base,
            RENDER_API_KEY: 'test',
            RENDER_SERVICE_ID: 'srv',
            API_ORIGIN: base,
            COMMIT: 'new',
            PAUSE_MS: '10',
          },
        },
        (error) => resolve(error ? Number(error.code) : 0),
      ),
    )
    server.close()
    return { calls, running, code }
  }
  it('keeps a healthy version', async () => {
    expect(await deploy(false)).toEqual({
      calls: ['/deploys {"commitId":"new"}'],
      running: 'new',
      code: 0,
    })
  })
  it('goes back when the new version is unhealthy', async () => {
    const result = await deploy(true)
    expect(result).toMatchObject({ running: 'old', code: 1 })
    expect(result.calls[1]).toBe('/rollback {"deployId":"dep-old"}')
  })
  it('leaves the old version alone when the new one never starts', async () => {
    const result = await deploy(true, 'build_failed')
    expect(result).toMatchObject({ running: 'old', code: 1 })
    expect(result.calls).toHaveLength(1)
  })
})

// Last, because it empties the database
describe('Backups', () => {
  const emptyDatabase = async () => {
    const tables = await db.execute<{ name: string }>(
      sql`select quote_ident(tablename) as name from pg_tables where schemaname = 'public'`,
    )
    const names = tables.rows.map((t) => t.name).join(', ')
    await db.execute(sql.raw(`truncate ${names} cascade`))
  }
  it('keeps seven daily and four weekly copies', () => {
    const names = new Set<string>()
    for (let d = 0; d < 100; d++)
      backupKeys(new Date(Date.UTC(2026, 0, 1 + d))).forEach((k) => names.add(k))
    expect(names.size).toBe(11)
  })
  it('restores an exact copy, and only into an empty database', async () => {
    const m = await market()
    const id = await filledGroup(m, await newBuyers(3))
    const before = await loadGroup(id)
    const people = await db.$count(users)
    // Each value kind must survive: lists, JSON, dates and empty values
    const everyone = await db.query.users.findMany({ orderBy: users.id })
    const key = `backup-test-${process.pid}.bin`
    await runBackup([key])
    await expect(restoreBackup(key)).rejects.toThrow('empty database')
    await emptyDatabase()
    await restoreBackup(key)
    expect(await loadGroup(id)).toEqual(before)
    expect(await db.$count(users)).toBe(people)
    expect(await db.query.users.findMany({ orderBy: users.id })).toEqual(everyone)
    await emptyDatabase()
    await putFile(key, Buffer.alloc(100), '')
    await expect(restoreBackup(key)).rejects.toThrow()
  })
})
