// The admin area. Only admins and owners reach these routes; some need an owner or a fresh authenticator code.
import { Router } from 'express'
import { z } from 'zod'
import { discountAt, TIMED, type DealRules, type GroupState } from '../../../shared/rules.ts'
import { config, isProduction } from '../config.ts'
import { transaction } from '../db.ts'
import { breakerStates } from '../lib/breaker.ts'
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts'
import { idParam, objectId, PAGE_SIZE, pageQuery, requireRole, text } from '../lib/http.ts'
import { speedReport } from '../lib/metrics.ts'
import { redis } from '../lib/redis.ts'
import { retryJob } from '../lib/jobs.ts'
import { disconnectUser } from '../lib/realtime.ts'
import {
  Agreement,
  Audit,
  Brand,
  Car,
  Case,
  Dealer,
  DealerDocument,
  File,
  Group,
  GroupEvent,
  Interest,
  Invitation,
  Job,
  Ledger,
  Member,
  Order,
  Payment,
  Quote,
  Refund,
  Review,
  User,
  Variant,
  type UserDoc,
} from '../models.ts'
import { endAllSessions, requireFreshCode, sendSetupLink } from '../services/auth.ts'
import { advanceGroup, cancelGroup } from '../services/groups.ts'
import { audit, notify } from '../services/notify.ts'
import { resolveCase } from '../services/orders.ts'
import { reconcile } from '../services/payments.ts'
import { getRules, saveRules } from '../services/settings.ts'
import { orderView } from './account.ts'
import { groupView } from './public.ts'

export const adminRouter = Router()
adminRouter.use(requireRole('admin', 'owner'))
const ownerOnly = requireRole('owner')
const code = z.string().regex(/^\d{6}$/, 'Enter your 6-digit authenticator code.')
/** Turns a name into part of a web address. */
const slugify = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address.'))
/** Makes search text safe to use in a pattern. */
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const carLabel = (car: any) => (car ? `${car.brand?.name ?? ''} ${car.name}`.trim() : 'Car')
/** Shown only while email is not connected, so invitations can still be tested locally. */
const testLink = (link: string) =>
  config.EMAIL_PROVIDER === 'console' && !isProduction ? link : undefined

/** Totals and open work for the first page. */
adminRouter.get('/overview', async (_req, res) => {
  const [groups, cases, failedJobs, dealersPending, held, orders, interest] = await Promise.all([
    Group.aggregate<{ _id: string; count: number }>([
      { $group: { _id: '$state', count: { $sum: 1 } } },
    ]),
    Case.countDocuments({ state: 'open' }),
    Job.countDocuments({ state: 'failed' }),
    Dealer.countDocuments({ status: 'pending' }),
    Payment.aggregate<{ _id: string; count: number; total: number; platform: number }>([
      {
        $group: {
          _id: '$state',
          count: { $sum: 1 },
          total: { $sum: '$amountPaise' },
          platform: { $sum: '$platformPaise' },
        },
      },
    ]),
    Order.aggregate<{ _id: string; count: number }>([
      { $group: { _id: '$step', count: { $sum: 1 } } },
    ]),
    Interest.aggregate<{ _id: unknown; count: number }>([
      { $group: { _id: '$car', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]),
  ])
  const cars = await Car.find({ _id: { $in: interest.map((i) => i._id as string) } })
    .populate('brand')
    .lean()
  const pay = (state: string) => held.find((h) => h._id === state)
  res.json({
    groups: Object.fromEntries(groups.map((g) => [g._id, g.count])),
    orders: Object.fromEntries(orders.map((o) => [o._id, o.count])),
    openCases: cases,
    failedJobs,
    dealersPending,
    overdueGroups: await Group.countDocuments({
      state: { $in: TIMED as GroupState[] },
      phaseEndsAt: { $lt: new Date(Date.now() - 10 * 60_000) },
    }),
    money: {
      heldPaise: pay('paid')?.total ?? 0,
      refundingPaise: pay('refund_pending')?.total ?? 0,
      refundedPaise: pay('refunded')?.total ?? 0,
      earnedPaise: pay('split')?.platform ?? 0,
    },
    interest: interest.map((i) => ({
      car: carLabel(cars.find((c) => String(c._id) === String(i._id))),
      count: i.count,
    })),
  })
})

// ---------- Buyers ----------
/** Searches buyers. */
adminRouter.get('/buyers', async (req, res) => {
  const { page, search } = pageQuery
    .extend({ search: z.string().trim().max(60).optional() })
    .parse(req.query)
  const filter = {
    role: 'buyer' as const,
    ...(search
      ? {
          $or: [
            { name: new RegExp(escapeRegex(search), 'i') },
            { phone: new RegExp(escapeRegex(search)) },
          ],
        }
      : {}),
  }
  const [rows, total] = await Promise.all([
    User.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE),
    User.countDocuments(filter),
  ])
  await audit(req.user!, 'buyers.view', undefined, { page, search })
  res.json({
    total,
    rows: rows.map((u) => ({
      id: u.id,
      name: u.name,
      phone: u.phone,
      email: u.email,
      status: u.status,
      reservations: u.activeReservations,
      joined: u.createdAt,
    })),
  })
})
/** Suspends or restores a buyer. */
adminRouter.post('/buyers/:id/status', async (req, res) => {
  const { status } = z.object({ status: z.enum(['active', 'suspended']) }).parse(req.body)
  const user = await User.findOneAndUpdate(
    { _id: idParam(req.params), role: 'buyer', status: { $ne: 'deleted' } },
    { $set: { status } },
  )
  if (!user) throw notFound('Buyer')
  if (status === 'suspended') {
    await endAllSessions(user._id)
    disconnectUser(user.id)
  }
  await audit(req.user!, `buyer.${status}`, `user:${user.id}`)
  res.json({ ok: true })
})

// ---------- Dealers ----------
/** Every dealer's name and brands, for choosing one in a form. */
adminRouter.get('/dealer-names', async (_req, res) => {
  const dealers = await Dealer.find({}, 'legalName brands').sort({ legalName: 1 }).lean()
  res.json({
    dealers: dealers.map((d) => ({
      id: String(d._id),
      legalName: d.legalName,
      brandIds: d.brands.map(String),
    })),
  })
})
/** Dealers with their documents. */
adminRouter.get('/dealers', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const total = await Dealer.countDocuments()
  const dealers = (await Dealer.find()
    .sort({ createdAt: -1 })
    .skip((page - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE)
    .populate('user', 'email status totpEnabled')
    .populate('brands', 'name')
    .lean()) as any[]
  const documents = await DealerDocument.find({ dealer: { $in: dealers.map((d) => d._id) } })
    .sort({ createdAt: -1 })
    .lean()
  res.json({
    total,
    rows: dealers.map((d) => ({
      id: String(d._id),
      legalName: d.legalName,
      gstin: d.gstin,
      phone: d.phone,
      address: d.address,
      email: d.user.email,
      accountReady: d.user.totpEnabled,
      brands: d.brands.map((b: any) => ({ id: String(b._id), name: b.name })),
      status: d.status,
      statusReason: d.statusReason,
      vendorId: d.vendorId,
      vendorApproved: d.vendorApproved,
      documents: documents
        .filter((x) => String(x.dealer) === String(d._id))
        .map((x) => ({
          id: String(x._id),
          type: x.type,
          status: x.status,
          url: `/api/v1/files/${x.file}`,
        })),
    })),
  })
})
/** Adds a dealer and sends their setup link. */
adminRouter.post('/dealers', async (req, res) => {
  const body = z
    .object({
      legalName: text(120, 2),
      email,
      phone: text(20, 8),
      address: z.string().trim().max(400).default(''),
      gstin: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'Enter a valid 15-character GSTIN.'),
      brands: z.array(objectId).min(1, 'Choose at least one brand.'),
    })
    .parse(req.body)
  if ((await Brand.countDocuments({ _id: { $in: body.brands } })) !== body.brands.length)
    throw badRequest('Choose brands from the list.')
  if (await User.exists({ email: body.email }))
    throw conflict('That email address is already in use.')
  if (await Dealer.exists({ gstin: body.gstin }))
    throw conflict('A dealer with that GSTIN already exists.')
  const user = await transaction(async (session) => {
    const [created] = await User.create(
      [{ role: 'dealer', status: 'invited', email: body.email, name: body.legalName }],
      { session },
    )
    const { email: _email, ...details } = body
    await Dealer.create([{ ...details, user: created!._id }], { session })
    return created!
  })
  const link = await sendSetupLink(user, 'invite')
  await audit(req.user!, 'dealer.create', `user:${user.id}`)
  res.status(201).json({ ok: true, testLink: testLink(link) })
})
/** Approves, rejects or suspends a dealer, or saves their payment account. */
adminRouter.patch('/dealers/:id', async (req, res) => {
  const body = z
    .object({
      status: z.enum(['verified', 'rejected', 'suspended']).optional(),
      statusReason: z.string().trim().max(300).optional(),
      vendorId: z.string().trim().max(60).optional(),
      vendorApproved: z.boolean().optional(),
    })
    .parse(req.body)
  const dealer = await Dealer.findById(idParam(req.params))
  if (!dealer) throw notFound('Dealer')
  if (body.status === 'verified') {
    const approved = await DealerDocument.distinct('type', {
      dealer: dealer._id,
      status: 'approved',
    })
    if (!['gst', 'licence', 'authorisation'].every((t) => approved.includes(t as never)))
      throw conflict('Approve the GST, licence and manufacturer authorisation documents first.')
  }
  if ((body.status === 'rejected' || body.status === 'suspended') && !body.statusReason)
    throw badRequest('Give a reason. The dealer will see it.')
  if (body.vendorApproved && !(body.vendorId ?? dealer.vendorId))
    throw badRequest('Add the gateway vendor ID first.')
  dealer.set({ ...body, ...(body.status === 'verified' ? { statusReason: undefined } : {}) })
  await transaction(async (session, after) => {
    await dealer.save({ session })
    if (body.status)
      await notify({ session, after }, [dealer.user], {
        key: `dealer:${dealer.id}:${body.status}:${Date.now()}`,
        title:
          body.status === 'verified'
            ? 'Your dealership is verified'
            : `Your dealership was ${body.status}`,
        body: body.statusReason,
        link: '/dealer/profile',
      })
    await audit(req.user!, 'dealer.update', `dealer:${dealer.id}`, body, session)
  })
  res.json({ ok: true })
})
/** Sends the setup link again. */
adminRouter.post('/dealers/:id/resend', async (req, res) => {
  const dealer = await Dealer.findById(idParam(req.params))
  const user = dealer && (await User.findById(dealer.user))
  if (!user) throw notFound('Dealer')
  const link = await sendSetupLink(user, user.totpEnabled ? 'reset' : 'invite')
  res.json({ ok: true, testLink: testLink(link) })
})
/** For a lost phone. The admin must check the person's identity first. */
async function resetAuthenticator(actor: UserDoc, target: UserDoc, freshCode: string) {
  await requireFreshCode(actor, freshCode)
  await User.updateOne(
    { _id: target._id },
    { $set: { totpEnabled: false, recoveryHashes: [] }, $unset: { totpSecret: 1 } },
  )
  await endAllSessions(target._id)
  disconnectUser(target.id)
  await audit(actor, 'authenticator.reset', `user:${target.id}`)
  return testLink(await sendSetupLink(target, 'reset'))
}
/** Resets a dealer's authenticator. */
adminRouter.post('/dealers/:id/reset-authenticator', async (req, res) => {
  const body = z.object({ code }).parse(req.body)
  const dealer = await Dealer.findById(idParam(req.params))
  const user = dealer && (await User.findById(dealer.user))
  if (!user) throw notFound('Dealer')
  res.json({ ok: true, testLink: await resetAuthenticator(req.user!, user, body.code) })
})
/** Accepts or rejects a dealer's document. */
adminRouter.post('/documents/:id/status', async (req, res) => {
  const { status } = z.object({ status: z.enum(['approved', 'rejected']) }).parse(req.body)
  const doc = await DealerDocument.findByIdAndUpdate(idParam(req.params), { $set: { status } })
  if (!doc) throw notFound('Document')
  await audit(req.user!, `document.${status}`, `document:${doc.id}`)
  res.json({ ok: true })
})

// ---------- Catalogue ----------
/** All brands, cars, variants and agreements, including hidden ones. */
adminRouter.get('/catalogue', async (_req, res) => {
  const [brands, cars, variants, agreements, interest] = await Promise.all([
    Brand.find().sort({ name: 1 }).lean(),
    Car.find().sort({ name: 1 }).lean(),
    Variant.find().sort({ exShowroomPaise: 1 }).lean(),
    Agreement.find().sort({ createdAt: -1 }).populate('dealer', 'legalName').lean(),
    Interest.aggregate<{ _id: unknown; count: number }>([
      { $group: { _id: '$car', count: { $sum: 1 } } },
    ]),
  ])
  res.json({
    brands: brands.map((b) => ({ id: String(b._id), name: b.name })),
    cars: cars.map((c) => ({
      id: String(c._id),
      brandId: String(c.brand),
      brand: brands.find((b) => String(b._id) === String(c.brand))?.name,
      name: c.name,
      slug: c.slug,
      body: c.body,
      description: c.description,
      active: c.active,
      image: c.image ? `/api/v1/files/${c.image}` : null,
      interested: interest.find((i) => String(i._id) === String(c._id))?.count ?? 0,
      variants: variants
        .filter((v) => String(v.car) === String(c._id))
        .map((v) => ({
          id: String(v._id),
          name: v.name,
          fuel: v.fuel,
          gearbox: v.gearbox,
          exShowroomPaise: v.exShowroomPaise,
          colours: v.colours,
          active: v.active,
        })),
      agreements: agreements
        .filter((a) => String(a.car) === String(c._id))
        .map((a: any) => ({
          id: String(a._id),
          dealer: a.dealer.legalName,
          status: a.status === 'accepted' && a.validUntil < new Date() ? 'expired' : a.status,
          validUntil: a.validUntil,
          minimums: a.minimums,
        })),
    })),
  })
})
/** Adds a brand. */
adminRouter.post('/brands', async (req, res) => {
  const { name } = z.object({ name: text(60) }).parse(req.body)
  const brand = await Brand.create({ name, slug: slugify(name) })
  await audit(req.user!, 'brand.create', `brand:${brand.id}`)
  res.status(201).json({ id: brand.id })
})
const carBody = z.object({
  brandId: objectId,
  name: text(60),
  body: z.enum(['hatchback', 'sedan', 'suv', 'mpv']),
  description: z.string().trim().max(1500).default(''),
  active: z.boolean().default(true),
  imageId: objectId.optional(),
})
/** Adds a car. */
adminRouter.post('/cars', async (req, res) => {
  const b = carBody.parse(req.body)
  const brand = await Brand.findById(b.brandId)
  if (!brand) throw notFound('Brand')
  const car = await Car.create({
    brand: brand._id,
    name: b.name,
    slug: slugify(`${brand.name} ${b.name}`),
    body: b.body,
    description: b.description,
    active: b.active,
  })
  await audit(req.user!, 'car.create', `car:${car.id}`)
  res.status(201).json({ id: car.id })
})
/** Edits a car. */
adminRouter.patch('/cars/:id', async (req, res) => {
  const { imageId, ...b } = z
    .object({
      name: text(60),
      body: carBody.shape.body,
      description: z.string().trim().max(1500),
      active: z.boolean(),
      imageId: objectId,
    })
    .partial()
    .parse(req.body)
  if (imageId && !(await File.exists({ _id: imageId, public: true })))
    throw badRequest('Upload the image again.')
  const car = await Car.findByIdAndUpdate(idParam(req.params), {
    $set: { ...b, ...(imageId ? { image: imageId } : {}) },
  })
  if (!car) throw notFound('Car')
  await audit(req.user!, 'car.update', `car:${car.id}`, req.body)
  res.json({ ok: true })
})
const variantBody = z.object({
  name: text(60),
  fuel: z.enum(['petrol', 'diesel', 'cng', 'electric', 'hybrid']),
  gearbox: z.enum(['manual', 'automatic']),
  exShowroomPaise: z.number().int().min(100).max(10_000_000_000),
  colours: z.array(text(60)).max(30),
  active: z.boolean().default(true),
})
/** Adds a variant. */
adminRouter.post('/cars/:id/variants', async (req, res) => {
  const car = await Car.findById(idParam(req.params))
  if (!car) throw notFound('Car')
  const variant = await Variant.create({ ...variantBody.parse(req.body), car: car._id })
  await audit(req.user!, 'variant.create', `variant:${variant.id}`)
  res.status(201).json({ id: variant.id })
})
/** Edits a variant. */
adminRouter.patch('/variants/:id', async (req, res) => {
  const variant = await Variant.findByIdAndUpdate(idParam(req.params), {
    $set: variantBody
      .partial()
      .omit({ active: true })
      .extend({ active: z.boolean().optional() })
      .parse(req.body),
  })
  if (!variant) throw notFound('Variant')
  await audit(req.user!, 'variant.update', `variant:${variant.id}`, req.body)
  res.json({ ok: true })
})
/** Proposes minimum discounts for a dealer to accept. */
adminRouter.post('/agreements', async (req, res) => {
  const b = z
    .object({
      dealerId: objectId,
      carId: objectId,
      validUntil: z.coerce.date().min(new Date(), 'Choose a future date.'),
      minimums: z
        .array(
          z.object({
            variantId: objectId,
            tiers: z
              .array(
                z.object({
                  size: z.number().int().positive(),
                  discountPaise: z.number().int().min(0),
                }),
              )
              .min(1),
          }),
        )
        .min(1),
    })
    .parse(req.body)
  const rules = await getRules()
  const [dealer, car, variants] = await Promise.all([
    Dealer.findById(b.dealerId),
    Car.findById(b.carId),
    Variant.find({ car: b.carId, active: true }),
  ])
  if (!dealer || !car) throw notFound('Dealer or car')
  if (!dealer.brands.some((x) => String(x) === String(car.brand)))
    throw badRequest('This dealer does not sell this brand.')
  for (const m of b.minimums) {
    const variant = variants.find((v) => v.id === m.variantId)
    if (!variant) throw badRequest('Choose variants of this car.')
    let last = 0
    for (const size of rules.tierSizes) {
      const amount = discountAt(m.tiers, size)
      if (!m.tiers.some((t) => t.size === size))
        throw badRequest(`Add a minimum discount for ${size} buyers.`)
      if (amount < last) throw badRequest('Bigger groups must not get smaller discounts.')
      if (amount >= variant.exShowroomPaise)
        throw badRequest('A discount is larger than the car price.')
      last = amount
    }
  }
  const agreement = await transaction(async (session, after) => {
    const [created] = await Agreement.create(
      [
        {
          dealer: dealer._id,
          car: car._id,
          city: dealer.city,
          minimums: b.minimums,
          validUntil: b.validUntil,
        },
      ],
      { session },
    )
    await notify({ session, after }, [dealer.user], {
      key: `agreement:${created!.id}`,
      title: 'New discount agreement to review',
      body: car.name,
      link: '/dealer/agreements',
    })
    await audit(req.user!, 'agreement.create', `agreement:${created!.id}`, b, session)
    return created!
  })
  res.status(201).json({ id: agreement.id })
})
/** Ends an agreement. Groups already open keep their terms. */
adminRouter.post('/agreements/:id/end', async (req, res) => {
  const agreement = await Agreement.findOneAndUpdate(
    { _id: idParam(req.params), status: { $in: ['proposed', 'accepted'] } },
    { $set: { status: 'ended' } },
  )
  if (!agreement) throw notFound('Agreement')
  await audit(req.user!, 'agreement.end', `agreement:${agreement.id}`)
  res.json({ ok: true })
})

// ---------- Groups ----------
/** Lists groups. */
adminRouter.get('/groups', async (req, res) => {
  const { page, state } = pageQuery
    .extend({ state: z.string().max(20).optional() })
    .parse(req.query)
  const filter = state ? { state } : {}
  const [rows, total] = await Promise.all([
    Group.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE),
    Group.countDocuments(filter),
  ])
  const cars = await Car.find({ _id: { $in: rows.map((g) => g.car) } })
    .populate('brand')
    .lean()
  res.json({
    total,
    rows: rows.map((g) => ({
      ...groupView(g),
      carName: carLabel(cars.find((c) => String(c._id) === String(g.car))),
    })),
  })
})
/** One group with its members, quotes and history. */
adminRouter.get('/groups/:id', async (req, res) => {
  const group = await Group.findById(idParam(req.params))
  if (!group) throw notFound('Group')
  const [car, members, quotes, events, invited] = await Promise.all([
    Car.findById(group.car).populate('brand').lean(),
    Member.find({ group: group._id })
      .sort({ createdAt: 1 })
      .populate('buyer', 'name phone')
      .populate('variant', 'name')
      .lean(),
    Quote.find({ group: group._id }).sort({ totalPaise: 1 }).populate('dealer', 'legalName').lean(),
    GroupEvent.find({ group: group._id }).sort({ createdAt: 1 }).lean(),
    Invitation.find({ group: group._id }).populate('dealer', 'legalName').lean(),
  ])
  await audit(req.user!, 'group.view', `group:${group.id}`)
  res.json({
    group: groupView(group),
    carName: carLabel(car),
    canAdvance: !isProduction && TIMED.includes(group.state as GroupState),
    members: members.map((m: any) => ({
      id: String(m._id),
      name: m.buyer.name,
      phone: m.buyer.phone,
      variant: m.variant.name,
      colour: m.colour,
      state: m.state,
    })),
    quotes: quotes.map((q: any) => ({
      id: String(q._id),
      dealer: q.dealer.legalName,
      totalPaise: q.totalPaise,
      status: q.status,
      pricedAt: q.pricedAt,
      deliveryDays: q.deliveryDays,
    })),
    invited: invited.map((i: any) => ({ dealer: i.dealer.legalName, viewed: Boolean(i.viewedAt) })),
    events: events.map((e) => ({ from: e.from, to: e.to, reason: e.reason, at: e.createdAt })),
  })
})
/** Cancels a group and refunds its members. */
adminRouter.post('/groups/:id/cancel', async (req, res) => {
  const body = z.object({ reason: text(300, 5), code }).parse(req.body)
  await requireFreshCode(req.user!, body.code)
  await cancelGroup(req.user!, idParam(req.params), body.reason)
  await audit(req.user!, 'group.cancel', `group:${req.params.id}`, { reason: body.reason })
  res.json({ ok: true })
})
/** Test tool: ends the current phase now. Deadlines can never be skipped in production. */
adminRouter.post('/groups/:id/advance', async (req, res) => {
  if (isProduction) throw forbidden('Deadlines cannot be skipped in production.')
  await advanceGroup(idParam(req.params), true)
  await audit(req.user!, 'group.advance_test', `group:${req.params.id}`)
  res.json({ ok: true })
})

// ---------- Orders, payments and cases ----------
/** Lists orders. */
adminRouter.get('/orders', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const [rows, total] = await Promise.all([
    Order.find()
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .populate('buyer', 'name')
      .populate('dealer', 'legalName')
      .populate({ path: 'car', populate: 'brand' })
      .lean(),
    Order.countDocuments(),
  ])
  res.json({
    total,
    rows: rows.map((o: any) => ({
      id: String(o._id),
      buyer: o.buyer.name,
      dealer: o.dealer.legalName,
      carName: carLabel(o.car),
      step: o.step,
      bookBy: o.bookBy,
      expectedDelivery: o.expectedDelivery,
    })),
  })
})
/** One order. */
adminRouter.get('/orders/:id', async (req, res) => {
  await audit(req.user!, 'order.view', `order:${idParam(req.params)}`)
  res.json({ order: (await orderView(idParam(req.params))).view })
})
/** Lists token payments. */
adminRouter.get('/payments', async (req, res) => {
  const { page, state } = pageQuery
    .extend({
      state: z
        .enum(['created', 'failed', 'paid', 'refund_pending', 'refunded', 'split_pending', 'split'])
        .optional(),
    })
    .parse(req.query)
  const filter = state ? { state } : {}
  const [rows, total] = await Promise.all([
    Payment.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .populate('buyer', 'name')
      .lean(),
    Payment.countDocuments(filter),
  ])
  const [refunds, ledger] = await Promise.all([
    Refund.find({ payment: { $in: rows.map((r) => r._id) } }).lean(),
    Ledger.find({ payment: { $in: rows.map((r) => r._id) } }).lean(),
  ])
  res.json({
    total,
    rows: rows.map((p: any) => ({
      id: String(p._id),
      orderId: p.orderId,
      providerPaymentId: p.providerPaymentId,
      buyer: p.buyer.name,
      amountPaise: p.amountPaise,
      state: p.state,
      at: p.createdAt,
      problem: p.problem,
      groupId: String(p.group),
      refund: refunds.find((r) => String(r.payment) === String(p._id))?.reason ?? null,
      heldPaise: ledger
        .filter((l) => String(l.payment) === String(p._id) && l.account === 'held')
        .reduce((s, l) => s + l.amountPaise, 0),
    })),
  })
})
/** Runs the daily payment check now. */
adminRouter.post('/payments/reconcile', async (req, res) => {
  const result = await reconcile()
  await audit(req.user!, 'payments.reconcile', undefined, result)
  res.json(result)
})
/** Lists cases, with the decisions allowed for each. */
adminRouter.get('/cases', async (req, res) => {
  const { state, page } = pageQuery
    .extend({ state: z.enum(['open', 'resolved']).default('open') })
    .parse(req.query)
  const [rows, total] = await Promise.all([
    Case.find({ state })
      .sort({ createdAt: state === 'open' ? 1 : -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean(),
    Case.countDocuments({ state }),
  ])
  const orders = await Order.find({
    _id: { $in: rows.map((c) => c.order).filter(Boolean) as never[] },
  })
    .populate('buyer', 'name phone')
    .populate('dealer', 'legalName phone')
    .lean()
  const paymentIds = [
    ...orders.map((o) => o.payment),
    ...rows.map((c) => c.payment).filter(Boolean),
  ] as never[]
  const payments = await Payment.find({ _id: { $in: paymentIds } }).lean()
  res.json({
    total,
    rows: rows.map((c) => {
      const order = orders.find((o) => String(o._id) === String(c.order)) as any
      const payment = payments.find((p) => String(p._id) === String(order?.payment ?? c.payment))
      const before = order && ['awaiting_booking', 'receipt_review'].includes(order.step)
      return {
        id: String(c._id),
        kind: c.kind,
        message: c.message,
        state: c.state,
        at: c.createdAt,
        outcome: c.outcome,
        resolution: c.resolution,
        evidence: c.evidence ? `/api/v1/files/${c.evidence}` : null,
        orderId: order ? String(order._id) : null,
        buyer: order && { name: order.buyer.name, phone: order.buyer.phone },
        dealer: order && { name: order.dealer.legalName, phone: order.dealer.phone },
        step: order?.step ?? null,
        receipt: order?.receipt ? `/api/v1/files/${order.receipt}` : null,
        tokenState: payment?.state ?? null,
        actions: [
          'close',
          ...(payment?.state === 'paid' ? ['refund'] : []),
          ...(payment?.state === 'paid' && order?.step === 'receipt_review' ? ['release'] : []),
          ...(before && !order.bookingExtended ? ['extend'] : []),
        ],
      }
    }),
  })
})
/** Decides a case. Moving money needs a fresh authenticator code. */
adminRouter.post('/cases/:id/resolve', async (req, res) => {
  const body = z
    .object({
      action: z.enum(['refund', 'release', 'extend', 'close']),
      note: text(1000, 5),
      code: code.optional(),
    })
    .parse(req.body)
  if (body.action === 'refund' || body.action === 'release') {
    if (!body.code) throw badRequest('Enter your authenticator code to move money.')
    await requireFreshCode(req.user!, body.code)
  }
  await resolveCase(req.user!, idParam(req.params), body.action, body.note)
  res.json({ ok: true })
})

// ---------- Reviews ----------
/** Lists reviews. */
adminRouter.get('/reviews', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const [rows, total] = await Promise.all([
    Review.find()
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .populate('buyer', 'name')
      .populate('dealer', 'legalName')
      .lean(),
    Review.countDocuments(),
  ])
  res.json({
    total,
    rows: rows.map((r: any) => ({
      id: String(r._id),
      buyer: r.buyer.name,
      dealer: r.dealer.legalName,
      rating: r.rating,
      comment: r.comment,
      hidden: r.hidden,
      at: r.createdAt,
    })),
  })
})
/** Hides or shows a review. */
adminRouter.post('/reviews/:id/hidden', async (req, res) => {
  const { hidden } = z.object({ hidden: z.boolean() }).parse(req.body)
  const review = await Review.findByIdAndUpdate(idParam(req.params), { $set: { hidden } })
  if (!review) throw notFound('Review')
  await audit(req.user!, hidden ? 'review.hide' : 'review.show', `review:${review.id}`)
  res.json({ ok: true })
})

// ---------- System ----------
/** The activity log. */
adminRouter.get('/audit', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const [rows, total] = await Promise.all([
    Audit.find()
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .populate('actor', 'name email')
      .lean(),
    Audit.countDocuments(),
  ])
  res.json({
    total,
    rows: rows.map((a: any) => ({
      id: String(a._id),
      actor: a.actor?.name || a.actor?.email || 'System',
      action: a.action,
      target: a.target,
      at: a.createdAt,
    })),
  })
})
/** Connected services, failed jobs, the admin team and deal rules. */
adminRouter.get('/system', async (req, res) => {
  const [speed, rules, jobs, staff] = await Promise.all([
    speedReport(new Date(Date.now() - 24 * 3_600_000)),
    getRules(),
    Job.find({ state: 'failed' }).sort({ updatedAt: -1 }).limit(50),
    User.find({ role: { $in: ['admin', 'owner'] } }),
  ])
  res.json({
    rules,
    owner: req.user!.role === 'owner',
    services: {
      payments: config.PAYMENT_PROVIDER,
      sms: config.SMS_PROVIDER,
      email: config.EMAIL_PROVIDER,
      files: config.FILE_STORAGE,
    },
    cache: !redis ? 'off' : redis.status === 'ready' ? 'working' : 'down',
    breakers: breakerStates(),
    speed: { ...speed, routes: speed.routes.slice(0, 10) },
    jobs: jobs.map((j) => ({ id: j.id, type: j.type, error: j.lastError, at: j.updatedAt })),
    staff: staff.map((s) => ({
      id: s.id,
      name: s.name,
      email: s.email,
      role: s.role,
      status: s.status,
      you: s.id === req.user!.id,
    })),
  })
})
/** Runs a failed job again. */
adminRouter.post('/jobs/:id/retry', async (req, res) => {
  if (!(await retryJob(idParam(req.params)))) throw notFound('Job')
  await audit(req.user!, 'job.retry', `job:${req.params.id}`)
  res.json({ ok: true })
})
const count = (max: number) => z.number().int().min(1).max(max)
const rulesSchema: z.ZodType<DealRules> = z.object({
  minBuyers: count(200),
  maxBuyers: count(200),
  waitlistMax: z.number().int().min(0).max(50),
  tierSizes: z.array(count(200)).min(1).max(6),
  openDays: count(60),
  paymentHours: count(240),
  extensionDays: count(30),
  biddingHours: count(240),
  bidExtensionHours: count(120),
  negotiationHours: count(120),
  confirmationHours: count(240),
  repricingHours: count(120),
  dealerDecisionHours: count(120),
  dropoutPercent: z.number().min(0).max(100),
  tokenPaise: count(100_000_000),
  commissionPaise: z.number().int().min(0).max(100_000_000),
  gstPercent: z.number().min(0).max(100),
  bookingDays: count(60),
  bookingExtensionDays: count(60),
  receiptReviewHours: count(240),
  maxReservations: count(20),
})
/** Changes the deal rules for new groups. */
adminRouter.put('/rules', ownerOnly, async (req, res) => {
  const body = z.object({ rules: rulesSchema, code }).parse(req.body)
  await requireFreshCode(req.user!, body.code)
  await saveRules(body.rules)
  await audit(req.user!, 'rules.update', undefined, body.rules)
  res.json({ ok: true })
})
/** Invites an admin. */
adminRouter.post('/staff', ownerOnly, async (req, res) => {
  const body = z.object({ name: text(80, 2), email, code }).parse(req.body)
  if (await User.exists({ email: body.email }))
    throw conflict('That email address is already in use.')
  await requireFreshCode(req.user!, body.code)
  const user = await User.create({
    role: 'admin',
    status: 'invited',
    name: body.name,
    email: body.email,
  })
  await audit(req.user!, 'admin.create', `user:${user.id}`)
  res.status(201).json({ ok: true, testLink: testLink(await sendSetupLink(user, 'invite')) })
})
/** Manages an admin account. */
adminRouter.post('/staff/:id/:action', ownerOnly, async (req, res) => {
  const { action } = z
    .object({ action: z.enum(['suspend', 'restore', 'reset-authenticator']) })
    .parse({ action: req.params.action })
  const body = z.object({ code }).parse(req.body)
  const target = await User.findOne({ _id: idParam({ id: req.params.id }), role: 'admin' })
  if (!target) throw notFound('Admin')
  if (action === 'reset-authenticator')
    return void res.json({
      ok: true,
      testLink: await resetAuthenticator(req.user!, target, body.code),
    })
  await requireFreshCode(req.user!, body.code)
  target.status = action === 'suspend' ? 'suspended' : target.passwordHash ? 'active' : 'invited'
  await target.save()
  await endAllSessions(target._id)
  disconnectUser(target.id)
  await audit(req.user!, `admin.${action}`, `user:${target.id}`)
  res.json({ ok: true })
})
