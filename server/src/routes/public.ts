// Cars and groups. Anyone can browse; joining and paying need a buyer account.
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { LEAVABLE, type GroupState } from '../../../shared/rules.ts'
import { db } from '../db.ts'
import { cached } from '../lib/cache.ts'
import { notFound } from '../lib/errors.ts'
import { idParam, pageQuery, requireRole } from '../lib/http.ts'
import { recordId } from '../lib/ids.ts'
import {
  brands,
  cars,
  groupEvents,
  groups,
  interests,
  members,
  orders,
  payments,
  quotes,
  reviews,
  variants,
  type Brand,
  type Car,
  type Group,
  type Variant,
} from '../schema.ts'
import {
  confirmOffer,
  createGroup,
  findAgreement,
  findAgreements,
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
const variantView = (v: Variant) => ({
  id: v.id,
  name: v.name,
  fuel: v.fuel,
  gearbox: v.gearbox,
  exShowroomPaise: v.exShowroomPaise,
  colours: v.colours,
})
const carView = (car: Car & { brand: Brand }) => ({
  id: car.id,
  name: car.name,
  slug: car.slug,
  body: car.body,
  description: car.description,
  image: car.imageId ? `/api/v1/files/${car.imageId}` : null,
  brand: { id: car.brand.id, name: car.brand.name },
})

/** The group details anyone may see. It never includes quotes or member details. */
export function groupView(group: Group) {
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
    rules: group.rules,
    minimums: group.minimums,
  }
}

/** The current deal rules, for the help pages. */
publicRouter.get('/rules', async (_req, res) => {
  res.json({ rules: await cached('rules', 60, getRules) })
})
/** Brands for the filter. */
publicRouter.get('/brands', async (_req, res) => {
  const found = await cached('brands', 60, () =>
    db
      .selectDistinct({ id: brands.id, name: brands.name })
      .from(brands)
      .innerJoin(cars, and(eq(cars.brandId, brands.id), cars.active))
      .orderBy(brands.name),
  )
  res.json({ brands: found })
})

/** Every car with its variants and any open group. Searches filter this one list, so one cached copy serves them all. */
async function loadCars() {
  const found = await db.query.cars.findMany({
    where: eq(cars.active, true),
    with: {
      brand: true,
      variants: {
        where: eq(variants.active, true),
        orderBy: asc(variants.exShowroomPaise),
        columns: { name: true, fuel: true, exShowroomPaise: true },
      },
    },
  })
  const ids = found.map((c) => c.id)
  const [live, agreements] = await Promise.all([
    db.query.groups.findMany({
      where: and(inArray(groups.carId, ids), inArray(groups.state, LIVE)),
    }),
    findAgreements(ids, CITY),
  ])
  const groupOf = new Map(live.map((g) => [g.carId, g]))
  return found.map((car) => {
    const group = groupOf.get(car.id)
    const agreement = group ? undefined : agreements.get(car.id)
    const minimums = (group ?? agreement)?.minimums ?? []
    return {
      ...carView(car),
      variants: car.variants,
      group: group ? groupView(group) : null,
      groupReady: Boolean(group || agreement),
      minimums,
      bestDiscountPaise: minimums.length
        ? Math.min(...minimums.map((m) => m.tiers.at(-1)?.discountPaise ?? 0))
        : null,
    }
  })
}

const CARS_PER_PAGE = 24
/** Searches cars, one page at a time. Cars with an open group come first. */
publicRouter.get('/cars', async (req, res) => {
  const q = pageQuery
    .extend({
      search: z.string().trim().max(60).optional(),
      brand: recordId.optional(),
      body: z.enum(['hatchback', 'sedan', 'suv', 'mpv']).optional(),
      fuel: z.enum(['petrol', 'diesel', 'cng', 'electric', 'hybrid']).optional(),
      budget: z.coerce.number().positive().max(100_000_000).optional(),
    })
    .parse(req.query)
  const needle = q.search?.toLowerCase()
  const found = (await cached('cars', 30, loadCars)).flatMap(({ variants, ...car }) => {
    const own = variants.filter(
      (v) => (!q.fuel || v.fuel === q.fuel) && (!q.budget || v.exShowroomPaise <= q.budget * 100),
    )
    const words = `${car.brand.name} ${car.name} ${own.map((v) => v.name).join(' ')}`
    if (
      !own.length ||
      (q.brand && car.brand.id !== q.brand) ||
      (q.body && car.body !== q.body) ||
      (needle && !words.toLowerCase().includes(needle))
    )
      return []
    return [
      { ...car, fromPaise: own[0]!.exShowroomPaise, fuels: [...new Set(own.map((v) => v.fuel))] },
    ]
  })
  const rank = (c: (typeof found)[number]) => (c.group ? 0 : c.groupReady ? 1 : 2)
  found.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
  const start = (q.page - 1) * CARS_PER_PAGE
  res.json({ total: found.length, cars: found.slice(start, start + CARS_PER_PAGE) })
})

/** One car with its variants, group and reviews. */
publicRouter.get('/cars/:slug', async (req, res) => {
  const slug = z.string().max(80).parse(req.params.slug)
  const car = await db.query.cars.findFirst({
    where: and(eq(cars.slug, slug), cars.active),
    with: {
      brand: true,
      variants: { where: eq(variants.active, true), orderBy: asc(variants.exShowroomPaise) },
    },
  })
  if (!car) throw notFound('Car')
  const [group, agreement, latest, interested] = await Promise.all([
    db.query.groups.findFirst({
      where: and(eq(groups.carId, car.id), eq(groups.city, CITY), inArray(groups.state, LIVE)),
    }),
    findAgreement(car.id, CITY),
    db.query.reviews.findMany({
      where: and(eq(reviews.carId, car.id), eq(reviews.hidden, false)),
      orderBy: desc(reviews.createdAt),
      limit: 10,
      with: { buyer: { columns: { name: true } }, dealer: { columns: { legalName: true } } },
    }),
    req.user
      ? db.$count(interests, and(eq(interests.buyerId, req.user.id), eq(interests.carId, car.id)))
      : 0,
  ])
  res.json({
    car: carView(car),
    variants: car.variants.map(variantView),
    group: group ? groupView(group) : null,
    groupReady: Boolean(agreement),
    minimums: agreement?.minimums ?? [],
    interested: Boolean(interested),
    reviews: latest.map((r) => ({
      id: r.id,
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
  const carId = idParam(req.params)
  if (!(await db.$count(cars, and(eq(cars.id, carId), cars.active)))) throw notFound('Car')
  await db
    .insert(interests)
    .values({ buyerId: req.user!.id, carId, city: CITY })
    .onConflictDoNothing()
  res.json({ ok: true })
})

/** Groups open to join. */
publicRouter.get('/groups', async (_req, res) => {
  const live = await db.query.groups.findMany({
    where: inArray(groups.state, LIVE),
    orderBy: desc(groups.reservedCount),
    limit: 50,
    with: { car: { with: { brand: true } } },
  })
  res.json({ groups: live.map((g) => ({ ...groupView(g), car: carView(g.car) })) })
})

const seat = z.object({ variantId: recordId, colour: z.string().max(60).default('Any colour') })
/** Starts a group. */
publicRouter.post('/groups', requireRole('buyer'), async (req, res) => {
  const body = seat.extend({ carId: recordId }).parse(req.body)
  const group = await createGroup(req.user!, body.carId, body.variantId, body.colour)
  res.status(201).json({ id: group.id })
})

/** One group. Offers are included only for members allowed to see them. */
publicRouter.get('/groups/:id', async (req, res) => {
  const id = idParam(req.params)
  const group = await db.query.groups.findFirst({
    where: eq(groups.id, id),
    with: { car: { with: { brand: true } } },
  })
  if (!group) throw notFound('Group')
  const offered = group.minimums.map((m) => m.variantId)
  const [choices, present, events, me] = await Promise.all([
    db.query.variants.findMany({
      where: inArray(variants.id, offered),
      orderBy: asc(variants.exShowroomPaise),
    }),
    db.query.members.findMany({
      where: and(
        eq(members.groupId, id),
        inArray(members.state, ['reserved', 'paid', 'confirmed']),
      ),
      orderBy: [asc(members.createdAt), asc(members.id)],
      with: { buyer: { columns: { name: true } } },
    }),
    db.query.groupEvents.findMany({
      where: eq(groupEvents.groupId, id),
      orderBy: [asc(groupEvents.createdAt), asc(groupEvents.id)],
    }),
    req.user?.role === 'buyer'
      ? db.query.members.findFirst({
          where: and(eq(members.groupId, id), eq(members.buyerId, req.user.id)),
        })
      : undefined,
  ])
  const [payment, order] = me
    ? await Promise.all([
        db.query.payments.findFirst({
          where: eq(payments.memberId, me.id),
          orderBy: desc(payments.createdAt),
        }),
        db.query.orders.findFirst({ where: eq(orders.memberId, me.id), columns: { id: true } }),
      ])
    : []

  // Offers are only for members holding a paid token, and only once bidding has closed.
  let offers = null
  const published = Boolean(group.winningQuoteId) && !['failed', 'cancelled'].includes(group.state)
  if (published && me && ['paid', 'confirmed'].includes(me.state)) {
    const bids = await db.query.quotes.findMany({
      where: eq(quotes.groupId, id),
      orderBy: [asc(quotes.totalPaise), asc(quotes.pricedAt)],
      with: { dealer: { columns: { legalName: true } } },
    })
    offers = bids.map((q) => ({
      id: q.id,
      winner: q.status === 'won',
      dealer: q.dealer.legalName,
      perks: q.perks,
      colourNote: q.colourNote,
      deliveryDays: q.deliveryDays,
      line: q.lines.find((l) => l.variantId === me.variantId),
    }))
  }
  res.json({
    group: groupView(group),
    car: carView(group.car),
    variants: choices.map(variantView),
    offers,
    members: present.map((m) => ({
      name: mask(m.buyer.name),
      variantId: m.variantId,
      paid: m.state !== 'reserved',
      you: m.id === me?.id,
    })),
    events: events.map((e) => ({ to: e.to, reason: e.reason, at: e.createdAt })),
    me: me
      ? {
          state: me.state,
          variantId: me.variantId,
          colour: me.colour,
          orderId: order?.id ?? null,
          payment: payment ? { id: payment.id, state: payment.state } : null,
          canLeave:
            LEAVABLE.includes(group.state) && ['waitlisted', 'reserved', 'paid'].includes(me.state),
        }
      : null,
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
  const find = () =>
    db.query.payments.findFirst({
      where: and(eq(payments.id, idParam(req.params)), eq(payments.buyerId, req.user!.id)),
    })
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
      groupId: payment.groupId,
    },
  })
})
