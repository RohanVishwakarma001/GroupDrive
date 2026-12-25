// The shapes of data the API sends.
import type { DealRules, GroupState, QuoteLine, VariantMinimum } from '../../../shared/rules.ts'

export type Role = 'buyer' | 'dealer' | 'admin' | 'owner'
export interface User {
  id: string
  role: Role
  name: string
  phone?: string
  email?: string
  city: string
  profileComplete: boolean
}
export interface CarInfo {
  id: string
  name: string
  slug: string
  body: 'hatchback' | 'sedan' | 'suv' | 'mpv'
  description: string
  image: string | null
  brand: { id: string; name: string }
}
export interface VariantInfo {
  id: string
  name: string
  fuel: string
  gearbox: string
  exShowroomPaise: number
  colours: string[]
}
export interface GroupInfo {
  id: string
  state: GroupState
  city: string
  phaseEndsAt?: string
  reservedCount: number
  paidCount: number
  waitlistCount: number
  tier?: number
  repriced: boolean
  baseCount: number
  failReason?: string
  createdAt: string
  rules: DealRules
  minimums: VariantMinimum[]
}
export type MemberState =
  'waitlisted' | 'reserved' | 'paid' | 'confirmed' | 'opted_out' | 'left' | 'released' | 'refunded'
export type PaymentState =
  'created' | 'failed' | 'paid' | 'refund_pending' | 'refunded' | 'split_pending' | 'split'
export interface Offer {
  id: string
  winner: boolean
  dealer: string
  perks: string
  colourNote: string
  deliveryDays: number
  line: QuoteLine
}
export interface GroupDetail {
  group: GroupInfo
  car: CarInfo
  variants: VariantInfo[]
  offers: Offer[] | null
  members: { name: string; variantId: string; paid: boolean; you: boolean }[]
  events: { to: GroupState; reason: string; at: string }[]
  me: null | {
    state: MemberState
    variantId: string
    colour: string
    orderId: string | null
    payment: null | { id: string; state: PaymentState }
    canLeave: boolean
  }
}
export interface CarListItem extends CarInfo {
  fromPaise: number
  fuels: string[]
  group: GroupInfo | null
  groupReady: boolean
  bestDiscountPaise: number | null
  minimums: VariantMinimum[]
}
export type OrderStep =
  | 'awaiting_booking'
  | 'receipt_review'
  | 'booked'
  | 'invoiced'
  | 'registered'
  | 'delivered'
  | 'completed'
  | 'cancelled'
export interface OrderDetail {
  id: string
  groupId: string
  carName: string
  variant: string
  colour: string
  step: OrderStep
  bookBy: string
  expectedDelivery?: string
  receipt: string | null
  cancelReason?: string
  price: {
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
  history: { step: OrderStep; note?: string; at: string }[]
  dealer: { name: string; phone: string; address: string }
  buyer: { name: string; phone?: string; email?: string }
  token: {
    state: PaymentState
    amountPaise: number
    dealerPaise: number
    reason?: 'sale' | 'forfeit'
  }
  cases: {
    id: string
    kind: string
    message: string
    state: 'open' | 'resolved'
    outcome?: string
    resolution?: string
    at: string
  }[]
  review: null | { rating: number; comment: string }
}
