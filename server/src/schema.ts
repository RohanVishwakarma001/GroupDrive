// Every database collection. Unknown fields are refused, and unique indexes protect against duplicates.
import mongoose, { Schema, type InferSchemaType, type HydratedDocument } from 'mongoose'

const id = Schema.Types.ObjectId
const mixed = Schema.Types.Mixed
const opts = { timestamps: true, strict: 'throw' } as const
/** A link to another collection. */
const ref = (name: string, required = true) => ({ type: id, ref: name, required })
/** Money: a whole number of paise, never negative. */
const paise = { type: Number, required: true, min: 0, validate: Number.isInteger } as const
const tier = new Schema(
  { size: { type: Number, required: true }, discountPaise: paise },
  { _id: false },
)
const variantMinimum = new Schema(
  { variantId: { type: String, required: true }, tiers: [tier] },
  { _id: false },
)
const quoteLine = new Schema(
  {
    variantId: { type: String, required: true },
    exShowroomPaise: paise,
    rtoPaise: paise,
    insurancePaise: paise,
    otherPaise: paise,
    tiers: [tier],
  },
  { _id: false },
)

// ---------- People ----------
/** Buyers, dealers and admins. Secrets are stored encrypted or hashed. */
const userSchema = new Schema(
  {
    role: { type: String, enum: ['buyer', 'dealer', 'admin', 'owner'], required: true },
    status: {
      type: String,
      enum: ['invited', 'active', 'suspended', 'deleted'],
      default: 'active',
    },
    phone: String,
    email: { type: String, lowercase: true, trim: true },
    name: { type: String, default: '' },
    city: { type: String, default: 'Dehradun' },
    adultConfirmedAt: Date,
    termsAcceptedAt: Date,
    activeReservations: { type: Number, default: 0, min: 0 },
    passwordHash: String,
    totpSecret: String,
    totpEnabled: { type: Boolean, default: false },
    totpLastStep: { type: Number, default: 0 },
    recoveryHashes: [String],
    setupHash: String,
    setupExpiresAt: Date,
  },
  opts,
)
userSchema.index(
  { phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: 'string' } } },
)
userSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string' } } },
)
userSchema.index({ setupHash: 1 }, { sparse: true })

/** One login on one device. */
const sessionSchema = new Schema(
  {
    user: ref('User'),
    hash: { type: String, required: true },
    previousHash: String,
    rotatedAt: Date,
    expiresAt: { type: Date, required: true },
    revokedAt: Date,
    device: String,
  },
  opts,
)
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
sessionSchema.index({ user: 1 })

/** Login codes, stored as hashes. */
const otpSchema = new Schema(
  {
    phoneHash: { type: String, required: true, unique: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  opts,
)
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

/** Attempt counters for rate limits. */
const rateSchema = new Schema({
  _id: String,
  count: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
})
rateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

/** A dealership, linked to its login. */
const dealerSchema = new Schema(
  {
    user: { ...ref('User'), unique: true },
    legalName: { type: String, required: true },
    gstin: { type: String, required: true, unique: true, uppercase: true },
    phone: { type: String, required: true },
    address: { type: String, default: '' },
    city: { type: String, default: 'Dehradun' },
    brands: [{ type: id, ref: 'Brand' }],
    status: {
      type: String,
      enum: ['pending', 'verified', 'rejected', 'suspended'],
      default: 'pending',
    },
    statusReason: String,
    vendorId: String,
    vendorApproved: { type: Boolean, default: false },
  },
  opts,
)
/** Papers a dealer uploads for checking. */
const dealerDocumentSchema = new Schema(
  {
    dealer: ref('Dealer'),
    type: { type: String, enum: ['gst', 'licence', 'authorisation', 'other'], required: true },
    file: ref('File'),
    status: { type: String, enum: ['submitted', 'approved', 'rejected'], default: 'submitted' },
  },
  opts,
)
dealerDocumentSchema.index({ dealer: 1, type: 1 })

/** Details of an uploaded file. The file itself is in storage. */
const fileSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    name: String,
    contentType: { type: String, required: true },
    size: Number,
    public: { type: Boolean, default: false },
    uploadedBy: ref('User'),
  },
  opts,
)

// ---------- Catalogue ----------
/** Car makers. */
const brandSchema = new Schema(
  {
    name: { type: String, required: true, unique: true },
    slug: { type: String, required: true, unique: true },
  },
  opts,
)
/** Car models. */
const carSchema = new Schema(
  {
    brand: ref('Brand'),
    name: { type: String, required: true },
    slug: { type: String, required: true, unique: true },
    body: { type: String, enum: ['hatchback', 'sedan', 'suv', 'mpv'], required: true },
    description: { type: String, default: '' },
    image: ref('File', false),
    active: { type: Boolean, default: true },
  },
  opts,
)
carSchema.index({ brand: 1, active: 1 })
/** Versions of a car, each with its listed price. */
const variantSchema = new Schema(
  {
    car: ref('Car'),
    name: { type: String, required: true },
    fuel: { type: String, enum: ['petrol', 'diesel', 'cng', 'electric', 'hybrid'], required: true },
    gearbox: { type: String, enum: ['manual', 'automatic'], required: true },
    exShowroomPaise: paise,
    colours: [String],
    active: { type: Boolean, default: true },
  },
  opts,
)
variantSchema.index({ car: 1, name: 1, fuel: 1, gearbox: 1 }, { unique: true })
/** What a dealer has in stock. */
const inventorySchema = new Schema(
  {
    dealer: ref('Dealer'),
    variant: ref('Variant'),
    colours: [String],
    available: { type: Number, default: 0, min: 0 },
    leadDays: { type: Number, default: 0, min: 0 },
  },
  opts,
)
inventorySchema.index({ dealer: 1, variant: 1 }, { unique: true })
/** Buyers who want a car that has no group yet. */
const interestSchema = new Schema(
  { buyer: ref('User'), car: ref('Car'), city: { type: String, default: 'Dehradun' } },
  opts,
)
interestSchema.index({ buyer: 1, car: 1, city: 1 }, { unique: true })
/** The minimum discounts a dealer has agreed to for a car. */
const agreementSchema = new Schema(
  {
    dealer: ref('Dealer'),
    car: ref('Car'),
    city: { type: String, default: 'Dehradun' },
    minimums: [variantMinimum],
    validUntil: { type: Date, required: true },
    status: {
      type: String,
      enum: ['proposed', 'accepted', 'declined', 'ended'],
      default: 'proposed',
    },
    respondedAt: Date,
  },
  opts,
)
agreementSchema.index({ car: 1, city: 1, status: 1 })

// ---------- Groups and auctions ----------
/** A buying group and its auction. */
const groupSchema = new Schema(
  {
    car: ref('Car'),
    city: { type: String, default: 'Dehradun' },
    creator: ref('User'),
    agreement: ref('Agreement'),
    state: { type: String, required: true, default: 'open' },
    rules: { type: mixed, required: true },
    minimums: [variantMinimum],
    reservedCount: { type: Number, default: 0, min: 0 },
    paidCount: { type: Number, default: 0, min: 0 },
    waitlistCount: { type: Number, default: 0, min: 0 },
    phaseEndsAt: Date,
    remindedAt: Date,
    version: { type: Number, default: 1 },
    // Set while the group is joinable, so each car and city has only one joinable group.
    activeKey: String,
    mix: [new Schema({ variantId: String, count: Number }, { _id: false })],
    baseCount: { type: Number, default: 0 },
    tier: Number,
    bidExtended: { type: Boolean, default: false },
    repriced: { type: Boolean, default: false },
    bidCount: Number,
    winningQuote: ref('Quote', false),
    failReason: String,
  },
  opts,
)
groupSchema.index(
  { activeKey: 1 },
  { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } },
)
groupSchema.index({ state: 1, phaseEndsAt: 1 })
groupSchema.index({ car: 1, state: 1 })

/** A buyer's place in a group. */
const memberSchema = new Schema(
  {
    group: ref('Group'),
    buyer: ref('User'),
    variant: ref('Variant'),
    colour: { type: String, default: 'Any colour' },
    state: {
      type: String,
      enum: [
        'waitlisted',
        'reserved',
        'paid',
        'confirmed',
        'opted_out',
        'left',
        'released',
        'refunded',
      ],
      required: true,
    },
    // True from payment until the token is refunded or split. One per buyer.
    holdsToken: { type: Boolean, default: false },
    confirmedAt: Date,
    contactConsentAt: Date,
  },
  opts,
)
memberSchema.index({ group: 1, buyer: 1 }, { unique: true })
memberSchema.index(
  { buyer: 1 },
  { unique: true, partialFilterExpression: { holdsToken: true }, name: 'one_token_per_buyer' },
)
memberSchema.index({ buyer: 1, state: 1 })
memberSchema.index({ group: 1, state: 1, createdAt: 1 })

/** The history of a group's stages. */
const groupEventSchema = new Schema(
  { group: ref('Group'), from: String, to: String, reason: String, actor: ref('User', false) },
  opts,
)
groupEventSchema.index({ group: 1, createdAt: 1 })
/** Dealers invited to quote for a group. */
const invitationSchema = new Schema(
  { group: ref('Group'), dealer: ref('Dealer'), viewedAt: Date },
  opts,
)
invitationSchema.index({ group: 1, dealer: 1 }, { unique: true })
invitationSchema.index({ dealer: 1 })
/** A dealer's current quote. */
const quoteSchema = new Schema(
  {
    group: ref('Group'),
    dealer: ref('Dealer'),
    lines: [quoteLine],
    perks: { type: String, default: '' },
    colourNote: { type: String, default: '' },
    deliveryDays: { type: Number, required: true, min: 1 },
    totalPaise: paise,
    pricedAt: { type: Date, required: true },
    status: { type: String, enum: ['submitted', 'won', 'lost'], default: 'submitted' },
  },
  opts,
)
quoteSchema.index({ group: 1, dealer: 1 }, { unique: true })
/** Every version of every quote. Never edited. */
const quoteRevisionSchema = new Schema(
  {
    quote: ref('Quote'),
    group: ref('Group'),
    dealer: ref('Dealer'),
    round: String,
    copy: { type: mixed, required: true },
  },
  opts,
)
quoteRevisionSchema.index({ quote: 1, createdAt: 1 })

// ---------- Money ----------
/** A buyer's token payment. */
const paymentSchema = new Schema(
  {
    member: ref('Member'),
    group: ref('Group'),
    buyer: ref('User'),
    amountPaise: paise,
    platformPaise: paise,
    dealerPaise: paise,
    state: {
      type: String,
      enum: ['created', 'failed', 'paid', 'refund_pending', 'refunded', 'split_pending', 'split'],
      default: 'created',
    },
    splitReason: { type: String, enum: ['sale', 'forfeit'] },
    provider: { type: String, required: true },
    orderId: { type: String, required: true, unique: true },
    providerPaymentId: String,
    checkout: mixed,
    paidAt: Date,
    problem: String,
    // One live payment per membership; cleared when it fails or is refunded.
    activeKey: String,
  },
  opts,
)
paymentSchema.index(
  { activeKey: 1 },
  { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } },
)
paymentSchema.index(
  { providerPaymentId: 1 },
  { unique: true, partialFilterExpression: { providerPaymentId: { $type: 'string' } } },
)
paymentSchema.index({ state: 1, createdAt: 1 })
paymentSchema.index({ buyer: 1 })
/** A refund and its progress at the gateway. */
const refundSchema = new Schema(
  {
    payment: { ...ref('Payment'), unique: true },
    refundId: { type: String, required: true, unique: true },
    amountPaise: paise,
    reason: String,
    state: { type: String, enum: ['pending', 'done', 'problem'], default: 'pending' },
    doneAt: Date,
  },
  opts,
)
/** Every movement of money. Never edited. */
const ledgerSchema = new Schema(
  {
    payment: ref('Payment'),
    movement: { type: String, required: true },
    account: { type: String, enum: ['held', 'buyer', 'groupdrive', 'dealer'], required: true },
    amountPaise: { type: Number, required: true },
  },
  opts,
)
ledgerSchema.index({ payment: 1, movement: 1, account: 1 }, { unique: true })
/** Messages from the gateway, each saved once. */
const webhookSchema = new Schema(
  {
    provider: String,
    eventId: { type: String, required: true },
    body: { type: mixed, required: true },
    processedAt: Date,
  },
  opts,
)
webhookSchema.index({ provider: 1, eventId: 1 }, { unique: true })

// ---------- Orders and support ----------
/** One buyer's car order, with a fixed copy of the agreed price. */
const orderSchema = new Schema(
  {
    member: { ...ref('Member'), unique: true },
    group: ref('Group'),
    buyer: ref('User'),
    dealer: ref('Dealer'),
    payment: ref('Payment'),
    car: ref('Car'),
    variant: ref('Variant'),
    colour: String,
    price: { type: mixed, required: true },
    step: {
      type: String,
      enum: [
        'awaiting_booking',
        'receipt_review',
        'booked',
        'invoiced',
        'registered',
        'delivered',
        'completed',
        'cancelled',
      ],
      default: 'awaiting_booking',
    },
    bookBy: { type: Date, required: true },
    bookingExtended: { type: Boolean, default: false },
    receipt: ref('File', false),
    receiptAt: Date,
    expectedDelivery: Date,
    lateAlertAt: Date,
    cancelReason: String,
    history: [new Schema({ step: String, note: String, at: Date }, { _id: false })],
  },
  opts,
)
orderSchema.index({ dealer: 1, step: 1 })
orderSchema.index({ buyer: 1 })
orderSchema.index({ group: 1, step: 1 })
/** Claims, disputes and payment problems for admins. */
const caseSchema = new Schema(
  {
    kind: {
      type: String,
      enum: ['loan_rejected', 'dealer_default', 'receipt_review', 'dispute', 'payment_problem'],
      required: true,
    },
    order: ref('Order', false),
    payment: ref('Payment', false),
    openedBy: ref('User', false),
    message: { type: String, required: true },
    evidence: ref('File', false),
    state: { type: String, enum: ['open', 'resolved'], default: 'open' },
    outcome: String,
    resolution: String,
    resolvedBy: ref('User', false),
    // Stops the same automatic case being opened twice.
    openKey: String,
  },
  opts,
)
caseSchema.index({ state: 1, createdAt: 1 })
caseSchema.index({ order: 1 })
caseSchema.index(
  { openKey: 1 },
  { unique: true, partialFilterExpression: { openKey: { $type: 'string' } } },
)
/** Buyer reviews of dealers. */
const reviewSchema = new Schema(
  {
    order: { ...ref('Order'), unique: true },
    buyer: ref('User'),
    dealer: ref('Dealer'),
    car: ref('Car'),
    rating: { type: Number, min: 1, max: 5, required: true },
    comment: { type: String, default: '' },
    hidden: { type: Boolean, default: false },
  },
  opts,
)
reviewSchema.index({ car: 1, hidden: 1 })

// ---------- Operations ----------
/** In-app alerts. */
const notificationSchema = new Schema(
  {
    user: ref('User'),
    title: { type: String, required: true },
    body: { type: String, default: '' },
    link: String,
    readAt: Date,
    dedupeKey: { type: String, required: true, unique: true },
  },
  opts,
)
notificationSchema.index({ user: 1, createdAt: -1 })
/** The admin activity log. */
const auditSchema = new Schema(
  {
    actor: ref('User', false),
    action: { type: String, required: true },
    target: String,
    details: mixed,
    ip: String,
  },
  opts,
)
auditSchema.index({ createdAt: -1 })
/** Settings that admins can change. */
const settingSchema = new Schema({ _id: String, value: { type: mixed, required: true } }, opts)
/** Background work waiting to run. */
const jobSchema = new Schema(
  {
    type: { type: String, required: true },
    key: { type: String, required: true, unique: true },
    data: { type: mixed, default: {} },
    state: { type: String, enum: ['waiting', 'done', 'failed'], default: 'waiting' },
    runAt: { type: Date, default: Date.now },
    lockedUntil: { type: Date, default: () => new Date(0) },
    attempts: { type: Number, default: 0 },
    lastError: String,
    doneAt: Date,
  },
  opts,
)
jobSchema.index({ state: 1, runAt: 1 })
jobSchema.index({ doneAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 })

/** Answers to changes already made, so a repeated request is not run twice. Kept for a day. */
const idempotencySchema = new Schema(
  {
    _id: String,
    bodyHash: { type: String, required: true },
    status: Number,
    response: mixed,
    lockedUntil: { type: Date, required: true },
  },
  opts,
)
idempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 })
/** Response times for one route in one hour, added up across all servers. Kept for two weeks. */
const metricSchema = new Schema(
  {
    hour: { type: Date, required: true },
    route: { type: String, required: true },
    counts: { type: mixed, default: {} },
    errorCount: { type: Number, default: 0 },
  },
  opts,
)
metricSchema.index({ hour: 1, route: 1 }, { unique: true })
metricSchema.index({ hour: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 14 })

/** Creates a model with types taken from its schema. */
const model = <S extends Schema>(name: string, schema: S) =>
  mongoose.model<InferSchemaType<S>>(name, schema as never)

export const User = model('User', userSchema)
export const Session = model('Session', sessionSchema)
export const Otp = model('Otp', otpSchema)
export const Rate = mongoose.model('Rate', rateSchema)
export const Dealer = model('Dealer', dealerSchema)
export const DealerDocument = model('DealerDocument', dealerDocumentSchema)
export const File = model('File', fileSchema)
export const Brand = model('Brand', brandSchema)
export const Car = model('Car', carSchema)
export const Variant = model('Variant', variantSchema)
export const Inventory = model('Inventory', inventorySchema)
export const Interest = model('Interest', interestSchema)
export const Agreement = model('Agreement', agreementSchema)
export const Group = model('Group', groupSchema)
export const Member = model('Member', memberSchema)
export const GroupEvent = model('GroupEvent', groupEventSchema)
export const Invitation = model('Invitation', invitationSchema)
export const Quote = model('Quote', quoteSchema)
export const QuoteRevision = model('QuoteRevision', quoteRevisionSchema)
export const Payment = model('Payment', paymentSchema)
export const Refund = model('Refund', refundSchema)
export const Ledger = model('Ledger', ledgerSchema)
export const WebhookEvent = model('WebhookEvent', webhookSchema)
export const Order = model('Order', orderSchema)
export const Case = model('Case', caseSchema)
export const Review = model('Review', reviewSchema)
export const Notification = model('Notification', notificationSchema)
export const Audit = model('Audit', auditSchema)
export const Setting = mongoose.model('Setting', settingSchema)
export const Job = model('Job', jobSchema)
export const Idempotency = mongoose.model('Idempotency', idempotencySchema)
export const Metric = model('Metric', metricSchema)

/** Types for documents loaded from the database. */
export type UserDoc = HydratedDocument<InferSchemaType<typeof userSchema>>
export type DealerDoc = HydratedDocument<InferSchemaType<typeof dealerSchema>>
export type GroupDoc = HydratedDocument<InferSchemaType<typeof groupSchema>>
export type MemberDoc = HydratedDocument<InferSchemaType<typeof memberSchema>>
export type PaymentDoc = HydratedDocument<InferSchemaType<typeof paymentSchema>>
export type OrderDoc = HydratedDocument<InferSchemaType<typeof orderSchema>>
export type CaseDoc = HydratedDocument<InferSchemaType<typeof caseSchema>>
