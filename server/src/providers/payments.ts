// Talks to the payment gateway. The rest of the app uses only the PaymentProvider interface,
// so another gateway can be added here without changing the deal logic.
import { createHmac, randomUUID } from 'node:crypto'
import { config } from '../config.ts'
import { breaker } from '../lib/breaker.ts'
import { safeEqual } from '../lib/crypto.ts'

export interface OrderInput {
  orderId: string
  amountPaise: number
  buyer: { id: string; name: string; phone: string; email?: string }
  returnUrl: string
  expiresAt: Date
}
/** What the website needs to open the payment page. */
export type Checkout =
  | { kind: 'cashfree'; sessionId: string; mode: 'sandbox' | 'production' }
  | { kind: 'test'; path: string }
/** A gateway message in our own terms. */
export type GatewayEvent =
  | {
      type: 'paid'
      eventId: string
      orderId: string
      paymentId: string
      amountPaise: number
      currency: string
    }
  | { type: 'payment_failed'; eventId: string; orderId: string }
  | { type: 'refund'; eventId: string; refundId: string; status: 'done' | 'problem' }
  | { type: 'ignored'; eventId: string }
export type OrderStatus =
  | { state: 'paid'; paymentId: string; amountPaise: number; currency: string }
  | { state: 'open' }
  | { state: 'closed' }
export type RefundStatus = 'pending' | 'done' | 'problem' | 'missing'

/** What every payment gateway must be able to do. */
export interface PaymentProvider {
  name: string
  createOrder(input: OrderInput): Promise<Checkout>
  getOrder(orderId: string): Promise<OrderStatus>
  refund(orderId: string, refundId: string, amountPaise: number): Promise<RefundStatus>
  getRefund(orderId: string, refundId: string): Promise<RefundStatus>
  /** Must be safe to repeat for the same order. */
  split(orderId: string, vendorId: string, amountPaise: number): Promise<void>
  /** Returns null when the signature is missing or wrong. */
  readWebhook(rawBody: Buffer, headers: Record<string, unknown>): GatewayEvent | null
}

/** The gateway uses rupees; we store paise. */
const toPaise = (rupees: unknown) => Math.round(Number(rupees) * 100)
const WEBHOOK_MAX_AGE_MS = 60 * 60_000 // Cashfree retries for up to about 40 minutes.

/** Checks that a message came from the gateway, was not changed, and is recent. */
function signatureIsValid(raw: Buffer, headers: Record<string, unknown>, secret: string): boolean {
  const signature = String(headers['x-webhook-signature'] ?? '')
  const timestamp = String(headers['x-webhook-timestamp'] ?? '')
  const sentAt = Number(timestamp) < 1e12 ? Number(timestamp) * 1000 : Number(timestamp)
  if (!signature || !timestamp || !(Math.abs(Date.now() - sentAt) < WEBHOOK_MAX_AGE_MS))
    return false
  return safeEqual(
    signature,
    createHmac('sha256', secret).update(timestamp).update(raw).digest('base64'),
  )
}

/** Cashfree and the local test gateway share one payload format, so tests cover the real parser. */
function parseEvent(raw: Buffer, headers: Record<string, unknown>): GatewayEvent {
  const body = JSON.parse(raw.toString('utf8'))
  const order = body.data?.order
  const payment = body.data?.payment
  const refund = body.data?.refund
  const eventId = String(
    headers['x-idempotency-key'] ??
      [
        body.type,
        order?.order_id ?? refund?.refund_id,
        payment?.cf_payment_id,
        refund?.refund_status,
      ].join(':'),
  )
  if (body.type === 'PAYMENT_SUCCESS_WEBHOOK' && payment?.payment_status === 'SUCCESS') {
    return {
      type: 'paid',
      eventId,
      orderId: String(order.order_id),
      paymentId: String(payment.cf_payment_id),
      amountPaise: toPaise(payment.payment_amount),
      currency: String(payment.payment_currency),
    }
  }
  if (body.type === 'PAYMENT_FAILED_WEBHOOK' || body.type === 'PAYMENT_USER_DROPPED_WEBHOOK')
    return { type: 'payment_failed', eventId, orderId: String(order.order_id) }
  if (body.type === 'REFUND_STATUS_WEBHOOK')
    return {
      type: 'refund',
      eventId,
      refundId: String(refund.refund_id),
      status: refund.refund_status === 'SUCCESS' ? 'done' : 'problem',
    }
  return { type: 'ignored', eventId }
}

/** The real gateway. Not yet tested with a live or sandbox account. */
function cashfree(): PaymentProvider {
  const base =
    config.CASHFREE_ENV === 'production'
      ? 'https://api.cashfree.com/pg'
      : 'https://sandbox.cashfree.com/pg'
  const guarded = breaker('payment')
  const call = async (method: string, path: string, body?: object, idempotencyKey?: string) => {
    const response = await guarded(async () => {
      const r = await fetch(base + path, {
        method,
        headers: {
          'x-client-id': config.CASHFREE_CLIENT_ID!,
          'x-client-secret': config.CASHFREE_CLIENT_SECRET!,
          'x-api-version': '2026-01-01',
          'content-type': 'application/json',
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      })
      if (r.status >= 500) throw new Error(`Payment gateway is down (${r.status})`)
      return r
    })
    const data = (await response.json().catch(() => ({}))) as Record<string, any>
    return { ok: response.ok, status: response.status, data }
  }
  const fail = (what: string, r: { status: number; data: Record<string, any> }) =>
    new Error(
      `${what} failed (${r.status} ${r.data.code ?? ''}): ${r.data.message ?? 'no message'}`,
    )
  const refundState = (status: string): RefundStatus =>
    status === 'SUCCESS'
      ? 'done'
      : status === 'CANCELLED' || status === 'REJECTED'
        ? 'problem'
        : 'pending'
  const first = (data: any) => (Array.isArray(data) ? data[0] : data)

  return {
    name: 'cashfree',
    async createOrder(input) {
      const r = await call(
        'POST',
        '/orders',
        {
          order_id: input.orderId,
          order_amount: input.amountPaise / 100,
          order_currency: 'INR',
          customer_details: {
            customer_id: input.buyer.id,
            customer_phone: input.buyer.phone,
            customer_name: input.buyer.name,
            customer_email: input.buyer.email,
          },
          order_meta: {
            return_url: input.returnUrl,
            ...(config.API_ORIGIN.startsWith('https://')
              ? { notify_url: `${config.API_ORIGIN}/api/v1/webhooks/payments` }
              : {}),
          },
          order_expiry_time: input.expiresAt.toISOString(),
        },
        input.orderId,
      )
      if (!r.ok || !r.data.payment_session_id) throw fail('Creating the payment', r)
      return { kind: 'cashfree', sessionId: r.data.payment_session_id, mode: config.CASHFREE_ENV }
    },
    async getOrder(orderId) {
      const order = await call('GET', `/orders/${orderId}`)
      if (order.status === 404) return { state: 'closed' }
      if (!order.ok) throw fail('Checking the order', order)
      if (order.data.order_status === 'PAID') {
        const payments = await call('GET', `/orders/${orderId}/payments`)
        if (!payments.ok) throw fail('Checking the payment', payments)
        const paid = (payments.data as any[]).find((p) => p.payment_status === 'SUCCESS')
        if (!paid) throw new Error('Order is paid but has no successful payment')
        return {
          state: 'paid',
          paymentId: String(paid.cf_payment_id),
          amountPaise: toPaise(paid.payment_amount),
          currency: paid.payment_currency,
        }
      }
      return { state: order.data.order_status === 'ACTIVE' ? 'open' : 'closed' }
    },
    async refund(orderId, refundId, amountPaise) {
      const r = await call(
        'POST',
        `/orders/${orderId}/refunds`,
        { refund_id: refundId, refund_amount: amountPaise / 100 },
        refundId,
      )
      if (r.status === 409) return this.getRefund(orderId, refundId)
      if (!r.ok) throw fail('Refund', r)
      return refundState(first(r.data).refund_status)
    },
    async getRefund(orderId, refundId) {
      const r = await call('GET', `/orders/${orderId}/refunds/${refundId}`)
      if (r.status === 404) return 'missing'
      if (!r.ok) throw fail('Checking the refund', r)
      return refundState(first(r.data).refund_status)
    },
    async split(orderId, vendorId, amountPaise) {
      // disable_split closes the order, so the rest settles to GroupDrive.
      const split = [{ vendor_id: vendorId, amount: amountPaise / 100 }]
      const r = await call(
        'POST',
        `/easy-split/orders/${orderId}/split`,
        { split, disable_split: true },
        `split-${orderId}`,
      )
      if (!r.ok && r.status !== 409) throw fail('Split', r)
    },
    readWebhook: (raw, headers) =>
      signatureIsValid(raw, headers, config.CASHFREE_CLIENT_SECRET!)
        ? parseEvent(raw, headers)
        : null,
  }
}

// ---------- Local test gateway. config.ts refuses to start production with it. ----------
const TEST_SECRET = 'local-test-gateway'
const testOrders = new Map<string, OrderStatus>()
const testRefunds = new Map<string, RefundStatus>()
export const testSplits: { orderId: string; vendorId: string; amountPaise: number }[] = []

/** Keeps everything in memory and moves no money. */
const testGateway: PaymentProvider = {
  name: 'test',
  async createOrder(input) {
    testOrders.set(input.orderId, { state: 'open' })
    return { kind: 'test', path: `/test-payment/${input.orderId}` }
  },
  getOrder: async (orderId) => testOrders.get(orderId) ?? { state: 'open' },
  async refund(_orderId, refundId) {
    testRefunds.set(refundId, 'done')
    return 'done'
  },
  getRefund: async (_orderId, refundId) => testRefunds.get(refundId) ?? 'missing',
  async split(orderId, vendorId, amountPaise) {
    if (!testSplits.some((s) => s.orderId === orderId))
      testSplits.push({ orderId, vendorId, amountPaise })
  },
  readWebhook: (raw, headers) =>
    signatureIsValid(raw, headers, TEST_SECRET) ? parseEvent(raw, headers) : null,
}

/** Builds the signed message the test payment page sends, in the gateway's own format. */
export function signedTestWebhook(
  orderId: string,
  amountPaise: number,
  success: boolean,
  paymentId = `test-${randomUUID()}`,
) {
  if (success) testOrders.set(orderId, { state: 'paid', paymentId, amountPaise, currency: 'INR' })
  const body = Buffer.from(
    JSON.stringify({
      type: success ? 'PAYMENT_SUCCESS_WEBHOOK' : 'PAYMENT_FAILED_WEBHOOK',
      data: {
        order: { order_id: orderId },
        payment: {
          cf_payment_id: paymentId,
          payment_status: success ? 'SUCCESS' : 'FAILED',
          payment_amount: amountPaise / 100,
          payment_currency: 'INR',
        },
      },
    }),
  )
  const timestamp = String(Date.now())
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-webhook-timestamp': timestamp,
      'x-webhook-signature': createHmac('sha256', TEST_SECRET)
        .update(timestamp)
        .update(body)
        .digest('base64'),
      'x-idempotency-key': randomUUID(),
    },
  }
}

/** The gateway chosen in the settings. */
export const payments: PaymentProvider =
  config.PAYMENT_PROVIDER === 'cashfree' ? cashfree() : testGateway
