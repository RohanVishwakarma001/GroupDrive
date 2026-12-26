// Tests for fairness, payment messages, access rules, login and live updates.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { io as connect } from 'socket.io-client'
import { and, eq, inArray } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { app } from '../src/app.ts'
import { db } from '../src/db.ts'
import { signedTestWebhook } from '../src/providers/payments.ts'
import { ledger, members, notifications, orders, payments, sessions, users } from '../src/schema.ts'
import { refreshSession, startSession } from '../src/services/auth.ts'
import { startRealtime } from '../src/lib/realtime.ts'
import {
  advance,
  client,
  drainJobs,
  filledGroup,
  loadGroup,
  market,
  newBuyer,
  newBuyers,
  newStaff,
  pay,
  quoteBody,
  receiptFile,
  sendWebhook,
  toBidding,
  useDatabase,
} from './helpers.ts'

useDatabase()

/** The payment for an order at the gateway. */
const paymentFor = async (orderId: string) =>
  (await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!

describe('places and reservations', () => {
  it('gives the last place to exactly one of 50 people', async () => {
    const m = await market({ minBuyers: 2, maxBuyers: 2, tierSizes: [2], waitlistMax: 0 })
    const [first, ...rest] = await newBuyers(51)
    const id = await filledGroup(m, [first!])
    const results = await Promise.all(
      rest.map((b) => b.post(`/groups/${id}/join`, { variantId: m.variants[0]!.id })),
    )
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    expect(results.filter((r) => r.status === 409)).toHaveLength(49)
    expect(
      await db.$count(members, and(eq(members.groupId, id), eq(members.state, 'reserved'))),
    ).toBe(2)
    expect((await loadGroup(id)).reservedCount).toBe(2)
    const ids = rest.map((b) => b.user.id)
    expect(
      await db.$count(users, and(inArray(users.id, ids), eq(users.activeReservations, 1))),
    ).toBe(1)
  })
  it('holds the three-reservation limit when joining many groups at once', async () => {
    const buyer = await newBuyer()
    const joins: { id: string; variantId: string }[] = []
    for (let i = 0; i < 5; i++) {
      const m = await market({ minBuyers: 2, maxBuyers: 4, tierSizes: [2] }, 1)
      joins.push({ id: await filledGroup(m, await newBuyers(1)), variantId: m.variants[0]!.id })
    }
    const results = await Promise.all(
      joins.map((j) => buyer.post(`/groups/${j.id}/join`, { variantId: j.variantId })),
    )
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 409, 409])
    expect(await db.$count(members, eq(members.buyerId, buyer.user.id))).toBe(3)
  })
  it('allows one open group per car, three reservations, and one paid token', async () => {
    const buyer = await newBuyer()
    const groups: string[] = []
    const markets = []
    for (let i = 0; i < 4; i++)
      markets.push(await market({ minBuyers: 2, maxBuyers: 4, tierSizes: [2] }, 1))
    for (const m of markets.slice(0, 3)) groups.push(await filledGroup(m, [buyer]))
    expect(
      (
        await buyer.post('/groups', {
          carId: markets[3]!.car.id,
          variantId: markets[3]!.variants[0]!.id,
        })
      ).body.error.code,
    ).toBe('reservation_limit')
    const other = await newBuyer()
    expect(
      (
        await other.post('/groups', {
          carId: markets[0]!.car.id,
          variantId: markets[0]!.variants[0]!.id,
        })
      ).body.error.code,
    ).toBe('group_exists')
    await other
      .post(`/groups/${groups[0]}/join`, { variantId: markets[0]!.variants[0]!.id })
      .expect(200)
    await pay(buyer, groups[0]!)
    const own = eq(members.buyerId, buyer.user.id)
    expect(await db.$count(members, and(own, eq(members.state, 'released')))).toBe(2)
    expect(
      (await buyer.post(`/groups/${groups[1]}/join`, { variantId: markets[1]!.variants[0]!.id }))
        .body.error.code,
    ).toBe('token_held')
    await buyer.post(`/groups/${groups[0]}/leave`).expect(200)
    await drainJobs()
    expect(
      await db.query.payments.findMany({ where: eq(payments.buyerId, buyer.user.id) }),
    ).toMatchObject([{ state: 'refunded' }])
  })
  it('moves the waitlist up when someone leaves', async () => {
    const m = await market({ minBuyers: 3, maxBuyers: 3, tierSizes: [3], waitlistMax: 1 }, 1)
    const buyers = await newBuyers(5)
    const id = await filledGroup(m, buyers.slice(0, 4))
    expect(
      (await buyers[4]!.post(`/groups/${id}/join`, { variantId: m.variants[0]!.id })).body.error
        .code,
    ).toBe('group_full')
    await buyers[0]!.post(`/groups/${id}/leave`).expect(200)
    expect(await loadGroup(id)).toMatchObject({ reservedCount: 3, waitlistCount: 0 })
    expect(
      await db.query.members.findFirst({ where: eq(members.buyerId, buyers[3]!.user.id) }),
    ).toMatchObject({ groupId: id, state: 'reserved' })
  })
})

describe('payment messages', () => {
  const setup = async () => {
    const m = await market({ minBuyers: 2, maxBuyers: 4, tierSizes: [2, 4] }, 1)
    const buyers = await newBuyers(2)
    return { buyers, id: await filledGroup(m, buyers) }
  }
  it('counts a repeated message once', async () => {
    const { buyers, id } = await setup()
    const { orderId, webhook } = await pay(buyers[0]!, id)
    await sendWebhook(webhook)
    await sendWebhook({
      ...webhook,
      headers: { ...webhook.headers, 'x-idempotency-key': 'another-delivery' },
    })
    const payment = await paymentFor(orderId)
    expect(await db.$count(ledger, eq(ledger.paymentId, payment.id))).toBe(2)
    expect((await loadGroup(id)).paidCount).toBe(1)
  })
  it('refuses fake, edited and old messages', async () => {
    const { buyers, id } = await setup()
    const orderId = (await buyers[0]!.post(`/groups/${id}/token`)).body.checkout.path
      .split('/')
      .pop()
    const good = signedTestWebhook(orderId, 500_000, true)
    const edited = Buffer.from(good.body.toString().replace('5000', '5001'))
    expect((await sendWebhook({ ...good, body: edited })).status).toBe(401)
    expect(
      (await sendWebhook({ ...good, headers: { ...good.headers, 'x-webhook-signature': 'fake' } }))
        .status,
    ).toBe(401)
    expect(
      (
        await sendWebhook({
          ...good,
          headers: { ...good.headers, 'x-webhook-timestamp': '1600000000000' },
        })
      ).status,
    ).toBe(401)
    expect((await paymentFor(orderId)).state).toBe('created')
  })
  it('holds a wrong amount for review and does not give a place', async () => {
    const { buyers, id } = await setup()
    const orderId = (await buyers[0]!.post(`/groups/${id}/token`)).body.checkout.path
      .split('/')
      .pop()
    await sendWebhook(signedTestWebhook(orderId, 100, true))
    expect((await loadGroup(id)).paidCount).toBe(0)
    expect((await paymentFor(orderId)).problem).toContain('Expected')
    // They must not be asked to pay again while we hold their money
    const again = await buyers[0]!.post(`/groups/${id}/token`).expect(409)
    expect(again.body.error.code).toBe('payment_review')
  })
  it('accepts a late payment for an abandoned attempt, and refunds the second one', async () => {
    const { buyers, id } = await setup()
    const start = async () =>
      (await buyers[0]!.post(`/groups/${id}/token`).expect(200)).body.checkout.path
        .split('/')
        .pop() as string
    const first = await start()
    await db.update(payments).set({ state: 'failed' }).where(eq(payments.orderId, first))
    const second = await start()
    expect(second).not.toBe(first)
    await sendWebhook(signedTestWebhook(first, 500_000, true))
    expect((await paymentFor(first)).state).toBe('paid')
    await sendWebhook(signedTestWebhook(second, 500_000, true))
    expect((await paymentFor(second)).state).toBe('refunded')
    expect((await paymentFor(first)).state).toBe('paid')
    expect((await loadGroup(id)).paidCount).toBe(1)
  })
  it('refunds a payment that arrives after leaving', async () => {
    const { buyers, id } = await setup()
    const orderId = (await buyers[0]!.post(`/groups/${id}/token`)).body.checkout.path
      .split('/')
      .pop()
    await buyers[0]!.post(`/groups/${id}/leave`).expect(200)
    await sendWebhook(signedTestWebhook(orderId, 500_000, true))
    expect((await paymentFor(orderId)).state).toBe('refunded')
    expect((await loadGroup(id)).paidCount).toBe(0)
  })
  it('reuses one checkout for repeated clicks', async () => {
    const { buyers, id } = await setup()
    await Promise.all([1, 2, 3].map(() => buyers[0]!.post(`/groups/${id}/token`)))
    expect(await db.$count(payments, eq(payments.buyerId, buyers[0]!.user.id))).toBe(1)
  })
})

describe('access', () => {
  it('refuses the wrong role on every protected area', async () => {
    const id = '01900000-0000-7000-8000-000000000000'
    const [nobody, buyer, admin] = [await client(), await newBuyer(), await newStaff('admin')]
    const dealer = (await market({}, 1)).dealers[0]!
    const adminPaths = [
      '/overview',
      '/buyers',
      '/dealers',
      '/catalogue',
      '/groups',
      `/groups/${id}`,
      '/orders',
      `/orders/${id}`,
      '/payments',
      '/cases',
      '/reviews',
      '/audit',
      '/system',
    ].map((p) => `/admin${p}`)
    const dealerPaths = [
      '/overview',
      `/auctions/${id}`,
      '/agreements',
      '/inventory',
      '/orders',
      `/orders/${id}`,
      '/profile',
    ].map((p) => `/dealer${p}`)
    const buyerPaths = ['/account', `/orders/${id}`, `/payments/${id}`]
    for (const path of [...adminPaths, ...dealerPaths, ...buyerPaths, '/notifications'])
      expect((await nobody.get(path)).status, path).toBe(401)
    for (const path of adminPaths)
      for (const c of [buyer, dealer]) expect((await c.get(path)).status, path).toBe(403)
    for (const path of dealerPaths)
      for (const c of [buyer, admin]) expect((await c.get(path)).status, path).toBe(403)
    for (const path of buyerPaths)
      for (const c of [dealer, admin]) expect((await c.get(path)).status, path).toBe(403)
    await admin.put('/admin/rules', {}).expect(403)
    await admin.post('/admin/staff', {}).expect(403)
    for (const path of [
      '/groups',
      `/groups/${id}/join`,
      `/groups/${id}/token`,
      `/groups/${id}/confirm`,
    ])
      await dealer.post(path).expect(403)
  })
  it("hides one user's records from another", async () => {
    const m = await market({ minBuyers: 2, maxBuyers: 2, tierSizes: [2] }, 2)
    const buyers = await newBuyers(2)
    const id = await toBidding(m, buyers)
    await m.dealers[0]!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 0, [2])).expect(200)
    expect(JSON.stringify((await m.dealers[1]!.get('/dealer/overview')).body)).not.toContain(
      m.dealers[0]!.dealer.legalName,
    )
    await advance(id)
    const stranger = await newBuyer()
    expect((await stranger.get(`/groups/${id}`)).body.offers).toBeNull()
    expect(JSON.stringify((await stranger.get(`/groups/${id}`)).body)).not.toContain(
      buyers[0]!.user.name,
    )
    // The winner sees no buyer details until the booking stage
    expect(JSON.stringify((await m.dealers[0]!.get(`/dealer/auctions/${id}`)).body)).not.toContain(
      buyers[0]!.user.phone,
    )
    for (const b of buyers)
      await b.post(`/groups/${id}/confirm`, { terms: true, shareContact: true }).expect(200)
    const order = (await buyers[0]!.get('/account')).body.orders[0]
    await stranger.get(`/orders/${order.id}`).expect(404)
    await buyers[1]!.get(`/orders/${order.id}`).expect(404)
    await m.dealers[1]!.get(`/dealer/orders/${order.id}`).expect(404)
    expect((await m.dealers[0]!.get(`/dealer/orders/${order.id}`)).body.order.buyer.phone).toBe(
      buyers[0]!.user.phone,
    )
    const file = await receiptFile(m.dealers[0]!.user)
    await stranger.get(`/files/${file}`).expect(404)
    const other = await newStaff('dealer')
    await other.get(`/files/${file}`).expect(404)
  })
  it('blocks requests from other websites', async () => {
    const buyer = await newBuyer()
    const cookie = `gd_access=${(await startSession(buyer.user)).access}`
    await request(app).post('/api/v1/auth/logout').set('cookie', cookie).expect(403)
    await request(app)
      .post('/api/v1/auth/logout')
      .set('cookie', cookie)
      .set('x-groupdrive', '1')
      .set('origin', 'https://evil.example')
      .expect(403)
  })
  it('refuses input that is not plain text, and treats search text literally', async () => {
    const c = await client()
    await c.post('/auth/otp/verify', { phone: { $gt: '' }, code: '123456' }).expect(400)
    await c
      .post('/auth/staff/login', { email: { $ne: null }, password: 'x', code: '123456' })
      .expect(400)
    const admin = await newStaff('admin')
    const buyer = await newBuyer()
    const search = async (q: string) =>
      (await admin.get(`/admin/buyers?search=${encodeURIComponent(q)}`).expect(200)).body.total
    expect(await search(buyer.user.name!.toUpperCase())).toBeGreaterThan(0)
    for (const q of ['%', '_', '\\', "' or 1=1 --"]) expect(await search(q), q).toBe(0)
  })
})

describe('login', () => {
  it('logs a buyer in with a code that works once', async () => {
    const c = await client()
    const phone = '9876543210'
    const sent = await c.post('/auth/otp/request', { phone: `+91 ${phone}` }).expect(200)
    const wrong = sent.body.testCode === '000000' ? '111111' : '000000'
    await c.post('/auth/otp/verify', { phone, code: wrong }).expect(400)
    const ok = await c.post('/auth/otp/verify', { phone, code: sent.body.testCode }).expect(200)
    expect(ok.body.user).toMatchObject({ role: 'buyer', profileComplete: false })
    expect(String(ok.headers['set-cookie'])).toContain('HttpOnly')
    await c.post('/auth/otp/verify', { phone, code: sent.body.testCode }).expect(400)
    await c.post('/auth/otp/request', { phone }).expect(429)
  })
  it('stops guessing after five attempts', async () => {
    const c = await client()
    const phone = '9876543211'
    const code = (await c.post('/auth/otp/request', { phone })).body.testCode
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < 5; i++) await c.post('/auth/otp/verify', { phone, code: wrong })
    await c.post('/auth/otp/verify', { phone, code }).expect(400)
  })
  it('ends a session when an old refresh token is reused', async () => {
    const buyer = await newBuyer()
    const first = await startSession(buyer.user)
    const second = await refreshSession(first.refresh)
    await db
      .update(sessions)
      .set({ rotatedAt: new Date(0) })
      .where(eq(sessions.id, first.refresh.split('.')[0]!))
    await expect(refreshSession(first.refresh)).rejects.toThrow()
    await expect(refreshSession(second.refresh!)).rejects.toThrow()
  })
  it('will not delete an account with a held token, and erases details otherwise', async () => {
    const m = await market({ minBuyers: 2, maxBuyers: 4, tierSizes: [2] }, 1)
    const buyers = await newBuyers(2)
    const id = await filledGroup(m, buyers)
    await pay(buyers[0]!, id)
    await buyers[0]!.delete('/auth/me').expect(409)
    await buyers[0]!.post(`/groups/${id}/leave`).expect(200)
    await buyers[0]!.delete('/auth/me').expect(200)
    const { id: userId } = buyers[0]!.user
    const user = await db.query.users.findFirst({ where: eq(users.id, userId) })
    expect(user).toMatchObject({ phone: null, email: null, status: 'deleted' })
    expect(await db.$count(notifications, eq(notifications.userId, userId))).toBe(0)
  })
  it('asks people with a login from the old database to log in again', async () => {
    const oldId = 'a'.repeat(24)
    await expect(refreshSession(`${oldId}.secret`)).rejects.toThrow()
    await request(app)
      .post('/api/v1/auth/refresh')
      .set('x-groupdrive', '1')
      .set('cookie', `gd_refresh=${oldId}.secret`)
      .expect(401)
  })
})

describe('live updates', () => {
  it('sends count changes to anyone, and never announces sealed bids to dealers', async () => {
    const server = createServer(app)
    const io = startRealtime(server)
    await new Promise<void>((r) => server.listen(0, r))
    const url = `http://localhost:${(server.address() as AddressInfo).port}`
    const m = await market({ minBuyers: 2, maxBuyers: 2, tierSizes: [2] }, 2)
    const buyers = await newBuyers(2)
    const id = await filledGroup(m, [buyers[0]!])
    const visitor = connect(url)
    const rival = connect(url, {
      extraHeaders: { cookie: `gd_access=${(await startSession(m.dealers[1]!.user)).access}` },
    })
    const groupEvents: unknown[] = []
    const rivalEvents: string[] = []
    visitor.on('group.changed', (e) => groupEvents.push(e))
    rival.onAny((name) => rivalEvents.push(name))
    await Promise.all(
      [visitor, rival].map(
        (s) => new Promise<void>((r) => (s.connected ? r() : s.on('connect', () => r()))),
      ),
    )
    visitor.emit('group:join', id)
    await new Promise((r) => setTimeout(r, 300))
    await buyers[1]!.post(`/groups/${id}/join`, { variantId: m.variants[1]!.id }).expect(200)
    await new Promise((r) => setTimeout(r, 300))
    expect(groupEvents.length).toBeGreaterThan(0)
    for (const b of buyers) await pay(b, id)
    await new Promise((r) => setTimeout(r, 300))
    rivalEvents.length = 0
    groupEvents.length = 0
    await m.dealers[0]!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 0, [2])).expect(200)
    await new Promise((r) => setTimeout(r, 300))
    expect(rivalEvents).toEqual([])
    expect(groupEvents).toEqual([])
    // A released token reaches its buyer, and nobody else
    const buyerEvents: string[] = []
    const buyer = connect(url, {
      extraHeaders: { cookie: `gd_access=${(await startSession(buyers[0]!.user)).access}` },
    })
    buyer.onAny((name) => buyerEvents.push(name))
    await advance(id)
    for (const b of buyers)
      await b.post(`/groups/${id}/confirm`, { terms: true, shareContact: true }).expect(200)
    const order = await db.query.orders.findFirst({
      where: and(eq(orders.groupId, id), eq(orders.buyerId, buyers[0]!.user.id)),
    })
    await m.dealers[0]!.post(`/dealer/orders/${order!.id}/receipt`, {
      fileId: await receiptFile(m.dealers[0]!.user),
    }).expect(200)
    await buyers[0]!.post(`/orders/${order!.id}/receipt`, { correct: true }).expect(200)
    await new Promise((r) => setTimeout(r, 300))
    buyerEvents.length = 0
    rivalEvents.length = 0
    await drainJobs()
    await new Promise((r) => setTimeout(r, 300))
    expect(
      await db.query.payments.findFirst({ where: eq(payments.id, order!.paymentId) }),
    ).toMatchObject({ state: 'split' })
    expect(buyerEvents).toContain('payment.changed')
    expect(rivalEvents).not.toContain('order.changed')
    buyer.close()
    visitor.close()
    rival.close()
    await io.close()
  })
})
