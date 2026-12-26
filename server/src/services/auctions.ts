// Dealer quotes and ranking.
import { quoteTotal, tierFor, validateQuote, type QuoteLine } from '../../../shared/rules.ts'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db, transaction } from '../db.ts'
import { AppError, conflict, notFound } from '../lib/errors.ts'
import { emit } from '../lib/realtime.ts'
import { groups, invitations, quoteRevisions, quotes, variants, type Dealer } from '../schema.ts'

/** What a dealer sends when quoting. */
export interface QuoteInput {
  lines: QuoteLine[]
  perks: string
  colourNote: string
  deliveryDays: number
}

/** Saves a new quote or improves one. Every version is kept for later checks. */
export const submitQuote = (dealer: Dealer, groupId: string, input: QuoteInput) =>
  transaction(async (tx) => {
    // Locking the group makes a last-second bid and the closing of the auction run one after the other
    const [found] = await tx.db
      .select({ group: groups })
      .from(groups)
      .innerJoin(
        invitations,
        and(eq(invitations.groupId, groups.id), eq(invitations.dealerId, dealer.id)),
      )
      .where(eq(groups.id, groupId))
      .for('update', { of: groups })
    if (!found) throw notFound('Auction')
    const { group } = found
    if (dealer.status !== 'verified' || !dealer.vendorApproved)
      throw conflict('Your dealership is not currently approved to quote.')
    if (!['bidding', 'negotiation'].includes(group.state) || group.phaseEndsAt! <= new Date())
      throw conflict('Bidding for this group has closed.', 'bidding_closed')

    const { rules, mix } = group
    const tier = tierFor(group.baseCount, rules.tierSizes)
    const existing = await tx.db.query.quotes.findFirst({
      where: and(eq(quotes.groupId, group.id), eq(quotes.dealerId, dealer.id)),
    })
    const finalRound = group.state === 'negotiation'
    if (finalRound && !existing)
      throw conflict('Only dealers who submitted a sealed quote can take part in the final round.')

    const chosen = await tx.db.query.variants.findMany({
      where: inArray(
        variants.id,
        mix.map((m) => m.variantId),
      ),
    })
    const problems = validateQuote({
      lines: input.lines,
      mix,
      tier,
      tierSizes: rules.tierSizes,
      minimums: group.minimums,
      listPrices: Object.fromEntries(chosen.map((v) => [v.id, v.exShowroomPaise])),
      previous: finalRound ? existing!.lines : undefined,
    })
    if (problems.length) throw new AppError(400, 'invalid_quote', problems.join(' '))

    const totalPaise = quoteTotal(input.lines, mix, tier)
    if (finalRound && input.deliveryDays > existing!.deliveryDays)
      throw conflict('Delivery time can only get shorter in the final round.')
    // Ties go to whoever reached the price first, so the time only changes with the price.
    const pricedAt = existing?.totalPaise === totalPaise ? existing.pricedAt : new Date()
    const values = { ...input, totalPaise, pricedAt }
    const [quote] = await tx.db
      .insert(quotes)
      .values({ groupId: group.id, dealerId: dealer.id, ...values })
      .onConflictDoUpdate({
        target: [quotes.groupId, quotes.dealerId],
        set: { ...values, updatedAt: new Date() },
      })
      .returning()
    await tx.db
      .insert(quoteRevisions)
      .values({ quoteId: quote!.id, round: group.state, copy: { ...input, totalPaise } })
    await tx.db
      .update(groups)
      .set({ version: sql`${groups.version} + 1` })
      .where(eq(groups.id, group.id))
    tx.after(async () => {
      emit('admin', 'ops.changed')
      // Ranks are shared only in the final round. Sealed bids must not be announced.
      if (finalRound)
        for (const i of await db.query.invitations.findMany({
          where: eq(invitations.groupId, group.id),
        }))
          emit(`dealer:${i.dealerId}`, 'auction.changed', { id: group.id })
    })
    return quote!
  })
