// Tokens: paying, refunding, releasing and daily checks. Money is always in whole paise.
import { and, desc, eq, gt, inArray, lt, notInArray } from 'drizzle-orm'
import { PAYABLE, splitToken } from '../../../shared/rules.ts'
import { config } from '../config.ts'
import { db, isDuplicate, transaction, type Tx } from '../db.ts'
import { randomToken } from '../lib/crypto.ts'
import { AppError, conflict, notFound } from '../lib/errors.ts'
import { enqueue, onJob, RetryLater } from '../lib/jobs.ts'
import { logger } from '../lib/logger.ts'
import { emit } from '../lib/realtime.ts'
import { payments as provider, type Checkout, type GatewayEvent } from '../providers/payments.ts'
import {
  cases,
  groups,
  ledger,
  members,
  orders,
  payments,
  refunds,
  webhookEvents,
  type Payment,
  type User,
} from '../schema.ts'
import { acceptToken } from './groups.ts'
import { notify, notifyAdmins } from './notify.ts'

/** A unique ID for our side of a gateway order or refund. */
const newId = (prefix: string) =>
  `${prefix}${Date.now().toString(36)}${randomToken().replace(/\W/g, '').slice(0, 12)}`

/** Where money can be. Every movement adds up to zero across these. */
type Account = 'held' | 'buyer' | 'groupdrive' | 'dealer'
/** Each movement is written once; the primary key makes repeats harmless. */
async function record(
  tx: Tx,
  payment: Payment,
  movement: string,
  entries: Partial<Record<Account, number>>,
) {
  const rows = (Object.entries(entries) as [Account, number][]).map(([account, amountPaise]) => ({
    paymentId: payment.id,
    movement,
    account,
    amountPaise,
  }))
  await tx.db.insert(ledger).values(rows).onConflictDoNothing()
}

/** Opens a case for a payment that needs a person. The key prevents duplicates. */
export async function reportProblem(tx: Tx, payment: Payment | null, message: string, key: string) {
  const openKey = `payment:${key}`
  const added = await tx.db
    .insert(cases)
    .values({ openKey, kind: 'payment_problem', paymentId: payment?.id, message })
    .onConflictDoNothing()
    .returning({ id: cases.id })
  if (added.length)
    await notifyAdmins(tx, {
      key: openKey,
      title: 'A payment needs attention',
      body: message,
      link: '/admin/cases',
    })
}

// ---------- Paying ----------

/** Gives up on a payment that never went through, unless it has just been paid. */
const markFailed = (paymentId: string) =>
  db
    .update(payments)
    .set({ state: 'failed' })
    .where(and(eq(payments.id, paymentId), eq(payments.state, 'created')))

/** Starts a token payment, or returns the one already open so nobody pays twice. */
export async function startPayment(
  buyer: User,
  groupId: string,
): Promise<{ paymentId: string; checkout: Checkout }> {
  const group = await db.query.groups.findFirst({ where: eq(groups.id, groupId) })
  if (!group) throw notFound('Group')
  const member = await db.query.members.findFirst({
    where: and(eq(members.groupId, group.id), eq(members.buyerId, buyer.id)),
  })
  if (member?.state === 'paid' || member?.state === 'confirmed')
    throw conflict('Your token is already paid.', 'already_paid')
  if (member?.state !== 'reserved')
    throw conflict('You need a reserved place in this group before paying.')
  if (!PAYABLE.includes(group.state) || group.phaseEndsAt! <= new Date())
    throw conflict('The payment window for this group is not open.', 'window_closed')
  if (await db.$count(members, and(eq(members.buyerId, buyer.id), members.holdsToken)))
    throw conflict('You already have a paid token in another group.', 'token_held')

  const current = await db.query.payments.findFirst({
    where: and(eq(payments.memberId, member.id), inArray(payments.state, ['created', 'paid'])),
    orderBy: desc(payments.state),
  })
  // Money arrived but could not be used, for example because the amount was wrong
  if (current?.state === 'paid')
    throw conflict('We are checking your payment. Our team will contact you.', 'payment_review')
  if (current?.state === 'created' && current.checkout) {
    const status = await provider.getOrder(current.orderId)
    if (status.state === 'open') return { paymentId: current.id, checkout: current.checkout }
    if (status.state === 'paid') {
      await applyPaid(current.orderId, status.paymentId, status.amountPaise, status.currency)
      throw conflict('Your payment has already been received.', 'already_paid')
    }
  }
  if (current?.state === 'created') {
    const stillPreparing = !current.checkout && Date.now() - current.createdAt.getTime() < 60_000
    if (stillPreparing)
      throw conflict('Your payment is being prepared. Please try again in a moment.')
    await markFailed(current.id)
  }

  const { rules } = group
  const split = splitToken(rules)
  let payment: Payment
  try {
    const [created] = await db
      .insert(payments)
      .values({
        memberId: member.id,
        groupId: group.id,
        buyerId: buyer.id,
        amountPaise: rules.tokenPaise,
        platformPaise: split.platformPaise,
        dealerPaise: split.dealerPaise,
        provider: provider.name,
        orderId: newId('gd'),
      })
      .returning()
    payment = created!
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
    await db.update(payments).set({ checkout }).where(eq(payments.id, payment.id))
    return { paymentId: payment.id, checkout }
  } catch (error) {
    logger.error({ err: error }, 'Could not start payment')
    await markFailed(payment.id)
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
  transaction(async (tx) => {
    const [payment] = await tx.db
      .select()
      .from(payments)
      .where(eq(payments.orderId, orderId))
      .for('update')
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
    const received = {
      state: 'paid' as const,
      providerPaymentId,
      paidAt: new Date(),
      amountPaise,
      problem: wrongAmount
        ? `Expected ${payment.amountPaise} paise, received ${amountPaise} ${currency}`
        : null,
    }
    await tx.db.update(payments).set(received).where(eq(payments.id, payment.id))
    Object.assign(payment, received)
    await record(tx, payment, 'received', { held: amountPaise, buyer: -amountPaise })
    if (wrongAmount)
      await reportProblem(tx, payment, `Order ${orderId}: ${payment.problem}.`, `amount:${orderId}`)
    else if (!(await acceptToken(tx, payment.groupId, payment.memberId)))
      await startRefund(tx, payment, 'The payment arrived after the place was no longer available')
    tx.after(() => emit(`user:${payment.buyerId}`, 'payment.changed'))
  })

// ---------- Refunds and splits ----------

/** Moves a token that is still held to its next state. Only one caller can ever succeed. */
async function settle(
  tx: Tx,
  payment: Payment,
  values: { state: 'refund_pending' } | { state: 'split_pending'; splitReason: 'sale' | 'forfeit' },
) {
  const settled = await tx.db
    .update(payments)
    .set(values)
    .where(and(eq(payments.id, payment.id), eq(payments.state, 'paid')))
    .returning({ id: payments.id })
  if (!settled.length)
    throw conflict('This token has already been refunded or released.', 'token_settled')
}

/** Marks the payment and queues the refund. Only money still held can be refunded. */
export async function startRefund(tx: Tx, payment: Payment, reason: string) {
  await settle(tx, payment, { state: 'refund_pending' })
  const refundId = newId('rf')
  await tx.db
    .insert(refunds)
    .values({ paymentId: payment.id, refundId, amountPaise: payment.amountPaise, reason })
  await enqueue('refund', `refund:${payment.id}`, { refundId }, tx.db)
}

/** Records the gateway's final answer about a refund. */
export const finishRefund = (refundId: string, status: 'done' | 'problem') =>
  transaction(async (tx) => {
    const [refund] = await tx.db
      .select()
      .from(refunds)
      .where(eq(refunds.refundId, refundId))
      .for('update')
    if (!refund || refund.state === 'done') return
    const update = (values: { state: 'problem' } | { state: 'done'; doneAt: Date }) =>
      tx.db.update(refunds).set(values).where(eq(refunds.id, refund.id))
    const payment = (await tx.db.query.payments.findFirst({
      where: eq(payments.id, refund.paymentId),
    }))!
    if (status === 'problem') {
      await update({ state: 'problem' })
      return reportProblem(
        tx,
        payment,
        `The gateway could not complete refund ${refundId}.`,
        `refund:${refundId}`,
      )
    }
    await update({ state: 'done', doneAt: new Date() })
    await tx.db.update(payments).set({ state: 'refunded' }).where(eq(payments.id, payment.id))
    await record(tx, payment, 'refunded', { held: -refund.amountPaise, buyer: refund.amountPaise })
    await notify(tx, [payment.buyerId], {
      key: `refunded:${payment.id}`,
      title: 'Your token has been refunded',
      body: 'Your bank may take a few working days to show it.',
      link: '/account',
    })
    tx.after(() => emit(`user:${payment.buyerId}`, 'payment.changed'))
  })

// Looks for an existing refund first, so a retry never refunds twice
onJob('refund', async ({ refundId }) => {
  const refund = await db.query.refunds.findFirst({ where: eq(refunds.refundId, refundId!) })
  if (!refund || refund.state !== 'pending') return
  const payment = (await db.query.payments.findFirst({
    where: eq(payments.id, refund.paymentId),
  }))!
  let status = await provider.getRefund(payment.orderId, refund.refundId)
  if (status === 'missing')
    status = await provider.refund(payment.orderId, refund.refundId, refund.amountPaise)
  if (status === 'done' || status === 'problem') return finishRefund(refund.refundId, status)
  throw new RetryLater('The gateway is processing the refund', 30 * 60_000)
})

/** Releases the token: GroupDrive's commission plus GST, and the rest to the dealer. */
export async function startSplit(tx: Tx, payment: Payment, reason: 'sale' | 'forfeit') {
  await settle(tx, payment, { state: 'split_pending', splitReason: reason })
  await tx.db.update(members).set({ holdsToken: false }).where(eq(members.id, payment.memberId))
  await enqueue('split', `split:${payment.id}`, { paymentId: payment.id }, tx.db)
}

// Sends the dealer's share through the gateway, then records it
onJob('split', async ({ paymentId }) => {
  const payment = await db.query.payments.findFirst({ where: eq(payments.id, paymentId!) })
  if (payment?.state !== 'split_pending') return
  const order = await db.query.orders.findFirst({
    where: eq(orders.paymentId, payment.id),
    with: { dealer: true },
  })
  const dealer = order?.dealer
  if (!order || !dealer?.vendorId) throw new Error('The dealer has no gateway account')
  await provider.split(payment.orderId, dealer.vendorId, payment.dealerPaise)
  await transaction(async (tx) => {
    const updated = await tx.db
      .update(payments)
      .set({ state: 'split' })
      .where(and(eq(payments.id, payment.id), eq(payments.state, 'split_pending')))
      .returning({ id: payments.id })
    if (updated.length)
      await record(tx, payment, 'released', {
        held: -payment.amountPaise,
        groupdrive: payment.platformPaise,
        dealer: payment.dealerPaise,
      })
    tx.after(() => {
      emit(`user:${payment.buyerId}`, 'payment.changed', { id: payment.id })
      emit(`dealer:${dealer.id}`, 'order.changed', { id: order.id })
    })
  })
})

// ---------- Webhooks and reconciliation ----------

/** Saves the event once, then a job processes it. */
export async function receiveWebhook(event: GatewayEvent) {
  await db
    .insert(webhookEvents)
    .values({ provider: provider.name, eventId: event.eventId, body: event })
    .onConflictDoNothing()
  // Also covers a crash between saving the event and saving its job.
  await enqueue('webhook', `webhook:${provider.name}:${event.eventId}`, { eventId: event.eventId })
}

// Applies a saved gateway message once
onJob('webhook', async ({ eventId }) => {
  const thisEvent = and(
    eq(webhookEvents.provider, provider.name),
    eq(webhookEvents.eventId, eventId!),
  )
  const saved = await db.query.webhookEvents.findFirst({ where: thisEvent })
  if (!saved || saved.processedAt) return
  const event = saved.body
  if (event.type === 'paid')
    await applyPaid(event.orderId, event.paymentId, event.amountPaise, event.currency)
  if (event.type === 'refund') await finishRefund(event.refundId, event.status)
  if (event.type === 'payment_failed') {
    const payment = await db.query.payments.findFirst({
      where: eq(payments.orderId, event.orderId),
    })
    if (payment) emit(`user:${payment.buyerId}`, 'payment.changed')
  }
  await db.update(webhookEvents).set({ processedAt: new Date() }).where(thisEvent)
})

/** Asks the gateway directly, in case its message never arrived. */
export async function checkPayment(payment: Payment) {
  if (payment.state !== 'created') return
  const status = await provider.getOrder(payment.orderId)
  if (status.state === 'paid')
    await applyPaid(payment.orderId, status.paymentId, status.amountPaise, status.currency)
  if (status.state === 'closed') await markFailed(payment.id)
}

/** Finds missed webhooks and checks the ledger against each payment's state. Differences are reported, never changed silently. */
export async function reconcile(): Promise<{ checked: number; problems: number }> {
  let problems = 0
  const waiting = await db.query.payments.findMany({
    where: and(
      eq(payments.state, 'created'),
      lt(payments.createdAt, new Date(Date.now() - 10 * 60_000)),
    ),
  })
  for (const payment of waiting)
    await checkPayment(payment).catch((error) =>
      logger.error({ err: error, order: payment.orderId }, 'Could not check payment'),
    )

  const recent = await db.query.payments.findMany({
    where: and(
      notInArray(payments.state, ['created', 'failed']),
      gt(payments.updatedAt, new Date(Date.now() - 40 * 86_400_000)),
    ),
  })
  const movements = Map.groupBy(
    await db.query.ledger.findMany({
      where: inArray(
        ledger.paymentId,
        recent.map((p) => p.id),
      ),
    }),
    (entry) => entry.paymentId,
  )
  for (const payment of recent) {
    const entries = movements.get(payment.id) ?? []
    const held = entries
      .filter((e) => e.account === 'held')
      .reduce((sum, e) => sum + e.amountPaise, 0)
    const expected =
      payment.state === 'refunded' || payment.state === 'split' ? 0 : payment.amountPaise
    if (held !== expected || entries.reduce((sum, e) => sum + e.amountPaise, 0) !== 0) {
      problems += 1
      await transaction((tx) =>
        reportProblem(
          tx,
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
