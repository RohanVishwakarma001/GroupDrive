// Every database table. Foreign keys, unique indexes and checks make PostgreSQL itself refuse bad data.
// After a change here, run "npm run db:generate" and review the new file in server/migrations.
import { relations, sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  json,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'
import type {
  DealRules,
  GroupState,
  MixEntry,
  QuoteLine,
  VariantMinimum,
} from '../../shared/rules.ts'
import type { Checkout, GatewayEvent } from './providers/payments.ts'

/** IDs are time-ordered, so new rows are added at the end of each index. */
const id = () =>
  uuid()
    .primaryKey()
    .default(sql`uuidv7()`)
const time = () => timestamp({ withTimezone: true })
/** The database's clock, so every server agrees on the order of events. */
const clock = sql`clock_timestamp()`
const times = {
  createdAt: time().notNull().default(clock),
  updatedAt: time()
    .notNull()
    .default(clock)
    .$onUpdate(() => clock),
}
/** Money: whole paise. Values can pass the limit of a normal integer. */
const paise = () => bigint({ mode: 'number' }).notNull()
/** Refuses values below a minimum. */
const atLeast = (name: string, column: AnyPgColumn, min = 0) =>
  check(name, sql`${column} >= ${sql.raw(String(min))}`)

// ---------- Fixed choices ----------
export const userRole = pgEnum('user_role', ['buyer', 'dealer', 'admin', 'owner'])
export const userStatus = pgEnum('user_status', ['invited', 'active', 'suspended', 'deleted'])
export const dealerStatus = pgEnum('dealer_status', [
  'pending',
  'verified',
  'rejected',
  'suspended',
])
export const documentType = pgEnum('document_type', ['gst', 'licence', 'authorisation', 'other'])
export const documentStatus = pgEnum('document_status', ['submitted', 'approved', 'rejected'])
export const carBody = pgEnum('car_body', ['hatchback', 'sedan', 'suv', 'mpv'])
export const fuelType = pgEnum('fuel_type', ['petrol', 'diesel', 'cng', 'electric', 'hybrid'])
export const gearboxType = pgEnum('gearbox_type', ['manual', 'automatic'])
export const agreementStatus = pgEnum('agreement_status', [
  'proposed',
  'accepted',
  'declined',
  'ended',
])
const GROUP_STATES = [
  'open',
  'payment',
  'extended',
  'bidding',
  'negotiation',
  'confirmation',
  'repricing',
  'dealer_decision',
  'booking',
  'completed',
  'failed',
  'cancelled',
] as const satisfies readonly GroupState[]
export const groupState = pgEnum('group_state', GROUP_STATES)
export const memberState = pgEnum('member_state', [
  'waitlisted',
  'reserved',
  'paid',
  'confirmed',
  'opted_out',
  'left',
  'released',
  'refunded',
])
export const quoteStatus = pgEnum('quote_status', ['submitted', 'won', 'lost'])
export const paymentState = pgEnum('payment_state', [
  'created',
  'failed',
  'paid',
  'refund_pending',
  'refunded',
  'split_pending',
  'split',
])
export const splitReason = pgEnum('split_reason', ['sale', 'forfeit'])
export const refundState = pgEnum('refund_state', ['pending', 'done', 'problem'])
export const ledgerAccount = pgEnum('ledger_account', ['held', 'buyer', 'groupdrive', 'dealer'])
export const orderStep = pgEnum('order_step', [
  'awaiting_booking',
  'receipt_review',
  'booked',
  'invoiced',
  'registered',
  'delivered',
  'completed',
  'cancelled',
])
export const caseKind = pgEnum('case_kind', [
  'loan_rejected',
  'dealer_default',
  'receipt_review',
  'dispute',
  'payment_problem',
])
export const caseState = pgEnum('case_state', ['open', 'resolved'])
export const jobState = pgEnum('job_state', ['waiting', 'done', 'failed'])

// ---------- People ----------
/** Buyers, dealers and admins. Secrets are stored encrypted or hashed. */
export const users = pgTable(
  'users',
  {
    id: id(),
    role: userRole().notNull(),
    status: userStatus().notNull().default('active'),
    phone: text().unique(),
    email: text().unique(),
    name: text().notNull().default(''),
    city: text().notNull().default('Dehradun'),
    adultConfirmedAt: time(),
    termsAcceptedAt: time(),
    activeReservations: integer().notNull().default(0),
    passwordHash: text(),
    totpSecret: text(),
    totpEnabled: boolean().notNull().default(false),
    totpLastStep: integer().notNull().default(0),
    recoveryHashes: text()
      .array()
      .notNull()
      .default(sql`'{}'`),
    setupHash: text().unique(),
    setupExpiresAt: time(),
    ...times,
  },
  (t) => [
    index().on(t.role, t.createdAt),
    atLeast('users_reservations_check', t.activeReservations),
    check('users_email_check', sql`${t.email} = lower(${t.email})`),
  ],
)

/** One login on one device. */
export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    hash: text().notNull(),
    previousHash: text(),
    rotatedAt: time(),
    expiresAt: time().notNull(),
    revokedAt: time(),
    device: text(),
    ...times,
  },
  (t) => [index().on(t.userId), index().on(t.expiresAt)],
)

/** Login codes, stored as hashes. */
export const otps = pgTable(
  'otps',
  {
    phoneHash: text().primaryKey(),
    codeHash: text().notNull(),
    attempts: integer().notNull().default(0),
    expiresAt: time().notNull(),
  },
  (t) => [index().on(t.expiresAt)],
)

/** Attempt counters for rate limits. */
export const rates = pgTable(
  'rates',
  {
    key: text().primaryKey(),
    count: integer().notNull().default(1),
    expiresAt: time().notNull(),
  },
  (t) => [index().on(t.expiresAt)],
)

/** A dealership, linked to its login. */
export const dealers = pgTable('dealers', {
  id: id(),
  userId: uuid()
    .notNull()
    .unique()
    .references(() => users.id),
  legalName: text().notNull(),
  gstin: text().notNull().unique(),
  phone: text().notNull(),
  address: text().notNull().default(''),
  city: text().notNull().default('Dehradun'),
  status: dealerStatus().notNull().default('pending'),
  statusReason: text(),
  vendorId: text(),
  vendorApproved: boolean().notNull().default(false),
  ...times,
})
/** The brands each dealer sells. */
export const dealerBrands = pgTable(
  'dealer_brands',
  {
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    brandId: uuid()
      .notNull()
      .references(() => brands.id),
  },
  (t) => [primaryKey({ columns: [t.dealerId, t.brandId] }), index().on(t.brandId)],
)
/** Papers a dealer uploads for checking. */
export const dealerDocuments = pgTable(
  'dealer_documents',
  {
    id: id(),
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    type: documentType().notNull(),
    fileId: uuid()
      .notNull()
      .references(() => files.id),
    status: documentStatus().notNull().default('submitted'),
    ...times,
  },
  (t) => [index().on(t.dealerId, t.type), index().on(t.fileId)],
)

/** Details of an uploaded file. The file itself is in storage. */
export const files = pgTable('files', {
  id: id(),
  key: text().notNull().unique(),
  name: text(),
  contentType: text().notNull(),
  size: integer(),
  public: boolean().notNull().default(false),
  uploadedById: uuid()
    .notNull()
    .references(() => users.id),
  ...times,
})

// ---------- Catalogue ----------
/** Car makers. */
export const brands = pgTable('brands', {
  id: id(),
  name: text().notNull().unique(),
  slug: text().notNull().unique(),
  ...times,
})
/** Car models. */
export const cars = pgTable(
  'cars',
  {
    id: id(),
    brandId: uuid()
      .notNull()
      .references(() => brands.id),
    name: text().notNull(),
    slug: text().notNull().unique(),
    body: carBody().notNull(),
    description: text().notNull().default(''),
    imageId: uuid().references(() => files.id),
    active: boolean().notNull().default(true),
    ...times,
  },
  (t) => [index().on(t.brandId, t.active)],
)
/** Versions of a car, each with its listed price. */
export const variants = pgTable(
  'variants',
  {
    id: id(),
    carId: uuid()
      .notNull()
      .references(() => cars.id),
    name: text().notNull(),
    fuel: fuelType().notNull(),
    gearbox: gearboxType().notNull(),
    exShowroomPaise: paise(),
    colours: text()
      .array()
      .notNull()
      .default(sql`'{}'`),
    active: boolean().notNull().default(true),
    ...times,
  },
  (t) => [
    unique().on(t.carId, t.name, t.fuel, t.gearbox),
    atLeast('variants_price_check', t.exShowroomPaise),
  ],
)
/** What a dealer has in stock. */
export const inventory = pgTable(
  'inventory',
  {
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    variantId: uuid()
      .notNull()
      .references(() => variants.id),
    available: integer().notNull().default(0),
    leadDays: integer().notNull().default(0),
    ...times,
  },
  (t) => [
    primaryKey({ columns: [t.dealerId, t.variantId] }),
    atLeast('inventory_available_check', t.available),
    atLeast('inventory_lead_days_check', t.leadDays),
  ],
)
/** Buyers who want a car that has no group yet. */
export const interests = pgTable(
  'interests',
  {
    buyerId: uuid()
      .notNull()
      .references(() => users.id),
    carId: uuid()
      .notNull()
      .references(() => cars.id),
    city: text().notNull().default('Dehradun'),
    ...times,
  },
  (t) => [primaryKey({ columns: [t.buyerId, t.carId, t.city] }), index().on(t.carId)],
)
/** The minimum discounts a dealer has agreed to for a car. */
export const agreements = pgTable(
  'agreements',
  {
    id: id(),
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    carId: uuid()
      .notNull()
      .references(() => cars.id),
    city: text().notNull().default('Dehradun'),
    minimums: jsonb().$type<VariantMinimum[]>().notNull(),
    validUntil: time().notNull(),
    status: agreementStatus().notNull().default('proposed'),
    respondedAt: time(),
    ...times,
  },
  (t) => [index().on(t.carId, t.city, t.status), index().on(t.dealerId)],
)

// ---------- Groups and auctions ----------
/**
 * A buying group and its auction. Rules, minimums and the mix are JSON because they are
 * fixed copies of what was agreed, and must not change when the originals do.
 */
export const groups = pgTable(
  'groups',
  {
    id: id(),
    carId: uuid()
      .notNull()
      .references(() => cars.id),
    city: text().notNull().default('Dehradun'),
    creatorId: uuid()
      .notNull()
      .references(() => users.id),
    agreementId: uuid()
      .notNull()
      .references(() => agreements.id),
    state: groupState().notNull().default('open'),
    rules: jsonb().$type<DealRules>().notNull(),
    minimums: jsonb().$type<VariantMinimum[]>().notNull(),
    reservedCount: integer().notNull().default(0),
    paidCount: integer().notNull().default(0),
    waitlistCount: integer().notNull().default(0),
    phaseEndsAt: time(),
    remindedAt: time(),
    version: integer().notNull().default(1),
    mix: jsonb().$type<MixEntry[]>().notNull().default([]),
    baseCount: integer().notNull().default(0),
    tier: integer(),
    bidExtended: boolean().notNull().default(false),
    repriced: boolean().notNull().default(false),
    bidCount: integer(),
    winningQuoteId: uuid().references((): AnyPgColumn => quotes.id),
    failReason: text(),
    ...times,
  },
  (t) => [
    // Only one group that people can still join for each car and city
    uniqueIndex('groups_one_joinable')
      .on(t.carId, t.city)
      .where(sql`${t.state} in ('open', 'payment', 'extended')`),
    index().on(t.state, t.phaseEndsAt),
    atLeast('groups_reserved_check', t.reservedCount),
    atLeast('groups_paid_check', t.paidCount),
    atLeast('groups_waitlist_check', t.waitlistCount),
  ],
)

/** A buyer's place in a group. */
export const members = pgTable(
  'members',
  {
    id: id(),
    groupId: uuid()
      .notNull()
      .references(() => groups.id),
    buyerId: uuid()
      .notNull()
      .references(() => users.id),
    variantId: uuid()
      .notNull()
      .references(() => variants.id),
    colour: text().notNull().default('Any colour'),
    state: memberState().notNull(),
    // True from payment until the token is refunded or split
    holdsToken: boolean().notNull().default(false),
    confirmedAt: time(),
    contactConsentAt: time(),
    ...times,
  },
  (t) => [
    unique().on(t.groupId, t.buyerId),
    uniqueIndex('members_one_token_per_buyer')
      .on(t.buyerId)
      .where(sql`${t.holdsToken}`),
    index().on(t.buyerId, t.state),
    index().on(t.groupId, t.state, t.createdAt),
  ],
)

/** The history of a group's stages. */
export const groupEvents = pgTable(
  'group_events',
  {
    id: id(),
    groupId: uuid()
      .notNull()
      .references(() => groups.id),
    from: groupState(),
    to: groupState().notNull(),
    reason: text().notNull().default(''),
    actorId: uuid().references(() => users.id),
    ...times,
  },
  (t) => [index().on(t.groupId, t.createdAt)],
)
/** Dealers invited to quote for a group. */
export const invitations = pgTable(
  'invitations',
  {
    groupId: uuid()
      .notNull()
      .references(() => groups.id),
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    viewedAt: time(),
    ...times,
  },
  (t) => [primaryKey({ columns: [t.groupId, t.dealerId] }), index().on(t.dealerId, t.createdAt)],
)
/** A dealer's current quote. */
export const quotes = pgTable(
  'quotes',
  {
    id: id(),
    groupId: uuid()
      .notNull()
      .references(() => groups.id),
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    lines: jsonb().$type<QuoteLine[]>().notNull(),
    perks: text().notNull().default(''),
    colourNote: text().notNull().default(''),
    deliveryDays: integer().notNull(),
    totalPaise: paise(),
    pricedAt: time().notNull(),
    status: quoteStatus().notNull().default('submitted'),
    ...times,
  },
  (t) => [
    unique().on(t.groupId, t.dealerId),
    index().on(t.dealerId, t.status),
    atLeast('quotes_total_check', t.totalPaise),
    atLeast('quotes_delivery_check', t.deliveryDays, 1),
  ],
)
/** Every version of every quote. The database refuses to edit or delete these. */
export const quoteRevisions = pgTable(
  'quote_revisions',
  {
    id: id(),
    quoteId: uuid()
      .notNull()
      .references(() => quotes.id),
    round: groupState().notNull(),
    copy: jsonb().notNull(),
    createdAt: times.createdAt,
  },
  (t) => [index().on(t.quoteId, t.createdAt)],
)

// ---------- Money ----------
/** A buyer's token payment. */
export const payments = pgTable(
  'payments',
  {
    id: id(),
    memberId: uuid()
      .notNull()
      .references(() => members.id),
    groupId: uuid()
      .notNull()
      .references(() => groups.id),
    buyerId: uuid()
      .notNull()
      .references(() => users.id),
    amountPaise: paise(),
    platformPaise: paise(),
    dealerPaise: paise(),
    state: paymentState().notNull().default('created'),
    splitReason: splitReason(),
    provider: text().notNull(),
    orderId: text().notNull().unique(),
    providerPaymentId: text().unique(),
    checkout: jsonb().$type<Checkout>(),
    paidAt: time(),
    problem: text(),
    ...times,
  },
  (t) => [
    // One unfinished payment per place in a group. A late payment is always recorded, then refunded.
    uniqueIndex('payments_one_unfinished')
      .on(t.memberId)
      .where(sql`${t.state} = 'created'`),
    index().on(t.memberId, t.createdAt),
    index().on(t.state, t.createdAt),
    index().on(t.buyerId),
    atLeast('payments_amount_check', t.amountPaise),
    atLeast('payments_platform_check', t.platformPaise),
    atLeast('payments_dealer_check', t.dealerPaise),
  ],
)
/** A refund and its progress at the gateway. */
export const refunds = pgTable(
  'refunds',
  {
    id: id(),
    paymentId: uuid()
      .notNull()
      .unique()
      .references(() => payments.id),
    refundId: text().notNull().unique(),
    amountPaise: paise(),
    reason: text().notNull(),
    state: refundState().notNull().default('pending'),
    doneAt: time(),
    ...times,
  },
  (t) => [atLeast('refunds_amount_check', t.amountPaise)],
)
/** Every movement of money. The database refuses to edit or delete these. */
export const ledger = pgTable(
  'ledger',
  {
    paymentId: uuid()
      .notNull()
      .references(() => payments.id),
    movement: text().notNull(),
    account: ledgerAccount().notNull(),
    amountPaise: paise(),
    createdAt: times.createdAt,
  },
  (t) => [primaryKey({ columns: [t.paymentId, t.movement, t.account] })],
)
/** Messages from the gateway, each saved once. */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    provider: text().notNull(),
    eventId: text().notNull(),
    body: jsonb().$type<GatewayEvent>().notNull(),
    processedAt: time(),
    ...times,
  },
  (t) => [primaryKey({ columns: [t.provider, t.eventId] })],
)

// ---------- Orders and support ----------
/** The price a buyer agreed to, copied so it can never change. */
export interface AgreedPrice {
  exShowroomPaise: number
  discountPaise: number
  rtoPaise: number
  insurancePaise: number
  otherPaise: number
  totalPaise: number
  tier: number
  perks: string
  colourNote: string
}
/** One buyer's car order. */
export const orders = pgTable(
  'orders',
  {
    id: id(),
    memberId: uuid()
      .notNull()
      .unique()
      .references(() => members.id),
    groupId: uuid()
      .notNull()
      .references(() => groups.id),
    buyerId: uuid()
      .notNull()
      .references(() => users.id),
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    paymentId: uuid()
      .notNull()
      .references(() => payments.id),
    carId: uuid()
      .notNull()
      .references(() => cars.id),
    variantId: uuid()
      .notNull()
      .references(() => variants.id),
    colour: text().notNull(),
    price: jsonb().$type<AgreedPrice>().notNull(),
    step: orderStep().notNull().default('awaiting_booking'),
    bookBy: time().notNull(),
    bookingExtended: boolean().notNull().default(false),
    receiptId: uuid().references(() => files.id),
    receiptAt: time(),
    expectedDelivery: time(),
    lateAlertAt: time(),
    cancelReason: text(),
    history: jsonb().$type<{ step: string; note: string; at: string }[]>().notNull(),
    ...times,
  },
  (t) => [
    index().on(t.dealerId, t.step),
    index().on(t.buyerId),
    index().on(t.groupId, t.step),
    index().on(t.step, t.bookBy),
    index().on(t.receiptId),
    index().on(t.paymentId),
  ],
)
/** Claims, disputes and payment problems for admins. */
export const cases = pgTable(
  'cases',
  {
    id: id(),
    kind: caseKind().notNull(),
    orderId: uuid().references(() => orders.id),
    paymentId: uuid().references(() => payments.id),
    openedById: uuid().references(() => users.id),
    message: text().notNull(),
    evidenceId: uuid().references(() => files.id),
    state: caseState().notNull().default('open'),
    outcome: text(),
    resolution: text(),
    resolvedById: uuid().references(() => users.id),
    // Stops the same case being opened twice. Cleared when it is resolved.
    openKey: text().unique(),
    ...times,
  },
  (t) => [index().on(t.state, t.createdAt), index().on(t.orderId), index().on(t.openedById)],
)
/** Buyer reviews of dealers. */
export const reviews = pgTable(
  'reviews',
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .unique()
      .references(() => orders.id),
    buyerId: uuid()
      .notNull()
      .references(() => users.id),
    dealerId: uuid()
      .notNull()
      .references(() => dealers.id),
    carId: uuid()
      .notNull()
      .references(() => cars.id),
    rating: integer().notNull(),
    comment: text().notNull().default(''),
    hidden: boolean().notNull().default(false),
    ...times,
  },
  (t) => [
    index().on(t.carId, t.hidden),
    check('reviews_rating_check', sql`${t.rating} between 1 and 5`),
  ],
)

// ---------- Operations ----------
/** In-app alerts. */
export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    title: text().notNull(),
    body: text().notNull().default(''),
    link: text(),
    readAt: time(),
    dedupeKey: text().notNull().unique(),
    ...times,
  },
  (t) => [index().on(t.userId, t.createdAt)],
)
/** The admin activity log. The database refuses to edit or delete these. */
export const audits = pgTable(
  'audits',
  {
    id: id(),
    actorId: uuid().references(() => users.id),
    action: text().notNull(),
    target: text(),
    details: jsonb(),
    createdAt: times.createdAt,
  },
  (t) => [index().on(t.createdAt)],
)
/** Settings that admins can change. */
export const settings = pgTable('settings', {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  ...times,
})
/** Background work waiting to run. */
export const jobs = pgTable(
  'jobs',
  {
    id: id(),
    type: text().notNull(),
    key: text().notNull().unique(),
    data: jsonb().$type<Record<string, string>>().notNull().default({}),
    state: jobState().notNull().default('waiting'),
    runAt: time().notNull().default(clock),
    lockedUntil: time(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    doneAt: time(),
    ...times,
  },
  (t) => [
    // Small, because finished jobs are left out
    index('jobs_waiting')
      .on(t.runAt)
      .where(sql`${t.state} = 'waiting'`),
    index().on(t.doneAt),
  ],
)

/** Answers to changes already made, so a repeated request is not run twice. Kept for a day. */
export const idempotency = pgTable(
  'idempotency',
  {
    key: text().primaryKey(),
    bodyHash: text().notNull(),
    status: integer(),
    // Plain JSON keeps the answer exactly as it was first sent
    response: json(),
    lockedUntil: time().notNull(),
    createdAt: times.createdAt,
  },
  (t) => [index().on(t.createdAt)],
)
/** Response times for one route in one hour, added up across all servers. Kept for two weeks. */
export const metrics = pgTable(
  'metrics',
  {
    hour: time().notNull(),
    route: text().notNull(),
    counts: integer().array().notNull(),
    errorCount: integer().notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.hour, t.route] })],
)

// ---------- Links used when loading rows together ----------
export const dealerRelations = relations(dealers, ({ one, many }) => ({
  user: one(users, { fields: [dealers.userId], references: [users.id] }),
  brands: many(dealerBrands),
  documents: many(dealerDocuments),
}))
export const dealerBrandRelations = relations(dealerBrands, ({ one }) => ({
  dealer: one(dealers, { fields: [dealerBrands.dealerId], references: [dealers.id] }),
  brand: one(brands, { fields: [dealerBrands.brandId], references: [brands.id] }),
}))
export const dealerDocumentRelations = relations(dealerDocuments, ({ one }) => ({
  dealer: one(dealers, { fields: [dealerDocuments.dealerId], references: [dealers.id] }),
}))
export const carRelations = relations(cars, ({ one, many }) => ({
  brand: one(brands, { fields: [cars.brandId], references: [brands.id] }),
  variants: many(variants),
}))
export const variantRelations = relations(variants, ({ one }) => ({
  car: one(cars, { fields: [variants.carId], references: [cars.id] }),
}))
export const agreementRelations = relations(agreements, ({ one }) => ({
  dealer: one(dealers, { fields: [agreements.dealerId], references: [dealers.id] }),
  car: one(cars, { fields: [agreements.carId], references: [cars.id] }),
}))
export const groupRelations = relations(groups, ({ one }) => ({
  car: one(cars, { fields: [groups.carId], references: [cars.id] }),
}))
export const memberRelations = relations(members, ({ one }) => ({
  group: one(groups, { fields: [members.groupId], references: [groups.id] }),
  buyer: one(users, { fields: [members.buyerId], references: [users.id] }),
  variant: one(variants, { fields: [members.variantId], references: [variants.id] }),
}))
export const invitationRelations = relations(invitations, ({ one }) => ({
  dealer: one(dealers, { fields: [invitations.dealerId], references: [dealers.id] }),
}))
export const quoteRelations = relations(quotes, ({ one }) => ({
  dealer: one(dealers, { fields: [quotes.dealerId], references: [dealers.id] }),
}))
export const paymentRelations = relations(payments, ({ one }) => ({
  buyer: one(users, { fields: [payments.buyerId], references: [users.id] }),
  refund: one(refunds, { fields: [payments.id], references: [refunds.paymentId] }),
}))
export const orderRelations = relations(orders, ({ one }) => ({
  buyer: one(users, { fields: [orders.buyerId], references: [users.id] }),
  dealer: one(dealers, { fields: [orders.dealerId], references: [dealers.id] }),
  payment: one(payments, { fields: [orders.paymentId], references: [payments.id] }),
  car: one(cars, { fields: [orders.carId], references: [cars.id] }),
  variant: one(variants, { fields: [orders.variantId], references: [variants.id] }),
  review: one(reviews, { fields: [orders.id], references: [reviews.orderId] }),
}))
export const caseRelations = relations(cases, ({ one }) => ({
  order: one(orders, { fields: [cases.orderId], references: [orders.id] }),
  payment: one(payments, { fields: [cases.paymentId], references: [payments.id] }),
}))
export const reviewRelations = relations(reviews, ({ one }) => ({
  buyer: one(users, { fields: [reviews.buyerId], references: [users.id] }),
  dealer: one(dealers, { fields: [reviews.dealerId], references: [dealers.id] }),
}))
export const auditRelations = relations(audits, ({ one }) => ({
  actor: one(users, { fields: [audits.actorId], references: [users.id] }),
}))

/** Rows as they are read from the database. */
export type User = typeof users.$inferSelect
export type Dealer = typeof dealers.$inferSelect
export type Car = typeof cars.$inferSelect
export type Brand = typeof brands.$inferSelect
export type Variant = typeof variants.$inferSelect
export type Group = typeof groups.$inferSelect
export type Member = typeof members.$inferSelect
export type Payment = typeof payments.$inferSelect
export type Order = typeof orders.$inferSelect
export type Case = typeof cases.$inferSelect
