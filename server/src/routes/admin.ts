// The admin area. Only admins and owners reach these routes; some need an owner or a fresh authenticator code.
import { and, asc, count, desc, eq, ilike, inArray, lt, ne, or, sum } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { discountAt, TIMED, type DealRules } from '../../../shared/rules.ts'
import { config, isProduction } from '../config.ts'
import { db, transaction } from '../db.ts'
import { breakerStates } from '../lib/breaker.ts'
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts'
import { idParam, pageOf, pageQuery, requireRole, text } from '../lib/http.ts'
import { recordId } from '../lib/ids.ts'
import { speedReport } from '../lib/metrics.ts'
import { redis } from '../lib/redis.ts'
import { retryJob } from '../lib/jobs.ts'
import { disconnectUser } from '../lib/realtime.ts'
import {
  agreements,
  audits,
  brands,
  cars,
  cases,
  dealerBrands,
  dealerDocuments,
  dealers,
  files,
  groupEvents,
  groups,
  groupState,
  interests,
  invitations,
  jobs,
  ledger,
  members,
  orders,
  payments,
  quotes,
  reviews,
  users,
  variants,
  type User,
} from '../schema.ts'
import { endAllSessions, requireFreshCode, sendSetupLink } from '../services/auth.ts'
import { advanceGroup, cancelGroup } from '../services/groups.ts'
import { audit, notify } from '../services/notify.ts'
import { resolveCase } from '../services/orders.ts'
import { reconcile } from '../services/payments.ts'
import { getRules, saveRules } from '../services/settings.ts'
import { carLabel, orderView } from './account.ts'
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
/** Finds text anywhere in a value. The characters that mean "anything" in a pattern are escaped. */
const contains = (value: string) => `%${value.replace(/[\\%_]/g, '\\$&')}%`
/** Loads each row's car and brand, for its full name. */
const withCar = { car: { with: { brand: true } } } as const
/** How many buyers want each car. */
const interestByCar = () =>
  db.select({ carId: interests.carId, count: count() }).from(interests).groupBy(interests.carId)
const findDealer = (id: string) =>
  db.query.dealers.findFirst({ where: eq(dealers.id, id), with: { user: true } })
/** Shown only while email is not connected, so invitations can still be tested locally. */
const testLink = (link: string) =>
  config.EMAIL_PROVIDER === 'console' && !isProduction ? link : undefined

/** Totals and open work for the first page. */
adminRouter.get('/overview', async (_req, res) => {
  const [byState, openCases, failedJobs, dealersPending, overdueGroups, money, bySteps, interest] =
    await Promise.all([
      db.select({ state: groups.state, count: count() }).from(groups).groupBy(groups.state),
      db.$count(cases, eq(cases.state, 'open')),
      db.$count(jobs, eq(jobs.state, 'failed')),
      db.$count(dealers, eq(dealers.status, 'pending')),
      db.$count(
        groups,
        and(
          inArray(groups.state, [...TIMED]),
          lt(groups.phaseEndsAt, new Date(Date.now() - 10 * 60_000)),
        ),
      ),
      db
        .select({
          state: payments.state,
          total: sum(payments.amountPaise).mapWith(Number),
          platform: sum(payments.platformPaise).mapWith(Number),
        })
        .from(payments)
        .groupBy(payments.state),
      db.select({ step: orders.step, count: count() }).from(orders).groupBy(orders.step),
      db
        .select({ name: cars.name, brand: { name: brands.name }, count: count() })
        .from(interests)
        .innerJoin(cars, eq(cars.id, interests.carId))
        .innerJoin(brands, eq(brands.id, cars.brandId))
        .groupBy(cars.id, brands.id)
        .orderBy(desc(count()), asc(cars.name))
        .limit(10),
    ])
  const pay = (state: string) => money.find((m) => m.state === state)
  res.json({
    groups: Object.fromEntries(byState.map((g) => [g.state, g.count])),
    orders: Object.fromEntries(bySteps.map((o) => [o.step, o.count])),
    openCases,
    failedJobs,
    dealersPending,
    overdueGroups,
    money: {
      heldPaise: pay('paid')?.total ?? 0,
      refundingPaise: pay('refund_pending')?.total ?? 0,
      refundedPaise: pay('refunded')?.total ?? 0,
      earnedPaise: pay('split')?.platform ?? 0,
    },
    interest: interest.map((i) => ({ car: carLabel(i), count: i.count })),
  })
})

// ---------- Buyers ----------
/** Searches buyers. */
adminRouter.get('/buyers', async (req, res) => {
  const { page, search } = pageQuery
    .extend({ search: z.string().trim().max(60).optional() })
    .parse(req.query)
  const filter = and(
    eq(users.role, 'buyer'),
    search
      ? or(ilike(users.name, contains(search)), ilike(users.phone, contains(search)))
      : undefined,
  )
  const [rows, total] = await Promise.all([
    db.query.users.findMany({
      where: filter,
      orderBy: [desc(users.createdAt), desc(users.id)],
      ...pageOf(page),
    }),
    db.$count(users, filter),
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
  const [user] = await db
    .update(users)
    .set({ status })
    .where(
      and(eq(users.id, idParam(req.params)), eq(users.role, 'buyer'), ne(users.status, 'deleted')),
    )
    .returning({ id: users.id })
  if (!user) throw notFound('Buyer')
  if (status === 'suspended') {
    await endAllSessions(user.id)
    disconnectUser(user.id)
  }
  await audit(req.user!, `buyer.${status}`, `user:${user.id}`)
  res.json({ ok: true })
})

// ---------- Dealers ----------
/** Every dealer's name and brands, for choosing one in a form. */
adminRouter.get('/dealer-names', async (_req, res) => {
  const found = await db.query.dealers.findMany({
    columns: { id: true, legalName: true },
    orderBy: asc(dealers.legalName),
    with: { brands: true },
  })
  res.json({
    dealers: found.map((d) => ({
      id: d.id,
      legalName: d.legalName,
      brandIds: d.brands.map((b) => b.brandId),
    })),
  })
})
/** Dealers with their documents. */
adminRouter.get('/dealers', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const [total, rows] = await Promise.all([
    db.$count(dealers),
    db.query.dealers.findMany({
      orderBy: [desc(dealers.createdAt), desc(dealers.id)],
      ...pageOf(page),
      with: {
        user: { columns: { email: true, totpEnabled: true } },
        brands: { with: { brand: true } },
        documents: { orderBy: desc(dealerDocuments.createdAt) },
      },
    }),
  ])
  res.json({
    total,
    rows: rows.map((d) => ({
      id: d.id,
      legalName: d.legalName,
      gstin: d.gstin,
      phone: d.phone,
      address: d.address,
      email: d.user.email,
      accountReady: d.user.totpEnabled,
      brands: d.brands.map(({ brand }) => ({ id: brand.id, name: brand.name })),
      status: d.status,
      statusReason: d.statusReason,
      vendorId: d.vendorId,
      vendorApproved: d.vendorApproved,
      documents: d.documents.map((x) => ({
        id: x.id,
        type: x.type,
        status: x.status,
        url: `/api/v1/files/${x.fileId}`,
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
      brands: z.array(recordId).min(1, 'Choose at least one brand.'),
    })
    .parse(req.body)
  const { email: address, brands: brandIds, ...details } = body
  if ((await db.$count(brands, inArray(brands.id, brandIds))) !== brandIds.length)
    throw badRequest('Choose brands from the list.')
  if (await db.$count(users, eq(users.email, address)))
    throw conflict('That email address is already in use.')
  if (await db.$count(dealers, eq(dealers.gstin, body.gstin)))
    throw conflict('A dealer with that GSTIN already exists.')
  const user = await transaction(async (tx) => {
    const [created] = await tx.db
      .insert(users)
      .values({ role: 'dealer', status: 'invited', email: address, name: body.legalName })
      .returning()
    const [dealer] = await tx.db
      .insert(dealers)
      .values({ ...details, userId: created!.id })
      .returning({ id: dealers.id })
    await tx.db
      .insert(dealerBrands)
      .values(brandIds.map((brandId) => ({ dealerId: dealer!.id, brandId })))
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
  const dealer = await findDealer(idParam(req.params))
  if (!dealer) throw notFound('Dealer')
  if (body.status === 'verified') {
    const documents = await db.query.dealerDocuments.findMany({
      where: and(eq(dealerDocuments.dealerId, dealer.id), eq(dealerDocuments.status, 'approved')),
    })
    if (!['gst', 'licence', 'authorisation'].every((t) => documents.some((d) => d.type === t)))
      throw conflict('Approve the GST, licence and manufacturer authorisation documents first.')
  }
  if ((body.status === 'rejected' || body.status === 'suspended') && !body.statusReason)
    throw badRequest('Give a reason. The dealer will see it.')
  if (body.vendorApproved && !(body.vendorId ?? dealer.vendorId))
    throw badRequest('Add the gateway vendor ID first.')
  await transaction(async (tx) => {
    await tx.db
      .update(dealers)
      .set({ ...body, ...(body.status === 'verified' ? { statusReason: null } : {}) })
      .where(eq(dealers.id, dealer.id))
    if (body.status)
      await notify(tx, [dealer.userId], {
        key: `dealer:${dealer.id}:${body.status}:${Date.now()}`,
        title:
          body.status === 'verified'
            ? 'Your dealership is verified'
            : `Your dealership was ${body.status}`,
        body: body.statusReason,
        link: '/dealer/profile',
      })
    await audit(req.user!, 'dealer.update', `dealer:${dealer.id}`, body, tx.db)
  })
  res.json({ ok: true })
})
/** Sends the setup link again. */
adminRouter.post('/dealers/:id/resend', async (req, res) => {
  const user = (await findDealer(idParam(req.params)))?.user
  if (!user) throw notFound('Dealer')
  const link = await sendSetupLink(user, user.totpEnabled ? 'reset' : 'invite')
  res.json({ ok: true, testLink: testLink(link) })
})
/** For a lost phone. The admin must check the person's identity first. */
async function resetAuthenticator(actor: User, target: User, freshCode: string) {
  await requireFreshCode(actor, freshCode)
  await db
    .update(users)
    .set({ totpEnabled: false, recoveryHashes: [], totpSecret: null })
    .where(eq(users.id, target.id))
  await endAllSessions(target.id)
  disconnectUser(target.id)
  await audit(actor, 'authenticator.reset', `user:${target.id}`)
  return testLink(await sendSetupLink(target, 'reset'))
}
/** Resets a dealer's authenticator. */
adminRouter.post('/dealers/:id/reset-authenticator', async (req, res) => {
  const body = z.object({ code }).parse(req.body)
  const user = (await findDealer(idParam(req.params)))?.user
  if (!user) throw notFound('Dealer')
  res.json({ ok: true, testLink: await resetAuthenticator(req.user!, user, body.code) })
})
/** Accepts or rejects a dealer's document. */
adminRouter.post('/documents/:id/status', async (req, res) => {
  const { status } = z.object({ status: z.enum(['approved', 'rejected']) }).parse(req.body)
  const [doc] = await db
    .update(dealerDocuments)
    .set({ status })
    .where(eq(dealerDocuments.id, idParam(req.params)))
    .returning({ id: dealerDocuments.id })
  if (!doc) throw notFound('Document')
  await audit(req.user!, `document.${status}`, `document:${doc.id}`)
  res.json({ ok: true })
})

// ---------- Catalogue ----------
/** All brands, cars, variants and agreements, including hidden ones. */
adminRouter.get('/catalogue', async (_req, res) => {
  const [allBrands, allCars, allAgreements, interest] = await Promise.all([
    db.query.brands.findMany({ orderBy: asc(brands.name) }),
    db.query.cars.findMany({
      orderBy: asc(cars.name),
      with: { brand: true, variants: { orderBy: asc(variants.exShowroomPaise) } },
    }),
    db.query.agreements.findMany({
      orderBy: desc(agreements.createdAt),
      with: { dealer: { columns: { legalName: true } } },
    }),
    interestByCar(),
  ])
  res.json({
    brands: allBrands.map((b) => ({ id: b.id, name: b.name })),
    cars: allCars.map((c) => ({
      id: c.id,
      brandId: c.brandId,
      brand: c.brand.name,
      name: c.name,
      slug: c.slug,
      body: c.body,
      description: c.description,
      active: c.active,
      image: c.imageId ? `/api/v1/files/${c.imageId}` : null,
      interested: interest.find((i) => i.carId === c.id)?.count ?? 0,
      variants: c.variants.map((v) => ({
        id: v.id,
        name: v.name,
        fuel: v.fuel,
        gearbox: v.gearbox,
        exShowroomPaise: v.exShowroomPaise,
        colours: v.colours,
        active: v.active,
      })),
      agreements: allAgreements
        .filter((a) => a.carId === c.id)
        .map((a) => ({
          id: a.id,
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
  const [brand] = await db
    .insert(brands)
    .values({ name, slug: slugify(name) })
    .returning({ id: brands.id })
  await audit(req.user!, 'brand.create', `brand:${brand!.id}`)
  res.status(201).json({ id: brand!.id })
})
const carBody = z.object({
  brandId: recordId,
  name: text(60),
  body: z.enum(['hatchback', 'sedan', 'suv', 'mpv']),
  description: z.string().trim().max(1500).default(''),
  active: z.boolean().default(true),
})
/** Adds a car. */
adminRouter.post('/cars', async (req, res) => {
  const b = carBody.parse(req.body)
  const brand = await db.query.brands.findFirst({ where: eq(brands.id, b.brandId) })
  if (!brand) throw notFound('Brand')
  const [car] = await db
    .insert(cars)
    .values({ ...b, slug: slugify(`${brand.name} ${b.name}`) })
    .returning({ id: cars.id })
  await audit(req.user!, 'car.create', `car:${car!.id}`)
  res.status(201).json({ id: car!.id })
})
/** Edits a car. */
adminRouter.patch('/cars/:id', async (req, res) => {
  const b = z
    .object({
      name: text(60),
      body: carBody.shape.body,
      description: z.string().trim().max(1500),
      active: z.boolean(),
      imageId: recordId,
    })
    .partial()
    .parse(req.body)
  if (b.imageId && !(await db.$count(files, and(eq(files.id, b.imageId), files.public))))
    throw badRequest('Upload the image again.')
  const [car] = await db
    .update(cars)
    .set(b)
    .where(eq(cars.id, idParam(req.params)))
    .returning({ id: cars.id })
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
  const carId = idParam(req.params)
  if (!(await db.$count(cars, eq(cars.id, carId)))) throw notFound('Car')
  const [variant] = await db
    .insert(variants)
    .values({ ...variantBody.parse(req.body), carId })
    .returning({ id: variants.id })
  await audit(req.user!, 'variant.create', `variant:${variant!.id}`)
  res.status(201).json({ id: variant!.id })
})
/** Edits a variant. */
adminRouter.patch('/variants/:id', async (req, res) => {
  const changes = variantBody
    .partial()
    .omit({ active: true })
    .extend({ active: z.boolean().optional() })
    .parse(req.body)
  const [variant] = await db
    .update(variants)
    .set(changes)
    .where(eq(variants.id, idParam(req.params)))
    .returning({ id: variants.id })
  if (!variant) throw notFound('Variant')
  await audit(req.user!, 'variant.update', `variant:${variant.id}`, req.body)
  res.json({ ok: true })
})
/** Proposes minimum discounts for a dealer to accept. */
adminRouter.post('/agreements', async (req, res) => {
  const b = z
    .object({
      dealerId: recordId,
      carId: recordId,
      validUntil: z.coerce.date().min(new Date(), 'Choose a future date.'),
      minimums: z
        .array(
          z.object({
            variantId: recordId,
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
  const [dealer, car] = await Promise.all([
    db.query.dealers.findFirst({ where: eq(dealers.id, b.dealerId), with: { brands: true } }),
    db.query.cars.findFirst({
      where: eq(cars.id, b.carId),
      with: { variants: { where: eq(variants.active, true) } },
    }),
  ])
  if (!dealer || !car) throw notFound('Dealer or car')
  if (!dealer.brands.some((x) => x.brandId === car.brandId))
    throw badRequest('This dealer does not sell this brand.')
  for (const m of b.minimums) {
    const variant = car.variants.find((v) => v.id === m.variantId)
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
  const agreement = await transaction(async (tx) => {
    const [created] = await tx.db
      .insert(agreements)
      .values({ ...b, city: dealer.city })
      .returning({ id: agreements.id })
    await notify(tx, [dealer.userId], {
      key: `agreement:${created!.id}`,
      title: 'New discount agreement to review',
      body: car.name,
      link: '/dealer/agreements',
    })
    await audit(req.user!, 'agreement.create', `agreement:${created!.id}`, b, tx.db)
    return created!
  })
  res.status(201).json({ id: agreement.id })
})
/** Ends an agreement. Groups already open keep their terms. */
adminRouter.post('/agreements/:id/end', async (req, res) => {
  const [agreement] = await db
    .update(agreements)
    .set({ status: 'ended' })
    .where(
      and(
        eq(agreements.id, idParam(req.params)),
        inArray(agreements.status, ['proposed', 'accepted']),
      ),
    )
    .returning({ id: agreements.id })
  if (!agreement) throw notFound('Agreement')
  await audit(req.user!, 'agreement.end', `agreement:${agreement.id}`)
  res.json({ ok: true })
})

// ---------- Groups ----------
/** Lists groups. */
adminRouter.get('/groups', async (req, res) => {
  const { page, state } = pageQuery
    .extend({ state: z.enum(groupState.enumValues).optional() })
    .parse(req.query)
  const filter = state && eq(groups.state, state)
  const [rows, total] = await Promise.all([
    db.query.groups.findMany({
      where: filter,
      orderBy: [desc(groups.createdAt), desc(groups.id)],
      ...pageOf(page),
      with: withCar,
    }),
    db.$count(groups, filter),
  ])
  res.json({ total, rows: rows.map((g) => ({ ...groupView(g), carName: carLabel(g.car) })) })
})
/** One group with its members, quotes and history. */
adminRouter.get('/groups/:id', async (req, res) => {
  const id = idParam(req.params)
  const group = await db.query.groups.findFirst({ where: eq(groups.id, id), with: withCar })
  if (!group) throw notFound('Group')
  const dealer = { columns: { legalName: true } } as const
  const [everyone, bids, events, invited] = await Promise.all([
    db.query.members.findMany({
      where: eq(members.groupId, id),
      orderBy: [asc(members.createdAt), asc(members.id)],
      with: {
        buyer: { columns: { name: true, phone: true } },
        variant: { columns: { name: true } },
      },
    }),
    db.query.quotes.findMany({
      where: eq(quotes.groupId, id),
      orderBy: [asc(quotes.totalPaise), asc(quotes.pricedAt)],
      with: { dealer },
    }),
    db.query.groupEvents.findMany({
      where: eq(groupEvents.groupId, id),
      orderBy: [asc(groupEvents.createdAt), asc(groupEvents.id)],
    }),
    db.query.invitations.findMany({ where: eq(invitations.groupId, id), with: { dealer } }),
  ])
  await audit(req.user!, 'group.view', `group:${group.id}`)
  res.json({
    group: groupView(group),
    carName: carLabel(group.car),
    canAdvance: !isProduction && TIMED.includes(group.state),
    members: everyone.map((m) => ({
      id: m.id,
      name: m.buyer.name,
      phone: m.buyer.phone,
      variant: m.variant.name,
      colour: m.colour,
      state: m.state,
    })),
    quotes: bids.map((q) => ({
      id: q.id,
      dealer: q.dealer.legalName,
      totalPaise: q.totalPaise,
      status: q.status,
      pricedAt: q.pricedAt,
      deliveryDays: q.deliveryDays,
    })),
    invited: invited.map((i) => ({ dealer: i.dealer.legalName, viewed: Boolean(i.viewedAt) })),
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
    db.query.orders.findMany({
      orderBy: [desc(orders.createdAt), desc(orders.id)],
      ...pageOf(page),
      with: {
        ...withCar,
        buyer: { columns: { name: true } },
        dealer: { columns: { legalName: true } },
      },
    }),
    db.$count(orders),
  ])
  res.json({
    total,
    rows: rows.map((o) => ({
      id: o.id,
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
  const filter = state && eq(payments.state, state)
  const [rows, total] = await Promise.all([
    db.query.payments.findMany({
      where: filter,
      orderBy: [desc(payments.createdAt), desc(payments.id)],
      ...pageOf(page),
      with: { buyer: { columns: { name: true } }, refund: { columns: { reason: true } } },
    }),
    db.$count(payments, filter),
  ])
  const shown = rows.map((p) => p.id)
  const held = await db
    .select({ paymentId: ledger.paymentId, total: sum(ledger.amountPaise).mapWith(Number) })
    .from(ledger)
    .where(and(inArray(ledger.paymentId, shown), eq(ledger.account, 'held')))
    .groupBy(ledger.paymentId)
  res.json({
    total,
    rows: rows.map((p) => ({
      id: p.id,
      orderId: p.orderId,
      providerPaymentId: p.providerPaymentId,
      buyer: p.buyer.name,
      amountPaise: p.amountPaise,
      state: p.state,
      at: p.createdAt,
      problem: p.problem,
      groupId: p.groupId,
      refund: p.refund?.reason ?? null,
      heldPaise: held.find((h) => h.paymentId === p.id)?.total ?? 0,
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
  const direction = state === 'open' ? asc : desc
  const [rows, total] = await Promise.all([
    db.query.cases.findMany({
      where: eq(cases.state, state),
      orderBy: [direction(cases.createdAt), direction(cases.id)],
      ...pageOf(page),
      with: {
        payment: true,
        order: {
          with: {
            payment: true,
            buyer: { columns: { name: true, phone: true } },
            dealer: { columns: { legalName: true, phone: true } },
          },
        },
      },
    }),
    db.$count(cases, eq(cases.state, state)),
  ])
  res.json({
    total,
    rows: rows.map((c) => {
      const { order } = c
      const payment = order?.payment ?? c.payment
      return {
        id: c.id,
        kind: c.kind,
        message: c.message,
        state: c.state,
        at: c.createdAt,
        outcome: c.outcome,
        resolution: c.resolution,
        evidence: c.evidenceId ? `/api/v1/files/${c.evidenceId}` : null,
        orderId: c.orderId,
        buyer: order && { name: order.buyer.name, phone: order.buyer.phone },
        dealer: order && { name: order.dealer.legalName, phone: order.dealer.phone },
        step: order?.step ?? null,
        receipt: order?.receiptId ? `/api/v1/files/${order.receiptId}` : null,
        tokenState: payment?.state ?? null,
        actions: [
          'close',
          ...(payment?.state === 'paid' ? ['refund'] : []),
          ...(payment?.state === 'paid' && order?.step === 'receipt_review' ? ['release'] : []),
          ...(order &&
          ['awaiting_booking', 'receipt_review'].includes(order.step) &&
          !order.bookingExtended
            ? ['extend']
            : []),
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
    db.query.reviews.findMany({
      orderBy: [desc(reviews.createdAt), desc(reviews.id)],
      ...pageOf(page),
      with: { buyer: { columns: { name: true } }, dealer: { columns: { legalName: true } } },
    }),
    db.$count(reviews),
  ])
  res.json({
    total,
    rows: rows.map((r) => ({
      id: r.id,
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
  const [review] = await db
    .update(reviews)
    .set({ hidden })
    .where(eq(reviews.id, idParam(req.params)))
    .returning({ id: reviews.id })
  if (!review) throw notFound('Review')
  await audit(req.user!, hidden ? 'review.hide' : 'review.show', `review:${review.id}`)
  res.json({ ok: true })
})

// ---------- System ----------
/** The activity log. */
adminRouter.get('/audit', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const [rows, total] = await Promise.all([
    db.query.audits.findMany({
      orderBy: [desc(audits.createdAt), desc(audits.id)],
      ...pageOf(page),
      with: { actor: { columns: { name: true, email: true } } },
    }),
    db.$count(audits),
  ])
  res.json({
    total,
    rows: rows.map((a) => ({
      id: a.id,
      actor: a.actor?.name || a.actor?.email || 'System',
      action: a.action,
      target: a.target,
      at: a.createdAt,
    })),
  })
})
/** Connected services, failed jobs, the admin team and deal rules. */
adminRouter.get('/system', async (req, res) => {
  const [speed, rules, failed, staff] = await Promise.all([
    speedReport(new Date(Date.now() - 24 * 3_600_000)),
    getRules(),
    db.query.jobs.findMany({
      where: eq(jobs.state, 'failed'),
      orderBy: desc(jobs.updatedAt),
      limit: 50,
    }),
    db.query.users.findMany({
      where: inArray(users.role, ['admin', 'owner']),
      orderBy: asc(users.createdAt),
    }),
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
    jobs: failed.map((j) => ({ id: j.id, type: j.type, error: j.lastError, at: j.updatedAt })),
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
const whole = (max: number) => z.number().int().min(1).max(max)
const rulesSchema: z.ZodType<DealRules> = z.object({
  minBuyers: whole(200),
  maxBuyers: whole(200),
  waitlistMax: z.number().int().min(0).max(50),
  tierSizes: z.array(whole(200)).min(1).max(6),
  openDays: whole(60),
  paymentHours: whole(240),
  extensionDays: whole(30),
  biddingHours: whole(240),
  bidExtensionHours: whole(120),
  negotiationHours: whole(120),
  confirmationHours: whole(240),
  repricingHours: whole(120),
  dealerDecisionHours: whole(120),
  dropoutPercent: z.number().min(0).max(100),
  tokenPaise: whole(100_000_000),
  commissionPaise: z.number().int().min(0).max(100_000_000),
  gstPercent: z.number().min(0).max(100),
  bookingDays: whole(60),
  bookingExtensionDays: whole(60),
  receiptReviewHours: whole(240),
  maxReservations: whole(20),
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
  if (await db.$count(users, eq(users.email, body.email)))
    throw conflict('That email address is already in use.')
  await requireFreshCode(req.user!, body.code)
  const [user] = await db
    .insert(users)
    .values({ role: 'admin', status: 'invited', name: body.name, email: body.email })
    .returning()
  await audit(req.user!, 'admin.create', `user:${user!.id}`)
  res.status(201).json({ ok: true, testLink: testLink(await sendSetupLink(user!, 'invite')) })
})
/** Manages an admin account. */
adminRouter.post('/staff/:id/:action', ownerOnly, async (req, res) => {
  const { action } = z
    .object({ action: z.enum(['suspend', 'restore', 'reset-authenticator']) })
    .parse({ action: req.params.action })
  const body = z.object({ code }).parse(req.body)
  const target = await db.query.users.findFirst({
    where: and(eq(users.id, idParam({ id: req.params.id })), eq(users.role, 'admin')),
  })
  if (!target) throw notFound('Admin')
  if (action === 'reset-authenticator')
    return void res.json({
      ok: true,
      testLink: await resetAuthenticator(req.user!, target, body.code),
    })
  await requireFreshCode(req.user!, body.code)
  const status = action === 'suspend' ? 'suspended' : target.passwordHash ? 'active' : 'invited'
  await db.update(users).set({ status }).where(eq(users.id, target.id))
  await endAllSessions(target.id)
  disconnectUser(target.id)
  await audit(req.user!, `admin.${action}`, `user:${target.id}`)
  res.json({ ok: true })
})
