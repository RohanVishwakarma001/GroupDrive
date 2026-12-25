// Orders after a deal is confirmed: booking, delivery, claims and reviews.
import type { DealRules } from '../../../shared/rules.ts'
import { transaction } from '../db.ts'
import { badRequest, conflict, notFound } from '../lib/errors.ts'
import { emit } from '../lib/realtime.ts'
import {
  Case,
  Dealer,
  Group,
  Order,
  Payment,
  Review,
  type CaseDoc,
  type DealerDoc,
  type OrderDoc,
  type UserDoc,
} from '../models.ts'
import { completeGroupIfDone } from './groups.ts'
import { audit, notify, notifyAdmins, type Tx } from './notify.ts'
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
function changed(tx: Tx, order: OrderDoc) {
  tx.after(() => {
    emit(`user:${order.buyer}`, 'order.changed', { id: order.id })
    emit(`dealer:${order.dealer}`, 'order.changed', { id: order.id })
    emit('admin', 'ops.changed')
  })
}
/** Changes the step and adds it to the order's history. */
async function setStep(tx: Tx, order: OrderDoc, step: OrderDoc['step'], note = '') {
  order.step = step
  order.history.push({ step, note, at: new Date() })
  await order.save({ session: tx.session })
  changed(tx, order)
}
const dealerUser = async (tx: Tx, order: OrderDoc) =>
  (await Dealer.findById(order.dealer).session(tx.session))!.user
/** An open claim pauses the token until an admin decides. */
const openClaim = (tx: Tx, order: OrderDoc) =>
  Case.exists({
    order: order._id,
    state: 'open',
    kind: { $in: ['loan_rejected', 'dealer_default', 'receipt_review'] },
  }).session(tx.session)
/** The token is still held at these steps. */
const isBeforeBooking = (order: OrderDoc) =>
  order.step === 'awaiting_booking' || order.step === 'receipt_review'
const link = (order: OrderDoc) => `/account/orders/${order.id}`

/** Loads an order only for the buyer or dealer it belongs to. */
async function load(tx: Tx, id: string, owner: { buyer?: UserDoc; dealer?: DealerDoc }) {
  const order = await Order.findOne({
    _id: id,
    ...(owner.buyer ? { buyer: owner.buyer._id } : { dealer: owner.dealer!._id }),
  }).session(tx.session)
  if (!order) throw notFound('Order')
  return order
}
const paymentOf = async (tx: Tx, order: OrderDoc) =>
  (await Payment.findById(order.payment).session(tx.session))!

/** Opens a case for admins. Each order has at most one open claim and one open dispute. */
async function openCase(
  tx: Tx,
  order: OrderDoc,
  kind: CaseDoc['kind'],
  message: string,
  openedBy?: UserDoc,
  evidence?: string,
) {
  const openKey = kind === 'dispute' ? `dispute:${order.id}` : `claim:${order.id}`
  const existing = await Case.findOne({ openKey }).session(tx.session)
  if (existing) {
    if (openedBy)
      throw conflict(
        'There is already an open case for this order. Our team is reviewing it.',
        'case_open',
      )
    return
  }
  const [created] = await Case.create(
    [{ openKey, kind, order: order._id, openedBy: openedBy?._id, message, evidence }],
    { session: tx.session },
  )
  await notifyAdmins(tx, {
    key: `case:${created!.id}`,
    title: 'A case needs review',
    body: message.slice(0, 200),
    link: '/admin/cases',
  })
  changed(tx, order)
}

// ---------- Dealer ----------
/** The dealer uploads proof of booking for the buyer to check. */
export const uploadReceipt = (dealer: DealerDoc, orderId: string, fileId: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const order = await load(tx, orderId, { dealer })
    if (!isBeforeBooking(order)) throw conflict('This order is already booked or closed.')
    order.set({ receipt: fileId, receiptAt: new Date() })
    await setStep(tx, order, 'receipt_review')
    await notify(tx, [order.buyer], {
      key: `receipt:${order.id}:${fileId}`,
      title: 'Check your booking receipt',
      body: 'Confirm it shows your full token credited against the car price.',
      link: link(order),
      sms: true,
    })
  })

/** The dealer changes the delivery date or moves to the next step. */
export const updateOrder = (
  dealer: DealerDoc,
  orderId: string,
  change: { step?: string; expectedDelivery?: Date },
) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const order = await load(tx, orderId, { dealer })
    if (['completed', 'cancelled', 'delivered'].includes(order.step))
      throw conflict('This order can no longer be changed.')
    if (change.expectedDelivery) {
      order.set({ expectedDelivery: change.expectedDelivery, lateAlertAt: undefined })
      await notify(tx, [order.buyer], {
        key: `date:${order.id}:${change.expectedDelivery.getTime()}`,
        title: 'Your expected delivery date changed',
        link: link(order),
      })
    }
    if (change.step) {
      if (NEXT_STEP[order.step] !== change.step)
        throw conflict('Complete the steps in order. The buyer must agree the receipt first.')
      await setStep(tx, order, change.step as OrderDoc['step'])
      await notify(tx, [order.buyer], {
        key: `step:${order.id}:${change.step}`,
        title: STEP_TITLES[change.step]!,
        body: change.step === 'delivered' ? 'Please confirm that you have received it.' : '',
        link: link(order),
      })
    } else {
      await order.save({ session })
      changed(tx, order)
    }
  })

// ---------- Buyer ----------
/** If the buyer agrees, the token is released. If not, an admin reviews it. */
export const answerReceipt = (buyer: UserDoc, orderId: string, correct: boolean, message: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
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
export const backOut = (buyer: UserDoc, orderId: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const order = await load(tx, orderId, { buyer })
    if (!isBeforeBooking(order))
      throw conflict('This order is already booked. Please talk to your dealer about cancelling.')
    if (await openClaim(tx, order))
      throw conflict('An open case must be resolved first.', 'case_open')
    await startSplit(tx, await paymentOf(tx, order), 'forfeit')
    order.cancelReason = 'The buyer backed out after confirming'
    await setStep(tx, order, 'cancelled', order.cancelReason)
    await notify(tx, [await dealerUser(tx, order)], {
      key: `backout:${order.id}`,
      title: 'A buyer cancelled their order',
      body: 'You will receive your share of the forfeited token.',
      link: `/dealer/orders/${order.id}`,
    })
    await completeGroupIfDone(tx, order.group)
  })

/** The buyer reports a problem. Refund claims are only possible before booking. */
export const openBuyerCase = (
  buyer: UserDoc,
  orderId: string,
  input: {
    kind: 'loan_rejected' | 'dealer_default' | 'dispute'
    message: string
    evidence?: string
  },
) =>
  transaction(async (session, after) => {
    const tx = { session, after }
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
export const confirmDelivery = (buyer: UserDoc, orderId: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const order = await load(tx, orderId, { buyer })
    if (order.step !== 'delivered')
      throw conflict('Your dealer has not marked this car as delivered yet.')
    await setStep(tx, order, 'completed')
    await completeGroupIfDone(tx, order.group)
  })

/** One review per order, only after delivery. */
export async function reviewOrder(
  buyer: UserDoc,
  orderId: string,
  rating: number,
  comment: string,
) {
  const order = await Order.findOne({ _id: orderId, buyer: buyer._id })
  if (!order) throw notFound('Order')
  if (order.step !== 'completed') throw conflict('You can review your dealer after delivery.')
  if (await Review.exists({ order: order._id }))
    throw conflict('You have already reviewed this order.')
  return Review.create({
    order: order._id,
    buyer: buyer._id,
    dealer: order.dealer,
    car: order.car,
    rating,
    comment,
  })
}

// ---------- Admin ----------
export type CaseAction = 'refund' | 'release' | 'extend' | 'close'
/** An admin settles a case. The buyer and dealer both see the note. */
export const resolveCase = (admin: UserDoc, caseId: string, action: CaseAction, note: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const item = await Case.findById(caseId).session(session)
    if (!item) throw notFound('Case')
    if (item.state !== 'open') throw conflict('This case is already resolved.')
    const order = item.order ? await Order.findById(item.order).session(session) : null
    const payment = order
      ? await paymentOf(tx, order)
      : item.payment
        ? await Payment.findById(item.payment).session(session)
        : null

    if (action === 'refund') {
      if (!payment) throw conflict('This case has no payment to refund.')
      await startRefund(tx, payment, `Case decision: ${note}`)
      if (order) {
        order.cancelReason = 'Refunded after review'
        await setStep(tx, order, 'cancelled', order.cancelReason)
      }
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
      const group = await Group.findById(order.group).session(session)
      const days = (group!.rules as DealRules).bookingExtensionDays
      order.set({
        bookingExtended: true,
        bookBy: new Date(Math.max(Date.now(), order.bookBy.getTime()) + days * DAY),
      })
      await order.save({ session })
      changed(tx, order)
    }
    item.set({
      state: 'resolved',
      outcome: action,
      resolution: note,
      resolvedBy: admin._id,
      openKey: undefined,
    })
    await item.save({ session })
    await audit(admin, `case.${action}`, `case:${item.id}`, { note }, session)
    if (order) {
      await notify(tx, [order.buyer], {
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
      if (action === 'refund') await completeGroupIfDone(tx, order.group)
    }
    tx.after(() => emit('admin', 'ops.changed'))
  })

/** Opens cases for anything overdue. Nothing is ever released or refunded automatically here. */
export async function sweepOrders() {
  const now = new Date()
  const inTx = (id: unknown, work: (tx: Tx, order: OrderDoc) => Promise<void>) =>
    transaction(async (session, after) => {
      const order = await Order.findById(id as string).session(session)
      if (order) await work({ session, after }, order)
    })
  for (const { _id } of await Order.find(
    { step: 'awaiting_booking', bookBy: { $lte: now } },
    '_id',
  )) {
    await inTx(_id, async (tx, order) => {
      if (order.step === 'awaiting_booking' && order.bookBy <= now)
        await openCase(tx, order, 'dealer_default', 'The dealer did not book this order in time.')
    })
  }
  for (const { _id } of await Order.find({ step: 'receipt_review' }, '_id')) {
    await inTx(_id, async (tx, order) => {
      const group = await Group.findById(order.group).session(tx.session)
      const limit = (group!.rules as DealRules).receiptReviewHours * 3_600_000
      if (order.step === 'receipt_review' && now.getTime() - order.receiptAt!.getTime() > limit)
        await openCase(
          tx,
          order,
          'receipt_review',
          'The buyer has not checked the receipt in time.',
        )
    })
  }
  const late = {
    step: { $in: ['booked', 'invoiced', 'registered'] as OrderDoc['step'][] },
    expectedDelivery: { $lt: now },
    lateAlertAt: null,
  }
  for (const { _id } of await Order.find(late, '_id')) {
    await inTx(_id, async (tx, order) => {
      if (order.lateAlertAt) return
      order.lateAlertAt = now
      await order.save({ session: tx.session })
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
}
