// Orders after a deal is confirmed: booking, delivery, claims and reviews.
import { and, eq, inArray, isNull, lt, lte, type SQL } from 'drizzle-orm'
import { db, transaction, type Tx } from '../db.ts'
import { badRequest, conflict, notFound } from '../lib/errors.ts'
import { emit } from '../lib/realtime.ts'
import {
  cases,
  dealers,
  groups,
  orders,
  payments,
  reviews,
  type Case,
  type Dealer,
  type Order,
  type User,
} from '../schema.ts'
import { completeGroupIfDone } from './groups.ts'
import { audit, notify, notifyAdmins } from './notify.ts'
import { startRefund, startSplit } from './payments.ts'

const DAY = 86_400_000
/** Dealers move an order forward one step at a time. */
const NEXT_STEP: Record<string, string> = {
  booked: 'invoiced',
  invoiced: 'registered',
  registered: 'delivered',
}
const STEP_TITLES: Record<string, string> = {
  invoiced: 'Your car has been invoiced',
  registered: 'Your car is registered',
  delivered: 'Your dealer marked your car as delivered',
}

/** Tells the buyer, the dealer and admins to reload the order. */
function changed(tx: Tx, order: Order) {
  tx.after(() => {
    emit(`user:${order.buyerId}`, 'order.changed', { id: order.id })
    emit(`dealer:${order.dealerId}`, 'order.changed', { id: order.id })
    emit('admin', 'ops.changed')
  })
}
/** Saves changes to an order that is locked, in the database and in memory. */
async function update(tx: Tx, order: Order, values: Partial<Order>) {
  await tx.db.update(orders).set(values).where(eq(orders.id, order.id))
  Object.assign(order, values)
  changed(tx, order)
}
/** Changes the step and adds it to the order's history, along with any other changes. */
const setStep = (
  tx: Tx,
  order: Order,
  step: Order['step'],
  note = '',
  values: Partial<Order> = {},
) =>
  update(tx, order, {
    ...values,
    step,
    history: [...order.history, { step, note, at: new Date().toISOString() }],
  })
/** Cancels an order and records why. */
const cancel = (tx: Tx, order: Order, reason: string) =>
  setStep(tx, order, 'cancelled', reason, { cancelReason: reason })
const dealerUser = async (tx: Tx, order: Order) =>
  (await tx.db.query.dealers.findFirst({ where: eq(dealers.id, order.dealerId) }))!.userId
/** An open claim pauses the token until an admin decides. */
const openClaim = async (tx: Tx, order: Order) =>
  (await tx.db.$count(
    cases,
    and(
      eq(cases.orderId, order.id),
      eq(cases.state, 'open'),
      inArray(cases.kind, ['loan_rejected', 'dealer_default', 'receipt_review']),
    ),
  )) > 0
/** The token is still held at these steps. */
const isBeforeBooking = (order: Order) =>
  order.step === 'awaiting_booking' || order.step === 'receipt_review'
const link = (order: Order) => `/account/orders/${order.id}`

/** Loads an order and locks it until the transaction ends, so two changes never mix. */
const lock = async (tx: Tx, id: string): Promise<Order | undefined> =>
  (await tx.db.select().from(orders).where(eq(orders.id, id)).for('update'))[0]
/** Locks an order only for the buyer or dealer it belongs to. */
async function load(tx: Tx, id: string, owner: { buyer: User } | { dealer: Dealer }) {
  const order = await lock(tx, id)
  const owned =
    'buyer' in owner ? order?.buyerId === owner.buyer.id : order?.dealerId === owner.dealer.id
  if (!order || !owned) throw notFound('Order')
  return order
}
const findPayment = async (tx: Tx, id: string) =>
  (await tx.db.query.payments.findFirst({ where: eq(payments.id, id) }))!
const paymentOf = (tx: Tx, order: Order) => findPayment(tx, order.paymentId)
const rulesFor = async (tx: Tx, order: Order) =>
  (await tx.db.query.groups.findFirst({ where: eq(groups.id, order.groupId) }))!.rules

/** Opens a case for admins. Each order has at most one open claim and one open dispute. */
async function openCase(
  tx: Tx,
  order: Order,
  kind: Case['kind'],
  message: string,
  openedBy?: User,
  evidence?: string,
) {
  const openKey = kind === 'dispute' ? `dispute:${order.id}` : `claim:${order.id}`
  const [created] = await tx.db
    .insert(cases)
    .values({
      openKey,
      kind,
      orderId: order.id,
      openedById: openedBy?.id,
      message,
      evidenceId: evidence,
    })
    .onConflictDoNothing()
    .returning({ id: cases.id })
  if (!created) {
    if (openedBy)
      throw conflict(
        'There is already an open case for this order. Our team is reviewing it.',
        'case_open',
      )
    return
  }
  await notifyAdmins(tx, {
    key: `case:${created.id}`,
    title: 'A case needs review',
    body: message.slice(0, 200),
    link: '/admin/cases',
  })
  changed(tx, order)
}

// ---------- Dealer ----------
/** The dealer uploads proof of booking for the buyer to check. */
export const uploadReceipt = (dealer: Dealer, orderId: string, fileId: string) =>
  transaction(async (tx) => {
    const order = await load(tx, orderId, { dealer })
    if (!isBeforeBooking(order)) throw conflict('This order is already booked or closed.')
    await setStep(tx, order, 'receipt_review', '', { receiptId: fileId, receiptAt: new Date() })
    await notify(tx, [order.buyerId], {
      key: `receipt:${order.id}:${fileId}`,
      title: 'Check your booking receipt',
      body: 'Confirm it shows your full token credited against the car price.',
      link: link(order),
      sms: true,
    })
  })

/** The dealer changes the delivery date or moves to the next step. */
export const updateOrder = (
  dealer: Dealer,
  orderId: string,
  change: { step?: string; expectedDelivery?: Date },
) =>
  transaction(async (tx) => {
    const order = await load(tx, orderId, { dealer })
    if (['completed', 'cancelled', 'delivered'].includes(order.step))
      throw conflict('This order can no longer be changed.')
    if (change.expectedDelivery) {
      await update(tx, order, { expectedDelivery: change.expectedDelivery, lateAlertAt: null })
      await notify(tx, [order.buyerId], {
        key: `date:${order.id}:${change.expectedDelivery.getTime()}`,
        title: 'Your expected delivery date changed',
        link: link(order),
      })
    }
    if (change.step) {
      if (NEXT_STEP[order.step] !== change.step)
        throw conflict('Complete the steps in order. The buyer must agree the receipt first.')
      await setStep(tx, order, change.step as Order['step'])
      await notify(tx, [order.buyerId], {
        key: `step:${order.id}:${change.step}`,
        title: STEP_TITLES[change.step]!,
        body: change.step === 'delivered' ? 'Please confirm that you have received it.' : '',
        link: link(order),
      })
    }
  })

// ---------- Buyer ----------
/** If the buyer agrees, the token is released. If not, an admin reviews it. */
export const answerReceipt = (buyer: User, orderId: string, correct: boolean, message: string) =>
  transaction(async (tx) => {
    const order = await load(tx, orderId, { buyer })
    if (order.step !== 'receipt_review') throw conflict('There is no receipt to check right now.')
    if (!correct)
      return openCase(
        tx,
        order,
        'receipt_review',
        `Buyer says the receipt is wrong: ${message}`,
        buyer,
      )
    if (await openClaim(tx, order))
      throw conflict('An open case must be resolved first.', 'case_open')
    await startSplit(tx, await paymentOf(tx, order), 'sale')
    await setStep(tx, order, 'booked')
    await notify(tx, [await dealerUser(tx, order)], {
      key: `booked:${order.id}`,
      title: 'A buyer agreed your booking receipt',
      body: 'Your share of the token is being released.',
      link: `/dealer/orders/${order.id}`,
    })
  })

/** The buyer cancels after confirming, so the token is forfeited. */
export const backOut = (buyer: User, orderId: string) =>
  transaction(async (tx) => {
    const order = await load(tx, orderId, { buyer })
    if (!isBeforeBooking(order))
      throw conflict('This order is already booked. Please talk to your dealer about cancelling.')
    if (await openClaim(tx, order))
      throw conflict('An open case must be resolved first.', 'case_open')
    await startSplit(tx, await paymentOf(tx, order), 'forfeit')
    await cancel(tx, order, 'The buyer backed out after confirming')
    await notify(tx, [await dealerUser(tx, order)], {
      key: `backout:${order.id}`,
      title: 'A buyer cancelled their order',
      body: 'You will receive your share of the forfeited token.',
      link: `/dealer/orders/${order.id}`,
    })
    await completeGroupIfDone(tx, order.groupId)
  })

/** The buyer reports a problem. Refund claims are only possible before booking. */
export const openBuyerCase = (
  buyer: User,
  orderId: string,
  input: {
    kind: 'loan_rejected' | 'dealer_default' | 'dispute'
    message: string
    evidence?: string
  },
) =>
  transaction(async (tx) => {
    const order = await load(tx, orderId, { buyer })
    if (input.kind !== 'dispute') {
      if (!isBeforeBooking(order))
        throw conflict(
          'Refund claims must be made before you agree the booking receipt. Open a dispute instead.',
        )
      if (input.kind === 'loan_rejected' && !input.evidence)
        throw badRequest('Attach the rejection letter from your bank.')
    }
    await openCase(tx, order, input.kind, input.message, buyer, input.evidence)
  })

/** The buyer confirms they have the car. */
export const confirmDelivery = (buyer: User, orderId: string) =>
  transaction(async (tx) => {
    const order = await load(tx, orderId, { buyer })
    if (order.step !== 'delivered')
      throw conflict('Your dealer has not marked this car as delivered yet.')
    await setStep(tx, order, 'completed')
    await completeGroupIfDone(tx, order.groupId)
  })

/** One review per order, only after delivery. */
export async function reviewOrder(buyer: User, orderId: string, rating: number, comment: string) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, orderId), eq(orders.buyerId, buyer.id)),
  })
  if (!order) throw notFound('Order')
  if (order.step !== 'completed') throw conflict('You can review your dealer after delivery.')
  const { dealerId, carId } = order
  const added = await db
    .insert(reviews)
    .values({ orderId, buyerId: buyer.id, dealerId, carId, rating, comment })
    .onConflictDoNothing()
    .returning({ id: reviews.id })
  if (!added.length) throw conflict('You have already reviewed this order.')
}

// ---------- Admin ----------
export type CaseAction = 'refund' | 'release' | 'extend' | 'close'
/** An admin settles a case. The buyer and dealer both see the note. */
export const resolveCase = (admin: User, caseId: string, action: CaseAction, note: string) =>
  transaction(async (tx) => {
    const [item] = await tx.db.select().from(cases).where(eq(cases.id, caseId)).for('update')
    if (!item) throw notFound('Case')
    if (item.state !== 'open') throw conflict('This case is already resolved.')
    const order = item.orderId ? await lock(tx, item.orderId) : undefined
    const paymentId = order?.paymentId ?? item.paymentId
    const payment = paymentId ? await findPayment(tx, paymentId) : undefined

    if (action === 'refund') {
      if (!payment) throw conflict('This case has no payment to refund.')
      await startRefund(tx, payment, `Case decision: ${note}`)
      if (order) await cancel(tx, order, 'Refunded after review')
    }
    if (action === 'release') {
      if (!order || order.step !== 'receipt_review')
        throw conflict('A token can only be released after a receipt has been uploaded.')
      await startSplit(tx, payment!, 'sale')
      await setStep(tx, order, 'booked', 'Approved by GroupDrive')
    }
    if (action === 'extend') {
      if (!order || !isBeforeBooking(order))
        throw conflict('Only an order waiting for booking can be extended.')
      if (order.bookingExtended) throw conflict('This booking has already been extended once.')
      const days = (await rulesFor(tx, order)).bookingExtensionDays
      await update(tx, order, {
        bookingExtended: true,
        bookBy: new Date(Math.max(Date.now(), order.bookBy.getTime()) + days * DAY),
      })
    }
    await tx.db
      .update(cases)
      .set({
        state: 'resolved',
        outcome: action,
        resolution: note,
        resolvedById: admin.id,
        openKey: null,
      })
      .where(eq(cases.id, item.id))
    await audit(admin, `case.${action}`, `case:${item.id}`, { note }, tx.db)
    if (order) {
      await notify(tx, [order.buyerId], {
        key: `resolved:${item.id}`,
        title: 'Your case has been decided',
        body: note,
        link: link(order),
      })
      await notify(tx, [await dealerUser(tx, order)], {
        key: `resolved:${item.id}`,
        title: 'A case on your order has been decided',
        body: note,
        link: `/dealer/orders/${order.id}`,
      })
      if (action === 'refund') await completeGroupIfDone(tx, order.groupId)
    }
    tx.after(() => emit('admin', 'ops.changed'))
  })

/** Opens cases for anything overdue. Nothing is ever released or refunded automatically here. */
export async function sweepOrders() {
  const now = new Date()
  /** Finds matching orders, then checks each one again once it is locked. */
  const forEach = async (which: SQL, work: (tx: Tx, order: Order) => Promise<void>) => {
    for (const { id } of await db.select({ id: orders.id }).from(orders).where(which))
      await transaction(async (tx) => {
        const order = await lock(tx, id)
        if (order) await work(tx, order)
      })
  }
  await forEach(
    and(eq(orders.step, 'awaiting_booking'), lte(orders.bookBy, now))!,
    async (tx, order) => {
      if (order.step === 'awaiting_booking' && order.bookBy <= now)
        await openCase(tx, order, 'dealer_default', 'The dealer did not book this order in time.')
    },
  )
  await forEach(eq(orders.step, 'receipt_review'), async (tx, order) => {
    const limit = (await rulesFor(tx, order)).receiptReviewHours * 3_600_000
    if (order.step === 'receipt_review' && now.getTime() - order.receiptAt!.getTime() > limit)
      await openCase(tx, order, 'receipt_review', 'The buyer has not checked the receipt in time.')
  })
  const late = and(
    inArray(orders.step, ['booked', 'invoiced', 'registered']),
    lt(orders.expectedDelivery, now),
    isNull(orders.lateAlertAt),
  )!
  await forEach(late, async (tx, order) => {
    if (order.lateAlertAt) return
    await update(tx, order, { lateAlertAt: now })
    const key = `late:${order.id}:${order.expectedDelivery!.getTime()}`
    await notifyAdmins(tx, {
      key: `${key}:admin`,
      title: 'A delivery is late',
      link: '/admin/orders',
    })
    await notify(tx, [await dealerUser(tx, order)], {
      key,
      title: 'A delivery is late: update the date',
      link: `/dealer/orders/${order.id}`,
    })
  })
}
