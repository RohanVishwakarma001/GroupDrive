// Buyer pages: account, profile, alerts, payments and orders.
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import type { GroupState } from '../../../shared/rules.ts'
import { api, fileUrl } from '../lib/api.ts'
import {
  date,
  dateTime,
  groupStates,
  memberStates,
  orderSteps,
  rupees,
  tokenStates,
} from '../lib/format.ts'
import { useNext, useTitle } from '../lib/hooks.ts'
import { t } from '../lib/i18n.ts'
import { useAction, useLogin, useUser } from '../lib/session.tsx'
import type { GroupInfo, MemberState, OrderDetail, OrderStep, PaymentState } from '../lib/types.ts'
import {
  Button,
  ButtonLink,
  Checkbox,
  Dialog,
  Empty,
  Facts,
  FileInput,
  Input,
  Loaded,
  Notice,
  Pager,
  Problem,
  Select,
  Tag,
  TextArea,
} from '../ui.tsx'

interface AccountData {
  groups: (GroupInfo & { carName: string; myState: MemberState; payment: PaymentState | null })[]
  orders: {
    id: string
    carName: string
    step: OrderStep
    expectedDelivery?: string
    totalPaise: number
  }[]
}
/** What the buyer needs to do next in a group. */
const todo = (g: AccountData['groups'][number]) =>
  g.myState === 'reserved' && ['payment', 'extended'].includes(g.state)
    ? t('Pay your token')
    : g.myState === 'paid' && ['confirmation', 'repricing'].includes(g.state)
      ? t('Confirm your offer')
      : ''

/** The buyer's groups, orders and saved interest. */
export function AccountPage() {
  useTitle(t('My account'))
  const { user } = useUser()
  const query = useQuery({
    queryKey: ['account'],
    queryFn: () => api<AccountData>('/account'),
    refetchInterval: 60_000,
  })
  return (
    <div className="page max-w-4xl py-10">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1>{user?.name ? t('Hello, {name}', { name: user.name }) : t('My account')}</h1>
        <ButtonLink look="quiet" small to="/account/settings">
          {t('Profile and data')}
        </ButtonLink>
      </div>
      {!user?.profileComplete && (
        <Notice tone="warn" className="mt-6">
          {t('Finish your profile before you join a group.')}{' '}
          <Link className="font-semibold underline" to="/account/settings">
            {t('Finish profile')}
          </Link>
        </Notice>
      )}
      <Loaded query={query}>
        {(d) => {
          const current = d.groups.filter(
            (g) =>
              ['waitlisted', 'reserved', 'paid', 'confirmed'].includes(g.myState) &&
              !['completed'].includes(g.state),
          )
          const past = d.groups.filter((g) => !current.includes(g))
          return (
            <>
              {d.orders.length > 0 && (
                <section className="mt-10">
                  <h2 className="mb-3">{t('My orders')}</h2>
                  <ul className="divide-y divide-line border-y border-line">
                    {d.orders.map((o) => (
                      <li key={o.id}>
                        <Link
                          to={`/account/orders/${o.id}`}
                          className="flex flex-wrap items-center justify-between gap-2 py-4 hover:bg-wash"
                        >
                          <span>
                            <span className="block font-semibold">{o.carName}</span>
                            <span className="num text-ink-soft">
                              {rupees(o.totalPaise)}
                              {o.expectedDelivery &&
                                `, ${t('expected {date}', { date: date(o.expectedDelivery) })}`}
                            </span>
                          </span>
                          <Tag
                            tone={
                              o.step === 'receipt_review' || o.step === 'delivered'
                                ? 'warn'
                                : o.step === 'completed'
                                  ? 'good'
                                  : 'info'
                            }
                          >
                            {orderSteps[o.step]}
                          </Tag>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <section className="mt-10">
                <h2 className="mb-3">{t('My groups')}</h2>
                {current.length ? (
                  <GroupRows groups={current} />
                ) : (
                  <Empty title={t('You are not in a group')}>
                    <p>{t('Find a car and reserve a place. It is free.')}</p>
                    <ButtonLink className="mt-4" to="/cars">
                      {t('Browse cars')}
                    </ButtonLink>
                  </Empty>
                )}
              </section>
              {past.length > 0 && (
                <section className="mt-10">
                  <h2 className="mb-3">{t('Past groups')}</h2>
                  <GroupRows groups={past} />
                </section>
              )}
            </>
          )
        }}
      </Loaded>
    </div>
  )
}
/** A list of the buyer's groups. */
function GroupRows({ groups }: { groups: AccountData['groups'] }) {
  return (
    <ul className="divide-y divide-line border-y border-line">
      {groups.map((g) => (
        <li key={g.id}>
          <Link
            to={`/groups/${g.id}`}
            className="flex flex-wrap items-center justify-between gap-2 py-4 hover:bg-wash"
          >
            <span>
              <span className="block font-semibold">{g.carName}</span>
              <span className="text-ink-soft">
                {groupStates[g.state as GroupState]},{' '}
                {t('{n} of {max} places', { n: g.reservedCount, max: g.rules.maxBuyers })}
              </span>
            </span>
            {todo(g) ? (
              <Tag tone="warn">{todo(g)}</Tag>
            ) : (
              <Tag>
                {memberStates[g.myState]}
                {g.payment && ['refund_pending', 'refunded'].includes(g.payment)
                  ? `, ${tokenStates[g.payment].toLowerCase()}`
                  : ''}
              </Tag>
            )}
          </Link>
        </li>
      ))}
    </ul>
  )
}

/** Profile, data copy and account deletion. New buyers finish their profile here. */
export function SettingsPage() {
  useTitle(t('Profile and data'))
  const { user } = useUser()
  const client = useQueryClient()
  const navigate = useNavigate()
  const next = useNext('')
  const { signOut } = useLogin()
  const [form, setForm] = useState({
    name: user!.name,
    email: user!.email ?? '',
    adult: user!.profileComplete,
    terms: user!.profileComplete,
  })
  const [saved, setSaved] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const save = useAction(async () => {
    setSaved(false)
    const result = await api<{ user: typeof user }>('/auth/me', 'PATCH', form)
    client.setQueryData(['me'], result.user)
    if (next) void navigate(next, { replace: true })
    else setSaved(true)
  })
  const download = useAction(async () => {
    const data = await api<object>('/auth/me/export')
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
    )
    Object.assign(document.createElement('a'), {
      href: url,
      download: 'groupdrive-my-data.json',
    }).click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })
  const remove = useAction(async () => {
    await api('/auth/me', 'DELETE')
    await signOut()
    void navigate('/')
  })
  return (
    <div className="mx-auto max-w-xl px-4 py-10">
      <h1>{user!.profileComplete ? t('Profile and data') : t('Finish your profile')}</h1>
      <form
        className="mt-6 space-y-5"
        onSubmit={(e) => {
          e.preventDefault()
          void save.run()
        }}
      >
        <p className="text-ink-soft">
          {t('Mobile number')}: {user!.phone}
        </p>
        <Input
          label={t('Full name')}
          hint={t('Other members only see your first initial.')}
          error={save.error?.fields.name}
          autoComplete="name"
          required
          minLength={2}
          maxLength={80}
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
        <Input
          label={t('Email (optional)')}
          hint={t('For updates about your groups and orders.')}
          error={save.error?.fields.email}
          type="email"
          autoComplete="email"
          value={form.email}
          onChange={(e) => setForm({ ...form, email: e.target.value })}
        />
        {!user!.profileComplete && (
          <>
            <Checkbox
              required
              checked={form.adult}
              onChange={(e) => setForm({ ...form, adult: e.target.checked })}
            >
              {t('I am 18 or older and buying in Dehradun.')}
            </Checkbox>
            <Checkbox
              required
              checked={form.terms}
              onChange={(e) => setForm({ ...form, terms: e.target.checked })}
            >
              {t('I accept the')}{' '}
              <Link className="prose-link" to="/terms" target="_blank">
                {t('terms')}
              </Link>{' '}
              {t('and')}{' '}
              <Link className="prose-link" to="/privacy" target="_blank">
                {t('privacy notice')}
              </Link>
              .
            </Checkbox>
          </>
        )}
        <Problem error={save.error} />
        {saved && <Notice tone="good">{t('Saved.')}</Notice>}
        <Button type="submit" busy={save.busy}>
          {next ? t('Save and continue') : t('Save')}
        </Button>
      </form>
      {user!.profileComplete && (
        <section className="mt-14 border-t border-line pt-8">
          <h2>{t('Your data')}</h2>
          <p className="mt-2 text-ink-soft">
            {t(
              'Download everything we hold about you, or delete your account. Payment and order records are kept without your personal details.',
            )}
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button look="quiet" busy={download.busy} onClick={() => void download.run()}>
              {t('Download my data')}
            </Button>
            <Button look="danger" onClick={() => setDeleting(true)}>
              {t('Delete my account')}
            </Button>
          </div>
          <Dialog
            open={deleting}
            title={t('Delete your account?')}
            onClose={() => {
              setDeleting(false)
              remove.clear()
            }}
          >
            <div className="space-y-4">
              <p>{t('This removes your name, phone, email and alerts. It cannot be undone.')}</p>
              <Problem error={remove.error} />
              <Button look="danger" busy={remove.busy} onClick={() => void remove.run()}>
                {t('Delete account')}
              </Button>
            </div>
          </Dialog>
        </section>
      )}
    </div>
  )
}

/** Alerts for any role. */
export function NotificationsPage() {
  useTitle(t('Alerts'))
  const [page, setPage] = useState(1)
  interface Alert {
    id: string
    title: string
    body?: string
    link?: string
    read: boolean
    at: string
  }
  interface Alerts {
    unread: number
    total: number
    notifications: Alert[]
  }
  const query = useQuery({
    queryKey: ['notifications', page],
    queryFn: () => api<Alerts>(`/notifications?page=${page}`),
    placeholderData: keepPreviousData,
  })
  const read = useAction(() => api('/notifications/read', 'POST'), {
    key: ['notifications'],
    update: (d: Alerts) => ({
      ...d,
      unread: 0,
      notifications: d.notifications.map((n) => ({ ...n, read: true })),
    }),
  })
  return (
    <div className="page max-w-3xl py-10">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1>{t('Alerts')}</h1>
        {Boolean(query.data?.unread) && (
          <Button look="quiet" small onClick={() => void read.run()}>
            {t('Mark all as read')}
          </Button>
        )}
      </div>
      <Problem error={read.error} />
      <Loaded query={query}>
        {(d) =>
          d.notifications.length ? (
            <ul className="divide-y divide-line">
              {d.notifications.map((n) => (
                <li key={n.id} className={`rounded-lg px-3 py-4 ${n.read ? '' : 'bg-amber-wash'}`}>
                  <p className="font-semibold">
                    {n.link ? (
                      <Link to={n.link} className="hover:underline">
                        {n.title}
                      </Link>
                    ) : (
                      n.title
                    )}
                    {!n.read && <span className="sr-only"> ({t('new')})</span>}
                  </p>
                  {n.body && <p>{n.body}</p>}
                  <p className="text-[0.95rem] text-ink-soft">{dateTime(n.at)}</p>
                </li>
              ))}
            </ul>
          ) : (
            <Empty title={t('No alerts yet')}>
              {t('Updates about your groups and orders appear here.')}
            </Empty>
          )
        }
      </Loaded>
      <Pager page={page} total={query.data?.total ?? 0} onPage={setPage} />
    </div>
  )
}

// ---------- Payments ----------
/** Shown after paying. It waits for the server to confirm; returning here proves nothing. */
export function PaymentPage() {
  useTitle(t('Token payment'))
  const { id } = useParams()
  interface Data {
    payment: { id: string; state: PaymentState; amountPaise: number; groupId: string }
  }
  const query = useQuery({
    queryKey: ['payment', id],
    queryFn: () => api<Data>(`/payments/${id}`),
    refetchInterval: (q) => (q.state.data?.payment.state === 'created' ? 4000 : false),
  })
  return (
    <div className="mx-auto max-w-xl px-4 py-12">
      <Loaded query={query}>
        {({ payment: p }) => (
          <div className="space-y-5" aria-live="polite">
            <h1>
              {p.state === 'created'
                ? t('Checking your payment')
                : p.state === 'failed'
                  ? t('Payment not completed')
                  : p.state === 'paid'
                    ? t('Token paid')
                    : t('Token payment')}
            </h1>
            <p className="num text-lg">
              {p.state === 'created'
                ? t(
                    'We are waiting for the payment company to confirm {amount}. This page updates by itself. If you left without paying, go back to your group and try again.',
                    { amount: rupees(p.amountPaise) },
                  )
                : p.state === 'failed'
                  ? t(
                      'No money was taken for this attempt, or it will be returned by your bank. You can try again.',
                    )
                  : p.state === 'paid'
                    ? t(
                        '{amount} is held for you. You can get it back until you accept an offer.',
                        { amount: rupees(p.amountPaise) },
                      )
                    : ['refund_pending', 'refunded'].includes(p.state)
                      ? t(
                          '{amount} is being returned to you. Banks usually take a few working days.',
                          { amount: rupees(p.amountPaise) },
                        )
                      : `${rupees(p.amountPaise)}: ${tokenStates[p.state]}`}
            </p>
            <ButtonLink to={`/groups/${p.groupId}`}>{t('Back to my group')}</ButtonLink>
          </div>
        )}
      </Loaded>
    </div>
  )
}
/** A pretend payment page for local testing. */
export function TestPaymentPage() {
  useTitle(t('Test payment'))
  const { orderId } = useParams()
  const navigate = useNavigate()
  const pay = useAction(async (success: boolean) => {
    const { paymentId } = await api<{ paymentId: string }>(`/test-payments/${orderId}`, 'POST', {
      success,
    })
    void navigate(`/account/payments/${paymentId}`, { replace: true })
  })
  return (
    <div className="mx-auto max-w-xl space-y-5 px-4 py-12">
      <h1>{t('Test payment')}</h1>
      <Notice tone="warn">
        {t(
          'This is not a real payment page. No money moves. It stands in for the payment company while GroupDrive is being tested.',
        )}
      </Notice>
      <Problem error={pay.error} />
      <div className="flex flex-wrap gap-3">
        <Button busy={pay.busy} onClick={() => void pay.run(true)}>
          {t('Simulate a successful payment')}
        </Button>
        <Button look="quiet" busy={pay.busy} onClick={() => void pay.run(false)}>
          {t('Simulate a failed payment')}
        </Button>
      </div>
    </div>
  )
}

// ---------- Order ----------
/** Order steps in the order they happen. */
const flow: OrderStep[] = [
  'awaiting_booking',
  'receipt_review',
  'booked',
  'invoiced',
  'registered',
  'delivered',
  'completed',
]
/** Progress and agreed price, shared by buyers, dealers and admins. */
export function OrderFacts({ order: o }: { order: OrderDetail }) {
  const at = flow.indexOf(o.step)
  return (
    <div className="grid gap-10 md:grid-cols-2">
      <section>
        <h2 className="mb-3 text-xl">{t('Progress')}</h2>
        {o.step === 'cancelled' ? (
          <Notice tone="bad">
            {t('Cancelled')}: {o.cancelReason}
          </Notice>
        ) : (
          <ol className="space-y-2">
            {flow.map((s, i) => {
              const when = o.history.findLast((h) => h.step === s)?.at
              return (
                <li
                  key={s}
                  aria-current={i === at ? 'step' : undefined}
                  className={`flex items-center gap-3 ${i > at ? 'text-ink-soft' : ''}`}
                >
                  <svg viewBox="0 0 20 20" className="size-5 shrink-0" aria-hidden>
                    <circle
                      cx="10"
                      cy="10"
                      r="8.5"
                      strokeWidth="1.8"
                      className={i <= at ? 'fill-amber stroke-amber' : 'fill-white stroke-field'}
                    />
                    {(i < at || o.step === 'completed') && (
                      <path
                        d="m6 10.3 2.7 2.7L14 7.5"
                        fill="none"
                        strokeWidth="2"
                        className="stroke-ink"
                      />
                    )}
                  </svg>
                  <span className={i === at ? 'font-semibold' : ''}>
                    {orderSteps[s]}
                    {when && i <= at && (
                      <span className="font-normal text-ink-soft">, {date(when)}</span>
                    )}
                  </span>
                </li>
              )
            })}
          </ol>
        )}
        {o.expectedDelivery && o.step !== 'cancelled' && (
          <p className="mt-4">
            {t('Expected delivery')}: <strong>{date(o.expectedDelivery)}</strong>
          </p>
        )}
      </section>
      <section>
        <h2 className="mb-3 text-xl">{t('Agreed price')}</h2>
        <Facts
          items={[
            [t('Variant'), o.variant],
            [t('Colour'), o.colour],
            [t('Ex-showroom price'), rupees(o.price.exShowroomPaise)],
            [
              t('Group discount ({n} buyers)', { n: o.price.tier }),
              `− ${rupees(o.price.discountPaise)}`,
            ],
            [t('Registration (RTO)'), rupees(o.price.rtoPaise)],
            [t('Insurance'), rupees(o.price.insurancePaise)],
            [t('Other charges'), rupees(o.price.otherPaise)],
            [t('On-road price'), <strong key="total">{rupees(o.price.totalPaise)}</strong>],
            ...(o.step === 'cancelled'
              ? []
              : ([
                  [t('Token credited'), rupees(o.token.amountPaise)],
                  [t('Left to pay the dealer'), rupees(o.price.totalPaise - o.token.amountPaise)],
                ] as [string, string][])),
            ...(o.price.perks ? [[t('Extras'), o.price.perks] as [string, string]] : []),
            ...(o.price.colourNote
              ? [[t('Colour note'), o.price.colourNote] as [string, string]]
              : []),
          ]}
        />
      </section>
    </div>
  )
}
/** Problems reported on an order. */
export function CaseList({ cases }: { cases: OrderDetail['cases'] }) {
  if (!cases.length) return null
  return (
    <section>
      <h2 className="mb-3 text-xl">{t('Cases')}</h2>
      <ul className="divide-y divide-line">
        {cases.map((c) => (
          <li key={c.id} className="py-3">
            <Tag tone={c.state === 'open' ? 'warn' : 'info'}>
              {c.state === 'open' ? t('Being reviewed') : t('Decided')}
            </Tag>
            <p className="mt-1">{c.message}</p>
            {c.resolution && (
              <p className="mt-1">
                <strong>{t('Decision')}:</strong> {c.resolution}
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Loads one order for the buyer. */
export function OrderPage() {
  const { id } = useParams()
  const query = useQuery({
    queryKey: ['order', id],
    queryFn: () => api<{ order: OrderDetail }>(`/orders/${id}`).then((r) => r.order),
    refetchInterval: 60_000,
  })
  useTitle(query.data ? t('{car} order', { car: query.data.carName }) : t('Order'))
  return (
    <div className="page max-w-5xl py-10">
      <Loaded query={query}>{(o) => <BuyerOrder order={o} />}</Loaded>
    </div>
  )
}
/** What the buyer can do at each step of an order. */
function BuyerOrder({ order: o }: { order: OrderDetail }) {
  const [open, setOpen] = useState<'wrong' | 'backOut' | 'case' | null>(null)
  const [message, setMessage] = useState('')
  const [understand, setUnderstand] = useState(false)
  const [claim, setClaim] = useState('loan_rejected')
  const [evidence, setEvidence] = useState('')
  const [rating, setRating] = useState('')
  const act = useAction(async (path: string, body?: object) => {
    await api(`/orders/${o.id}/${path}`, 'POST', body)
    setOpen(null)
    setMessage('')
  })
  const beforeBooking = ['awaiting_booking', 'receipt_review'].includes(o.step)
  const claimOpen = o.cases.some((c) => c.state === 'open' && c.kind !== 'dispute')
  // Refund claims are only possible before booking; after that, every problem is a dispute
  const kind = beforeBooking ? claim : 'dispute'
  const show = (which: typeof open) => {
    act.clear()
    setMessage('')
    setOpen(which)
  }
  return (
    <div className="space-y-12">
      <div>
        <h1>{o.carName}</h1>
        <div className="mt-6 max-w-2xl space-y-4">
          {claimOpen && (
            <Notice tone="warn">
              {t(
                'A case is open, so this order is paused until GroupDrive decides. Your token stays held.',
              )}
            </Notice>
          )}
          {o.step === 'awaiting_booking' && !claimOpen && (
            <p>
              {t('{dealer} must book your car by {date} and upload a receipt for you to check.', {
                dealer: o.dealer.name,
                date: date(o.bookBy),
              })}
            </p>
          )}
          {o.step === 'receipt_review' && !claimOpen && (
            <div className="rounded-box bg-amber-wash p-5">
              <h2 className="text-xl">{t('Check your booking receipt')}</h2>
              <p className="mt-2">
                {t(
                  'It must show your car, the agreed price, and the full {token} credited. When you agree, the token is released and can no longer be refunded.',
                  { token: rupees(o.token.amountPaise) },
                )}
              </p>
              {o.receipt && (
                <p className="mt-3">
                  <a
                    className="prose-link"
                    href={fileUrl(o.receipt)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('Open the receipt')}
                  </a>
                </p>
              )}
              <div className="mt-4 flex flex-wrap gap-3">
                <Button busy={act.busy} onClick={() => void act.run('receipt', { correct: true })}>
                  {t('The receipt is correct')}
                </Button>
                <Button look="quiet" onClick={() => show('wrong')}>
                  {t('Something is wrong')}
                </Button>
              </div>
            </div>
          )}
          {o.step === 'delivered' && (
            <div className="rounded-box bg-amber-wash p-5">
              <h2 className="text-xl">{t('Have you received your car?')}</h2>
              <Button className="mt-4" busy={act.busy} onClick={() => void act.run('delivered')}>
                {t('Yes, I have my car')}
              </Button>
            </div>
          )}
          {o.step === 'completed' && !o.review && (
            <form
              className="space-y-4 rounded-box bg-wash p-5"
              onSubmit={(e) => {
                e.preventDefault()
                void act.run('review', { rating: Number(rating), comment: message })
              }}
            >
              <h2 className="text-xl">{t('How was {dealer}?', { dealer: o.dealer.name })}</h2>
              <Select
                label={t('Rating')}
                required
                value={rating}
                onChange={(e) => setRating(e.target.value)}
              >
                <option value="">{t('Choose')}</option>
                {[5, 4, 3, 2, 1].map((n) => (
                  <option key={n} value={n}>
                    {t('{n} out of 5', { n })}
                  </option>
                ))}
              </Select>
              <TextArea
                label={t('Comment (optional)')}
                hint={t('Shown publicly with your first initial.')}
                maxLength={1000}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
              <Button type="submit" busy={act.busy}>
                {t('Post review')}
              </Button>
            </form>
          )}
          {o.review && (
            <Notice tone="good">
              {t('Thank you. You rated this dealer {n} out of 5.', { n: o.review.rating })}
            </Notice>
          )}
          {!open && <Problem error={act.error} />}
        </div>
      </div>
      <OrderFacts order={o} />
      <div className="grid gap-10 md:grid-cols-2">
        <section>
          <h2 className="mb-3 text-xl">{t('Your dealer')}</h2>
          <p className="font-semibold">{o.dealer.name}</p>
          <p>{o.dealer.address}</p>
          <p>
            <a className="prose-link" href={`tel:${o.dealer.phone}`}>
              {o.dealer.phone}
            </a>
          </p>
        </section>
        <section>
          <h2 className="mb-3 text-xl">{t('Your token')}</h2>
          <p>
            {rupees(o.token.amountPaise)}: <strong>{tokenStates[o.token.state]}</strong>
          </p>
          {o.token.reason === 'forfeit' && (
            <p>{t('You backed out after accepting, so the token was not returned.')}</p>
          )}
          {o.receipt && o.step !== 'receipt_review' && (
            <p className="mt-2">
              <a className="prose-link" href={fileUrl(o.receipt)} target="_blank" rel="noreferrer">
                {t('Booking receipt')}
              </a>
            </p>
          )}
        </section>
      </div>
      <CaseList cases={o.cases} />
      {o.step !== 'cancelled' && (
        <section className="border-t border-line pt-8">
          <h2 className="mb-3 text-xl">{t('Need help?')}</h2>
          <div className="flex flex-wrap gap-3">
            <Button look="quiet" onClick={() => show('case')}>
              {beforeBooking ? t('Claim a refund or report a problem') : t('Report a problem')}
            </Button>
            {beforeBooking && !claimOpen && (
              <Button look="danger" onClick={() => show('backOut')}>
                {t('Back out of this order')}
              </Button>
            )}
          </div>
        </section>
      )}
      <Dialog
        open={open === 'wrong'}
        title={t('What is wrong with the receipt?')}
        onClose={() => setOpen(null)}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            void act.run('receipt', { correct: false, message })
          }}
        >
          <TextArea
            label={t('Describe the problem')}
            required
            minLength={10}
            maxLength={1000}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
          <Problem error={act.error} />
          <Button type="submit" busy={act.busy}>
            {t('Send for review')}
          </Button>
        </form>
      </Dialog>
      <Dialog
        open={open === 'backOut'}
        title={t('Back out of this order?')}
        onClose={() => setOpen(null)}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            void act.run('back-out', { understand: true })
          }}
        >
          <p>
            {t('If your loan was rejected or the dealer let you down, claim a refund instead.')}
          </p>
          <Checkbox required checked={understand} onChange={(e) => setUnderstand(e.target.checked)}>
            {t('I understand I will lose my {token} token.', {
              token: rupees(o.token.amountPaise),
            })}
          </Checkbox>
          <Problem error={act.error} />
          <div className="flex flex-wrap gap-3">
            <Button type="submit" look="danger" busy={act.busy} disabled={!understand}>
              {t('Back out and lose my token')}
            </Button>
            <Button look="quiet" onClick={() => setOpen(null)}>
              {t('Keep my order')}
            </Button>
          </div>
        </form>
      </Dialog>
      <Dialog
        open={open === 'case'}
        title={t('Tell us what happened')}
        onClose={() => setOpen(null)}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            void act.run('cases', { kind, message, ...(evidence ? { evidence } : {}) })
          }}
        >
          <Select label={t('Problem')} value={kind} onChange={(e) => setClaim(e.target.value)}>
            {beforeBooking && (
              <>
                <option value="loan_rejected">{t('My loan was rejected')}</option>
                <option value="dealer_default">
                  {t('The dealer is not keeping to the offer')}
                </option>
              </>
            )}
            <option value="dispute">{t('Something else')}</option>
          </Select>
          <TextArea
            label={t('Details')}
            required
            minLength={10}
            maxLength={2000}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
          <FileInput
            label={
              kind === 'loan_rejected'
                ? t('Rejection letter from your bank')
                : t('Evidence (optional)')
            }
            hint={t('JPG, PNG, WebP or PDF, up to 5 MB. Cover any Aadhaar or PAN number first.')}
            onUploaded={setEvidence}
          />
          <Problem error={act.error} />
          <Button type="submit" busy={act.busy} disabled={kind === 'loan_rejected' && !evidence}>
            {t('Send to GroupDrive')}
          </Button>
        </form>
      </Dialog>
    </div>
  )
}
