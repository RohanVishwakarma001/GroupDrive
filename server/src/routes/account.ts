// A buyer's account and orders, plus alerts and files for every role.
import { and, desc, eq, isNull } from 'drizzle-orm'
import express, { Router } from 'express'
import { z } from 'zod'
import { db } from '../db.ts'
import { badRequest, forbidden, notFound } from '../lib/errors.ts'
import { idParam, requireRole, text, pageOf, pageQuery } from '../lib/http.ts'
import { recordId } from '../lib/ids.ts'
import { randomToken } from '../lib/crypto.ts'
import {
  cases,
  dealerDocuments,
  dealers,
  files,
  members,
  notifications,
  orders,
  payments,
} from '../schema.ts'
import { toWebp } from '../lib/images.ts'
import { detectType, getFile, putFile } from '../providers/storage.ts'
import { limit } from '../services/auth.ts'
import {
  answerReceipt,
  backOut,
  confirmDelivery,
  openBuyerCase,
  reviewOrder,
} from '../services/orders.ts'
import { audit } from '../services/notify.ts'
import { groupView } from './public.ts'

export const accountRouter = Router()

/** A car's full name. */
export const carLabel = (car: { name: string; brand: { name: string } }) =>
  `${car.brand.name} ${car.name}`

/** Everything on the "My account" page. */
accountRouter.get('/account', requireRole('buyer'), async (req, res) => {
  const buyerId = req.user!.id
  const withCar = { car: { with: { brand: true } } } as const
  const [places, bought, paid] = await Promise.all([
    db.query.members.findMany({
      where: eq(members.buyerId, buyerId),
      orderBy: desc(members.updatedAt),
      limit: 50,
      with: { group: { with: withCar } },
    }),
    db.query.orders.findMany({
      where: eq(orders.buyerId, buyerId),
      orderBy: desc(orders.createdAt),
      limit: 50,
      with: withCar,
    }),
    db.query.payments.findMany({
      where: eq(payments.buyerId, buyerId),
      orderBy: desc(payments.createdAt),
      columns: { memberId: true, state: true },
    }),
  ])
  res.json({
    groups: places.map((m) => ({
      ...groupView(m.group),
      carName: carLabel(m.group.car),
      myState: m.state,
      payment: paid.find((p) => p.memberId === m.id)?.state ?? null,
    })),
    orders: bought.map((o) => ({
      id: o.id,
      carName: carLabel(o.car),
      step: o.step,
      expectedDelivery: o.expectedDelivery,
      totalPaise: o.price.totalPaise,
    })),
  })
})

/** One order, for the buyer, its dealer, or an admin. Buyer contact details go only to the dealer who won the order. */
export async function orderView(orderId: string) {
  const [order, opened] = await Promise.all([
    db.query.orders.findFirst({
      where: eq(orders.id, orderId),
      with: {
        car: { with: { brand: true } },
        variant: true,
        dealer: true,
        buyer: true,
        payment: true,
        review: true,
      },
    }),
    db.query.cases.findMany({
      where: eq(cases.orderId, orderId),
      orderBy: desc(cases.createdAt),
    }),
  ])
  if (!order) throw notFound('Order')
  const { car, variant, dealer, buyer, payment, review } = order
  return {
    order,
    view: {
      id: order.id,
      groupId: order.groupId,
      carName: carLabel(car),
      variant: `${variant.name}, ${variant.fuel} ${variant.gearbox}`,
      colour: order.colour,
      price: order.price,
      step: order.step,
      bookBy: order.bookBy,
      expectedDelivery: order.expectedDelivery,
      receipt: order.receiptId ? `/api/v1/files/${order.receiptId}` : null,
      cancelReason: order.cancelReason,
      history: order.history,
      dealer: { name: dealer.legalName, phone: dealer.phone, address: dealer.address },
      buyer: { name: buyer.name, phone: buyer.phone, email: buyer.email },
      token: {
        state: payment.state,
        amountPaise: payment.amountPaise,
        dealerPaise: payment.dealerPaise,
        reason: payment.splitReason,
      },
      cases: opened.map((c) => ({
        id: c.id,
        kind: c.kind,
        message: c.message,
        state: c.state,
        outcome: c.outcome,
        resolution: c.resolution,
        at: c.createdAt,
      })),
      review: review && { rating: review.rating, comment: review.comment },
    },
  }
}

/** One of the buyer's own orders. */
accountRouter.get('/orders/:id', requireRole('buyer'), async (req, res) => {
  const { order, view } = await orderView(idParam(req.params))
  if (order.buyerId !== req.user!.id) throw notFound('Order')
  res.json({ order: view })
})
/** The buyer accepts or questions the booking receipt. */
accountRouter.post('/orders/:id/receipt', requireRole('buyer'), async (req, res) => {
  const body = z
    .object({ correct: z.boolean(), message: z.string().trim().max(1000).default('') })
    .parse(req.body)
  if (!body.correct && body.message.length < 10)
    throw badRequest('Tell us what is wrong with the receipt.')
  await answerReceipt(req.user!, idParam(req.params), body.correct, body.message)
  res.json({ ok: true })
})
/** Cancels after confirming and gives up the token. */
accountRouter.post('/orders/:id/back-out', requireRole('buyer'), async (req, res) => {
  z.object({ understand: z.literal(true) }).parse(req.body)
  await backOut(req.user!, idParam(req.params))
  res.json({ ok: true })
})
/** Checks that a file was uploaded by the person who is now attaching it. */
export const isOwnFile = async (fileId: string, userId: string) =>
  (await db.$count(files, and(eq(files.id, fileId), eq(files.uploadedById, userId)))) > 0

/** Reports a problem with an order. */
accountRouter.post('/orders/:id/cases', requireRole('buyer'), async (req, res) => {
  const body = z
    .object({
      kind: z.enum(['loan_rejected', 'dealer_default', 'dispute']),
      message: text(2000, 10),
      evidence: recordId.optional(),
    })
    .parse(req.body)
  if (body.evidence && !(await isOwnFile(body.evidence, req.user!.id)))
    throw badRequest('Upload the file again.')
  await openBuyerCase(req.user!, idParam(req.params), body)
  res.json({ ok: true })
})
/** Confirms the car has arrived. */
accountRouter.post('/orders/:id/delivered', requireRole('buyer'), async (req, res) => {
  await confirmDelivery(req.user!, idParam(req.params))
  res.json({ ok: true })
})
/** Rates the dealer. */
accountRouter.post('/orders/:id/review', requireRole('buyer'), async (req, res) => {
  const body = z
    .object({
      rating: z.number().int().min(1).max(5),
      comment: z.string().trim().max(1000).default(''),
    })
    .parse(req.body)
  await reviewOrder(req.user!, idParam(req.params), body.rating, body.comment)
  res.json({ ok: true })
})

// ---------- Notifications (all roles) ----------
const anyone = requireRole('buyer', 'dealer', 'admin', 'owner')
/** Alerts, newest first, and the unread count. */
accountRouter.get('/notifications', anyone, async (req, res) => {
  const mine = eq(notifications.userId, req.user!.id)
  const { page } = pageQuery.parse(req.query)
  const [items, total, unread] = await Promise.all([
    db.query.notifications.findMany({
      where: mine,
      orderBy: [desc(notifications.createdAt), desc(notifications.id)],
      ...pageOf(page),
    }),
    db.$count(notifications, mine),
    db.$count(notifications, and(mine, isNull(notifications.readAt))),
  ])
  res.json({
    unread,
    total,
    notifications: items.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      link: n.link,
      read: Boolean(n.readAt),
      at: n.createdAt,
    })),
  })
})
/** Marks all alerts as read. */
accountRouter.post('/notifications/read', anyone, async (req, res) => {
  await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.userId, req.user!.id), isNull(notifications.readAt)))
  res.json({ ok: true })
})

// ---------- Files ----------
/** Uploads a file of up to 5 MB. Its real content is checked, not just its name. */
accountRouter.post(
  '/files',
  anyone,
  express.raw({ type: () => true, limit: '5mb' }),
  async (req, res) => {
    await limit(`upload:${req.user!.id}`, 40, 3600)
    const body = req.body as Buffer
    const contentType = Buffer.isBuffer(body) ? detectType(body) : null
    if (!contentType) throw badRequest('Upload a JPG, PNG, WebP or PDF file.', 'file_type')
    const isPublic = req.query.public === '1'
    if (
      isPublic &&
      (!['admin', 'owner'].includes(req.user!.role) || contentType === 'application/pdf')
    )
      throw forbidden()
    // Car photos become small WebP files. Receipts and documents are kept exactly as sent.
    const content = isPublic ? await toWebp(body) : body
    const type = isPublic ? 'image/webp' : contentType
    const key = `${randomToken()}.${type.split('/')[1]}`
    await putFile(key, content, type)
    const [file] = await db
      .insert(files)
      .values({
        key,
        contentType: type,
        size: content.length,
        public: isPublic,
        uploadedById: req.user!.id,
        name: String(req.query.name ?? '').slice(0, 120),
      })
      .returning({ id: files.id })
    res.status(201).json({ id: file!.id })
  },
)

/** Decides who may open a private file. Every time an admin opens one, it is logged. */
async function canSeeFile(fileId: string, user: Express.Request['user']) {
  if (!user) return false
  if (user.role === 'admin' || user.role === 'owner') {
    await audit(user, 'file.view', `file:${fileId}`)
    return true
  }
  const isReceipt = eq(orders.receiptId, fileId)
  if (user.role === 'buyer')
    return (await db.$count(orders, and(isReceipt, eq(orders.buyerId, user.id)))) > 0
  const dealer = await db.query.dealers.findFirst({ where: eq(dealers.userId, user.id) })
  if (!dealer) return false
  const [documents, receipts] = await Promise.all([
    db.$count(
      dealerDocuments,
      and(eq(dealerDocuments.fileId, fileId), eq(dealerDocuments.dealerId, dealer.id)),
    ),
    db.$count(orders, and(isReceipt, eq(orders.dealerId, dealer.id))),
  ])
  return documents + receipts > 0
}
/** Sends a file after checking permission. */
accountRouter.get('/files/:id', async (req, res) => {
  const file = await db.query.files.findFirst({ where: eq(files.id, idParam(req.params)) })
  if (
    !file ||
    !(file.public || file.uploadedById === req.user?.id || (await canSeeFile(file.id, req.user)))
  )
    throw notFound('File')
  const body = await getFile(file.key)
  res.setHeader('content-type', file.contentType)
  res.setHeader(
    'cache-control',
    file.public ? 'public, max-age=31536000, immutable' : 'private, no-store',
  )
  res.setHeader('content-security-policy', "default-src 'none'; sandbox")
  if (file.public) res.setHeader('cross-origin-resource-policy', 'cross-origin')
  res.send(body)
})
