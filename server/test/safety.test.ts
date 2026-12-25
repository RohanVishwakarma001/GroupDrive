// Tests for fairness, payment messages, access rules, login and live updates.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { io as connect } from 'socket.io-client'
import { describe, expect, it } from 'vitest'
import { app } from '../src/app.ts'
import { Ledger, Member, Notification, Order, Payment, Session, User } from '../src/models.ts'
import { signedTestWebhook } from '../src/providers/payments.ts'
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
    expect(await Member.countDocuments({ group: id, state: 'reserved' })).toBe(2)
    expect((await loadGroup(id)).reservedCount).toBe(2)
    expect(
      await User.countDocuments({
        _id: { $in: rest.map((b) => b.user._id) },
        activeReservations: 1,
      }),
    ).toBe(1)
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
    expect(await Member.countDocuments({ buyer: buyer.user._id, state: 'released' })).toBe(2)
    expect(
      (await buyer.post(`/groups/${groups[1]}/join`, { variantId: markets[1]!.variants[0]!.id }))
        .body.error.code,
    ).toBe('token_held')
    await buyer.post(`/groups/${groups[0]}/leave`).expect(200)
    await drainJobs()
    expect((await Payment.findOne({ buyer: buyer.user._id }))!.state).toBe('refunded')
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
    expect((await Member.findOne({ group: id, buyer: buyers[3]!.user._id }))!.state).toBe(
      'reserved',
    )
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
    const payment = await Payment.findOne({ orderId })
    expect(await Ledger.countDocuments({ payment: payment!._id })).toBe(2)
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
    expect((await Payment.findOne({ orderId }))!.state).toBe('created')
  })
  it('holds a wrong amount for review and does not give a place', async () => {
    const { buyers, id } = await setup()
    const orderId = (await buyers[0]!.post(`/groups/${id}/token`)).body.checkout.path
      .split('/')
      .pop()
    await sendWebhook(signedTestWebhook(orderId, 100, true))
    expect((await loadGroup(id)).paidCount).toBe(0)
    expect((await Payment.findOne({ orderId }))!.problem).toContain('Expected')
  })
  it('refunds a payment that arrives after leaving', async () => {
    const { buyers, id } = await setup()
    const orderId = (await buyers[0]!.post(`/groups/${id}/token`)).body.checkout.path
      .split('/')
      .pop()
    await buyers[0]!.post(`/groups/${id}/leave`).expect(200)
    await sendWebhook(signedTestWebhook(orderId, 500_000, true))
    expect((await Payment.findOne({ orderId }))!.state).toBe('refunded')
    expect((await loadGroup(id)).paidCount).toBe(0)
  })
  it('reuses one checkout for repeated clicks', async () => {
    const { buyers, id } = await setup()
    await Promise.all([1, 2, 3].map(() => buyers[0]!.post(`/groups/${id}/token`)))
    expect(await Payment.countDocuments({ buyer: buyers[0]!.user._id })).toBe(1)
  })
})

describe('access', () => {
  it('refuses the wrong role on every protected area', async () => {
    const id = 'a'.repeat(24)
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
  it('refuses database operators in input', async () => {
    const c = await client()
    await c.post('/auth/otp/verify', { phone: { $gt: '' }, code: '123456' }).expect(400)
    await c
      .post('/auth/staff/login', { email: { $ne: null }, password: 'x', code: '123456' })
      .expect(400)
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
    await Session.updateOne(
      { _id: first.refresh.split('.')[0] },
      { $set: { rotatedAt: new Date(0) } },
    )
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
    const user = await User.findById(buyers[0]!.user._id)
    expect(user!.phone).toBeUndefined()
    expect(await Notification.countDocuments({ user: user!._id })).toBe(0)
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
    const order = await Order.findOne({ group: id, buyer: buyers[0]!.user._id })
    await m.dealers[0]!.post(`/dealer/orders/${order!.id}/receipt`, {
      fileId: await receiptFile(m.dealers[0]!.user),
    }).expect(200)
    await buyers[0]!.post(`/orders/${order!.id}/receipt`, { correct: true }).expect(200)
    await new Promise((r) => setTimeout(r, 300))
    buyerEvents.length = 0
    rivalEvents.length = 0
    await drainJobs()
    await new Promise((r) => setTimeout(r, 300))
    expect((await Payment.findOne({ member: order!.member }))!.state).toBe('split')
    expect(buyerEvents).toContain('payment.changed')
    expect(rivalEvents).not.toContain('order.changed')
    buyer.close()
    visitor.close()
    rival.close()
    await io.close()
  })
})
