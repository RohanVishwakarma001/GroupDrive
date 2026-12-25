/**
 * Pure deal rules, used by the API and the website. No imports, no side effects.
 * All money is whole paise.
 */

/** Every stage a group can be in, from joining to the end. */
export type GroupState =
  | 'open'
  | 'payment'
  | 'extended'
  | 'bidding'
  | 'negotiation'
  | 'confirmation'
  | 'repricing'
  | 'dealer_decision'
  | 'booking'
  | 'completed'
  | 'failed'
  | 'cancelled'

/** Stages where new buyers can still join. */
export const JOINABLE: readonly GroupState[] = ['open', 'payment', 'extended']
/** Stages where a token can be paid. */
export const PAYABLE: readonly GroupState[] = ['payment', 'extended']
/** Stages that end at a deadline. */
export const TIMED: readonly GroupState[] = [
  'open',
  'payment',
  'extended',
  'bidding',
  'negotiation',
  'confirmation',
  'repricing',
  'dealer_decision',
]
/** States where a paid member may still leave freely. */
export const LEAVABLE: readonly GroupState[] = [
  'open',
  'payment',
  'extended',
  'bidding',
  'negotiation',
]

/** Settings for one deal. Each group keeps its own copy, so later changes never affect it. */
export interface DealRules {
  minBuyers: number
  maxBuyers: number
  waitlistMax: number
  tierSizes: number[]
  openDays: number
  paymentHours: number
  extensionDays: number
  biddingHours: number
  bidExtensionHours: number
  negotiationHours: number
  confirmationHours: number
  repricingHours: number
  dealerDecisionHours: number
  dropoutPercent: number
  tokenPaise: number
  commissionPaise: number
  gstPercent: number
  bookingDays: number
  bookingExtensionDays: number
  receiptReviewHours: number
  maxReservations: number
}

/** Pilot defaults. Admins can change them for new groups. */
export const DEFAULT_RULES: DealRules = {
  minBuyers: 10,
  maxBuyers: 20,
  waitlistMax: 4,
  tierSizes: [10, 15, 20],
  openDays: 14,
  paymentHours: 48,
  extensionDays: 5,
  biddingHours: 48,
  bidExtensionHours: 24,
  negotiationHours: 24,
  confirmationHours: 48,
  repricingHours: 24,
  dealerDecisionHours: 24,
  dropoutPercent: 20,
  tokenPaise: 500_000,
  commissionPaise: 300_000,
  gstPercent: 18,
  bookingDays: 7,
  bookingExtensionDays: 7,
  receiptReviewHours: 72,
  maxReservations: 3,
}

/** A discount and the group size that unlocks it. */
export interface TierDiscount {
  size: number
  discountPaise: number
}
/** The smallest discounts a dealer has agreed to give on one variant. */
export interface VariantMinimum {
  variantId: string
  tiers: TierDiscount[]
}
/** A dealer's price for one variant. */
export interface QuoteLine {
  variantId: string
  exShowroomPaise: number
  rtoPaise: number
  insurancePaise: number
  otherPaise: number
  tiers: TierDiscount[]
}
/** How many buyers in the group chose a variant. */
export interface MixEntry {
  variantId: string
  count: number
}

/** What GroupDrive and the dealer each receive from one token. */
export function splitToken(
  rules: Pick<DealRules, 'tokenPaise' | 'commissionPaise' | 'gstPercent'>,
) {
  const gstPaise = Math.round((rules.commissionPaise * rules.gstPercent) / 100)
  const platformPaise = rules.commissionPaise + gstPaise
  return {
    commissionPaise: rules.commissionPaise,
    gstPaise,
    platformPaise,
    dealerPaise: rules.tokenPaise - platformPaise,
  }
}

/** Returns a problem for each invalid rule; an empty list means the rules are safe to use. */
export function validateRules(r: DealRules): string[] {
  const problems: string[] = []
  if (r.minBuyers < 2) problems.push('The minimum group size must be at least 2.')
  if (r.maxBuyers < r.minBuyers)
    problems.push('The maximum group size must not be below the minimum.')
  if (!r.tierSizes.length) problems.push('Add at least one tier.')
  if (r.tierSizes.some((s, i) => i > 0 && s <= r.tierSizes[i - 1]!))
    problems.push('Tier sizes must increase.')
  if (r.tierSizes[0] !== r.minBuyers)
    problems.push('The first tier must equal the minimum group size.')
  if ((r.tierSizes.at(-1) ?? 0) > r.maxBuyers)
    problems.push('The last tier must not exceed the maximum group size.')
  if (r.dropoutPercent < 0 || r.dropoutPercent > 100)
    problems.push('The drop-out limit must be between 0 and 100%.')
  if (splitToken(r).dealerPaise <= 0)
    problems.push('The token must be more than the commission plus GST.')
  return problems
}

/** The tier that applies to a group of `count`; below the first tier, the first still applies. */
export function tierFor(count: number, sizes: number[]): number {
  let tier = sizes[0]!
  for (const size of sizes) if (count >= size) tier = size
  return tier
}

/** The discount for an exact tier size, or zero if there is none. */
export function discountAt(tiers: TierDiscount[], size: number): number {
  return tiers.find((t) => t.size === size)?.discountPaise ?? 0
}

/** What one buyer pays in total: car price less discount, plus registration, insurance and other charges. */
export function onRoadPrice(line: QuoteLine, tier: number): number {
  return (
    line.exShowroomPaise -
    discountAt(line.tiers, tier) +
    line.rtoPaise +
    line.insurancePaise +
    line.otherPaise
  )
}

/** The cost of the whole group's cars. Dealers are ranked on this figure. */
export function quoteTotal(lines: QuoteLine[], mix: MixEntry[], tier: number): number {
  return mix.reduce((sum, m) => {
    const line = lines.find((l) => l.variantId === m.variantId)
    if (!line) throw new Error(`Quote has no line for variant ${m.variantId}`)
    return sum + onRoadPrice(line, tier) * m.count
  }, 0)
}

/** Checks a dealer's quote against the group. Returns the problems found. */
export function validateQuote(input: {
  lines: QuoteLine[]
  mix: MixEntry[]
  minimums: VariantMinimum[]
  tierSizes: number[]
  tier: number
  listPrices: Record<string, number>
  previous?: QuoteLine[]
}): string[] {
  const { lines, mix, minimums, tierSizes, tier, listPrices, previous } = input
  const problems: string[] = []
  const needed = tierSizes.filter((s) => s <= tier)
  if (lines.length !== mix.length) problems.push('Quote every variant in the group exactly once.')
  for (const { variantId } of mix) {
    const line = lines.find((l) => l.variantId === variantId)
    if (!line) {
      problems.push('A variant is missing from the quote.')
      continue
    }
    if (line.exShowroomPaise > (listPrices[variantId] ?? 0))
      problems.push('An ex-showroom price is above the listed price.')
    const minimum = minimums.find((m) => m.variantId === variantId)
    let last = 0
    for (const size of needed) {
      const offered = line.tiers.find((t) => t.size === size)
      if (!offered) {
        problems.push(`Add a discount for ${size} buyers.`)
        continue
      }
      if (offered.discountPaise < discountAt(minimum?.tiers ?? [], size))
        problems.push(`The discount for ${size} buyers is below the agreed minimum.`)
      if (offered.discountPaise < last)
        problems.push('A bigger group must not get a smaller discount.')
      if (offered.discountPaise >= line.exShowroomPaise)
        problems.push('A discount is larger than the car price.')
      last = offered.discountPaise
    }
    const before = previous?.find((l) => l.variantId === variantId)
    if (before && needed.some((size) => onRoadPrice(line, size) > onRoadPrice(before, size))) {
      problems.push('Prices can only go down in the final round.')
    }
  }
  return [...new Set(problems)]
}

/** Lowest total first; ties go to the bid that reached its price earlier. */
export function rankQuotes<T extends { totalPaise: number; pricedAt: Date }>(quotes: T[]): T[] {
  return [...quotes].sort(
    (a, b) => a.totalPaise - b.totalPaise || a.pricedAt.getTime() - b.pricedAt.getTime(),
  )
}

/** How many buyers may drop out before the price is reconsidered. Rounds down. */
export function dropoutLimit(baseCount: number, percent: number): number {
  return Math.floor((baseCount * percent) / 100)
}

/** What can happen after buyers have answered an offer. */
export type ConfirmationOutcome =
  | { kind: 'book' }
  | { kind: 'reprice'; tier: number }
  | { kind: 'dealer_decision' }
  | { kind: 'fail' }

/** Decides what follows once every buyer has confirmed or opted out. */
export function resolveConfirmation(input: {
  base: number
  confirmed: number
  tier: number
  alreadyRepriced: boolean
  rules: Pick<DealRules, 'dropoutPercent' | 'minBuyers' | 'tierSizes'>
}): ConfirmationOutcome {
  const { base, confirmed, tier, alreadyRepriced, rules } = input
  if (confirmed === 0) return { kind: 'fail' }
  if (base - confirmed <= dropoutLimit(base, rules.dropoutPercent)) return { kind: 'book' }
  if (confirmed < rules.minBuyers || alreadyRepriced) return { kind: 'dealer_decision' }
  const lower = tierFor(confirmed, rules.tierSizes)
  return lower < tier ? { kind: 'reprice', tier: lower } : { kind: 'book' }
}

/** Formats paise as Indian rupees, showing decimals only when needed. */
export function formatRupees(paise: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: paise % 100 ? 2 : 0,
  }).format(paise / 100)
}
