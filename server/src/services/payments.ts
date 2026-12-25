// Tokens: paying, refunding, releasing and daily checks. Money is always in whole paise.
import { PAYABLE, splitToken, type DealRules, type GroupState } from '../../../shared/rules.ts'
import { config } from '../config.ts'
import { isDuplicate, transaction } from '../db.ts'
import { randomToken } from '../lib/crypto.ts'
import { AppError, conflict, notFound } from '../lib/errors.ts'
import { enqueue, onJob, RetryLater } from '../lib/jobs.ts'
import { logger } from '../lib/logger.ts'
import { emit } from '../lib/realtime.ts'
import {
  Case,
  Dealer,
  Group,
  Ledger,
  Member,
  Order,
  Payment,
  Refund,
  WebhookEvent,
  type PaymentDoc,
  type UserDoc,
} from '../models.ts'
import { payments as provider, type Checkout, type GatewayEvent } from '../providers/payments.ts'
import { acceptToken } from './groups.ts'
import { notify, notifyAdmins, type Tx } from './notify.ts'

/** A unique ID for our side of a gateway order or refund. */
const newId = (prefix: string) =>
  `${prefix}${Date.now().toString(36)}${randomToken().replace(/\W/g, '').slice(0, 12)}`

/** Where money can be. Every movement adds up to zero across these. */
type Account = 'held' | 'buyer' | 'groupdrive' | 'dealer'
/** Each movement is written once; the unique index makes repeats harmless. */
async function record(
  tx: Tx,
  payment: PaymentDoc,
  movement: string,
  entries: Partial<Record<Account, number>>,
) {
  for (const [account, amountPaise] of Object.entries(entries) as [Account, number][]) {
    await Ledger.updateOne(
      { payment: payment._id, movement, account },
      { $setOnInsert: { payment: payment._id, movement, account, amountPaise } },
      { upsert: true, session: tx.session },
    )
  }
}

/** Opens a case for a payment that needs a person. The key prevents duplicates. */
export async function reportProblem(
  tx: Tx,
  payment: PaymentDoc | null,
  message: string,
  key: string,
) {
  const openKey = `payment:${key}`
  const result = await Case.updateOne(
    { openKey },
    { $setOnInsert: { openKey, kind: 'payment_problem', payment: payment?._id, message } },
    { upsert: true, session: tx.session },
  )
  if (result.upsertedCount)
    await notifyAdmins(tx, {
      key: openKey,
      title: 'A payment needs attention',
      body: message,
      link: '/admin/cases',
    })
}

// ---------- Paying ----------

/** Starts a token payment, or returns the one already open so nobody pays twice. */
export async function startPayment(
  buyer: UserDoc,
  groupId: string,
): Promise<{ paymentId: string; checkout: Checkout }> {
  const group = await Group.findById(groupId)
  if (!group) throw notFound('Group')
  const member = await Member.findOne({ group: group._id, buyer: buyer._id })
  if (member?.state === 'paid' || member?.state === 'confirmed')
    throw conflict('Your token is already paid.', 'already_paid')
  if (member?.state !== 'reserved')
    throw conflict('You need a reserved place in this group before paying.')
  if (!PAYABLE.includes(group.state as GroupState) || group.phaseEndsAt! <= new Date())
    throw conflict('The payment window for this group is not open.', 'window_closed')
  if (await Member.exists({ buyer: buyer._id, holdsToken: true }))
    throw conflict('You already have a paid token in another group.', 'token_held')

  const current = await Payment.findOne({ activeKey: member.id })
  if (current?.state === 'created' && current.checkout) {
    const status = await provider.getOrder(current.orderId)
    if (status.state === 'open')
      return { paymentId: current.id, checkout: current.checkout as Checkout }
    if (status.state === 'paid') {
      await applyPaid(current.orderId, status.paymentId, status.amountPaise, status.currency)
      throw conflict('Your payment has already been received.', 'already_paid')
    }
  }
  if (current?.state === 'created') {
    const stillPreparing = !current.checkout && Date.now() - current.createdAt.getTime() < 60_000
    if (stillPreparing)
      throw conflict('Your payment is being prepared. Please try again in a moment.')
    await Payment.updateOne(
      { _id: current._id, state: 'created' },
      { $set: { state: 'failed' }, $unset: { activeKey: 1 } },
    )
  }

  const rules = group.rules as DealRules
  const split = splitToken(rules)
  let payment: PaymentDoc
  try {
    payment = await Payment.create({
      member: member._id,
      group: group._id,
      buyer: buyer._id,
      amountPaise: rules.tokenPaise,
      platformPaise: split.platformPaise,
      dealerPaise: split.dealerPaise,
      provider: provider.name,
      orderId: newId('gd'),
      activeKey: member.id,
    })
  } catch (error) {
    if (isDuplicate(error))
      throw conflict('Your payment is being prepared. Please try again in a moment.')
    throw error
  }
  try {
    const checkout = await provider.createOrder({
      orderId: payment.orderId,
      amountPaise: payment.amountPaise,
      expiresAt: group.phaseEndsAt!,
      buyer: {
        id: buyer.id,
        name: buyer.name,
        phone: buyer.phone!,
        email: buyer.email ?? undefined,
      },
      returnUrl: `${config.WEB_ORIGIN}/account/payments/${payment.id}`,
    })
    payment.checkout = checkout
    await payment.save()
    return { paymentId: payment.id, checkout }
  } catch (error) {
    logger.error({ err: error }, 'Could not start payment')
    await Payment.updateOne(
      { _id: payment._id },
      { $set: { state: 'failed' }, $unset: { activeKey: 1 } },
    )
    throw new AppError(
      502,
      'gateway_unavailable',
      'The payment service is not responding. You have not been charged. Please try again.',
    )
  }
}

/** The only place a token becomes paid. Called for signed webhooks and direct gateway checks, never for browser returns. */
export const applyPaid = (
  orderId: string,
  providerPaymentId: string,
  amountPaise: number,
  currency: string,
) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const payment = await Payment.findOne({ orderId }).session(session)
    if (!payment)
      return reportProblem(
        tx,
        null,
        `Received a payment for unknown order ${orderId}.`,
        `unknown:${orderId}`,
      )
    if (payment.state !== 'created' && payment.state !== 'failed') {
      if (payment.providerPaymentId !== providerPaymentId)
        await reportProblem(
          tx,
          payment,
          `Order ${orderId} was paid twice. Second payment: ${providerPaymentId}.`,
          `twice:${providerPaymentId}`,
        )
      return
    }
    const wrongAmount = amountPaise !== payment.amountPaise || currency !== 'INR'
    payment.set({ state: 'paid', providerPaymentId, paidAt: new Date() })
    if (wrongAmount)
      payment.set({
        problem: `Expected ${payment.amountPaise} paise, received ${amountPaise} ${currency}`,
        amountPaise,
      })
    await payment.save({ session })
    await record(tx, payment, 'received', { held: amountPaise, buyer: -amountPaise })
    if (wrongAmount)
      await reportProblem(tx, payment, `Order ${orderId}: ${payment.problem}.`, `amount:${orderId}`)
    else if (!(await acceptToken(tx, String(payment.group), String(payment.member))))
      await startRefund(tx, payment, 'The payment arrived after the place was no longer available')
    tx.after(() => emit(`user:${payment.buyer}`, 'payment.changed'))
  })

// ---------- Refunds and splits ----------

/** Marks the payment and queues the refund. Only money still held can be refunded. */
export async function startRefund(tx: Tx, payment: PaymentDoc, reason: string) {
  if (payment.state !== 'paid')
    throw conflict('This token has already been refunded or released.', 'token_settled')
  payment.set({ state: 'refund_pending', activeKey: undefined })
  await payment.save({ session: tx.session })
  const refundId = newId('rf')
  await Refund.create(
    [{ payment: payment._id, refundId, amountPaise: payment.amountPaise, reason }],
    { session: tx.session },
  )
  await enqueue('refund', `refund:${payment.id}`, { refundId }, { session: tx.session })
}

/** Records the gateway's final answer about a refund. */
export const finishRefund = (refundId: string, status: 'done' | 'problem') =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const refund = await Refund.findOne({ refundId }).session(session)
    if (!refund || refund.state === 'done') return
    const payment = (await Payment.findById(refund.payment).session(session))!
    if (status === 'problem') {
      refund.state = 'problem'
      await refund.save({ session })
      return reportProblem(
        tx,
        payment,
        `The gateway could not complete refund ${refundId}.`,
        `refund:${refundId}`,
      )
    }
    refund.set({ state: 'done', doneAt: new Date() })
    await refund.save({ session })
    payment.state = 'refunded'
    await payment.save({ session })
    await record(tx, payment, 'refunded', { held: -refund.amountPaise, buyer: refund.amountPaise })
    await notify(tx, [payment.buyer], {
      key: `refunded:${payment.id}`,
      title: 'Your token has been refunded',
      body: 'Your bank may take a few working days to show it.',
      link: '/account',
    })
    after(() => emit(`user:${payment.buyer}`, 'payment.changed'))
  })

// Looks for an existing refund first, so a retry never refunds twice
onJob('refund', async ({ refundId }) => {
  const refund = await Refund.findOne({ refundId })
  if (!refund || refund.state !== 'pending') return
  const payment = (await Payment.findById(refund.payment))!
  let status = await provider.getRefund(payment.orderId, refund.refundId)
  if (status === 'missing')
    status = await provider.refund(payment.orderId, refund.refundId, refund.amountPaise)
  if (status === 'done' || status === 'problem') return finishRefund(refund.refundId, status)
  throw new RetryLater('The gateway is processing the refund', 30 * 60_000)
})

/** Releases the token: GroupDrive's commission plus GST, and the rest to the dealer. */
export async function startSplit(tx: Tx, payment: PaymentDoc, reason: 'sale' | 'forfeit') {
  if (payment.state !== 'paid')
    throw conflict('This token has already been refunded or released.', 'token_settled')
  payment.set({ state: 'split_pending', splitReason: reason, activeKey: undefined })
  await payment.save({ session: tx.session })
  await Member.updateOne(
    { _id: payment.member },
    { $set: { holdsToken: false } },
    { session: tx.session },
  )
  await enqueue('split', `split:${payment.id}`, { paymentId: payment.id }, { session: tx.session })
}

// Sends the dealer's share through the gateway, then records it
onJob('split', async ({ paymentId }) => {
  const payment = await Payment.findById(paymentId)
  if (payment?.state !== 'split_pending') return
  const order = await Order.findOne({ payment: payment._id })
  const dealer = await Dealer.findById(order!.dealer)
  if (!dealer?.vendorId) throw new Error('The dealer has no gateway account')
  await provider.split(payment.orderId, dealer.vendorId, payment.dealerPaise)
  await transaction(async (session, after) => {
    const tx = { session, after }
    const updated = await Payment.updateOne(
      { _id: payment._id, state: 'split_pending' },
      { $set: { state: 'split' } },
      { session },
    )
    if (updated.modifiedCount)
      await record(tx, payment, 'released', {
        held: -payment.amountPaise,
        groupdrive: payment.platformPaise,
        dealer: payment.dealerPaise,
      })
    after(() => {
      emit(`user:${payment.buyer}`, 'payment.changed', { id: payment.id })
      emit(`dealer:${dealer.id}`, 'order.changed', { id: order!.id })
    })
  })
})

// ---------- Webhooks and reconciliation ----------

/** Saves the event once, then a job processes it. */
export async function receiveWebhook(event: GatewayEvent) {
  try {
    await WebhookEvent.create({ provider: provider.name, eventId: event.eventId, body: event })
  } catch (error) {
    if (!isDuplicate(error)) throw error
  }
  // Also covers a crash between saving the event and saving its job.
  await enqueue('webhook', `webhook:${provider.name}:${event.eventId}`, { eventId: event.eventId })
}

// Applies a saved gateway message once
onJob('webhook', async ({ eventId }) => {
  const saved = await WebhookEvent.findOne({ provider: provider.name, eventId })
  if (!saved || saved.processedAt) return
  const event = saved.body as GatewayEvent
  if (event.type === 'paid')
    await applyPaid(event.orderId, event.paymentId, event.amountPaise, event.currency)
  if (event.type === 'refund') await finishRefund(event.refundId, event.status)
  if (event.type === 'payment_failed') {
    const payment = await Payment.findOne({ orderId: event.orderId })
    if (payment) emit(`user:${payment.buyer}`, 'payment.changed')
  }
  saved.processedAt = new Date()
  await saved.save()
})

/** Asks the gateway directly, in case its message never arrived. */
export async function checkPayment(payment: PaymentDoc) {
  if (payment.state !== 'created') return
  const status = await provider.getOrder(payment.orderId)
  if (status.state === 'paid')
    await applyPaid(payment.orderId, status.paymentId, status.amountPaise, status.currency)
  if (status.state === 'closed')
    await Payment.updateOne(
      { _id: payment._id, state: 'created' },
      { $set: { state: 'failed' }, $unset: { activeKey: 1 } },
    )
}

/** Finds missed webhooks and checks the ledger against each payment's state. Differences are reported, never changed silently. */
export async function reconcile(): Promise<{ checked: number; problems: number }> {
  let problems = 0
  const waiting = await Payment.find({
    state: 'created',
    createdAt: { $lt: new Date(Date.now() - 10 * 60_000) },
  })
  for (const payment of waiting)
    await checkPayment(payment).catch((error) =>
      logger.error({ err: error, order: payment.orderId }, 'Could not check payment'),
    )

  const recent = await Payment.find({
    state: { $nin: ['created', 'failed'] },
    updatedAt: { $gt: new Date(Date.now() - 40 * 86_400_000) },
  })
  const ledger = Map.groupBy(
    await Ledger.find({ payment: { $in: recent.map((p) => p._id) } }).lean(),
    (entry) => String(entry.payment),
  )
  for (const payment of recent) {
    const entries = ledger.get(payment.id) ?? []
    const held = entries
      .filter((e) => e.account === 'held')
      .reduce((sum, e) => sum + e.amountPaise, 0)
    const expected =
      payment.state === 'refunded' || payment.state === 'split' ? 0 : payment.amountPaise
    if (held !== expected || entries.reduce((sum, e) => sum + e.amountPaise, 0) !== 0) {
      problems += 1
      await transaction((session, after) =>
        reportProblem(
          { session, after },
          payment,
          `Ledger for ${payment.orderId} shows ${held} paise held, expected ${expected}.`,
          `ledger:${payment.id}`,
        ),
      )
    }
  }
  return { checked: waiting.length + recent.length, problems }
}
// Queued once a day by index.ts
onJob('reconcile', async () => void (await reconcile()))
