// The dealer area. Every query is limited to the logged-in dealer.
import { Router } from 'express'
import { z } from 'zod'
import {
  rankQuotes,
  tierFor,
  type DealRules,
  type GroupState,
  type QuoteLine,
} from '../../../shared/rules.ts'
import { badRequest, conflict, notFound } from '../lib/errors.ts'
import { idParam, objectId, PAGE_SIZE, pageQuery, requireRole, text } from '../lib/http.ts'
import { emit } from '../lib/realtime.ts'
import {
  Agreement,
  Brand,
  Car,
  DealerDocument,
  File,
  Group,
  Interest,
  Inventory,
  Invitation,
  Member,
  Order,
  Payment,
  Quote,
  Variant,
  type DealerDoc,
} from '../models.ts'
import { submitQuote } from '../services/auctions.ts'
import { dealerDecision } from '../services/groups.ts'
import { updateOrder, uploadReceipt } from '../services/orders.ts'
import { orderView } from './account.ts'

export const dealerRouter = Router()
dealerRouter.use(requireRole('dealer'))
const paise = z.number().int().min(0).max(10_000_000_000)
/** Dealers can open an auction from bidding onwards. */
const VISIBLE = [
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

/** Looks up car names for a list of IDs. */
const carNames = async (ids: unknown[]) => {
  const cars = (await Car.find({ _id: { $in: ids as string[] } })
    .populate('brand')
    .lean()) as any[]
  return (id: unknown) => {
    const car = cars.find((c) => String(c._id) === String(id))
    return car ? `${car.brand.name} ${car.name}` : 'Car'
  }
}

/**
 * Loads auctions together, keeping the order of the IDs. Contains only this dealer's own quote and
 * rank. Nothing here reveals other dealers, their prices or how many have bid.
 */
async function auctionSummaries(dealer: DealerDoc, groupIds: unknown[]) {
  const [groups, quotes] = await Promise.all([
    Group.find({
      _id: { $in: groupIds as string[] },
      state: { $in: VISIBLE as GroupState[] },
      baseCount: { $gt: 0 },
    }),
    Quote.find({ group: { $in: groupIds as string[] } }),
  ])
  const groupOf = new Map(groups.map((g) => [g.id as string, g]))
  const quotesOf = Map.groupBy(quotes, (q) => String(q.group))
  return groupIds.flatMap((id) => {
    const group = groupOf.get(String(id))
    if (!group) return []
    const all = quotesOf.get(group.id) ?? []
    const quote = all.find((q) => String(q.dealer) === dealer.id) ?? null
    const summary = {
      id: group.id as string,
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
  const invitations = await Invitation.find({ dealer: dealer._id })
    .sort({ createdAt: -1 })
    .limit(100)
  const found = await auctionSummaries(
    dealer,
    invitations.map((i) => i.group),
  )
  const name = await carNames(found.map((a) => a.group.car))
  const orders = await Order.find({ dealer: dealer._id }, 'step payment').lean()
  const won = await Quote.countDocuments({ dealer: dealer._id, status: 'won' })
  const quoted = await Quote.countDocuments({ dealer: dealer._id })
  const paidOut = await Payment.find({ _id: { $in: orders.map((o) => o.payment) }, state: 'split' })
  res.json({
    dealer: {
      name: dealer.legalName,
      status: dealer.status,
      vendorApproved: dealer.vendorApproved,
    },
    auctions: found.map((a) => ({ ...a.summary, carName: name(a.group.car) })),
    agreementsWaiting: await Agreement.countDocuments({ dealer: dealer._id, status: 'proposed' }),
    stats: {
      quoted,
      won,
      activeOrders: orders.filter((o) => !['completed', 'cancelled'].includes(o.step)).length,
      delivered: orders.filter((o) => o.step === 'completed').length,
      tokensPaise: paidOut.reduce((s, p) => s + p.dealerPaise, 0),
    },
  })
})

/** One auction with the dealer's own quote. */
dealerRouter.get('/auctions/:id', async (req, res) => {
  const dealer = req.dealer!
  const id = idParam(req.params)
  const invitation = await Invitation.findOne({ group: id, dealer: dealer._id })
  const [found] = invitation ? await auctionSummaries(dealer, [id]) : []
  if (!invitation || !found) throw notFound('Auction')
  if (!invitation.viewedAt)
    await Invitation.updateOne({ _id: invitation._id }, { $set: { viewedAt: new Date() } })
  const { group, quote, summary } = found
  const rules = group.rules as DealRules
  const variants = await Variant.find({ _id: { $in: group.mix.map((m) => m.variantId) } }).lean()
  const colours = await Member.aggregate<{
    _id: { variant: unknown; colour: string }
    count: number
  }>([
    { $match: { group: group._id, state: { $in: ['paid', 'confirmed'] } } },
    { $group: { _id: { variant: '$variant', colour: '$colour' }, count: { $sum: 1 } } },
  ])
  const tier = tierFor(group.baseCount, rules.tierSizes)
  res.json({
    auction: {
      ...summary,
      carName: (await carNames([group.car]))(group.car),
      tier,
      tierSizes: rules.tierSizes.filter((s) => s <= tier),
      dropoutPercent: rules.dropoutPercent,
    },
    lines: group.mix.map((m) => {
      const v = variants.find((x) => String(x._id) === m.variantId)!
      return {
        variantId: m.variantId,
        name: `${v.name}, ${v.fuel} ${v.gearbox}`,
        count: m.count,
        listPaise: v.exShowroomPaise,
        minimums: group.toObject().minimums.find((x) => x.variantId === m.variantId)?.tiers ?? [],
        colours: colours
          .filter((c) => String(c._id.variant) === m.variantId)
          .map((c) => ({ colour: c._id.colour, count: c.count })),
      }
    }),
    quote: quote && {
      lines: quote.toObject().lines as unknown as QuoteLine[],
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
            variantId: objectId,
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
  const agreements = await Agreement.find({ dealer: req.dealer!._id }).sort({ createdAt: -1 })
  const name = await carNames(agreements.map((a) => a.car))
  const variants = await Variant.find({
    _id: { $in: agreements.flatMap((a) => a.minimums.map((m) => m.variantId)) },
  }).lean()
  res.json({
    agreements: agreements.map((a) => ({
      id: a.id,
      carName: name(a.car),
      status: a.status,
      validUntil: a.validUntil,
      minimums: a.toObject().minimums.map((m) => ({
        tiers: m.tiers,
        variant: variants.find((v) => String(v._id) === m.variantId)?.name ?? 'Variant',
      })),
    })),
  })
})
/** Accepts or declines an agreement. */
dealerRouter.post('/agreements/:id/answer', async (req, res) => {
  const { accept } = z.object({ accept: z.boolean() }).parse(req.body)
  const updated = await Agreement.findOneAndUpdate(
    {
      _id: idParam(req.params),
      dealer: req.dealer!._id,
      status: 'proposed',
      validUntil: { $gt: new Date() },
    },
    { $set: { status: accept ? 'accepted' : 'declined', respondedAt: new Date() } },
  )
  if (!updated) throw conflict('This agreement is no longer open.')
  emit('admin', 'ops.changed')
  res.json({ ok: true })
})

// ---------- Stock ----------
/** Stock for each variant of the dealer's brands. */
dealerRouter.get('/inventory', async (req, res) => {
  const cars = (await Car.find({ brand: { $in: req.dealer!.brands }, active: true })
    .populate('brand')
    .lean()) as any[]
  const variants = await Variant.find({ car: { $in: cars.map((c) => c._id) }, active: true }).lean()
  const stock = await Inventory.find({ dealer: req.dealer!._id }).lean()
  const interest = await Interest.aggregate<{ _id: unknown; count: number }>([
    { $match: { car: { $in: cars.map((c) => c._id) } } },
    { $group: { _id: '$car', count: { $sum: 1 } } },
  ])
  res.json({
    cars: cars.map((c) => ({
      id: String(c._id),
      name: `${c.brand.name} ${c.name}`,
      interested: interest.find((i) => String(i._id) === String(c._id))?.count ?? 0,
      variants: variants
        .filter((v) => String(v.car) === String(c._id))
        .map((v) => {
          const s = stock.find((x) => String(x.variant) === String(v._id))
          return {
            id: String(v._id),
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
  const variant = await Variant.findById(idParam(req.params))
  const car =
    variant && (await Car.findOne({ _id: variant.car, brand: { $in: req.dealer!.brands } }))
  if (!car) throw notFound('Variant')
  await Inventory.updateOne(
    { dealer: req.dealer!._id, variant: variant!._id },
    { $set: body },
    { upsert: true },
  )
  res.json({ ok: true })
})

// ---------- Orders ----------
/** Orders this dealer won. */
dealerRouter.get('/orders', async (req, res) => {
  const { page } = pageQuery.parse(req.query)
  const total = await Order.countDocuments({ dealer: req.dealer!._id })
  const orders = await Order.find({ dealer: req.dealer!._id })
    .sort({ createdAt: -1 })
    .skip((page - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE)
    .populate('buyer', 'name')
    .populate('variant', 'name')
    .lean()
  const name = await carNames(orders.map((o) => o.car))
  res.json({
    total,
    rows: orders.map((o: any) => ({
      id: String(o._id),
      buyer: o.buyer.name,
      carName: name(o.car),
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
  if (String(order.dealer) !== req.dealer!.id) throw notFound('Order')
  res.json({ order: view })
})
/** Uploads a booking receipt. */
dealerRouter.post('/orders/:id/receipt', async (req, res) => {
  const { fileId } = z.object({ fileId: objectId }).parse(req.body)
  if (!(await File.exists({ _id: fileId, uploadedBy: req.user!._id })))
    throw badRequest('Upload the receipt again.')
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
  const [brands, documents] = await Promise.all([
    Brand.find({ _id: { $in: d.brands } }),
    DealerDocument.find({ dealer: d._id }).sort({ createdAt: -1 }),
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
      brands: brands.map((b) => b.name),
    },
    documents: documents.map((x) => ({
      id: x.id,
      type: x.type,
      status: x.status,
      url: `/api/v1/files/${x.file}`,
      at: x.createdAt,
    })),
  })
})
/** Updates contact details. */
dealerRouter.patch('/profile', async (req, res) => {
  const body = z.object({ phone: text(20, 8), address: z.string().trim().max(400) }).parse(req.body)
  req.dealer!.set(body)
  await req.dealer!.save()
  res.json({ ok: true })
})
/** Adds a document for checking. */
dealerRouter.post('/documents', async (req, res) => {
  const body = z
    .object({ type: z.enum(['gst', 'licence', 'authorisation', 'other']), fileId: objectId })
    .parse(req.body)
  if (!(await File.exists({ _id: body.fileId, uploadedBy: req.user!._id })))
    throw badRequest('Upload the document again.')
  await DealerDocument.create({ dealer: req.dealer!._id, type: body.type, file: body.fileId })
  emit('admin', 'ops.changed')
  res.status(201).json({ ok: true })
})
