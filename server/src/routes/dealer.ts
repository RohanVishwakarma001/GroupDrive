// The dealer area. Every query is limited to the logged-in dealer.
import { and, asc, count, desc, eq, gt, inArray, sql } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { rankQuotes, tierFor, type GroupState } from '../../../shared/rules.ts'
import { db } from '../db.ts'
import { badRequest, conflict, notFound } from '../lib/errors.ts'
import { idParam, pageOf, pageQuery, requireRole, text } from '../lib/http.ts'
import { recordId } from '../lib/ids.ts'
import { emit } from '../lib/realtime.ts'
import {
  agreements,
  brands,
  cars,
  dealerBrands,
  dealerDocuments,
  dealers,
  groups,
  interests,
  inventory,
  invitations,
  members,
  orders,
  payments,
  quotes,
  variants,
  type Dealer,
} from '../schema.ts'
import { submitQuote } from '../services/auctions.ts'
import { dealerDecision } from '../services/groups.ts'
import { updateOrder, uploadReceipt } from '../services/orders.ts'
import { carLabel, isOwnFile, orderView } from './account.ts'

export const dealerRouter = Router()
dealerRouter.use(requireRole('dealer'))
const paise = z.number().int().min(0).max(10_000_000_000)
/** Dealers can open an auction from bidding onwards. */
const VISIBLE: GroupState[] = [
  'bidding',
  'negotiation',
  'confirmation',
  'repricing',
  'dealer_decision',
  'booking',
  'completed',
  'failed',
  'cancelled',
]

/** Loads each row's car and brand, for its full name. */
const withCar = { car: { with: { brand: true } } } as const
/** The brands a dealer sells. Can be used inside another query. */
const brandsOf = (dealer: Dealer) =>
  db
    .select({ id: dealerBrands.brandId })
    .from(dealerBrands)
    .where(eq(dealerBrands.dealerId, dealer.id))

/**
 * Loads auctions together, keeping the order of the IDs. Contains only this dealer's own quote and
 * rank. Nothing here reveals other dealers, their prices or how many have bid.
 */
async function auctionSummaries(dealer: Dealer, groupIds: string[]) {
  const [visible, bids] = await Promise.all([
    db.query.groups.findMany({
      where: and(
        inArray(groups.id, groupIds),
        inArray(groups.state, VISIBLE),
        gt(groups.baseCount, 0),
      ),
      with: withCar,
    }),
    db.query.quotes.findMany({ where: inArray(quotes.groupId, groupIds) }),
  ])
  const groupOf = new Map(visible.map((g) => [g.id, g]))
  const quotesOf = Map.groupBy(bids, (q) => q.groupId)
  return groupIds.flatMap((id) => {
    const group = groupOf.get(id)
    if (!group) return []
    const all = quotesOf.get(id) ?? []
    const quote = all.find((q) => q.dealerId === dealer.id) ?? null
    const summary = {
      id: group.id,
      carName: carLabel(group.car),
      state: group.state,
      phaseEndsAt: group.phaseEndsAt,
      buyers: group.baseCount,
      confirmed: group.state === 'dealer_decision' ? group.paidCount : null,
      myStatus: quote ? quote.status : 'none',
      myTotalPaise: quote?.totalPaise ?? null,
      // The rank is shown from the final round on
      rank: quote && group.state !== 'bidding' ? rankQuotes(all).indexOf(quote) + 1 : null,
    }
    return [{ group, quote, summary }]
  })
}

/** Auctions and work waiting for the dealer. */
dealerRouter.get('/overview', async (req, res) => {
  const dealer = req.dealer!
  const invited = await db.query.invitations.findMany({
    where: eq(invitations.dealerId, dealer.id),
    orderBy: desc(invitations.createdAt),
    limit: 100,
  })
  const [found, steps, quoted, won, agreementsWaiting] = await Promise.all([
    auctionSummaries(
      dealer,
      invited.map((i) => i.groupId),
    ),
    // Orders at each step, and the dealer's share of tokens already paid out
    db
      .select({
        step: orders.step,
        count: count(),
        paidOut:
          sql`coalesce(sum(${payments.dealerPaise}) filter (where ${payments.state} = 'split'), 0)`.mapWith(
            Number,
          ),
      })
      .from(orders)
      .innerJoin(payments, eq(payments.id, orders.paymentId))
      .where(eq(orders.dealerId, dealer.id))
      .groupBy(orders.step),
    db.$count(quotes, eq(quotes.dealerId, dealer.id)),
    db.$count(quotes, and(eq(quotes.dealerId, dealer.id), eq(quotes.status, 'won'))),
    db.$count(
      agreements,
      and(eq(agreements.dealerId, dealer.id), eq(agreements.status, 'proposed')),
    ),
  ])
  res.json({
    dealer: {
      name: dealer.legalName,
      status: dealer.status,
      vendorApproved: dealer.vendorApproved,
    },
    auctions: found.map((a) => a.summary),
    agreementsWaiting,
    stats: {
      quoted,
      won,
      activeOrders: steps
        .filter((s) => !['completed', 'cancelled'].includes(s.step))
        .reduce((sum, s) => sum + s.count, 0),
      delivered: steps.find((s) => s.step === 'completed')?.count ?? 0,
      tokensPaise: steps.reduce((sum, s) => sum + s.paidOut, 0),
    },
  })
})

/** One auction with the dealer's own quote. */
dealerRouter.get('/auctions/:id', async (req, res) => {
  const dealer = req.dealer!
  const id = idParam(req.params)
  const own = and(eq(invitations.groupId, id), eq(invitations.dealerId, dealer.id))
  const invitation = await db.query.invitations.findFirst({ where: own })
  const [found] = invitation ? await auctionSummaries(dealer, [id]) : []
  if (!invitation || !found) throw notFound('Auction')
  if (!invitation.viewedAt) await db.update(invitations).set({ viewedAt: new Date() }).where(own)
  const { group, quote, summary } = found
  const { rules } = group
  const [chosen, colours] = await Promise.all([
    db.query.variants.findMany({
      where: inArray(
        variants.id,
        group.mix.map((m) => m.variantId),
      ),
    }),
    db
      .select({ variantId: members.variantId, colour: members.colour, count: count() })
      .from(members)
      .where(and(eq(members.groupId, id), inArray(members.state, ['paid', 'confirmed'])))
      .groupBy(members.variantId, members.colour),
  ])
  const tier = tierFor(group.baseCount, rules.tierSizes)
  res.json({
    auction: {
      ...summary,
      tier,
      tierSizes: rules.tierSizes.filter((s) => s <= tier),
      dropoutPercent: rules.dropoutPercent,
    },
    lines: group.mix.map((m) => {
      const v = chosen.find((x) => x.id === m.variantId)!
      return {
        variantId: m.variantId,
        name: `${v.name}, ${v.fuel} ${v.gearbox}`,
        count: m.count,
        listPaise: v.exShowroomPaise,
        minimums: group.minimums.find((x) => x.variantId === m.variantId)?.tiers ?? [],
        colours: colours
          .filter((c) => c.variantId === m.variantId)
          .map((c) => ({ colour: c.colour, count: c.count })),
      }
    }),
    quote: quote && {
      lines: quote.lines,
      perks: quote.perks,
      colourNote: quote.colourNote,
      deliveryDays: quote.deliveryDays,
      totalPaise: quote.totalPaise,
    },
  })
})
const tierSchema = z.object({ size: z.number().int().positive(), discountPaise: paise })
/** Submits or improves a quote. */
dealerRouter.put('/auctions/:id/quote', async (req, res) => {
  const body = z
    .object({
      lines: z
        .array(
          z.object({
            variantId: recordId,
            exShowroomPaise: paise.min(1),
            rtoPaise: paise,
            insurancePaise: paise,
            otherPaise: paise,
            tiers: z.array(tierSchema).min(1).max(10),
          }),
        )
        .min(1)
        .max(30),
      perks: z.string().trim().max(500).default(''),
      colourNote: z.string().trim().max(300).default(''),
      deliveryDays: z.number().int().min(1).max(365),
    })
    .parse(req.body)
  const quote = await submitQuote(req.dealer!, idParam(req.params), body)
  res.json({ totalPaise: quote.totalPaise })
})
/** Keeps the price for a smaller group, or withdraws. */
dealerRouter.post('/auctions/:id/decision', async (req, res) => {
  const { honour } = z.object({ honour: z.boolean() }).parse(req.body)
  await dealerDecision(req.dealer!, idParam(req.params), honour)
  res.json({ ok: true })
})

// ---------- Agreements ----------
/** The dealer's discount agreements. */
dealerRouter.get('/agreements', async (req, res) => {
  const found = await db.query.agreements.findMany({
    where: eq(agreements.dealerId, req.dealer!.id),
    orderBy: desc(agreements.createdAt),
    with: { car: { with: { brand: true, variants: { columns: { id: true, name: true } } } } },
  })
  res.json({
    agreements: found.map((a) => ({
      id: a.id,
      carName: carLabel(a.car),
      status: a.status,
      validUntil: a.validUntil,
      minimums: a.minimums.map((m) => ({
        tiers: m.tiers,
        variant: a.car.variants.find((v) => v.id === m.variantId)?.name ?? 'Variant',
      })),
    })),
  })
})
/** Accepts or declines an agreement. */
dealerRouter.post('/agreements/:id/answer', async (req, res) => {
  const { accept } = z.object({ accept: z.boolean() }).parse(req.body)
  const updated = await db
    .update(agreements)
    .set({ status: accept ? 'accepted' : 'declined', respondedAt: new Date() })
    .where(
      and(
        eq(agreements.id, idParam(req.params)),
        eq(agreements.dealerId, req.dealer!.id),
        eq(agreements.status, 'proposed'),
        gt(agreements.validUntil, new Date()),
      ),
    )
    .returning({ id: agreements.id })
  if (!updated.length) throw conflict('This agreement is no longer open.')
  emit('admin', 'ops.changed')
  res.json({ ok: true })
})

// ---------- Stock ----------
/** Stock for each variant of the dealer's brands. */
dealerRouter.get('/inventory', async (req, res) => {
  const sold = and(inArray(cars.brandId, brandsOf(req.dealer!)), cars.active)
  const [found, stock, interest] = await Promise.all([
    db.query.cars.findMany({
      where: sold,
      orderBy: asc(cars.name),
      with: {
        brand: true,
        variants: { where: eq(variants.active, true), orderBy: asc(variants.exShowroomPaise) },
      },
    }),
    db.query.inventory.findMany({ where: eq(inventory.dealerId, req.dealer!.id) }),
    db
      .select({ carId: interests.carId, count: count() })
      .from(interests)
      .innerJoin(cars, eq(cars.id, interests.carId))
      .where(sold)
      .groupBy(interests.carId),
  ])
  res.json({
    cars: found.map((c) => ({
      id: c.id,
      name: carLabel(c),
      interested: interest.find((i) => i.carId === c.id)?.count ?? 0,
      variants: c.variants.map((v) => {
        const s = stock.find((x) => x.variantId === v.id)
        return {
          id: v.id,
          name: `${v.name}, ${v.fuel} ${v.gearbox}`,
          listPaise: v.exShowroomPaise,
          available: s?.available ?? 0,
          leadDays: s?.leadDays ?? 0,
        }
      }),
    })),
  })
})
/** Updates stock for one variant. */
dealerRouter.put('/inventory/:id', async (req, res) => {
  const body = z
    .object({
      available: z.number().int().min(0).max(10_000),
      leadDays: z.number().int().min(0).max(365),
    })
    .parse(req.body)
  const variantId = idParam(req.params)
  const [sold] = await db
    .select({ id: variants.id })
    .from(variants)
    .innerJoin(cars, eq(cars.id, variants.carId))
    .where(and(eq(variants.id, variantId), inArray(cars.brandId, brandsOf(req.dealer!))))
  if (!sold) throw notFound('Variant')
  await db
    .insert(inventory)
    .values({ dealerId: req.dealer!.id, variantId, ...body })
    .onConflictDoUpdate({
      target: [inventory.dealerId, inventory.variantId],
      set: { ...body, updatedAt: new Date() },
    })
  res.json({ ok: true })
})

// ---------- Orders ----------
/** Orders this dealer won. */
dealerRouter.get('/orders', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const own = eq(orders.dealerId, req.dealer!.id)
  const [total, rows] = await Promise.all([
    db.$count(orders, own),
    db.query.orders.findMany({
      where: own,
      orderBy: [desc(orders.createdAt), desc(orders.id)],
      ...pageOf(page),
      with: {
        ...withCar,
        buyer: { columns: { name: true } },
        variant: { columns: { name: true } },
      },
    }),
  ])
  res.json({
    total,
    rows: rows.map((o) => ({
      id: o.id,
      buyer: o.buyer.name,
      carName: carLabel(o.car),
      variant: o.variant.name,
      colour: o.colour,
      step: o.step,
      bookBy: o.bookBy,
      expectedDelivery: o.expectedDelivery,
      totalPaise: o.price.totalPaise,
    })),
  })
})
/** One order. */
dealerRouter.get('/orders/:id', async (req, res) => {
  const { order, view } = await orderView(idParam(req.params))
  if (order.dealerId !== req.dealer!.id) throw notFound('Order')
  res.json({ order: view })
})
/** Uploads a booking receipt. */
dealerRouter.post('/orders/:id/receipt', async (req, res) => {
  const { fileId } = z.object({ fileId: recordId }).parse(req.body)
  if (!(await isOwnFile(fileId, req.user!.id))) throw badRequest('Upload the receipt again.')
  await uploadReceipt(req.dealer!, idParam(req.params), fileId)
  res.json({ ok: true })
})
/** Changes the delivery date or step. */
dealerRouter.patch('/orders/:id', async (req, res) => {
  const body = z
    .object({
      step: z.enum(['invoiced', 'registered', 'delivered']).optional(),
      expectedDelivery: z.coerce
        .date()
        .min(new Date(Date.now() - 86_400_000), 'Choose a date from today onwards.')
        .optional(),
    })
    .parse(req.body)
  await updateOrder(req.dealer!, idParam(req.params), body)
  res.json({ ok: true })
})

// ---------- Profile ----------
/** The dealership's details and documents. */
dealerRouter.get('/profile', async (req, res) => {
  const d = req.dealer!
  const [sold, documents] = await Promise.all([
    db.query.brands.findMany({
      where: inArray(brands.id, brandsOf(d)),
      orderBy: asc(brands.name),
    }),
    db.query.dealerDocuments.findMany({
      where: eq(dealerDocuments.dealerId, d.id),
      orderBy: desc(dealerDocuments.createdAt),
    }),
  ])
  res.json({
    profile: {
      legalName: d.legalName,
      gstin: d.gstin,
      phone: d.phone,
      address: d.address,
      status: d.status,
      statusReason: d.statusReason,
      vendorApproved: d.vendorApproved,
      brands: sold.map((b) => b.name),
    },
    documents: documents.map((x) => ({
      id: x.id,
      type: x.type,
      status: x.status,
      url: `/api/v1/files/${x.fileId}`,
      at: x.createdAt,
    })),
  })
})
/** Updates contact details. */
dealerRouter.patch('/profile', async (req, res) => {
  const body = z.object({ phone: text(20, 8), address: z.string().trim().max(400) }).parse(req.body)
  await db.update(dealers).set(body).where(eq(dealers.id, req.dealer!.id))
  res.json({ ok: true })
})
/** Adds a document for checking. */
dealerRouter.post('/documents', async (req, res) => {
  const body = z
    .object({ type: z.enum(['gst', 'licence', 'authorisation', 'other']), fileId: recordId })
    .parse(req.body)
  if (!(await isOwnFile(body.fileId, req.user!.id))) throw badRequest('Upload the document again.')
  await db.insert(dealerDocuments).values({ dealerId: req.dealer!.id, ...body })
  emit('admin', 'ops.changed')
  res.status(201).json({ ok: true })
})
