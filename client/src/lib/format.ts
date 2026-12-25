// Dates, money and status names as people see them.
import { formatRupees, type GroupState } from '../../../shared/rules.ts'
import { t } from './i18n.ts'
import type { MemberState, OrderStep, PaymentState } from './types.ts'

export const rupees = formatRupees
/** Always Indian time, wherever the browser is. */
const zone = { timeZone: 'Asia/Kolkata' } as const
export const date = (value: string | Date) =>
  new Intl.DateTimeFormat('en-IN', {
    ...zone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(value))
export const dateTime = (value: string | Date) =>
  new Intl.DateTimeFormat('en-IN', {
    ...zone,
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value))
/** Turns "some_value" into "Some value". */
export const sentence = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1).replace(/_/g, ' ')

/** Names for each stage, step and state used by the API. */
export const groupStates: Record<GroupState, string> = {
  open: t('Open to join'),
  payment: t('Collecting tokens'),
  extended: t('Needs more paid members'),
  bidding: t('Dealers are bidding'),
  negotiation: t('Final dealer round'),
  confirmation: t('Offer ready to confirm'),
  repricing: t('Price changed, confirm again'),
  dealer_decision: t('Waiting for the dealer'),
  booking: t('Booking in progress'),
  completed: t('Completed'),
  failed: t('Ended without a deal'),
  cancelled: t('Cancelled'),
}
export const memberStates: Record<MemberState, string> = {
  waitlisted: t('On the waitlist'),
  reserved: t('Place reserved'),
  paid: t('Token paid'),
  confirmed: t('Confirmed'),
  opted_out: t('Opted out'),
  left: t('Left'),
  released: t('Reservation ended'),
  refunded: t('Group ended'),
}
export const orderSteps: Record<OrderStep, string> = {
  awaiting_booking: t('Waiting for dealer booking'),
  receipt_review: t('Receipt ready to check'),
  booked: t('Booked'),
  invoiced: t('Invoiced'),
  registered: t('Registered'),
  delivered: t('Marked as delivered'),
  completed: t('Delivery confirmed'),
  cancelled: t('Cancelled'),
}
export const tokenStates: Record<PaymentState, string> = {
  created: t('Not paid'),
  failed: t('Not completed'),
  paid: t('Held safely'),
  refund_pending: t('Refund in progress'),
  refunded: t('Refunded'),
  split_pending: t('Being released'),
  split: t('Released'),
}
