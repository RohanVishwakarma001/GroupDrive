// A buyer's account and orders, plus alerts and files for every role.
import express, { Router } from 'express'
import { z } from 'zod'
import { badRequest, forbidden, notFound } from '../lib/errors.ts'
import { idParam, objectId, requireRole, text, PAGE_SIZE, pageQuery } from '../lib/http.ts'
import { randomToken } from '../lib/crypto.ts'
import {
  Car,
  Case,
  Dealer,
  DealerDocument,
  File,
  Group,
  Member,
  Notification,
  Order,
  Payment,
  Review,
  User,
  Variant,
} from '../models.ts'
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

/** Everything on the "My account" page. */
accountRouter.get('/account', requireRole('buyer'), async (req, res) => {
  const buyer = req.user!._id
  const members = await Member.find({ buyer }).sort({ updatedAt: -1 }).limit(50)
  const groups = await Group.find({ _id: { $in: members.map((m) => m.group) } })
  const orders = await Order.find({ buyer }).sort({ createdAt: -1 }).limit(50)
  const cars = await Car.find({
    _id: { $in: [...groups.map((g) => g.car), ...orders.map((o) => o.car)] },
  })
    .populate('brand')
    .lean()
  const payments = await Payment.find({ buyer }).sort({ createdAt: -1 })
  const carName = (id: unknown) => {
    const car = cars.find((c) => String(c._id) === String(id)) as any
    return car ? `${car.brand.name} ${car.name}` : 'Car'
  }
  res.json({
    groups: members.map((m) => {
      const group = groups.find((g) => g.id === String(m.group))!
      return {
        ...groupView(group),
        carName: carName(group.car),
        myState: m.state,
        payment: payments.find((p) => String(p.member) === m.id)?.state ?? null,
      }
    }),
    orders: orders.map((o) => ({
      id: o.id,
      carName: carName(o.car),
      step: o.step,
      expectedDelivery: o.expectedDelivery,
      totalPaise: (o.price as any).totalPaise,
    })),
  })
})

/** One order, for the buyer, its dealer, or an admin. Buyer contact details go only to the dealer who won the order. */
export async function orderView(orderId: string) {
  const order = await Order.findById(orderId)
  if (!order) throw notFound('Order')
  const [car, variant, dealer, buyer, payment, cases, review] = await Promise.all([
    Car.findById(order.car).populate('brand').lean() as any,
    Variant.findById(order.variant).lean(),
    Dealer.findById(order.dealer),
    User.findById(order.buyer),
    Payment.findById(order.payment),
    Case.find({ order: order._id }).sort({ createdAt: -1 }),
    Review.findOne({ order: order._id }),
  ])
  return {
    order,
    view: {
      id: order.id,
      groupId: String(order.group),
      carName: `${car.brand.name} ${car.name}`,
      variant: `${variant!.name}, ${variant!.fuel} ${variant!.gearbox}`,
      colour: order.colour,
      price: order.price,
      step: order.step,
      bookBy: order.bookBy,
      expectedDelivery: order.expectedDelivery,
      receipt: order.receipt ? `/api/v1/files/${order.receipt}` : null,
      cancelReason: order.cancelReason,
      history: order.history,
      dealer: { name: dealer!.legalName, phone: dealer!.phone, address: dealer!.address },
      buyer: { name: buyer!.name, phone: buyer!.phone, email: buyer!.email },
      token: {
        state: payment!.state,
        amountPaise: payment!.amountPaise,
        dealerPaise: payment!.dealerPaise,
        reason: payment!.splitReason,
      },
      cases: cases.map((c) => ({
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
  if (String(order.buyer) !== req.user!.id) throw notFound('Order')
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
/** Reports a problem with an order. */
accountRouter.post('/orders/:id/cases', requireRole('buyer'), async (req, res) => {
  const body = z
    .object({
      kind: z.enum(['loan_rejected', 'dealer_default', 'dispute']),
      message: text(2000, 10),
      evidence: objectId.optional(),
    })
    .parse(req.body)
  if (body.evidence && !(await File.exists({ _id: body.evidence, uploadedBy: req.user!._id })))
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
  const user = req.user!._id
  const { page } = pageQuery.parse(req.query)
  const [items, total, unread] = await Promise.all([
    Notification.find({ user })
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE),
    Notification.countDocuments({ user }),
    Notification.countDocuments({ user, readAt: null }),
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
  await Notification.updateMany(
    { user: req.user!._id, readAt: null },
    { $set: { readAt: new Date() } },
  )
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
    const file = await File.create({
      key,
      contentType: type,
      size: content.length,
      public: isPublic,
      uploadedBy: req.user!._id,
      name: String(req.query.name ?? '').slice(0, 120),
    })
    res.status(201).json({ id: file.id })
  },
)

/** Decides who may open a private file. Every time an admin opens one, it is logged. */
async function canSeeFile(fileId: string, user: Express.Request['user']) {
  if (!user) return false
  if (user.role === 'admin' || user.role === 'owner') {
    await audit(user, 'file.view', `file:${fileId}`)
    return true
  }
  const dealer = user.role === 'dealer' ? await Dealer.findOne({ user: user._id }) : null
  if (dealer && (await DealerDocument.exists({ file: fileId, dealer: dealer._id }))) return true
  return Boolean(
    await Order.exists({
      receipt: fileId,
      ...(dealer ? { dealer: dealer._id } : { buyer: user._id }),
    }),
  )
}
/** Sends a file after checking permission. */
accountRouter.get('/files/:id', async (req, res) => {
  const file = await File.findById(idParam(req.params))
  if (
    !file ||
    !(
      file.public ||
      String(file.uploadedBy) === req.user?.id ||
      (await canSeeFile(file.id, req.user))
    )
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
