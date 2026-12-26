// Runs whole deals through the real API, including the ways they can go wrong.
import { and, eq, inArray, ne, sum } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '../src/db.ts'
import { testSplits } from '../src/providers/payments.ts'
import { cases, ledger, members, orders, payments, quotes, users } from '../src/schema.ts'
import { reconcile } from '../src/services/payments.ts'
import { sweepOrders } from '../src/services/orders.ts'
import {
  advance,
  drainJobs,
  filledGroup,
  freshCode,
  loadGroup,
  market,
  newBuyers,
  newStaff,
  pay,
  quoteBody,
  receiptFile,
  stateOf,
  toBidding,
  useDatabase,
} from './helpers.ts'

useDatabase()

/** How many of a group's tokens have been refunded. */
const refundedIn = (groupId: string) =>
  db.$count(payments, and(eq(payments.groupId, groupId), eq(payments.state, 'refunded')))
const loadPayment = (id: string) => db.query.payments.findFirst({ where: eq(payments.id, id) })

describe('a complete deal', () => {
  it('runs from joining to review with 10 buyers and 3 dealers', async () => {
    const m = await market()
    const buyers = await newBuyers(10)
    const id = await toBidding(m, buyers)
    let group = await loadGroup(id)
    expect(group).toMatchObject({
      state: 'bidding',
      baseCount: 10,
      tier: 10,
      paidCount: 10,
      reservedCount: 10,
    })

    // Sealed bids
    const [d1, d2, d3] = m.dealers
    await d1!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 100_000)).expect(200)
    await d2!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 300_000)).expect(200)
    await d3!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 200_000)).expect(200)
    const sealed = await d1!.get(`/dealer/auctions/${id}`).expect(200)
    expect(sealed.body.auction.rank).toBeNull()
    expect((await buyers[0]!.get(`/groups/${id}`)).body.offers).toBeNull()

    // Final round: rank only, and prices can only fall
    await advance(id)
    expect(await stateOf(id)).toBe('negotiation')
    const ranked = await d1!.get(`/dealer/auctions/${id}`)
    expect(ranked.body.auction.rank).toBe(3)
    for (const other of [d2!, d3!])
      expect(JSON.stringify(ranked.body)).not.toContain(other.dealer.legalName)
    await d1!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 50_000)).expect(400)
    await d1!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 400_000)).expect(200)
    await advance(id)
    group = await loadGroup(id)
    expect(group.state).toBe('confirmation')
    const winner = await db.query.quotes.findFirst({ where: eq(quotes.id, group.winningQuoteId!) })
    expect(winner!.dealerId).toBe(d1!.dealer.id)

    // Confirmation: one opts out (within the limit), one stays silent
    const offer = await buyers[0]!.get(`/groups/${id}`)
    expect(offer.body.offers).toHaveLength(3)
    await buyers[0]!.post(`/groups/${id}/confirm`, { terms: true }).expect(400)
    for (const b of buyers.slice(0, 8))
      await b.post(`/groups/${id}/confirm`, { terms: true, shareContact: true }).expect(200)
    await buyers[8]!.post(`/groups/${id}/opt-out`).expect(200)
    await advance(id)
    await drainJobs()
    expect(await stateOf(id)).toBe('booking')
    expect(await refundedIn(id)).toBe(2)

    // Booking, delivery, review
    const booked = await db.query.orders.findMany({ where: eq(orders.groupId, id) })
    expect(booked).toHaveLength(8)
    expect(booked.find((o) => o.variantId === m.variants[0]!.id)!.price).toMatchObject({
      exShowroomPaise: 100_000_000,
      discountPaise: 1_400_000,
      totalPaise: 110_600_000,
    })
    for (const order of booked) {
      const buyer = buyers.find((b) => b.user.id === order.buyerId)!
      await d1!
        .post(`/dealer/orders/${order.id}/receipt`, { fileId: await receiptFile(d1!.user) })
        .expect(200)
      await d1!.patch(`/dealer/orders/${order.id}`, { step: 'invoiced' }).expect(409)
      await buyer.post(`/orders/${order.id}/receipt`, { correct: true }).expect(200)
      for (const step of ['invoiced', 'registered', 'delivered'])
        await d1!.patch(`/dealer/orders/${order.id}`, { step }).expect(200)
      await buyer.post(`/orders/${order.id}/review`, { rating: 5 }).expect(409)
      await buyer.post(`/orders/${order.id}/delivered`).expect(200)
      await buyer.post(`/orders/${order.id}/review`, { rating: 5, comment: 'Good' }).expect(200)
    }
    await drainJobs()
    expect(await stateOf(id)).toBe('completed')

    // Money adds up
    const splits = testSplits.filter((s) => s.vendorId === d1!.dealer.vendorId)
    expect(splits).toHaveLength(8)
    expect(splits.every((s) => s.amountPaise === 146_000)).toBe(true)
    const totals = await db
      .select({ account: ledger.account, total: sum(ledger.amountPaise).mapWith(Number) })
      .from(ledger)
      .innerJoin(payments, eq(payments.id, ledger.paymentId))
      .where(eq(payments.groupId, id))
      .groupBy(ledger.account)
    expect(Object.fromEntries(totals.map((t) => [t.account, t.total]))).toEqual({
      held: 0,
      buyer: -8 * 500_000,
      groupdrive: 8 * 354_000,
      dealer: 8 * 146_000,
    })
    expect((await reconcile()).problems).toBe(0)
  })
  it('completes the group when the last orders finish at the same moment', async () => {
    const m = await market({ minBuyers: 3, maxBuyers: 3, tierSizes: [3] }, 1)
    const buyers = await newBuyers(3)
    const id = await toBidding(m, buyers)
    const dealer = m.dealers[0]!
    await dealer.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 0, [3])).expect(200)
    await advance(id)
    for (const b of buyers)
      await b.post(`/groups/${id}/confirm`, { terms: true, shareContact: true }).expect(200)
    const booked = await db.query.orders.findMany({ where: eq(orders.groupId, id) })
    const buyerOf = (order: (typeof booked)[number]) =>
      buyers.find((b) => b.user.id === order.buyerId)!
    for (const order of booked) {
      await dealer
        .post(`/dealer/orders/${order.id}/receipt`, { fileId: await receiptFile(dealer.user) })
        .expect(200)
      await buyerOf(order).post(`/orders/${order.id}/receipt`, { correct: true }).expect(200)
      for (const step of ['invoiced', 'registered', 'delivered'])
        await dealer.patch(`/dealer/orders/${order.id}`, { step }).expect(200)
    }
    const answers = await Promise.all(
      booked.map((o) => buyerOf(o).post(`/orders/${o.id}/delivered`)),
    )
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200])
    expect(await stateOf(id)).toBe('completed')
  })
})

describe('when things go wrong', () => {
  it('extends once when too few pay, then refunds everyone', async () => {
    const m = await market()
    const buyers = await newBuyers(10)
    const id = await filledGroup(m, buyers)
    for (const b of buyers.slice(0, 6)) await pay(b, id)
    await advance(id)
    expect(await loadGroup(id)).toMatchObject({ state: 'extended', paidCount: 6, reservedCount: 6 })
    await advance(id)
    await drainJobs()
    expect(await stateOf(id)).toBe('failed')
    expect(await refundedIn(id)).toBe(6)
    const ids = buyers.map((b) => b.user.id)
    expect(
      await db.$count(users, and(inArray(users.id, ids), ne(users.activeReservations, 0))),
    ).toBe(0)
    expect(await db.$count(members, and(eq(members.groupId, id), members.holdsToken))).toBe(0)
  })
  it('starts bidding as soon as an extended group reaches the minimum', async () => {
    const m = await market()
    const buyers = await newBuyers(11)
    const id = await filledGroup(m, buyers.slice(0, 10))
    for (const b of buyers.slice(0, 9)) await pay(b, id)
    await advance(id)
    await buyers[10]!.post(`/groups/${id}/join`, { variantId: m.variants[0]!.id }).expect(200)
    await pay(buyers[10]!, id)
    expect(await stateOf(id)).toBe('bidding')
  })
  it('extends bidding once with no bids, then refunds', async () => {
    const id = await toBidding(await market(), await newBuyers(10))
    await advance(id)
    expect(await loadGroup(id)).toMatchObject({ state: 'bidding', bidExtended: true })
    await advance(id)
    expect(await loadGroup(id)).toMatchObject({
      state: 'failed',
      failReason: 'No dealer made an offer',
    })
  })
  it('accepts a single bid and skips the final round', async () => {
    const m = await market()
    const id = await toBidding(m, await newBuyers(10))
    await m.dealers[1]!.put(`/dealer/auctions/${id}/quote`, quoteBody(m)).expect(200)
    await advance(id)
    expect(await loadGroup(id)).toMatchObject({ state: 'confirmation', bidCount: 1 })
  })
  it('reprices once, then lets the dealer decide', async () => {
    const m = await market({ minBuyers: 4, maxBuyers: 6, tierSizes: [4, 6] })
    const buyers = await newBuyers(6)
    const id = await toBidding(m, buyers)
    await m.dealers[0]!.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 0, [4, 6])).expect(200)
    await advance(id)
    const yes = { terms: true, shareContact: true }
    for (const b of buyers.slice(0, 4)) await b.post(`/groups/${id}/confirm`, yes).expect(200)
    await advance(id)
    expect(await loadGroup(id)).toMatchObject({ state: 'repricing', tier: 4, baseCount: 4 })
    for (const b of buyers.slice(0, 2)) await b.post(`/groups/${id}/confirm`, yes).expect(200)
    await advance(id)
    expect(await stateOf(id)).toBe('dealer_decision')
    await m.dealers[1]!.post(`/dealer/auctions/${id}/decision`, { honour: true }).expect(404)
    await m.dealers[0]!.post(`/dealer/auctions/${id}/decision`, { honour: false }).expect(200)
    await drainJobs()
    expect(await stateOf(id)).toBe('failed')
    expect(await refundedIn(id)).toBe(6)
  })
  it('handles backing out, claims and overdue bookings', async () => {
    const m = await market({ minBuyers: 3, maxBuyers: 3, tierSizes: [3] })
    const buyers = await newBuyers(3)
    const id = await toBidding(m, buyers)
    const dealer = m.dealers[0]!
    await dealer.put(`/dealer/auctions/${id}/quote`, quoteBody(m, 0, [3])).expect(200)
    await advance(id)
    for (const b of buyers)
      await b.post(`/groups/${id}/confirm`, { terms: true, shareContact: true }).expect(200)
    expect(await stateOf(id)).toBe('booking') // Everyone answered, so no waiting
    const orderOf = async (i: number) =>
      (await db.query.orders.findFirst({
        where: and(eq(orders.groupId, id), eq(orders.buyerId, buyers[i]!.user.id)),
      }))!

    // 1. Backs out: forfeited with the same split
    await buyers[0]!
      .post(`/orders/${(await orderOf(0)).id}/back-out`, { understand: true })
      .expect(200)
    await drainJobs()
    expect(await loadPayment((await orderOf(0)).paymentId)).toMatchObject({
      state: 'split',
      splitReason: 'forfeit',
    })

    // 2. Loan rejected: needs proof, blocks other actions, refunded after review with a fresh code
    const second = await orderOf(1)
    await buyers[1]!
      .post(`/orders/${second.id}/cases`, {
        kind: 'loan_rejected',
        message: 'The bank said no to me',
      })
      .expect(400)
    await buyers[1]!
      .post(`/orders/${second.id}/cases`, {
        kind: 'loan_rejected',
        message: 'The bank said no to me',
        evidence: await receiptFile(buyers[1]!.user),
      })
      .expect(200)
    await buyers[1]!.post(`/orders/${second.id}/back-out`, { understand: true }).expect(409)
    const admin = await newStaff('admin')
    const claim = await db.query.cases.findFirst({ where: eq(cases.orderId, second.id) })
    await admin
      .post(`/admin/cases/${claim!.id}/resolve`, { action: 'refund', note: 'Letter checked' })
      .expect(400)
    await admin
      .post(`/admin/cases/${claim!.id}/resolve`, {
        action: 'refund',
        note: 'Letter checked',
        code: await freshCode(admin.user),
      })
      .expect(200)
    await drainJobs()
    expect((await loadPayment(second.paymentId))!.state).toBe('refunded')

    // 3. Dealer misses the booking date: a case opens once, and nothing is refunded automatically
    const third = await orderOf(2)
    await db
      .update(orders)
      .set({ bookBy: new Date(0) })
      .where(eq(orders.id, third.id))
    await sweepOrders()
    await sweepOrders()
    expect(await db.$count(cases, eq(cases.orderId, third.id))).toBe(1)
    expect((await loadPayment(third.paymentId))!.state).toBe('paid')
  })
})
