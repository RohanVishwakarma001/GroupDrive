// The life of a group: joining, paying, bidding, confirming and ending.
// This is the only file that changes a group's stage.
import {
  JOINABLE,
  LEAVABLE,
  PAYABLE,
  TIMED,
  discountAt,
  formatRupees,
  onRoadPrice,
  rankQuotes,
  resolveConfirmation,
  tierFor,
  type DealRules,
  type GroupState,
} from '../../../shared/rules.ts'
import { and, asc, eq, gt, inArray, isNull, lte, ne, notInArray, sql } from 'drizzle-orm'
import { db, isDuplicate, transaction, type Tx } from '../db.ts'
import { clearCache } from '../lib/cache.ts'
import { badRequest, conflict, notFound } from '../lib/errors.ts'
import { emit } from '../lib/realtime.ts'
import {
  agreements,
  cars,
  dealerBrands,
  dealers,
  groupEvents,
  groups,
  invitations,
  members,
  orders,
  payments,
  quotes,
  users,
  variants,
  type Dealer,
  type Group,
  type Member,
  type User,
} from '../schema.ts'
import { notify, notifyAdmins } from './notify.ts'
import { startRefund } from './payments.ts'
import { getRules } from './settings.ts'

const HOUR = 3_600_000
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR)
/** Payments made just before the deadline may be confirmed by the gateway shortly after it. */
const PAYMENT_GRACE_MS = 5 * 60_000
/** Always use the group's own rules, not the current defaults. */
const rulesOf = (group: Group): DealRules => group.rules
const linkTo = (group: Group) => `/groups/${group.id}`

/**
 * Loads a group and locks it until the transaction ends, so changes to one group run one after
 * another. Everything that changes a group, its members or its quotes must start here.
 */
async function lockGroup(tx: Tx, id: string): Promise<Group> {
  const [group] = await tx.db.select().from(groups).where(eq(groups.id, id)).for('update')
  if (!group) throw notFound('Group')
  return group
}
/** Saves a group that lockGroup returned. */
async function save(tx: Tx, group: Group) {
  group.version += 1
  const { id, createdAt: _created, updatedAt: _updated, ...values } = group
  await tx.db.update(groups).set(values).where(eq(groups.id, id))
  tx.after(async () => {
    // First clear the cache, because the event makes browsers load the group again
    await clearCache()
    emit(`group:${group.id}`, 'group.changed', { id: group.id, version: group.version })
    emit('admin', 'ops.changed')
  })
}

/** Moves a group to its next stage, records why, and tells everyone watching. */
async function moveTo(
  tx: Tx,
  group: Group,
  to: GroupState,
  endsAt: Date | null,
  reason = '',
  actor?: User,
) {
  await tx.db
    .insert(groupEvents)
    .values({ groupId: group.id, from: group.state, to, reason, actorId: actor?.id })
  group.state = to
  group.phaseEndsAt = endsAt
  group.remindedAt = null
  await save(tx, group)
  tx.after(async () => {
    const invited = await db.query.invitations.findMany({
      where: eq(invitations.groupId, group.id),
    })
    for (const i of invited) emit(`dealer:${i.dealerId}`, 'auction.changed', { id: group.id })
  })
}

/** Members in the given states, earliest first. */
const membersIn = (tx: Tx, group: Group, states: Member['state'][]) =>
  tx.db
    .select()
    .from(members)
    .where(and(eq(members.groupId, group.id), inArray(members.state, states)))
    .orderBy(asc(members.createdAt), asc(members.id))
/** Changes a member in the database and in memory. */
async function setMember(tx: Tx, member: Member, values: Partial<Member>) {
  await tx.db.update(members).set(values).where(eq(members.id, member.id))
  Object.assign(member, values)
}
/** Does this buyer hold a paid token in any group? */
const holdsToken = async (tx: Tx, buyerId: string) =>
  (await tx.db.$count(members, and(eq(members.buyerId, buyerId), members.holdsToken))) > 0
/** Locks a buyer, so joining and paying in different groups at once can't pass the limits. */
const lockBuyer = async (tx: Tx, id: string) =>
  (await tx.db.select().from(users).where(eq(users.id, id)).for('update'))[0]!
/** The logins of all invited dealers, for sending alerts. */
const dealerUsers = async (tx: Tx, group: Group) => {
  const invited = await tx.db
    .select({ userId: dealers.userId })
    .from(invitations)
    .innerJoin(dealers, eq(dealers.id, invitations.dealerId))
    .where(eq(invitations.groupId, group.id))
  return invited.map((d) => d.userId)
}
/** Dealers must be verified, and approved by the gateway to receive money. */
const canBePaid = and(eq(dealers.status, 'verified'), dealers.vendorApproved)
/** Dealers who sell the brand in this city and can be paid. */
const eligibleDealers = (tx: Tx, brandId: string, city: string) =>
  tx.db
    .select({ id: dealers.id })
    .from(dealers)
    .innerJoin(dealerBrands, eq(dealerBrands.dealerId, dealers.id))
    .where(and(eq(dealerBrands.brandId, brandId), eq(dealers.city, city), canBePaid))

// ---------- Joining and leaving ----------

/** For each car, the accepted agreement with the best minimum discounts, from a dealer who can be paid. */
export async function findAgreements(carIds: string[], city: string) {
  const usable = await db
    .select({ agreement: agreements })
    .from(agreements)
    .innerJoin(dealers, eq(dealers.id, agreements.dealerId))
    .where(
      and(
        inArray(agreements.carId, carIds),
        eq(agreements.city, city),
        eq(agreements.status, 'accepted'),
        gt(agreements.validUntil, new Date()),
        canBePaid,
      ),
    )
    .orderBy(agreements.id)
  type Agreement = (typeof usable)[number]['agreement']
  const worth = (a: Agreement) =>
    a.minimums.reduce((sum, m) => sum + (m.tiers.at(-1)?.discountPaise ?? 0), 0) /
    (a.minimums.length || 1)
  const best = new Map<string, Agreement>()
  for (const { agreement } of usable) {
    const current = best.get(agreement.carId)
    if (!current || worth(agreement) > worth(current)) best.set(agreement.carId, agreement)
  }
  return best
}
/** The best usable agreement for one car, or null. */
export const findAgreement = async (carId: string, city: string) =>
  (await findAgreements([carId], city)).get(carId) ?? null

/** Reserves a place, or a waitlist place when the group is full. Must run inside a transaction. */
async function takeSeat(tx: Tx, group: Group, buyer: User, variantId: string, colour: string) {
  const rules = rulesOf(group)
  if (!buyer.name || !buyer.adultConfirmedAt || !buyer.termsAcceptedAt)
    throw badRequest('Complete your profile before joining a group.', 'profile_incomplete')
  if (!JOINABLE.includes(group.state) || group.phaseEndsAt! <= new Date())
    throw conflict('This group is no longer accepting members.', 'group_closed')
  if (!group.minimums.some((m) => m.variantId === variantId))
    throw badRequest('Choose one of the variants offered in this group.')
  const variant = await tx.db.query.variants.findFirst({
    where: and(eq(variants.id, variantId), eq(variants.carId, group.carId), variants.active),
  })
  if (!variant) throw badRequest('That variant is not available.')
  if (colour !== 'Any colour' && !variant.colours.includes(colour))
    throw badRequest('That colour is not available for this variant.')

  const { status, activeReservations } = await lockBuyer(tx, buyer.id)
  if (status !== 'active') throw conflict('This account can no longer join groups.')
  const existing = await tx.db.query.members.findFirst({
    where: and(eq(members.groupId, group.id), eq(members.buyerId, buyer.id)),
  })
  if (existing && ['waitlisted', 'reserved', 'paid', 'confirmed'].includes(existing.state))
    throw conflict('You are already in this group.', 'already_joined')
  if (await holdsToken(tx, buyer.id))
    throw conflict(
      'You already have a paid token in another group. Leave that group first.',
      'token_held',
    )
  if (activeReservations >= rules.maxReservations)
    throw conflict(
      `You can reserve a place in up to ${rules.maxReservations} groups. Leave one to join this one.`,
      'reservation_limit',
    )
  await tx.db
    .update(users)
    .set({ activeReservations: activeReservations + 1 })
    .where(eq(users.id, buyer.id))

  let state: Member['state']
  if (group.waitlistCount === 0 && group.reservedCount < rules.maxBuyers) {
    state = 'reserved'
    group.reservedCount += 1
  } else if (group.waitlistCount < rules.waitlistMax) {
    state = 'waitlisted'
    group.waitlistCount += 1
  } else throw conflict('This group and its waitlist are full.', 'group_full')

  const seat = { variantId, colour, state, confirmedAt: null, contactConsentAt: null }
  if (existing) await setMember(tx, existing, seat)
  else await tx.db.insert(members).values({ groupId: group.id, buyerId: buyer.id, ...seat })
  if (group.state === 'open' && group.reservedCount >= rules.minBuyers) await openPayment(tx, group)
  else await save(tx, group)
  return { state }
}

/** Starts a group and gives its creator the first place. Only one open group per car and city is allowed. */
export async function createGroup(buyer: User, carId: string, variantId: string, colour: string) {
  const car = await db.query.cars.findFirst({ where: and(eq(cars.id, carId), cars.active) })
  if (!car) throw notFound('Car')
  const agreement = await findAgreement(car.id, 'Dehradun')
  if (!agreement)
    throw conflict(
      'No dealer has agreed a group discount for this car yet. Register your interest instead.',
      'not_group_ready',
    )
  const rules = await getRules()
  try {
    return await transaction(async (tx) => {
      const [created] = await tx.db
        .insert(groups)
        .values({
          carId: car.id,
          city: agreement.city,
          creatorId: buyer.id,
          agreementId: agreement.id,
          rules,
          minimums: agreement.minimums,
          phaseEndsAt: inHours(rules.openDays * 24),
        })
        .returning()
      const group = created!
      await tx.db
        .insert(groupEvents)
        .values({ groupId: group.id, to: 'open', reason: 'Group started', actorId: buyer.id })
      await takeSeat(tx, group, buyer, variantId, colour)
      return group
    })
  } catch (error) {
    if (isDuplicate(error))
      throw conflict('A group for this car is already open. Join that one instead.', 'group_exists')
    throw error
  }
}

/** Adds a buyer to an existing group. */
export const joinGroup = (buyer: User, groupId: string, variantId: string, colour: string) =>
  transaction(async (tx) => {
    return takeSeat(tx, await lockGroup(tx, groupId), buyer, variantId, colour)
  })

/** Leaves before an offer is published. A paid token is refunded in full. */
export const leaveGroup = (buyer: User, groupId: string) =>
  transaction(async (tx) => {
    const group = await lockGroup(tx, groupId)
    const member = await tx.db.query.members.findFirst({
      where: and(
        eq(members.groupId, group.id),
        eq(members.buyerId, buyer.id),
        inArray(members.state, ['waitlisted', 'reserved', 'paid']),
      ),
    })
    if (!member) throw conflict('You are not in this group.')
    if (!LEAVABLE.includes(group.state))
      throw conflict('The offer has been published. Confirm it or opt out instead.', 'use_opt_out')
    if (member.state === 'waitlisted') group.waitlistCount -= 1
    else group.reservedCount -= 1
    if (member.state === 'paid') {
      group.paidCount -= 1
      await refundMember(tx, member, 'left', 'Left the group')
    } else await releaseReservation(tx, member, 'left')
    if (JOINABLE.includes(group.state)) await promoteWaitlist(tx, group)
    else if (group.paidCount === 0) return void (await failGroup(tx, group, 'Every member left'))
    await save(tx, group)
  })

/** Ends a free reservation and gives it back to the buyer to use elsewhere. */
async function releaseReservation(tx: Tx, member: Member, state: 'left' | 'released' | 'paid') {
  await setMember(tx, member, { state, holdsToken: state === 'paid' })
  await tx.db
    .update(users)
    .set({ activeReservations: sql`${users.activeReservations} - 1` })
    .where(and(eq(users.id, member.buyerId), gt(users.activeReservations, 0)))
}

/** The token a member has paid and that is still held. */
const heldPayment = (tx: Tx, member: Member) =>
  tx.db.query.payments.findFirst({
    where: and(eq(payments.memberId, member.id), eq(payments.state, 'paid')),
    orderBy: asc(payments.createdAt),
  })
/** Ends a paid place and refunds the token in full. */
async function refundMember(
  tx: Tx,
  member: Member,
  state: 'left' | 'opted_out' | 'refunded',
  reason: string,
) {
  const payment = await heldPayment(tx, member)
  if (payment) await startRefund(tx, payment, reason)
  await setMember(tx, member, { state, holdsToken: false })
}

/** Moves waiting buyers into free places, longest wait first. */
async function promoteWaitlist(tx: Tx, group: Group) {
  const rules = rulesOf(group)
  while (group.waitlistCount > 0 && group.reservedCount < rules.maxBuyers) {
    const next = await tx.db.query.members.findFirst({
      where: and(eq(members.groupId, group.id), eq(members.state, 'waitlisted')),
      orderBy: [asc(members.updatedAt), asc(members.id)],
    })
    if (!next) break
    await setMember(tx, next, { state: 'reserved' })
    group.waitlistCount -= 1
    group.reservedCount += 1
    const pay = PAYABLE.includes(group.state)
    await notify(tx, [next.buyerId], {
      key: `promoted:${group.id}:${group.version}`,
      title: pay ? 'A place opened up: pay your token to keep it' : 'You have a place in the group',
      body: 'You have moved from the waitlist into the group.',
      link: linkTo(group),
      sms: pay,
    })
  }
}

/** Removes members who have not paid. They were never charged. */
async function releaseUnpaid(tx: Tx, group: Group, states: Member['state'][]) {
  for (const member of await membersIn(tx, group, states)) {
    if (member.state === 'waitlisted') group.waitlistCount -= 1
    else group.reservedCount -= 1
    await releaseReservation(tx, member, 'released')
    await notify(tx, [member.buyerId], {
      key: `released:${group.id}:${group.version}`,
      title: 'Your free reservation has ended',
      body: 'The payment window closed before you paid a token. You have not been charged.',
      link: linkTo(group),
    })
  }
}

// ---------- Payment phase ----------

/** Opens the payment window and invites the dealers. */
async function openPayment(tx: Tx, group: Group) {
  const rules = rulesOf(group)
  const car = await tx.db.query.cars.findFirst({ where: eq(cars.id, group.carId) })
  // Money may only be collected once every dealer who could receive it is approved by the gateway.
  const eligible = await eligibleDealers(tx, car!.brandId, group.city)
  if (!eligible.length) return failGroup(tx, group, 'No approved dealer is available')
  await tx.db
    .insert(invitations)
    .values(eligible.map((d) => ({ groupId: group.id, dealerId: d.id })))
  await moveTo(tx, group, 'payment', inHours(rules.paymentHours), 'Minimum group size reached')
  const reserved = await membersIn(tx, group, ['reserved'])
  await notify(
    tx,
    reserved.map((m) => m.buyerId),
    {
      key: `pay:${group.id}`,
      title: `Your group is on: pay your token within ${rules.paymentHours} hours`,
      body: `Pay the refundable ${formatRupees(rules.tokenPaise)} token to keep your place.`,
      link: linkTo(group),
      sms: true,
    },
  )
}

/** Called by the payment service once a token is confirmed. Returns false if it can't be used. */
export async function acceptToken(tx: Tx, groupId: string, memberId: string): Promise<boolean> {
  const group = await lockGroup(tx, groupId)
  const member = await tx.db.query.members.findFirst({ where: eq(members.id, memberId) })
  if (!member || member.state !== 'reserved' || !PAYABLE.includes(group.state)) return false
  await lockBuyer(tx, member.buyerId)
  if (await holdsToken(tx, member.buyerId)) return false
  await releaseReservation(tx, member, 'paid')
  group.paidCount += 1
  await notify(tx, [member.buyerId], {
    key: `paid:${member.id}:${group.version}`,
    title: 'Token received',
    body: 'Your place is secured. You can leave for a full refund until you confirm a dealer offer.',
    link: linkTo(group),
  })

  // One paid token at a time, so other free reservations end.
  const elsewhere = await tx.db
    .select({ id: members.id, groupId: members.groupId })
    .from(members)
    .where(
      and(
        eq(members.buyerId, member.buyerId),
        ne(members.id, member.id),
        inArray(members.state, ['reserved', 'waitlisted']),
      ),
    )
    .orderBy(members.groupId)
  for (const { id, groupId: otherId } of elsewhere) {
    const otherGroup = await lockGroup(tx, otherId)
    // Read again now that the group is locked, because the waitlist may have moved
    const other = await tx.db.query.members.findFirst({
      where: and(eq(members.id, id), inArray(members.state, ['reserved', 'waitlisted'])),
    })
    if (!other) continue
    if (other.state === 'waitlisted') otherGroup.waitlistCount -= 1
    else otherGroup.reservedCount -= 1
    await releaseReservation(tx, other, 'released')
    await promoteWaitlist(tx, otherGroup)
    await save(tx, otherGroup)
  }

  const rules = rulesOf(group)
  if (
    group.paidCount >= rules.maxBuyers ||
    (group.state === 'extended' && group.paidCount >= rules.minBuyers)
  )
    await startBidding(tx, group)
  else await save(tx, group)
  return true
}

// ---------- Auction ----------

/** Locks the member list and the variants chosen, then invites sealed quotes. */
async function startBidding(tx: Tx, group: Group) {
  const rules = rulesOf(group)
  await releaseUnpaid(tx, group, ['reserved', 'waitlisted'])
  const paid = await membersIn(tx, group, ['paid'])
  const byVariant = Map.groupBy(paid, (m) => m.variantId)
  group.mix = [...byVariant].map(([variantId, found]) => ({ variantId, count: found.length }))
  group.baseCount = paid.length
  group.tier = tierFor(paid.length, rules.tierSizes)
  await moveTo(tx, group, 'bidding', inHours(rules.biddingHours), `${paid.length} tokens paid`)
  await notify(
    tx,
    paid.map((m) => m.buyerId),
    {
      key: `bidding:${group.id}`,
      title: 'Dealers are now bidding for your group',
      body: 'We will send you the best offer when bidding closes.',
      link: linkTo(group),
    },
  )
  await notify(tx, await dealerUsers(tx, group), {
    key: `invite:${group.id}`,
    title: `New group auction: ${paid.length} buyers`,
    body: `Submit your sealed quote within ${rules.biddingHours} hours.`,
    link: `/dealer/auctions/${group.id}`,
    sms: true,
  })
}

/** Two or more quotes go to a final round, one goes straight to buyers, and none extends bidding once. */
async function endBidding(tx: Tx, group: Group) {
  const rules = rulesOf(group)
  const bids = await tx.db.$count(quotes, eq(quotes.groupId, group.id))
  if (bids >= 2) {
    await moveTo(tx, group, 'negotiation', inHours(rules.negotiationHours), 'Sealed bidding closed')
    await notify(tx, await dealerUsers(tx, group), {
      key: `final:${group.id}`,
      title: 'Final round open: see your rank',
      body: `You can lower your quote once more within ${rules.negotiationHours} hours.`,
      link: `/dealer/auctions/${group.id}`,
      sms: true,
    })
  } else if (bids === 1) await publishOffer(tx, group)
  else if (!group.bidExtended) {
    group.bidExtended = true
    await moveTo(
      tx,
      group,
      'bidding',
      inHours(rules.bidExtensionHours),
      'No bids yet; extended once',
    )
    await notify(tx, await dealerUsers(tx, group), {
      key: `extended:${group.id}`,
      title: 'Last chance to quote for this group',
      body: `Bidding is open for ${rules.bidExtensionHours} more hours.`,
      link: `/dealer/auctions/${group.id}`,
      sms: true,
    })
  } else await failGroup(tx, group, 'No dealer made an offer')
}

/** Picks the lowest total and asks every paid member to answer. */
async function publishOffer(tx: Tx, group: Group) {
  const rules = rulesOf(group)
  const bids = await tx.db.query.quotes.findMany({
    where: eq(quotes.groupId, group.id),
    with: { dealer: true },
  })
  const winner = rankQuotes(bids)[0]!
  group.winningQuoteId = winner.id
  group.bidCount = bids.length
  await tx.db
    .update(quotes)
    .set({
      status: sql`case when ${quotes.id} = ${winner.id} then 'won' else 'lost' end::quote_status`,
    })
    .where(eq(quotes.groupId, group.id))
  for (const { dealer, ...quote } of bids) {
    await notify(
      tx,
      [dealer.userId],
      quote.id === winner.id
        ? {
            key: `won:${group.id}`,
            title: 'Your quote won',
            body: `Buyers now have ${rules.confirmationHours} hours to confirm.`,
            link: `/dealer/auctions/${group.id}`,
          }
        : {
            key: `lost:${group.id}`,
            title: 'Another quote won this group',
            link: `/dealer/auctions/${group.id}`,
          },
    )
  }
  await moveTo(
    tx,
    group,
    'confirmation',
    inHours(rules.confirmationHours),
    bids.length === 1 ? 'One dealer bid' : `Best of ${bids.length} bids`,
  )
  const paid = await membersIn(tx, group, ['paid'])
  await notify(
    tx,
    paid.map((m) => m.buyerId),
    {
      key: `offer:${group.id}`,
      title: `Your offer is ready: confirm within ${rules.confirmationHours} hours`,
      body: 'If you do not respond, you will be opted out and your token refunded.',
      link: linkTo(group),
      sms: true,
    },
  )
}

// ---------- Confirmation ----------

/** A buyer accepts the offer and agrees to share contact details with the dealer. */
export const confirmOffer = (buyer: User, groupId: string) =>
  transaction(async (tx) => {
    const { group, member } = await openOffer(tx, buyer, groupId)
    const now = new Date()
    await setMember(tx, member, { state: 'confirmed', confirmedAt: now, contactConsentAt: now })
    await settleIfEveryoneAnswered(tx, group)
  })

/** A buyer declines the offer and gets a full refund. */
export const optOut = (buyer: User, groupId: string) =>
  transaction(async (tx) => {
    const { group, member } = await openOffer(tx, buyer, groupId)
    await dropMember(tx, group, member, 'Opted out of the offer')
    await settleIfEveryoneAnswered(tx, group)
  })

/** Loads the group and member, or explains why they can't answer. */
async function openOffer(tx: Tx, buyer: User, groupId: string) {
  const group = await lockGroup(tx, groupId)
  if (!['confirmation', 'repricing'].includes(group.state) || group.phaseEndsAt! <= new Date())
    throw conflict('This offer is not open for answers.', 'offer_closed')
  const member = await tx.db.query.members.findFirst({
    where: and(eq(members.groupId, group.id), eq(members.buyerId, buyer.id)),
  })
  if (member?.state === 'confirmed')
    throw conflict('You have already confirmed this offer.', 'already_confirmed')
  if (member?.state !== 'paid')
    throw conflict('Only members with a paid token can answer this offer.')
  return { group, member }
}

/** Removes a member who said no or did not answer, and refunds them. */
async function dropMember(tx: Tx, group: Group, member: Member, reason: string) {
  await refundMember(tx, member, 'opted_out', reason)
  group.paidCount -= 1
  group.reservedCount -= 1
}

/** Moves on early when nobody is left to answer. */
async function settleIfEveryoneAnswered(tx: Tx, group: Group) {
  if ((await membersIn(tx, group, ['paid'])).length) await save(tx, group)
  else await settleOffer(tx, group)
}

/** The quote that won, with its dealer. */
const winningQuote = async (tx: Tx, group: Group) =>
  (await tx.db.query.quotes.findFirst({
    where: eq(quotes.id, group.winningQuoteId!),
    with: { dealer: true },
  }))!

/** Decides what happens after the answers: book, lower the discount tier, ask the dealer, or end. */
async function settleOffer(tx: Tx, group: Group) {
  const rules = rulesOf(group)
  for (const member of await membersIn(tx, group, ['paid'])) {
    await dropMember(tx, group, member, 'No answer before the deadline')
    await notify(tx, [member.buyerId], {
      key: `silent:${group.id}`,
      title: 'You were opted out of the offer',
      body: 'You did not answer in time, so your token is being refunded in full.',
      link: linkTo(group),
    })
  }
  const confirmed = await membersIn(tx, group, ['confirmed'])
  const outcome = resolveConfirmation({
    base: group.baseCount,
    confirmed: confirmed.length,
    tier: group.tier!,
    alreadyRepriced: group.repriced,
    rules,
  })
  const { dealer } = await winningQuote(tx, group)

  if (outcome.kind === 'book') return createOrders(tx, group, confirmed)
  if (outcome.kind === 'fail') return failGroup(tx, group, 'No buyer confirmed the offer')
  if (outcome.kind === 'dealer_decision') {
    await moveTo(
      tx,
      group,
      'dealer_decision',
      inHours(rules.dealerDecisionHours),
      `${confirmed.length} of ${group.baseCount} confirmed`,
    )
    await notify(tx, [dealer.userId], {
      key: `decide:${group.id}`,
      title: `Only ${confirmed.length} buyers confirmed: honour the price?`,
      body: `Answer within ${rules.dealerDecisionHours} hours, or the group is cancelled.`,
      link: `/dealer/auctions/${group.id}`,
      sms: true,
    })
    return
  }
  group.tier = outcome.tier
  group.repriced = true
  group.baseCount = confirmed.length
  for (const member of confirmed) {
    await setMember(tx, member, { state: 'paid', confirmedAt: null, contactConsentAt: null })
  }
  await moveTo(
    tx,
    group,
    'repricing',
    inHours(rules.repricingHours),
    `Price moved to the ${outcome.tier}-buyer tier`,
  )
  await notify(
    tx,
    confirmed.map((m) => m.buyerId),
    {
      key: `reprice:${group.id}`,
      title: `Your price has changed: confirm again within ${rules.repricingHours} hours`,
      body: 'Too many buyers left, so a lower discount applies. You can still leave with a full refund.',
      link: linkTo(group),
      sms: true,
    },
  )
}

/** The winning dealer keeps the price for a smaller group, or withdraws. */
export const dealerDecision = (dealer: Dealer, groupId: string, honour: boolean) =>
  transaction(async (tx) => {
    const group = await lockGroup(tx, groupId)
    const winner = group.winningQuoteId ? await winningQuote(tx, group) : null
    if (winner?.dealerId !== dealer.id) throw notFound('Auction')
    if (group.state !== 'dealer_decision' || group.phaseEndsAt! <= new Date())
      throw conflict('This decision is no longer open.')
    if (honour) await createOrders(tx, group, await membersIn(tx, group, ['confirmed']))
    else await failGroup(tx, group, 'The dealer withdrew')
  })

/** Creates one order per confirmed buyer, with a fixed copy of the agreed price. */
async function createOrders(tx: Tx, group: Group, buyers: Member[]) {
  const rules = rulesOf(group)
  const { dealer, ...quote } = await winningQuote(tx, group)
  for (const member of buyers) {
    const line = quote.lines.find((l) => l.variantId === member.variantId)!
    const payment = await heldPayment(tx, member)
    await tx.db.insert(orders).values({
      memberId: member.id,
      groupId: group.id,
      buyerId: member.buyerId,
      dealerId: dealer.id,
      paymentId: payment!.id,
      carId: group.carId,
      variantId: member.variantId,
      colour: member.colour,
      bookBy: inHours(rules.bookingDays * 24),
      price: {
        exShowroomPaise: line.exShowroomPaise,
        discountPaise: discountAt(line.tiers, group.tier!),
        rtoPaise: line.rtoPaise,
        insurancePaise: line.insurancePaise,
        otherPaise: line.otherPaise,
        totalPaise: onRoadPrice(line, group.tier!),
        tier: group.tier!,
        perks: quote.perks,
        colourNote: quote.colourNote,
      },
      expectedDelivery: inHours(quote.deliveryDays * 24),
      history: [{ step: 'awaiting_booking', note: '', at: new Date().toISOString() }],
    })
  }
  await moveTo(tx, group, 'booking', null, `${buyers.length} buyers confirmed`)
  await notify(
    tx,
    buyers.map((m) => m.buyerId),
    {
      key: `booking:${group.id}`,
      title: 'Deal confirmed: the dealer will contact you',
      body: `${dealer.legalName} has ${rules.bookingDays} days to complete your booking.`,
      link: '/account',
    },
  )
  await notify(tx, [dealer.userId], {
    key: `orders:${group.id}`,
    title: `${buyers.length} orders to book`,
    body: `Book each buyer and upload the receipt within ${rules.bookingDays} days.`,
    link: '/dealer/orders',
    sms: true,
  })
}

// ---------- Ending ----------

/** Ends a group without a deal and refunds every token still held. */
export async function failGroup(
  tx: Tx,
  group: Group,
  reason: string,
  to: 'failed' | 'cancelled' = 'failed',
  actor?: User,
) {
  await releaseUnpaid(tx, group, ['reserved', 'waitlisted'])
  const paid = await membersIn(tx, group, ['paid', 'confirmed'])
  for (const member of paid) {
    await refundMember(tx, member, 'refunded', reason)
    await notify(tx, [member.buyerId], {
      key: `ended:${group.id}`,
      title: 'Your group has ended and your token is being refunded',
      body: `Reason: ${reason}.`,
      link: linkTo(group),
    })
  }
  await tx.db
    .update(quotes)
    .set({ status: 'lost' })
    .where(and(eq(quotes.groupId, group.id), eq(quotes.status, 'submitted')))
  group.failReason = reason
  await moveTo(tx, group, to, null, reason, actor)
  await notifyAdmins(tx, {
    key: `ended-admin:${group.id}`,
    title: 'A group ended without a deal',
    body: reason,
    link: `/admin/groups/${group.id}`,
  })
}

/** An admin ends a group early. */
export const cancelGroup = (admin: User, groupId: string, reason: string) =>
  transaction(async (tx) => {
    const group = await lockGroup(tx, groupId)
    if (!TIMED.includes(group.state))
      throw conflict('Only a group that has not reached booking can be cancelled.')
    await failGroup(tx, group, reason, 'cancelled', admin)
  })

/** Closes the group once every order is finished or cancelled. */
export async function completeGroupIfDone(tx: Tx, groupId: string) {
  // Lock before counting, or two buyers finishing together would each see the other as unfinished
  const group = await lockGroup(tx, groupId)
  const unfinished = await tx.db.$count(
    orders,
    and(eq(orders.groupId, groupId), notInArray(orders.step, ['completed', 'cancelled'])),
  )
  if (!unfinished && group.state === 'booking')
    await moveTo(tx, group, 'completed', null, 'All orders closed')
}

// ---------- Deadlines ----------

/** Moves a group on if its time is up. Safe to call at any time and more than once. */
export const advanceGroup = (groupId: string, force = false) =>
  transaction(async (tx) => {
    const group = await lockGroup(tx, groupId)
    const { state } = group
    if (!TIMED.includes(state) || !group.phaseEndsAt) return
    const due = group.phaseEndsAt.getTime() + (PAYABLE.includes(state) ? PAYMENT_GRACE_MS : 0)
    if (!force && due > Date.now()) return
    const rules = rulesOf(group)
    switch (state) {
      case 'open':
        return failGroup(tx, group, `Fewer than ${rules.minBuyers} buyers joined in time`)
      case 'payment':
        if (group.paidCount >= rules.minBuyers) return startBidding(tx, group)
        await releaseUnpaid(tx, group, ['reserved'])
        await moveTo(
          tx,
          group,
          'extended',
          inHours(rules.extensionDays * 24),
          `Only ${group.paidCount} tokens paid`,
        )
        await promoteWaitlist(tx, group)
        await save(tx, group)
        return notify(
          tx,
          (await membersIn(tx, group, ['paid'])).map((m) => m.buyerId),
          {
            key: `short:${group.id}`,
            title: `Your group needs ${rules.minBuyers - group.paidCount} more paid members`,
            body: `It stays open for ${rules.extensionDays} more days. You can leave for a full refund at any time.`,
            link: linkTo(group),
          },
        )
      case 'extended':
        return group.paidCount >= rules.minBuyers
          ? startBidding(tx, group)
          : failGroup(tx, group, `Fewer than ${rules.minBuyers} tokens were paid in time`)
      case 'bidding':
        return endBidding(tx, group)
      case 'negotiation':
        return publishOffer(tx, group)
      case 'confirmation':
      case 'repricing':
        return settleOffer(tx, group)
      case 'dealer_decision':
        return failGroup(tx, group, 'The dealer did not answer in time')
    }
  })

/** Runs every few seconds: moves on groups whose time is up and sends reminders 12 hours before a deadline. */
export async function sweepGroups() {
  const now = new Date()
  const due = await db
    .select({ id: groups.id })
    .from(groups)
    .where(and(inArray(groups.state, [...TIMED]), lte(groups.phaseEndsAt, now)))
  for (const { id } of due) await advanceGroup(id)
  const soon = await db
    .select({ id: groups.id })
    .from(groups)
    .where(
      and(
        inArray(groups.state, ['payment', 'bidding', 'confirmation', 'repricing']),
        gt(groups.phaseEndsAt, now),
        lte(groups.phaseEndsAt, inHours(12)),
        isNull(groups.remindedAt),
      ),
    )
  for (const { id } of soon) await remind(id)
}

/** Reminds only the people who still need to act, once per stage. */
const remind = (groupId: string) =>
  transaction(async (tx) => {
    const group = await lockGroup(tx, groupId)
    if (group.remindedAt || !group.phaseEndsAt) return
    const key = `remind:${group.id}:${group.state}`
    if (group.state === 'payment') {
      await notify(
        tx,
        (await membersIn(tx, group, ['reserved'])).map((m) => m.buyerId),
        {
          key,
          title: 'Last hours to pay your token',
          body: 'Your free reservation ends soon.',
          link: linkTo(group),
          sms: true,
        },
      )
    } else if (group.state === 'bidding') {
      const waiting = await tx.db
        .select({ userId: dealers.userId })
        .from(invitations)
        .innerJoin(dealers, eq(dealers.id, invitations.dealerId))
        .leftJoin(
          quotes,
          and(eq(quotes.groupId, group.id), eq(quotes.dealerId, invitations.dealerId)),
        )
        .where(and(eq(invitations.groupId, group.id), isNull(quotes.id)))
      await notify(
        tx,
        waiting.map((d) => d.userId),
        {
          key,
          title: 'Last hours to submit your quote',
          link: `/dealer/auctions/${group.id}`,
          sms: true,
        },
      )
    } else {
      await notify(
        tx,
        (await membersIn(tx, group, ['paid'])).map((m) => m.buyerId),
        {
          key: `${key}:${group.repriced}`,
          title: 'Last hours to confirm your offer',
          body: 'If you do not answer, you will be opted out and refunded.',
          link: linkTo(group),
          sms: true,
        },
      )
    }
    await tx.db.update(groups).set({ remindedAt: new Date() }).where(eq(groups.id, group.id))
  })
