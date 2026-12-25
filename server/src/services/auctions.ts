// Dealer quotes and ranking.
import {
  quoteTotal,
  rankQuotes,
  tierFor,
  validateQuote,
  type DealRules,
  type MixEntry,
  type QuoteLine,
  type VariantMinimum,
} from '../../../shared/rules.ts'
import { transaction } from '../db.ts'
import { AppError, conflict, notFound } from '../lib/errors.ts'
import { emit } from '../lib/realtime.ts'
import { Group, Invitation, Quote, QuoteRevision, Variant, type DealerDoc } from '../models.ts'

/** What a dealer sends when quoting. */
export interface QuoteInput {
  lines: QuoteLine[]
  perks: string
  colourNote: string
  deliveryDays: number
}

/** Saves a new quote or improves one. Every version is kept for later checks. */
export const submitQuote = (dealer: DealerDoc, groupId: string, input: QuoteInput) =>
  transaction(async (session, after) => {
    const group = await Group.findById(groupId).session(session)
    const invited =
      group && (await Invitation.exists({ group: group._id, dealer: dealer._id }).session(session))
    if (!group || !invited) throw notFound('Auction')
    if (dealer.status !== 'verified' || !dealer.vendorApproved)
      throw conflict('Your dealership is not currently approved to quote.')
    if (!['bidding', 'negotiation'].includes(group.state) || group.phaseEndsAt! <= new Date())
      throw conflict('Bidding for this group has closed.', 'bidding_closed')

    const rules = group.rules as DealRules
    const mix = group.mix.map((m) => ({ variantId: m.variantId!, count: m.count! })) as MixEntry[]
    const tier = tierFor(group.baseCount, rules.tierSizes)
    const existing = await Quote.findOne({ group: group._id, dealer: dealer._id }).session(session)
    const finalRound = group.state === 'negotiation'
    if (finalRound && !existing)
      throw conflict('Only dealers who submitted a sealed quote can take part in the final round.')

    const variants = await Variant.find({ _id: { $in: mix.map((m) => m.variantId) } }).session(
      session,
    )
    const problems = validateQuote({
      lines: input.lines,
      mix,
      tier,
      tierSizes: rules.tierSizes,
      minimums: group.toObject().minimums as unknown as VariantMinimum[],
      listPrices: Object.fromEntries(variants.map((v) => [v.id, v.exShowroomPaise])),
      previous: finalRound ? (existing!.toObject().lines as unknown as QuoteLine[]) : undefined,
    })
    if (problems.length) throw new AppError(400, 'invalid_quote', problems.join(' '))

    const totalPaise = quoteTotal(input.lines, mix, tier)
    if (finalRound && input.deliveryDays > existing!.deliveryDays)
      throw conflict('Delivery time can only get shorter in the final round.')
    const quote = existing ?? new Quote({ group: group._id, dealer: dealer._id })
    // Ties go to whoever reached the price first, so the time only changes with the price.
    if (quote.totalPaise !== totalPaise) quote.pricedAt = new Date()
    quote.set({ ...input, totalPaise })
    await quote.save({ session })
    await QuoteRevision.create(
      [
        {
          quote: quote._id,
          group: group._id,
          dealer: dealer._id,
          round: group.state,
          copy: { ...input, totalPaise },
        },
      ],
      { session },
    )
    // Saving the group makes a last-second bid and the closing of the auction run one after the other.
    group.version += 1
    await group.save({ session })
    after(async () => {
      emit('admin', 'ops.changed')
      // Ranks are shared only in the final round. Sealed bids must not be announced.
      if (finalRound)
        for (const i of await Invitation.find({ group: group._id }))
          emit(`dealer:${i.dealer}`, 'auction.changed', { id: group.id })
    })
    return quote
  })

/** A dealer's own rank, shown from the final round on. Never reveals other dealers or prices. */
export async function rankOf(groupId: unknown, dealer: DealerDoc): Promise<number | null> {
  const quotes = rankQuotes(await Quote.find({ group: groupId as string }))
  const index = quotes.findIndex((q) => String(q.dealer) === dealer.id)
  return index < 0 ? null : index + 1
}
