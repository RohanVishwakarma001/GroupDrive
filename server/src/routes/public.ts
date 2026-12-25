// Cars and groups. Anyone can browse; joining and paying need a buyer account.
import { Router } from 'express'
import { z } from 'zod'
import {
  LEAVABLE,
  type DealRules,
  type GroupState,
  type VariantMinimum,
} from '../../../shared/rules.ts'
import { notFound } from '../lib/errors.ts'
import { idParam, objectId, requireRole } from '../lib/http.ts'
import {
  Brand,
  Car,
  Dealer,
  Group,
  GroupEvent,
  Interest,
  Member,
  Order,
  Payment,
  Quote,
  Review,
  Variant,
  type GroupDoc,
} from '../models.ts'
import {
  confirmOffer,
  createGroup,
  findAgreement,
  joinGroup,
  leaveGroup,
  optOut,
} from '../services/groups.ts'
import { checkPayment, startPayment } from '../services/payments.ts'
import { getRules } from '../services/settings.ts'

export const publicRouter = Router()
const CITY = 'Dehradun'
/** Groups that visitors can still join. */
const LIVE: GroupState[] = ['open', 'payment', 'extended']

/** Other members see only a first initial. */
const mask = (name: string) => (name ? `${name.trim()[0]!.toUpperCase()}•••` : 'Member')
/** The variant details visitors may see. */
const variantView = (v: any) => ({
  id: String(v._id),
  name: v.name,
  fuel: v.fuel,
  gearbox: v.gearbox,
  exShowroomPaise: v.exShowroomPaise,
  colours: v.colours,
})
const carView = (car: any, brand: any) => ({
  id: String(car._id),
  name: car.name,
  slug: car.slug,
  body: car.body,
  description: car.description,
  image: car.image ? `/api/v1/files/${car.image}` : null,
  brand: { id: String(brand._id), name: brand.name },
})

/** The group details anyone may see. It never includes quotes or member details. */
export function groupView(group: GroupDoc) {
  const rules = group.rules as DealRules
  return {
    id: group.id,
    state: group.state,
    city: group.city,
    version: group.version,
    phaseEndsAt: group.phaseEndsAt,
    reservedCount: group.reservedCount,
    paidCount: group.paidCount,
    waitlistCount: group.waitlistCount,
    tier: group.tier,
    repriced: group.repriced,
    baseCount: group.baseCount,
    failReason: group.failReason,
    createdAt: group.createdAt,
    rules,
    minimums: group.toObject().minimums,
  }
}

/** The current deal rules, for the help pages. */
publicRouter.get('/rules', async (_req, res) => {
  res.json({ rules: await getRules() })
})
/** Brands for the filter. */
publicRouter.get('/brands', async (_req, res) => {
  const used = await Car.distinct('brand', { active: true })
  res.json({
    brands: (await Brand.find({ _id: { $in: used } }).sort({ name: 1 })).map((b) => ({
      id: b.id,
      name: b.name,
    })),
  })
})

/** Searches cars, with any open group. */
publicRouter.get('/cars', async (req, res) => {
  const q = z
    .object({
      search: z.string().trim().max(60).optional(),
      brand: objectId.optional(),
      body: z.enum(['hatchback', 'sedan', 'suv', 'mpv']).optional(),
      fuel: z.enum(['petrol', 'diesel', 'cng', 'electric', 'hybrid']).optional(),
      budget: z.coerce.number().positive().max(100_000_000).optional(),
    })
    .parse(req.query)
  const variants = await Variant.find({
    active: true,
    ...(q.fuel ? { fuel: q.fuel } : {}),
    ...(q.budget ? { exShowroomPaise: { $lte: q.budget * 100 } } : {}),
  })
    .sort({ exShowroomPaise: 1 })
    .lean()
  const cars = await Car.find({
    active: true,
    _id: { $in: variants.map((v) => v.car) },
    ...(q.brand ? { brand: q.brand } : {}),
    ...(q.body ? { body: q.body } : {}),
  })
    .populate('brand')
    .lean()
  const groups = await Group.find({ car: { $in: cars.map((c) => c._id) }, state: { $in: LIVE } })
  const needle = q.search?.toLowerCase()
  const list: (ReturnType<typeof carView> & {
    fromPaise: number
    fuels: string[]
    group: ReturnType<typeof groupView> | null
    groupReady: boolean
    bestDiscountPaise: number | null
    minimums: VariantMinimum[]
  })[] = []
  for (const car of cars) {
    const brand = car.brand as any
    const own = variants.filter((v) => String(v.car) === String(car._id))
    if (
      needle &&
      !`${brand.name} ${car.name} ${own.map((v) => v.name).join(' ')}`
        .toLowerCase()
        .includes(needle)
    )
      continue
    const group = groups.find((g) => String(g.car) === String(car._id))
    const agreement = group ? null : await findAgreement(car._id, CITY)
    const minimums = (group ?? agreement)?.toObject().minimums as any[] | undefined
    list.push({
      ...carView(car, brand),
      fromPaise: own[0]!.exShowroomPaise,
      fuels: [...new Set(own.map((v) => v.fuel))],
      group: group ? groupView(group) : null,
      groupReady: Boolean(group || agreement),
      minimums: minimums ?? [],
      bestDiscountPaise: minimums?.length
        ? Math.min(...minimums.map((m) => m.tiers.at(-1)?.discountPaise ?? 0))
        : null,
    })
  }
  const rank = (c: (typeof list)[number]) => (c.group ? 0 : c.groupReady ? 1 : 2)
  res.json({ cars: list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)) })
})

/** One car with its variants, group and reviews. */
publicRouter.get('/cars/:slug', async (req, res) => {
  const slug = z.string().max(80).parse(req.params.slug)
  const car = await Car.findOne({ slug, active: true }).populate('brand').lean()
  if (!car) throw notFound('Car')
  const [variants, group, agreement, reviews, interest] = await Promise.all([
    Variant.find({ car: car._id, active: true }).sort({ exShowroomPaise: 1 }).lean(),
    Group.findOne({ car: car._id, city: CITY, state: { $in: LIVE } }),
    findAgreement(car._id, CITY),
    Review.find({ car: car._id, hidden: false })
      .sort({ createdAt: -1 })
      .limit(10)
      .populate('buyer', 'name')
      .populate('dealer', 'legalName')
      .lean(),
    req.user ? Interest.exists({ buyer: req.user._id, car: car._id }) : null,
  ])
  res.json({
    car: carView(car, car.brand),
    variants: variants.map(variantView),
    group: group ? groupView(group) : null,
    groupReady: Boolean(agreement),
    minimums: agreement?.toObject().minimums ?? [],
    interested: Boolean(interest),
    reviews: reviews.map((r: any) => ({
      id: String(r._id),
      rating: r.rating,
      comment: r.comment,
      buyer: mask(r.buyer.name),
      dealer: r.dealer.legalName,
      at: r.createdAt,
    })),
  })
})

/** Registers interest in a car. */
publicRouter.post('/cars/:id/interest', requireRole('buyer'), async (req, res) => {
  const car = idParam(req.params)
  if (!(await Car.exists({ _id: car, active: true }))) throw notFound('Car')
  await Interest.updateOne(
    { buyer: req.user!._id, car, city: CITY },
    { $setOnInsert: { buyer: req.user!._id, car, city: CITY } },
    { upsert: true },
  )
  res.json({ ok: true })
})

/** Groups open to join. */
publicRouter.get('/groups', async (_req, res) => {
  const groups = await Group.find({ state: { $in: LIVE } })
    .sort({ reservedCount: -1 })
    .limit(50)
  const cars = await Car.find({ _id: { $in: groups.map((g) => g.car) } })
    .populate('brand')
    .lean()
  res.json({
    groups: groups.flatMap((g) => {
      const car = cars.find((c) => String(c._id) === String(g.car))
      return car ? [{ ...groupView(g), car: carView(car, car.brand) }] : []
    }),
  })
})

const seat = z.object({ variantId: objectId, colour: z.string().max(60).default('Any colour') })
/** Starts a group. */
publicRouter.post('/groups', requireRole('buyer'), async (req, res) => {
  const body = seat.extend({ carId: objectId }).parse(req.body)
  const group = await createGroup(req.user!, body.carId, body.variantId, body.colour)
  res.status(201).json({ id: group.id })
})

/** One group. Offers are included only for members allowed to see them. */
publicRouter.get('/groups/:id', async (req, res) => {
  const group = await Group.findById(idParam(req.params))
  if (!group) throw notFound('Group')
  const car = await Car.findById(group.car).populate('brand').lean()
  const variants = await Variant.find({ _id: { $in: group.minimums.map((m) => m.variantId) } })
    .sort({ exShowroomPaise: 1 })
    .lean()
  const members = await Member.find({
    group: group._id,
    state: { $in: ['reserved', 'paid', 'confirmed'] },
  })
    .sort({ createdAt: 1 })
    .populate('buyer', 'name')
    .lean()
  const events = await GroupEvent.find({ group: group._id }).sort({ createdAt: 1 }).lean()
  const me =
    req.user?.role === 'buyer'
      ? await Member.findOne({ group: group._id, buyer: req.user._id })
      : null
  const payment = me ? await Payment.findOne({ member: me._id }).sort({ createdAt: -1 }) : null
  const order = me ? await Order.findOne({ member: me._id }, '_id') : null

  // Offers are only for members holding a paid token, and only once bidding has closed.
  let offers = null
  const published = Boolean(group.winningQuote) && !['failed', 'cancelled'].includes(group.state)
  if (published && me && ['paid', 'confirmed'].includes(me.state)) {
    const quotes = await Quote.find({ group: group._id }).sort({ totalPaise: 1, pricedAt: 1 })
    const dealers = await Dealer.find({ _id: { $in: quotes.map((q) => q.dealer) } })
    offers = quotes.map((q) => ({
      id: q.id,
      winner: q.status === 'won',
      dealer: dealers.find((d) => d.id === String(q.dealer))!.legalName,
      perks: q.perks,
      colourNote: q.colourNote,
      deliveryDays: q.deliveryDays,
      line: q.toObject().lines.find((l) => l.variantId === String(me.variant)),
    }))
  }
  res.json({
    group: groupView(group),
    car: carView(car, car!.brand),
    variants: variants.map(variantView),
    offers,
    members: members.map((m: any) => ({
      name: mask(m.buyer.name),
      variantId: String(m.variant),
      paid: m.state !== 'reserved',
      you: Boolean(me && String(m._id) === me.id),
    })),
    events: events.map((e) => ({ to: e.to, reason: e.reason, at: e.createdAt })),
    me: me && {
      state: me.state,
      variantId: String(me.variant),
      colour: me.colour,
      orderId: order?.id ?? null,
      payment: payment && { id: payment.id, state: payment.state },
      canLeave:
        LEAVABLE.includes(group.state as GroupState) &&
        ['waitlisted', 'reserved', 'paid'].includes(me.state),
    },
  })
})
/** Joins a group. */
publicRouter.post('/groups/:id/join', requireRole('buyer'), async (req, res) => {
  const body = seat.parse(req.body)
  const member = await joinGroup(req.user!, idParam(req.params), body.variantId, body.colour)
  res.json({ state: member.state })
})
/** Leaves a group. */
publicRouter.post('/groups/:id/leave', requireRole('buyer'), async (req, res) => {
  await leaveGroup(req.user!, idParam(req.params))
  res.json({ ok: true })
})
/** Starts the token payment. */
publicRouter.post('/groups/:id/token', requireRole('buyer'), async (req, res) => {
  res.json(await startPayment(req.user!, idParam(req.params)))
})
/** Accepts the offer. */
publicRouter.post('/groups/:id/confirm', requireRole('buyer'), async (req, res) => {
  z.object({
    terms: z.literal(true, 'Accept the token terms to confirm.'),
    shareContact: z.literal(true, 'The dealer needs your contact details to book your car.'),
  }).parse(req.body)
  await confirmOffer(req.user!, idParam(req.params))
  res.json({ ok: true })
})
/** Declines the offer. */
publicRouter.post('/groups/:id/opt-out', requireRole('buyer'), async (req, res) => {
  await optOut(req.user!, idParam(req.params))
  res.json({ ok: true })
})

/** The state of one of the buyer's own payments. */
publicRouter.get('/payments/:id', requireRole('buyer'), async (req, res) => {
  const find = () => Payment.findOne({ _id: idParam(req.params), buyer: req.user!._id })
  let payment = await find()
  if (!payment) throw notFound('Payment')
  // Ask the gateway directly in case its message to us is delayed.
  if (payment.state === 'created') {
    await checkPayment(payment).catch(() => {})
    payment = (await find())!
  }
  res.json({
    payment: {
      id: payment.id,
      state: payment.state,
      amountPaise: payment.amountPaise,
      groupId: String(payment.group),
    },
  })
})
