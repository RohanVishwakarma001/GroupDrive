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
  type QuoteLine,
  type VariantMinimum,
} from '../../../shared/rules.ts'
import { isDuplicate, transaction } from '../db.ts'
import { clearCache } from '../lib/cache.ts'
import { badRequest, conflict, notFound } from '../lib/errors.ts'
import { emit } from '../lib/realtime.ts'
import {
  Agreement,
  Car,
  Dealer,
  Group,
  GroupEvent,
  Invitation,
  Member,
  Order,
  Payment,
  Quote,
  User,
  Variant,
  type DealerDoc,
  type GroupDoc,
  type MemberDoc,
  type UserDoc,
} from '../models.ts'
import { notify, notifyAdmins, type Tx } from './notify.ts'
import { startRefund } from './payments.ts'
import { getRules } from './settings.ts'

const HOUR = 3_600_000
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR)
/** Payments made just before the deadline may be confirmed by the gateway shortly after it. */
const PAYMENT_GRACE_MS = 5 * 60_000
/** Always use the group's own rules, not the current defaults. */
const rulesOf = (group: GroupDoc) => group.rules as DealRules
const stateOf = (group: GroupDoc) => group.state as GroupState
const linkTo = (group: GroupDoc) => `/groups/${group.id}`

/**
 * Every change saves the group document inside a transaction, so MongoDB makes
 * competing changes to one group run one after another.
 */
async function save(tx: Tx, group: GroupDoc) {
  group.version += 1
  await group.save({ session: tx.session })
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
  group: GroupDoc,
  to: GroupState,
  endsAt: Date | undefined,
  reason = '',
  actor?: UserDoc,
) {
  await GroupEvent.create(
    [{ group: group._id, from: group.state, to, reason, actor: actor?._id }],
    { session: tx.session },
  )
  group.state = to
  group.phaseEndsAt = endsAt
  group.remindedAt = undefined
  if (!JOINABLE.includes(to)) group.activeKey = undefined
  await save(tx, group)
  tx.after(async () => {
    const invited = await Invitation.find({ group: group._id }, 'dealer')
    for (const i of invited) emit(`dealer:${i.dealer}`, 'auction.changed', { id: group.id })
  })
}

const loadGroup = async (tx: Tx, id: string) => {
  const group = await Group.findById(id).session(tx.session)
  if (!group) throw notFound('Group')
  return group
}
/** Members in the given states, earliest first. */
const membersIn = (tx: Tx, group: GroupDoc, states: MemberDoc['state'][]) =>
  Member.find({ group: group._id, state: { $in: states } })
    .sort({ createdAt: 1 })
    .session(tx.session)
/** The logins of all invited dealers, for sending alerts. */
const dealerUsers = async (tx: Tx, group: GroupDoc) => {
  const invitations = await Invitation.find({ group: group._id }).session(tx.session)
  const dealers = await Dealer.find({ _id: { $in: invitations.map((i) => i.dealer) } }).session(
    tx.session,
  )
  return dealers.map((d) => d.user)
}
/** Dealers who sell the brand in this city and are approved to receive money. */
export const eligibleDealers = (brand: unknown, city: string) =>
  Dealer.find({ status: 'verified', vendorApproved: true, brands: brand as string, city })

// ---------- Joining and leaving ----------

/** For each car, the accepted agreement with the best minimum discounts, from a dealer who can be paid. */
export async function findAgreements(carIds: unknown[], city: string) {
  const agreements = await Agreement.find({
    car: { $in: carIds as string[] },
    city,
    status: 'accepted',
    validUntil: { $gt: new Date() },
  })
  const dealers = await Dealer.find(
    { _id: { $in: agreements.map((a) => a.dealer) }, status: 'verified', vendorApproved: true },
    '_id',
  )
  const usable = new Set(dealers.map((d) => d.id as string))
  const worth = (a: (typeof agreements)[number]) =>
    a.minimums.reduce((sum, m) => sum + (m.tiers.at(-1)?.discountPaise ?? 0), 0) /
    (a.minimums.length || 1)
  const best = new Map<string, (typeof agreements)[number]>()
  for (const agreement of agreements) {
    const current = best.get(String(agreement.car))
    if (usable.has(String(agreement.dealer)) && (!current || worth(agreement) > worth(current)))
      best.set(String(agreement.car), agreement)
  }
  return best
}
/** The best usable agreement for one car, or null. */
export const findAgreement = async (carId: unknown, city: string) =>
  (await findAgreements([carId], city)).get(String(carId)) ?? null

/** Reserves a place, or a waitlist place when the group is full. Must run inside a transaction. */
async function takeSeat(
  tx: Tx,
  group: GroupDoc,
  buyer: UserDoc,
  variantId: string,
  colour: string,
) {
  const { session } = tx
  const rules = rulesOf(group)
  if (!buyer.name || !buyer.adultConfirmedAt || !buyer.termsAcceptedAt)
    throw badRequest('Complete your profile before joining a group.', 'profile_incomplete')
  if (!JOINABLE.includes(stateOf(group)) || group.phaseEndsAt! <= new Date())
    throw conflict('This group is no longer accepting members.', 'group_closed')
  if (!group.minimums.some((m) => m.variantId === variantId))
    throw badRequest('Choose one of the variants offered in this group.')
  const variant = await Variant.findOne({ _id: variantId, car: group.car, active: true }).session(
    session,
  )
  if (!variant) throw badRequest('That variant is not available.')
  if (colour !== 'Any colour' && !variant.colours.includes(colour))
    throw badRequest('That colour is not available for this variant.')

  const existing = await Member.findOne({ group: group._id, buyer: buyer._id }).session(session)
  if (existing && ['waitlisted', 'reserved', 'paid', 'confirmed'].includes(existing.state))
    throw conflict('You are already in this group.', 'already_joined')
  if (await Member.exists({ buyer: buyer._id, holdsToken: true }).session(session))
    throw conflict(
      'You already have a paid token in another group. Leave that group first.',
      'token_held',
    )
  const counted = await User.updateOne(
    { _id: buyer._id, activeReservations: { $lt: rules.maxReservations } },
    { $inc: { activeReservations: 1 } },
    { session },
  )
  if (!counted.modifiedCount)
    throw conflict(
      `You can reserve a place in up to ${rules.maxReservations} groups. Leave one to join this one.`,
      'reservation_limit',
    )

  let state: MemberDoc['state']
  if (group.waitlistCount === 0 && group.reservedCount < rules.maxBuyers) {
    state = 'reserved'
    group.reservedCount += 1
  } else if (group.waitlistCount < rules.waitlistMax) {
    state = 'waitlisted'
    group.waitlistCount += 1
  } else throw conflict('This group and its waitlist are full.', 'group_full')

  const member = existing ?? new Member({ group: group._id, buyer: buyer._id })
  member.set({
    variant: variant._id,
    colour,
    state,
    confirmedAt: undefined,
    contactConsentAt: undefined,
    holdsToken: false,
  })
  await member.save({ session })
  if (group.state === 'open' && group.reservedCount >= rules.minBuyers) await openPayment(tx, group)
  else await save(tx, group)
  return member
}

/** Starts a group and gives its creator the first place. Only one open group per car and city is allowed. */
export async function createGroup(
  buyer: UserDoc,
  carId: string,
  variantId: string,
  colour: string,
) {
  const car = await Car.findOne({ _id: carId, active: true })
  if (!car) throw notFound('Car')
  const agreement = await findAgreement(car._id, 'Dehradun')
  if (!agreement)
    throw conflict(
      'No dealer has agreed a group discount for this car yet. Register your interest instead.',
      'not_group_ready',
    )
  const rules = await getRules()
  try {
    return await transaction(async (session, after) => {
      const tx = { session, after }
      const group = new Group({
        car: car._id,
        city: agreement.city,
        creator: buyer._id,
        agreement: agreement._id,
        rules,
        minimums: agreement.minimums,
        phaseEndsAt: inHours(rules.openDays * 24),
        activeKey: `${car.id}:${agreement.city}`,
      })
      await group.save({ session })
      await GroupEvent.create(
        [{ group: group._id, from: '', to: 'open', reason: 'Group started', actor: buyer._id }],
        { session },
      )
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
export const joinGroup = (buyer: UserDoc, groupId: string, variantId: string, colour: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    return takeSeat(tx, await loadGroup(tx, groupId), buyer, variantId, colour)
  })

/** Leaves before an offer is published. A paid token is refunded in full. */
export const leaveGroup = (buyer: UserDoc, groupId: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const group = await loadGroup(tx, groupId)
    const member = await Member.findOne({
      group: group._id,
      buyer: buyer._id,
      state: { $in: ['waitlisted', 'reserved', 'paid'] },
    }).session(session)
    if (!member) throw conflict('You are not in this group.')
    if (!LEAVABLE.includes(stateOf(group)))
      throw conflict('The offer has been published. Confirm it or opt out instead.', 'use_opt_out')
    if (member.state === 'waitlisted') group.waitlistCount -= 1
    else group.reservedCount -= 1
    if (member.state === 'paid') {
      group.paidCount -= 1
      await refundMember(tx, member, 'Left the group')
    } else await releaseReservation(tx, member)
    member.state = 'left'
    await member.save({ session })
    if (JOINABLE.includes(stateOf(group))) await promoteWaitlist(tx, group)
    else if (group.paidCount === 0) return void (await failGroup(tx, group, 'Every member left'))
    await save(tx, group)
  })

/** Gives the buyer back one of their free reservations. */
const releaseReservation = (tx: Tx, member: MemberDoc) =>
  User.updateOne(
    { _id: member.buyer, activeReservations: { $gt: 0 } },
    { $inc: { activeReservations: -1 } },
    { session: tx.session },
  )

/** Starts a refund if the member has paid. The caller saves the member. */
async function refundMember(tx: Tx, member: MemberDoc, reason: string) {
  const payment = await Payment.findOne({ member: member._id, state: 'paid' }).session(tx.session)
  if (payment) await startRefund(tx, payment, reason)
  member.holdsToken = false
}

/** Moves waiting buyers into free places, longest wait first. */
async function promoteWaitlist(tx: Tx, group: GroupDoc) {
  const rules = rulesOf(group)
  while (group.waitlistCount > 0 && group.reservedCount < rules.maxBuyers) {
    const next = await Member.findOneAndUpdate(
      { group: group._id, state: 'waitlisted' },
      { $set: { state: 'reserved' } },
      { sort: { updatedAt: 1 }, session: tx.session },
    )
    if (!next) break
    group.waitlistCount -= 1
    group.reservedCount += 1
    const pay = PAYABLE.includes(stateOf(group))
    await notify(tx, [next.buyer], {
      key: `promoted:${group.id}:${group.version}`,
      title: pay ? 'A place opened up: pay your token to keep it' : 'You have a place in the group',
      body: 'You have moved from the waitlist into the group.',
      link: linkTo(group),
      sms: pay,
    })
  }
}

/** Removes members who have not paid. They were never charged. */
async function releaseUnpaid(tx: Tx, group: GroupDoc, states: MemberDoc['state'][]) {
  for (const member of await membersIn(tx, group, states)) {
    if (member.state === 'waitlisted') group.waitlistCount -= 1
    else group.reservedCount -= 1
    member.state = 'released'
    await member.save({ session: tx.session })
    await releaseReservation(tx, member)
    await notify(tx, [member.buyer], {
      key: `released:${group.id}:${group.version}`,
      title: 'Your free reservation has ended',
      body: 'The payment window closed before you paid a token. You have not been charged.',
      link: linkTo(group),
    })
  }
}

// ---------- Payment phase ----------

/** Opens the payment window and invites the dealers. */
async function openPayment(tx: Tx, group: GroupDoc) {
  const rules = rulesOf(group)
  const car = await Car.findById(group.car).session(tx.session)
  // Money may only be collected once every dealer who could receive it is approved by the gateway.
  const dealers = await eligibleDealers(car!.brand, group.city).session(tx.session)
  if (!dealers.length) return failGroup(tx, group, 'No approved dealer is available')
  await Invitation.insertMany(
    dealers.map((d) => ({ group: group._id, dealer: d._id })),
    { session: tx.session },
  )
  await moveTo(tx, group, 'payment', inHours(rules.paymentHours), 'Minimum group size reached')
  const members = await membersIn(tx, group, ['reserved'])
  await notify(
    tx,
    members.map((m) => m.buyer),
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
  const group = await loadGroup(tx, groupId)
  const member = await Member.findById(memberId).session(tx.session)
  if (!member || member.state !== 'reserved' || !PAYABLE.includes(stateOf(group))) return false
  if (await Member.exists({ buyer: member.buyer, holdsToken: true }).session(tx.session))
    return false
  member.set({ state: 'paid', holdsToken: true })
  await member.save({ session: tx.session })
  await releaseReservation(tx, member)
  group.paidCount += 1
  await notify(tx, [member.buyer], {
    key: `paid:${member.id}:${group.version}`,
    title: 'Token received',
    body: 'Your place is secured. You can leave for a full refund until you confirm a dealer offer.',
    link: linkTo(group),
  })

  // One paid token at a time, so other free reservations end.
  for (const other of await Member.find({
    buyer: member.buyer,
    _id: { $ne: member._id },
    state: { $in: ['reserved', 'waitlisted'] },
  }).session(tx.session)) {
    const otherGroup = await loadGroup(tx, String(other.group))
    if (other.state === 'waitlisted') otherGroup.waitlistCount -= 1
    else otherGroup.reservedCount -= 1
    other.state = 'released'
    await other.save({ session: tx.session })
    await releaseReservation(tx, other)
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
async function startBidding(tx: Tx, group: GroupDoc) {
  const rules = rulesOf(group)
  await releaseUnpaid(tx, group, ['reserved', 'waitlisted'])
  const members = await membersIn(tx, group, ['paid'])
  const counts = new Map<string, number>()
  for (const m of members) counts.set(String(m.variant), (counts.get(String(m.variant)) ?? 0) + 1)
  group.set(
    'mix',
    [...counts].map(([variantId, count]) => ({ variantId, count })),
  )
  group.baseCount = members.length
  group.tier = tierFor(members.length, rules.tierSizes)
  await moveTo(tx, group, 'bidding', inHours(rules.biddingHours), `${members.length} tokens paid`)
  await notify(
    tx,
    members.map((m) => m.buyer),
    {
      key: `bidding:${group.id}`,
      title: 'Dealers are now bidding for your group',
      body: 'We will send you the best offer when bidding closes.',
      link: linkTo(group),
    },
  )
  await notify(tx, await dealerUsers(tx, group), {
    key: `invite:${group.id}`,
    title: `New group auction: ${members.length} buyers`,
    body: `Submit your sealed quote within ${rules.biddingHours} hours.`,
    link: `/dealer/auctions/${group.id}`,
    sms: true,
  })
}

/** Two or more quotes go to a final round, one goes straight to buyers, and none extends bidding once. */
async function endBidding(tx: Tx, group: GroupDoc) {
  const rules = rulesOf(group)
  const quotes = await Quote.countDocuments({ group: group._id }).session(tx.session)
  if (quotes >= 2) {
    await moveTo(tx, group, 'negotiation', inHours(rules.negotiationHours), 'Sealed bidding closed')
    await notify(tx, await dealerUsers(tx, group), {
      key: `final:${group.id}`,
      title: 'Final round open: see your rank',
      body: `You can lower your quote once more within ${rules.negotiationHours} hours.`,
      link: `/dealer/auctions/${group.id}`,
      sms: true,
    })
  } else if (quotes === 1) await publishOffer(tx, group)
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
async function publishOffer(tx: Tx, group: GroupDoc) {
  const rules = rulesOf(group)
  const quotes = rankQuotes(await Quote.find({ group: group._id }).session(tx.session))
  const winner = quotes[0]!
  group.winningQuote = winner._id
  group.bidCount = quotes.length
  for (const quote of quotes) {
    quote.status = quote === winner ? 'won' : 'lost'
    await quote.save({ session: tx.session })
    const dealer = await Dealer.findById(quote.dealer).session(tx.session)
    await notify(
      tx,
      [dealer!.user],
      quote === winner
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
    quotes.length === 1 ? 'One dealer bid' : `Best of ${quotes.length} bids`,
  )
  const members = await membersIn(tx, group, ['paid'])
  await notify(
    tx,
    members.map((m) => m.buyer),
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
export const confirmOffer = (buyer: UserDoc, groupId: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const { group, member } = await openOffer(tx, buyer, groupId)
    member.set({ state: 'confirmed', confirmedAt: new Date(), contactConsentAt: new Date() })
    await member.save({ session })
    await settleIfEveryoneAnswered(tx, group)
  })

/** A buyer declines the offer and gets a full refund. */
export const optOut = (buyer: UserDoc, groupId: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const { group, member } = await openOffer(tx, buyer, groupId)
    await dropMember(tx, group, member, 'Opted out of the offer')
    await settleIfEveryoneAnswered(tx, group)
  })

/** Loads the group and member, or explains why they can't answer. */
async function openOffer(tx: Tx, buyer: UserDoc, groupId: string) {
  const group = await loadGroup(tx, groupId)
  if (!['confirmation', 'repricing'].includes(group.state) || group.phaseEndsAt! <= new Date())
    throw conflict('This offer is not open for answers.', 'offer_closed')
  const member = await Member.findOne({ group: group._id, buyer: buyer._id }).session(tx.session)
  if (member?.state === 'confirmed')
    throw conflict('You have already confirmed this offer.', 'already_confirmed')
  if (member?.state !== 'paid')
    throw conflict('Only members with a paid token can answer this offer.')
  return { group, member }
}

/** Removes a member who said no or did not answer, and refunds them. */
async function dropMember(tx: Tx, group: GroupDoc, member: MemberDoc, reason: string) {
  await refundMember(tx, member, reason)
  member.state = 'opted_out'
  await member.save({ session: tx.session })
  group.paidCount -= 1
  group.reservedCount -= 1
}

/** Moves on early when nobody is left to answer. */
async function settleIfEveryoneAnswered(tx: Tx, group: GroupDoc) {
  if ((await membersIn(tx, group, ['paid'])).length) await save(tx, group)
  else await settleOffer(tx, group)
}

/** Decides what happens after the answers: book, lower the discount tier, ask the dealer, or end. */
async function settleOffer(tx: Tx, group: GroupDoc) {
  const rules = rulesOf(group)
  for (const member of await membersIn(tx, group, ['paid'])) {
    await dropMember(tx, group, member, 'No answer before the deadline')
    await notify(tx, [member.buyer], {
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
  const winner = await Quote.findById(group.winningQuote).session(tx.session)
  const dealer = await Dealer.findById(winner!.dealer).session(tx.session)

  if (outcome.kind === 'book') return createOrders(tx, group, confirmed, dealer!)
  if (outcome.kind === 'fail') return failGroup(tx, group, 'No buyer confirmed the offer')
  if (outcome.kind === 'dealer_decision') {
    await moveTo(
      tx,
      group,
      'dealer_decision',
      inHours(rules.dealerDecisionHours),
      `${confirmed.length} of ${group.baseCount} confirmed`,
    )
    await notify(tx, [dealer!.user], {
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
    member.set({ state: 'paid', confirmedAt: undefined, contactConsentAt: undefined })
    await member.save({ session: tx.session })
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
    confirmed.map((m) => m.buyer),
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
export const dealerDecision = (dealer: DealerDoc, groupId: string, honour: boolean) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const group = await loadGroup(tx, groupId)
    const winner = group.winningQuote && (await Quote.findById(group.winningQuote).session(session))
    if (!winner || String(winner.dealer) !== dealer.id) throw notFound('Auction')
    if (group.state !== 'dealer_decision' || group.phaseEndsAt! <= new Date())
      throw conflict('This decision is no longer open.')
    if (honour) await createOrders(tx, group, await membersIn(tx, group, ['confirmed']), dealer)
    else await failGroup(tx, group, 'The dealer withdrew')
  })

/** Creates one order per confirmed buyer, with a fixed copy of the agreed price. */
async function createOrders(tx: Tx, group: GroupDoc, members: MemberDoc[], dealer: DealerDoc) {
  const rules = rulesOf(group)
  const quote = await Quote.findById(group.winningQuote).session(tx.session)
  const bookBy = inHours(rules.bookingDays * 24)
  for (const member of members) {
    const line = quote!.lines
      .find((l) => l.variantId === String(member.variant))!
      .toObject() as unknown as QuoteLine
    const payment = await Payment.findOne({ member: member._id, state: 'paid' }).session(tx.session)
    await Order.create(
      [
        {
          member: member._id,
          group: group._id,
          buyer: member.buyer,
          dealer: dealer._id,
          payment: payment!._id,
          car: group.car,
          variant: member.variant,
          colour: member.colour,
          bookBy,
          price: {
            exShowroomPaise: line.exShowroomPaise,
            discountPaise: discountAt(line.tiers, group.tier!),
            rtoPaise: line.rtoPaise,
            insurancePaise: line.insurancePaise,
            otherPaise: line.otherPaise,
            totalPaise: onRoadPrice(line, group.tier!),
            tier: group.tier,
            perks: quote!.perks,
            colourNote: quote!.colourNote,
          },
          expectedDelivery: inHours(quote!.deliveryDays * 24),
          history: [{ step: 'awaiting_booking', at: new Date() }],
        },
      ],
      { session: tx.session },
    )
  }
  await moveTo(tx, group, 'booking', undefined, `${members.length} buyers confirmed`)
  await notify(
    tx,
    members.map((m) => m.buyer),
    {
      key: `booking:${group.id}`,
      title: 'Deal confirmed: the dealer will contact you',
      body: `${dealer.legalName} has ${rules.bookingDays} days to complete your booking.`,
      link: '/account',
    },
  )
  await notify(tx, [dealer.user], {
    key: `orders:${group.id}`,
    title: `${members.length} orders to book`,
    body: `Book each buyer and upload the receipt within ${rules.bookingDays} days.`,
    link: '/dealer/orders',
    sms: true,
  })
}

// ---------- Ending ----------

/** Ends a group without a deal and refunds every token still held. */
export async function failGroup(
  tx: Tx,
  group: GroupDoc,
  reason: string,
  to: 'failed' | 'cancelled' = 'failed',
  actor?: UserDoc,
) {
  await releaseUnpaid(tx, group, ['reserved', 'waitlisted'])
  const paid = await membersIn(tx, group, ['paid', 'confirmed'])
  for (const member of paid) {
    await refundMember(tx, member, reason)
    member.state = 'refunded'
    await member.save({ session: tx.session })
    await notify(tx, [member.buyer], {
      key: `ended:${group.id}`,
      title: 'Your group has ended and your token is being refunded',
      body: `Reason: ${reason}.`,
      link: linkTo(group),
    })
  }
  await Quote.updateMany(
    { group: group._id, status: 'submitted' },
    { $set: { status: 'lost' } },
    { session: tx.session },
  )
  await moveTo(tx, group, to, undefined, reason, actor)
  group.failReason = reason
  await group.save({ session: tx.session })
  await notifyAdmins(tx, {
    key: `ended-admin:${group.id}`,
    title: 'A group ended without a deal',
    body: reason,
    link: `/admin/groups/${group.id}`,
  })
}

/** An admin ends a group early. */
export const cancelGroup = (admin: UserDoc, groupId: string, reason: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const group = await loadGroup(tx, groupId)
    if (!TIMED.includes(stateOf(group)))
      throw conflict('Only a group that has not reached booking can be cancelled.')
    await failGroup(tx, group, reason, 'cancelled', admin)
  })

/** Closes the group once every order is finished or cancelled. */
export async function completeGroupIfDone(tx: Tx, groupId: unknown) {
  if (
    await Order.exists({
      group: groupId as string,
      step: { $nin: ['completed', 'cancelled'] },
    }).session(tx.session)
  )
    return
  const group = await loadGroup(tx, String(groupId))
  if (group.state === 'booking')
    await moveTo(tx, group, 'completed', undefined, 'All orders closed')
}

// ---------- Deadlines ----------

/** Moves a group on if its time is up. Safe to call at any time and more than once. */
export const advanceGroup = (groupId: string, force = false) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const group = await loadGroup(tx, groupId)
    const state = stateOf(group)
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
          (await membersIn(tx, group, ['paid'])).map((m) => m.buyer),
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
  for (const group of await Group.find(
    { state: { $in: TIMED as GroupState[] }, phaseEndsAt: { $lte: now } },
    '_id',
  ))
    await advanceGroup(group.id)
  const soon = await Group.find(
    {
      state: { $in: ['payment', 'bidding', 'confirmation', 'repricing'] },
      phaseEndsAt: { $gt: now, $lte: inHours(12) },
      remindedAt: null,
    },
    '_id',
  )
  for (const { id } of soon) await remind(id)
}

/** Reminds only the people who still need to act, once per stage. */
const remind = (groupId: string) =>
  transaction(async (session, after) => {
    const tx = { session, after }
    const group = await loadGroup(tx, groupId)
    if (group.remindedAt || !group.phaseEndsAt) return
    const key = `remind:${group.id}:${group.state}`
    if (group.state === 'payment') {
      await notify(
        tx,
        (await membersIn(tx, group, ['reserved'])).map((m) => m.buyer),
        {
          key,
          title: 'Last hours to pay your token',
          body: 'Your free reservation ends soon.',
          link: linkTo(group),
          sms: true,
        },
      )
    } else if (group.state === 'bidding') {
      const quoted = (await Quote.find({ group: group._id }, 'dealer').session(session)).map((q) =>
        String(q.dealer),
      )
      const invited = await Invitation.find({ group: group._id }).session(session)
      const waiting = await Dealer.find({
        _id: { $in: invited.map((i) => i.dealer).filter((d) => !quoted.includes(String(d))) },
      }).session(session)
      await notify(
        tx,
        waiting.map((d) => d.user),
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
        (await membersIn(tx, group, ['paid'])).map((m) => m.buyer),
        {
          key: `${key}:${group.repriced}`,
          title: 'Last hours to confirm your offer',
          body: 'If you do not answer, you will be opted out and refunded.',
          link: linkTo(group),
          sms: true,
        },
      )
    }
    group.remindedAt = new Date()
    await group.save({ session })
  })

export type { VariantMinimum }
