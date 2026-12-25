// The admin area. The API checks every permission again.
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { Link, Route, Routes, useParams } from 'react-router'
import type { DealRules, GroupState, VariantMinimum } from '../../../shared/rules.ts'
import { splitToken, validateRules } from '../../../shared/rules.ts'
import { CarPicture, Convoy } from '../convoy.tsx'
import { Desk, Figures, Head } from '../desk.tsx'
import { NotFound } from '../layout.tsx'
import { api, fileUrl } from '../lib/api.ts'
import {
  date,
  dateTime,
  groupStates,
  memberStates,
  orderSteps,
  rupees,
  sentence,
  tokenStates,
} from '../lib/format.ts'
import { useRules } from '../lib/hooks.ts'
import { t } from '../lib/i18n.ts'
import { useAction, useUser } from '../lib/session.tsx'
import type {
  CarInfo,
  GroupInfo,
  MemberState,
  OrderDetail,
  OrderStep,
  PaymentState,
} from '../lib/types.ts'
import {
  Button,
  Checkbox,
  Countdown,
  Dialog,
  Empty,
  Facts,
  FileInput,
  Input,
  Loaded,
  MoneyInput,
  Notice,
  Pager,
  Problem,
  Select,
  Table,
  Tag,
  TextArea,
} from '../ui.tsx'
import { CaseList, OrderFacts } from './account.tsx'

/** Loads admin data and refreshes it every minute. */
const useAdmin = <T,>(path: string) =>
  useQuery({
    queryKey: ['admin', path],
    queryFn: () => api<T>(`/admin${path}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  })
interface Page<T> {
  total: number
  rows: T[]
}
/** The same, one page at a time. */
function usePaged<T>(path: string, params = '') {
  const [page, setPage] = useState(1)
  const address = `${path}?page=${page}${params}`
  const query = useAdmin<Page<T>>(address)
  return {
    query,
    key: ['admin', address],
    reset: () => setPage(1),
    pager: <Pager page={page} total={query.data?.total ?? 0} onPage={setPage} />,
  }
}
interface OverviewData {
  groups: Partial<Record<GroupState, number>>
  orders: Partial<Record<OrderStep, number>>
  openCases: number
  failedJobs: number
  dealersPending: number
  overdueGroups: number
  money: { heldPaise: number; refundingPaise: number; refundedPaise: number; earnedPaise: number }
  interest: { car: string; count: number }[]
}

/** Side menu and pages. */
export default function AdminArea() {
  const o = useAdmin<OverviewData>('/overview').data
  return (
    <Desk
      label={t('Admin')}
      links={[
        ['/admin', t('Overview')],
        ['/admin/cases', t('Cases'), o?.openCases],
        ['/admin/groups', t('Groups')],
        ['/admin/orders', t('Orders')],
        ['/admin/payments', t('Payments')],
        ['/admin/dealers', t('Dealers'), o?.dealersPending],
        ['/admin/catalogue', t('Cars')],
        ['/admin/buyers', t('Buyers')],
        ['/admin/reviews', t('Reviews')],
        ['/admin/system', t('System'), o?.failedJobs],
        ['/admin/audit', t('Activity log')],
      ]}
    >
      <Routes>
        <Route index element={<Overview />} />
        <Route path="cases" element={<Cases />} />
        <Route path="groups" element={<Groups />} />
        <Route path="groups/:id" element={<GroupAdmin />} />
        <Route path="orders" element={<Orders />} />
        <Route path="orders/:id" element={<OrderAdmin />} />
        <Route path="payments" element={<Payments />} />
        <Route path="dealers" element={<Dealers />} />
        <Route path="catalogue" element={<Catalogue />} />
        <Route path="buyers" element={<Buyers />} />
        <Route path="reviews" element={<Reviews />} />
        <Route path="system" element={<System />} />
        <Route path="audit" element={<AuditLog />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Desk>
  )
}

/** The authenticator code field. */
const CodeInput = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
  <Input
    label={t('Authenticator code')}
    hint={t('Use a fresh code to approve this.')}
    inputMode="numeric"
    autoComplete="one-time-code"
    pattern="\d{6}"
    maxLength={6}
    required
    value={value}
    onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))}
  />
)
/** A confirmation that needs a fresh authenticator code. */
function CodeDialog({
  open,
  title,
  body,
  action,
  onClose,
  onSubmit,
}: {
  open: boolean
  title: string
  body: ReactNode
  action: string
  onClose: () => void
  onSubmit: (code: string) => Promise<unknown>
}) {
  const [code, setCode] = useState('')
  const act = useAction(async () => {
    await onSubmit(code)
    setCode('')
    onClose()
  })
  return (
    <Dialog
      open={open}
      title={title}
      onClose={() => {
        setCode('')
        act.clear()
        onClose()
      }}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          void act.run()
        }}
      >
        <div>{body}</div>
        <CodeInput value={code} onChange={setCode} />
        <Problem error={act.error} />
        <Button type="submit" busy={act.busy}>
          {action}
        </Button>
      </form>
    </Dialog>
  )
}
/** Shows the setup link locally, where no email is sent. */
const TestLink = ({ link }: { link?: string }) =>
  link ? (
    <Notice tone="warn">
      <p>{t('Email is not connected, so nothing was sent. Test setup link:')}</p>
      <p className="mt-1 font-mono text-sm break-all">{link}</p>
    </Notice>
  ) : null

/** Open work and totals. */
function Overview() {
  const query = useAdmin<OverviewData>('/overview')
  return (
    <>
      <Head title={t('Overview')} />
      <Loaded query={query}>
        {(d) => {
          const needs: [number, string, string][] = [
            [d.openCases, t('open cases'), '/admin/cases'],
            [d.dealersPending, t('dealers waiting for verification'), '/admin/dealers'],
            [d.failedJobs, t('background tasks that failed'), '/admin/system'],
            [d.overdueGroups, t('groups past their deadline'), '/admin/groups'],
          ]
          const waiting = needs.filter(([n]) => n > 0)
          return (
            <div className="space-y-12">
              <section>
                <h2 className="mb-3 text-xl">{t('Needs attention')}</h2>
                {waiting.length ? (
                  <ul className="space-y-2">
                    {waiting.map(([n, text, to]) => (
                      <li key={to}>
                        <Link className="prose-link" to={to}>
                          <span className="num">{n}</span> {text}
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-ink-soft">{t('Nothing is waiting for you.')}</p>
                )}
              </section>
              <section>
                <h2 className="mb-4 text-xl">{t('Tokens')}</h2>
                <Figures
                  items={[
                    [t('Held now'), rupees(d.money.heldPaise)],
                    [t('Refunds in progress'), rupees(d.money.refundingPaise)],
                    [t('Refunded'), rupees(d.money.refundedPaise)],
                    [t('Our share, including GST'), rupees(d.money.earnedPaise)],
                  ]}
                />
              </section>
              <div className="grid gap-10 md:grid-cols-3">
                <section>
                  <h2 className="mb-2 text-xl">{t('Groups')}</h2>
                  {Object.keys(d.groups).length ? (
                    <Facts
                      items={Object.entries(d.groups).map(([k, n]) => [
                        groupStates[k as GroupState],
                        n,
                      ])}
                    />
                  ) : (
                    <p className="text-ink-soft">{t('None yet')}</p>
                  )}
                </section>
                <section>
                  <h2 className="mb-2 text-xl">{t('Orders')}</h2>
                  {Object.keys(d.orders).length ? (
                    <Facts
                      items={Object.entries(d.orders).map(([k, n]) => [
                        orderSteps[k as OrderStep],
                        n,
                      ])}
                    />
                  ) : (
                    <p className="text-ink-soft">{t('None yet')}</p>
                  )}
                </section>
                <section>
                  <h2 className="mb-2 text-xl">{t('Most wanted cars')}</h2>
                  {d.interest.length ? (
                    <Facts items={d.interest.map((i) => [i.car, i.count])} />
                  ) : (
                    <p className="text-ink-soft">{t('None yet')}</p>
                  )}
                </section>
              </div>
            </div>
          )
        }}
      </Loaded>
    </>
  )
}

// ---------- Cases ----------
type CaseAction = 'refund' | 'release' | 'extend' | 'close'
interface CaseRow {
  id: string
  kind: string
  message: string
  state: string
  at: string
  outcome?: string
  resolution?: string
  evidence: string | null
  orderId: string | null
  buyer: null | { name: string; phone?: string }
  dealer: null | { name: string; phone: string }
  step: OrderStep | null
  receipt: string | null
  tokenState: PaymentState | null
  actions: CaseAction[]
}
/** Names for each kind of case. */
const kinds: Record<string, string> = {
  loan_rejected: t('Loan rejected'),
  dealer_default: t('Dealer problem'),
  dispute: t('Dispute'),
  receipt_review: t('Receipt problem'),
  payment_problem: t('Payment problem'),
}
/** Names for each decision. */
const actions: Record<CaseAction, string> = {
  refund: t('Refund the buyer and cancel the order'),
  release: t('Accept the receipt and release the token'),
  extend: t('Give the dealer more time to book'),
  close: t('Close without changing anything'),
}
/** Claims, disputes and payment problems. */
function Cases() {
  const [state, setState] = useState('open')
  const { query, pager, reset } = usePaged<CaseRow>('/cases', `&state=${state}`)
  const [current, setCurrent] = useState<CaseRow | null>(null)
  return (
    <>
      <Head title={t('Cases')}>
        <Select
          hideLabel
          label={t('Show')}
          value={state}
          onChange={(e) => {
            setState(e.target.value)
            reset()
          }}
        >
          <option value="open">{t('Open')}</option>
          <option value="resolved">{t('Resolved')}</option>
        </Select>
      </Head>
      <Loaded query={query}>
        {(d) =>
          d.rows.length ? (
            <ul className="divide-y divide-line border-y border-line">
              {d.rows.map((c) => (
                <li key={c.id} className="space-y-2 py-5">
                  <div className="flex flex-wrap items-center gap-3">
                    <h2 className="text-xl">{kinds[c.kind] ?? sentence(c.kind)}</h2>
                    <span className="text-ink-soft">{dateTime(c.at)}</span>
                    {c.tokenState && (
                      <Tag>
                        {t('Token')}: {tokenStates[c.tokenState].toLowerCase()}
                      </Tag>
                    )}
                  </div>
                  <p className="max-w-prose">{c.message}</p>
                  {c.buyer && (
                    <p className="text-ink-soft">
                      {t('Buyer')}: {c.buyer.name}, {c.buyer.phone}. {t('Dealer')}: {c.dealer?.name}
                      , {c.dealer?.phone}.
                    </p>
                  )}
                  <p className="flex flex-wrap gap-4">
                    {c.orderId && (
                      <Link className="prose-link" to={`/admin/orders/${c.orderId}`}>
                        {t('Order')}
                      </Link>
                    )}
                    {c.evidence && (
                      <a
                        className="prose-link"
                        href={fileUrl(c.evidence)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t('Evidence')}
                      </a>
                    )}
                    {c.receipt && (
                      <a
                        className="prose-link"
                        href={fileUrl(c.receipt)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t('Receipt')}
                      </a>
                    )}
                  </p>
                  {c.state === 'open' ? (
                    <Button small onClick={() => setCurrent(c)}>
                      {t('Decide')}
                    </Button>
                  ) : (
                    <p>
                      <strong>{c.outcome && actions[c.outcome as CaseAction]}:</strong>{' '}
                      {c.resolution}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <Empty title={state === 'open' ? t('No open cases') : t('No resolved cases')} />
          )
        }
      </Loaded>
      {pager}
      <Dialog
        open={Boolean(current)}
        title={t('Decide this case')}
        onClose={() => setCurrent(null)}
      >
        {current && <Decide item={current} onDone={() => setCurrent(null)} />}
      </Dialog>
    </>
  )
}
/** The form for deciding a case. */
function Decide({ item, onDone }: { item: CaseRow; onDone: () => void }) {
  const [action, setAction] = useState<CaseAction | ''>('')
  const [note, setNote] = useState('')
  const [code, setCode] = useState('')
  const money = action === 'refund' || action === 'release'
  const act = useAction(async () => {
    await api(`/admin/cases/${item.id}/resolve`, 'POST', {
      action,
      note,
      ...(money ? { code } : {}),
    })
    onDone()
  })
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void act.run()
      }}
    >
      <Select
        label={t('Decision')}
        required
        value={action}
        onChange={(e) => setAction(e.target.value as CaseAction)}
      >
        <option value="">{t('Choose')}</option>
        {item.actions.map((a) => (
          <option key={a} value={a}>
            {actions[a]}
          </option>
        ))}
      </Select>
      <TextArea
        label={t('Reason')}
        hint={t('The buyer and dealer will both see this.')}
        required
        minLength={5}
        maxLength={1000}
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      {money && <CodeInput value={code} onChange={setCode} />}
      <Problem error={act.error} />
      <Button type="submit" busy={act.busy}>
        {t('Save decision')}
      </Button>
    </form>
  )
}

// ---------- Groups ----------
/** All groups. */
function Groups() {
  const [state, setState] = useState('')
  const { query, pager, reset } = usePaged<GroupInfo & { carName: string }>(
    '/groups',
    state && `&state=${state}`,
  )
  return (
    <>
      <Head title={t('Groups')}>
        <Select
          hideLabel
          label={t('Stage')}
          value={state}
          onChange={(e) => {
            setState(e.target.value)
            reset()
          }}
        >
          <option value="">{t('All stages')}</option>
          {Object.entries(groupStates).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </Select>
      </Head>
      <Loaded query={query}>
        {(d) => (
          <Table
            caption={t('Groups')}
            empty={t('No groups here')}
            rows={d.rows}
            columns={[
              {
                head: t('Car'),
                cell: (g) => (
                  <Link className="prose-link" to={`/admin/groups/${g.id}`}>
                    {g.carName}
                  </Link>
                ),
              },
              { head: t('Stage'), cell: (g) => groupStates[g.state] },
              { head: t('Reserved'), cell: (g) => g.reservedCount, right: true },
              { head: t('Paid'), cell: (g) => g.paidCount, right: true },
              {
                head: t('Deadline'),
                cell: (g) => (g.phaseEndsAt ? dateTime(g.phaseEndsAt) : t('None')),
              },
              { head: t('Started'), cell: (g) => date(g.createdAt) },
            ]}
          />
        )}
      </Loaded>
      {pager}
    </>
  )
}
interface GroupAdminData {
  group: GroupInfo
  carName: string
  canAdvance: boolean
  members: {
    id: string
    name: string
    phone?: string
    variant: string
    colour: string
    state: MemberState
  }[]
  quotes: {
    id: string
    dealer: string
    totalPaise: number
    status: string
    pricedAt: string
    deliveryDays: number
  }[]
  invited: { dealer: string; viewed: boolean }[]
  events: { from?: string; to: GroupState; reason: string; at: string }[]
}
/** One group, with cancel and test tools. */
function GroupAdmin() {
  const { id } = useParams()
  const query = useAdmin<GroupAdminData>(`/groups/${id}`)
  const [cancelling, setCancelling] = useState(false)
  const [reason, setReason] = useState('')
  const advance = useAction(() => api(`/admin/groups/${id}/advance`, 'POST'))
  return (
    <Loaded query={query}>
      {(d) => (
        <div className="space-y-12">
          <div>
            <Head title={d.carName}>
              <Tag tone="warn">{groupStates[d.group.state]}</Tag>
            </Head>
            {d.group.phaseEndsAt && (
              <p className="mb-6">
                {t('Deadline')}: {dateTime(d.group.phaseEndsAt)},{' '}
                <Countdown to={d.group.phaseEndsAt} />
              </p>
            )}
            <div className="max-w-3xl">
              <Convoy group={d.group} />
            </div>
            <div className="mt-6 flex flex-wrap gap-3">
              {d.canAdvance && (
                <Button look="quiet" busy={advance.busy} onClick={() => void advance.run()}>
                  {t('Test only: end this stage now')}
                </Button>
              )}
              {!['booking', 'completed', 'failed', 'cancelled'].includes(d.group.state) && (
                <Button look="danger" onClick={() => setCancelling(true)}>
                  {t('Cancel group')}
                </Button>
              )}
            </div>
            <div className="mt-4">
              <Problem error={advance.error} />
            </div>
          </div>
          <section>
            <h2 className="mb-3 text-xl">{t('Members')}</h2>
            <Table
              caption={t('Members')}
              empty={t('No members')}
              rows={d.members}
              columns={[
                { head: t('Name'), cell: (m) => m.name },
                { head: t('Phone'), cell: (m) => m.phone ?? '' },
                { head: t('Choice'), cell: (m) => `${m.variant}, ${m.colour}` },
                { head: t('Status'), cell: (m) => memberStates[m.state] },
              ]}
            />
          </section>
          <section>
            <h2 className="mb-1 text-xl">{t('Offers')}</h2>
            <p className="mb-3 text-ink-soft">
              {t('Never share these with a dealer. Every view is logged.')}
            </p>
            <Table
              caption={t('Offers')}
              empty={t('No offers yet')}
              rows={d.quotes}
              columns={[
                { head: t('Dealer'), cell: (q) => q.dealer },
                { head: t('Group total'), cell: (q) => rupees(q.totalPaise), right: true },
                { head: t('Delivery'), cell: (q) => t('{n} days', { n: q.deliveryDays }) },
                { head: t('Priced at'), cell: (q) => dateTime(q.pricedAt) },
                { head: t('Status'), cell: (q) => sentence(q.status) },
              ]}
            />
            {d.invited.length > 0 && (
              <p className="mt-3 text-ink-soft">
                {t('Invited')}:{' '}
                {d.invited
                  .map((i) => `${i.dealer} (${i.viewed ? t('seen') : t('not seen')})`)
                  .join(', ')}
              </p>
            )}
          </section>
          <section>
            <h2 className="mb-3 text-xl">{t('History')}</h2>
            <ol className="divide-y divide-line">
              {d.events.map((e, i) => (
                <li key={i} className="flex flex-wrap justify-between gap-3 py-2">
                  <span>
                    <strong>{groupStates[e.to]}</strong>
                    {e.reason && `: ${e.reason}`}
                  </span>
                  <span className="text-ink-soft">{dateTime(e.at)}</span>
                </li>
              ))}
            </ol>
          </section>
          <CodeDialog
            open={cancelling}
            title={t('Cancel this group?')}
            action={t('Cancel group and refund everyone')}
            onClose={() => setCancelling(false)}
            onSubmit={(code) => api(`/admin/groups/${id}/cancel`, 'POST', { reason, code })}
            body={
              <>
                <p className="mb-4">{t('Every held token is refunded. This cannot be undone.')}</p>
                <TextArea
                  label={t('Reason, shown to members')}
                  required
                  minLength={5}
                  maxLength={300}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </>
            }
          />
        </div>
      )}
    </Loaded>
  )
}

// ---------- Orders and payments ----------
/** All orders. */
function Orders() {
  const { query, pager } = usePaged<{
    id: string
    buyer: string
    dealer: string
    carName: string
    step: OrderStep
    bookBy: string
    expectedDelivery?: string
  }>('/orders')
  return (
    <>
      <Head title={t('Orders')} />
      <Loaded query={query}>
        {(d) => (
          <Table
            caption={t('Orders')}
            empty={t('No orders yet')}
            rows={d.rows}
            columns={[
              {
                head: t('Buyer'),
                cell: (o) => (
                  <Link className="prose-link" to={`/admin/orders/${o.id}`}>
                    {o.buyer}
                  </Link>
                ),
              },
              { head: t('Dealer'), cell: (o) => o.dealer },
              { head: t('Car'), cell: (o) => o.carName },
              { head: t('Step'), cell: (o) => orderSteps[o.step] },
              { head: t('Book by'), cell: (o) => date(o.bookBy) },
              {
                head: t('Delivery'),
                cell: (o) => (o.expectedDelivery ? date(o.expectedDelivery) : t('Not set')),
              },
            ]}
          />
        )}
      </Loaded>
      {pager}
    </>
  )
}
/** One order. */
function OrderAdmin() {
  const { id } = useParams()
  const query = useAdmin<{ order: OrderDetail }>(`/orders/${id}`)
  return (
    <Loaded query={query}>
      {({ order: o }) => (
        <div className="space-y-10">
          <Head title={`${o.carName}: ${o.buyer.name}`}>
            <Tag>{orderSteps[o.step]}</Tag>
          </Head>
          <OrderFacts order={o} />
          <Facts
            items={[
              [t('Buyer'), `${o.buyer.name}, ${o.buyer.phone ?? ''}`],
              [t('Dealer'), `${o.dealer.name}, ${o.dealer.phone}`],
              [t('Token'), tokenStates[o.token.state]],
            ]}
          />
          {o.receipt && (
            <a className="prose-link" href={fileUrl(o.receipt)} target="_blank" rel="noreferrer">
              {t('Booking receipt')}
            </a>
          )}
          <CaseList cases={o.cases} />
        </div>
      )}
    </Loaded>
  )
}
/** All token payments. */
function Payments() {
  const [state, setState] = useState('')
  const { query, pager, reset } = usePaged<{
    id: string
    orderId: string
    buyer: string
    amountPaise: number
    state: PaymentState
    at: string
    problem?: string
    groupId: string
    refund: string | null
    heldPaise: number
  }>('/payments', state && `&state=${state}`)
  const [result, setResult] = useState<{ checked: number; problems: number } | null>(null)
  const check = useAction(async () =>
    setResult(
      await api<{ checked: number; problems: number }>('/admin/payments/reconcile', 'POST'),
    ),
  )
  return (
    <>
      <Head title={t('Payments')}>
        <div className="flex flex-wrap items-center gap-3">
          <Select
            hideLabel
            label={t('State')}
            value={state}
            onChange={(e) => {
              setState(e.target.value)
              reset()
            }}
          >
            <option value="">{t('All payments')}</option>
            {Object.entries(tokenStates).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
          <Button look="quiet" busy={check.busy} onClick={() => void check.run()}>
            {t('Check against gateway')}
          </Button>
        </div>
      </Head>
      <Problem error={check.error} />
      {result && (
        <Notice className="mb-4" tone={result.problems ? 'bad' : 'good'}>
          {result.problems
            ? t('{n} differences found. See Cases.', { n: result.problems })
            : t('No differences found.')}
        </Notice>
      )}
      <Loaded query={query}>
        {(d) => (
          <Table
            caption={t('Payments')}
            empty={t('No payments here')}
            rows={d.rows}
            columns={[
              {
                head: t('Buyer'),
                cell: (p) => (
                  <Link className="prose-link" to={`/admin/groups/${p.groupId}`}>
                    {p.buyer}
                  </Link>
                ),
              },
              { head: t('Started'), cell: (p) => dateTime(p.at) },
              {
                head: t('Reference'),
                cell: (p) => <span className="font-mono text-sm break-all">{p.orderId}</span>,
              },
              { head: t('Amount'), cell: (p) => rupees(p.amountPaise), right: true },
              { head: t('Still held'), cell: (p) => rupees(p.heldPaise), right: true },
              {
                head: t('State'),
                cell: (p) => (
                  <>
                    <Tag tone={p.problem ? 'bad' : 'info'}>{tokenStates[p.state]}</Tag>
                    {(p.problem || p.refund) && (
                      <span className="mt-1 block text-ink-soft">{p.problem ?? p.refund}</span>
                    )}
                  </>
                ),
              },
            ]}
          />
        )}
      </Loaded>
      {pager}
    </>
  )
}

// ---------- Dealers ----------
interface DealerRow {
  id: string
  legalName: string
  gstin: string
  phone: string
  address: string
  email: string
  accountReady: boolean
  brands: { id: string; name: string }[]
  status: string
  statusReason?: string
  vendorId?: string
  vendorApproved: boolean
  documents: { id: string; type: string; status: string; url: string }[]
}
/** Dealers and their approval. */
function Dealers() {
  const { query, pager } = usePaged<DealerRow>('/dealers')
  const [adding, setAdding] = useState(false)
  return (
    <>
      <Head title={t('Dealers')}>
        <Button onClick={() => setAdding(true)}>{t('Invite a dealer')}</Button>
      </Head>
      <Loaded query={query}>
        {(d) =>
          d.rows.length ? (
            <div className="divide-y divide-line border-y border-line">
              {d.rows.map((x) => (
                <DealerItem key={x.id} d={x} />
              ))}
            </div>
          ) : (
            <Empty title={t('No dealers yet')}>{t('Invite your first dealer to begin.')}</Empty>
          )
        }
      </Loaded>
      {pager}
      <Dialog open={adding} title={t('Invite a dealer')} onClose={() => setAdding(false)}>
        <InviteDealer />
      </Dialog>
    </>
  )
}
/** The form for adding a dealer. */
function InviteDealer() {
  const catalogue = useAdmin<CatalogueData>('/catalogue').data
  const [f, setF] = useState({ legalName: '', email: '', phone: '', address: '', gstin: '' })
  const [brands, setBrands] = useState<string[]>([])
  const [done, setDone] = useState<{ testLink?: string } | null>(null)
  const act = useAction(async () =>
    setDone(await api<{ testLink?: string }>('/admin/dealers', 'POST', { ...f, brands })),
  )
  const field = (key: keyof typeof f) => ({
    value: f[key],
    error: act.error?.fields[key],
    onChange: (e: { target: { value: string } }) => setF({ ...f, [key]: e.target.value }),
  })
  if (done)
    return (
      <div className="space-y-4">
        <Notice tone="good">{t('The dealer was added.')}</Notice>
        <TestLink link={done.testLink} />
      </div>
    )
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void act.run()
      }}
    >
      <Input label={t('Legal name')} required {...field('legalName')} />
      <Input label={t('Email')} type="email" required {...field('email')} />
      <Input label={t('Phone')} type="tel" required {...field('phone')} />
      <Input label={t('GSTIN')} required maxLength={15} {...field('gstin')} />
      <TextArea label={t('Address')} {...field('address')} />
      <fieldset>
        <legend className="mb-1 font-medium">{t('Brands')}</legend>
        <div className="space-y-1">
          {catalogue?.brands.map((b) => (
            <Checkbox
              key={b.id}
              checked={brands.includes(b.id)}
              onChange={(e) =>
                setBrands(e.target.checked ? [...brands, b.id] : brands.filter((x) => x !== b.id))
              }
            >
              {b.name}
            </Checkbox>
          ))}
        </div>
      </fieldset>
      <Problem error={act.error} />
      <Button type="submit" busy={act.busy} disabled={!brands.length}>
        {t('Send invitation')}
      </Button>
    </form>
  )
}
const docNames: Record<string, string> = {
  gst: t('GST certificate'),
  licence: t('Dealership licence'),
  authorisation: t('Manufacturer authorisation'),
  other: t('Other'),
}
/** One dealer's details, documents and actions. */
function DealerItem({ d }: { d: DealerRow }) {
  const [vendorId, setVendor] = useState(d.vendorId ?? '')
  const [reason, setReason] = useState('')
  const [asking, setAsking] = useState<'rejected' | 'suspended' | 'reset' | null>(null)
  const [link, setLink] = useState<string>()
  const patch = useAction(async (body: object) => {
    await api(`/admin/dealers/${d.id}`, 'PATCH', body)
    setAsking(null)
  })
  const review = useAction((id: string, status: string) =>
    api(`/admin/documents/${id}/status`, 'POST', { status }),
  )
  const resend = useAction(async () =>
    setLink((await api<{ testLink?: string }>(`/admin/dealers/${d.id}/resend`, 'POST')).testLink),
  )
  return (
    <details className="py-2">
      <summary className="py-2">
        <span className="ml-1 font-semibold">{d.legalName}</span>{' '}
        <span className="text-ink-soft">{d.brands.map((b) => b.name).join(', ')}</span>{' '}
        <Tag tone={d.status === 'verified' ? 'good' : d.status === 'pending' ? 'warn' : 'bad'}>
          {sentence(d.status)}
        </Tag>
      </summary>
      <div className="space-y-6 pt-3 pb-6">
        <div className="max-w-2xl">
          <Facts
            items={[
              [t('GSTIN'), d.gstin],
              [t('Email'), d.email],
              [t('Phone'), d.phone],
              [t('Address'), d.address || t('Not given')],
              [t('Login'), d.accountReady ? t('Set up') : t('Invitation not used yet')],
              ...(d.statusReason ? [[t('Reason'), d.statusReason] as [string, string]] : []),
            ]}
          />
        </div>
        <div>
          <h3 className="mb-2">{t('Documents')}</h3>
          {d.documents.length ? (
            <ul className="max-w-2xl divide-y divide-line">
              {d.documents.map((x) => (
                <li key={x.id} className="flex flex-wrap items-center gap-3 py-2">
                  <a
                    className="prose-link mr-auto"
                    href={fileUrl(x.url)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {docNames[x.type]}
                  </a>
                  <Tag
                    tone={
                      x.status === 'approved' ? 'good' : x.status === 'rejected' ? 'bad' : 'warn'
                    }
                  >
                    {sentence(x.status)}
                  </Tag>
                  {x.status !== 'approved' && (
                    <Button
                      small
                      look="quiet"
                      busy={review.busy}
                      onClick={() => void review.run(x.id, 'approved')}
                    >
                      {t('Approve')}
                    </Button>
                  )}
                  {x.status !== 'rejected' && (
                    <Button
                      small
                      look="quiet"
                      busy={review.busy}
                      onClick={() => void review.run(x.id, 'rejected')}
                    >
                      {t('Reject')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-ink-soft">{t('Nothing uploaded yet.')}</p>
          )}
        </div>
        <form
          className="flex max-w-2xl flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void patch.run({ vendorId, vendorApproved: true })
          }}
        >
          <div className="min-w-48 flex-1">
            <Input
              label={t('Payment company vendor ID')}
              hint={
                d.vendorApproved
                  ? t('Approved. This dealer can receive token money.')
                  : t('Add it once the payment company has approved this dealer.')
              }
              required
              value={vendorId}
              onChange={(e) => setVendor(e.target.value)}
            />
          </div>
          {d.vendorApproved ? (
            <Button
              look="quiet"
              busy={patch.busy}
              onClick={() => void patch.run({ vendorApproved: false })}
            >
              {t('Remove approval')}
            </Button>
          ) : (
            <Button type="submit" look="quiet" busy={patch.busy}>
              {t('Mark as approved')}
            </Button>
          )}
        </form>
        <Problem error={patch.error ?? review.error ?? resend.error} />
        <div className="flex flex-wrap gap-3">
          {d.status !== 'verified' && (
            <Button small busy={patch.busy} onClick={() => void patch.run({ status: 'verified' })}>
              {t('Verify dealer')}
            </Button>
          )}
          {d.status === 'pending' && (
            <Button small look="danger" onClick={() => setAsking('rejected')}>
              {t('Reject')}
            </Button>
          )}
          {d.status === 'verified' && (
            <Button small look="danger" onClick={() => setAsking('suspended')}>
              {t('Suspend')}
            </Button>
          )}
          <Button small look="quiet" busy={resend.busy} onClick={() => void resend.run()}>
            {d.accountReady ? t('Send password reset') : t('Send invitation again')}
          </Button>
          {d.accountReady && (
            <Button small look="quiet" onClick={() => setAsking('reset')}>
              {t('Reset authenticator')}
            </Button>
          )}
        </div>
        <TestLink link={link} />
      </div>
      <Dialog
        open={asking === 'rejected' || asking === 'suspended'}
        title={asking === 'rejected' ? t('Reject this dealer?') : t('Suspend this dealer?')}
        onClose={() => setAsking(null)}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            void patch.run({ status: asking, statusReason: reason })
          }}
        >
          <TextArea
            label={t('Reason')}
            hint={t('The dealer will see this.')}
            required
            maxLength={300}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Problem error={patch.error} />
          <Button type="submit" look="danger" busy={patch.busy}>
            {t('Save')}
          </Button>
        </form>
      </Dialog>
      <CodeDialog
        open={asking === 'reset'}
        title={t('Reset their authenticator?')}
        body={t(
          'Check their identity by phone first. They are logged out everywhere and must set up a new authenticator.',
        )}
        action={t('Reset authenticator')}
        onClose={() => setAsking(null)}
        onSubmit={async (code) =>
          setLink(
            (
              await api<{ testLink?: string }>(
                `/admin/dealers/${d.id}/reset-authenticator`,
                'POST',
                { code },
              )
            ).testLink,
          )
        }
      />
    </details>
  )
}

// ---------- Catalogue ----------
interface CatVariant {
  id: string
  name: string
  fuel: string
  gearbox: string
  exShowroomPaise: number
  colours: string[]
  active: boolean
}
interface CatCar {
  id: string
  brandId: string
  brand: string
  name: string
  slug: string
  body: CarInfo['body']
  description: string
  active: boolean
  image: string | null
  interested: number
  variants: CatVariant[]
  agreements: {
    id: string
    dealer: string
    status: string
    validUntil: string
    minimums: VariantMinimum[]
  }[]
}
interface CatalogueData {
  brands: { id: string; name: string }[]
  cars: CatCar[]
}
/** Which form is open in the catalogue. */
type Editing =
  | { kind: 'brand' }
  | { kind: 'car'; car?: CatCar }
  | { kind: 'variant'; car: CatCar; variant?: CatVariant }
  | { kind: 'agreement'; car: CatCar }
/** Brands, cars, variants and agreements. */
function Catalogue() {
  const query = useAdmin<CatalogueData>('/catalogue')
  const [edit, setEdit] = useState<Editing | null>(null)
  const end = useAction((id: string) => api(`/admin/agreements/${id}/end`, 'POST'))
  const close = () => setEdit(null)
  const title = !edit
    ? ''
    : edit.kind === 'brand'
      ? t('Add a brand')
      : edit.kind === 'car'
        ? edit.car
          ? t('Edit car')
          : t('Add a car')
        : edit.kind === 'variant'
          ? edit.variant
            ? t('Edit variant')
            : t('Add a variant')
          : t('Propose a discount agreement')
  return (
    <>
      <Head title={t('Cars')}>
        <div className="flex gap-3">
          <Button look="quiet" onClick={() => setEdit({ kind: 'brand' })}>
            {t('Add brand')}
          </Button>
          <Button disabled={!query.data?.brands.length} onClick={() => setEdit({ kind: 'car' })}>
            {t('Add car')}
          </Button>
        </div>
      </Head>
      <Problem error={end.error} />
      <Loaded query={query}>
        {(d) =>
          d.cars.length ? (
            <div className="divide-y divide-line border-y border-line">
              {d.cars.map((c) => {
                const ready = c.agreements.some((a) => a.status === 'accepted')
                return (
                  <details key={c.id} className="py-2">
                    <summary className="py-2">
                      <span className="ml-1 font-semibold">
                        {c.brand} {c.name}
                      </span>{' '}
                      <span className="text-ink-soft">
                        {t('{n} interested', { n: c.interested })}
                      </span>{' '}
                      {!c.active ? (
                        <Tag>{t('Hidden')}</Tag>
                      ) : ready ? (
                        <Tag tone="good">{t('Ready for groups')}</Tag>
                      ) : (
                        <Tag tone="warn">{t('Needs an agreement')}</Tag>
                      )}
                    </summary>
                    <div className="space-y-6 pt-3 pb-6">
                      <div className="flex flex-wrap items-center gap-5">
                        <CarPicture car={c} className="h-20 w-36" />
                        <Button small look="quiet" onClick={() => setEdit({ kind: 'car', car: c })}>
                          {t('Edit car')}
                        </Button>
                        <Button
                          small
                          look="quiet"
                          onClick={() => setEdit({ kind: 'variant', car: c })}
                        >
                          {t('Add variant')}
                        </Button>
                        <Button
                          small
                          look="quiet"
                          disabled={!c.variants.some((v) => v.active)}
                          onClick={() => setEdit({ kind: 'agreement', car: c })}
                        >
                          {t('Propose agreement')}
                        </Button>
                      </div>
                      <Table
                        caption={t('Variants')}
                        empty={t('No variants yet')}
                        rows={c.variants}
                        columns={[
                          {
                            head: t('Variant'),
                            cell: (v) => (
                              <button
                                type="button"
                                className="prose-link"
                                onClick={() => setEdit({ kind: 'variant', car: c, variant: v })}
                              >
                                {v.name}
                              </button>
                            ),
                          },
                          {
                            head: t('Type'),
                            cell: (v) => `${v.fuel === 'cng' ? 'CNG' : v.fuel}, ${v.gearbox}`,
                          },
                          {
                            head: t('Ex-showroom'),
                            cell: (v) => rupees(v.exShowroomPaise),
                            right: true,
                          },
                          { head: t('Shown'), cell: (v) => (v.active ? t('Yes') : t('No')) },
                        ]}
                      />
                      {c.agreements.length > 0 && (
                        <div>
                          <h3 className="mb-2">{t('Agreements')}</h3>
                          <ul className="divide-y divide-line">
                            {c.agreements.map((a) => (
                              <li key={a.id} className="flex flex-wrap items-center gap-3 py-2">
                                <span className="mr-auto">
                                  {a.dealer}, {t('until {date}', { date: date(a.validUntil) })}
                                </span>
                                <Tag
                                  tone={
                                    a.status === 'accepted'
                                      ? 'good'
                                      : a.status === 'proposed'
                                        ? 'warn'
                                        : 'info'
                                  }
                                >
                                  {sentence(a.status)}
                                </Tag>
                                {['accepted', 'proposed'].includes(a.status) && (
                                  <Button
                                    small
                                    look="quiet"
                                    busy={end.busy}
                                    onClick={() => void end.run(a.id)}
                                  >
                                    {t('End')}
                                  </Button>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </details>
                )
              })}
            </div>
          ) : (
            <Empty title={t('No cars yet')}>{t('Add a brand, then a car and its variants.')}</Empty>
          )
        }
      </Loaded>
      <Dialog open={Boolean(edit)} title={title} onClose={close}>
        {edit?.kind === 'brand' ? (
          <BrandForm onDone={close} />
        ) : edit?.kind === 'car' ? (
          <CarForm brands={query.data!.brands} car={edit.car} onDone={close} />
        ) : edit?.kind === 'variant' ? (
          <VariantForm carId={edit.car.id} variant={edit.variant} onDone={close} />
        ) : edit?.kind === 'agreement' ? (
          <AgreementForm car={edit.car} onDone={close} />
        ) : null}
      </Dialog>
    </>
  )
}
/** Adds a brand. */
function BrandForm({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState('')
  const act = useAction(async () => {
    await api('/admin/brands', 'POST', { name })
    onDone()
  })
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void act.run()
      }}
    >
      <Input
        label={t('Brand name')}
        required
        maxLength={60}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <Problem error={act.error} />
      <Button type="submit" busy={act.busy}>
        {t('Add brand')}
      </Button>
    </form>
  )
}
/** Adds or edits a car. */
function CarForm({
  brands,
  car,
  onDone,
}: {
  brands: CatalogueData['brands']
  car?: CatCar
  onDone: () => void
}) {
  const [f, setF] = useState({
    brandId: car?.brandId ?? brands[0]?.id ?? '',
    name: car?.name ?? '',
    body: car?.body ?? 'hatchback',
    description: car?.description ?? '',
    active: car?.active ?? true,
  })
  const [imageId, setImage] = useState('')
  const act = useAction(async () => {
    const { brandId, ...rest } = f
    if (car)
      await api(`/admin/cars/${car.id}`, 'PATCH', { ...rest, ...(imageId ? { imageId } : {}) })
    else await api('/admin/cars', 'POST', { brandId, ...rest })
    onDone()
  })
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void act.run()
      }}
    >
      {!car && (
        <Select
          label={t('Brand')}
          value={f.brandId}
          onChange={(e) => setF({ ...f, brandId: e.target.value })}
        >
          {brands.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
      )}
      <Input
        label={t('Model name')}
        required
        maxLength={60}
        value={f.name}
        onChange={(e) => setF({ ...f, name: e.target.value })}
      />
      <Select
        label={t('Body type')}
        value={f.body}
        onChange={(e) => setF({ ...f, body: e.target.value as CarInfo['body'] })}
      >
        <option value="hatchback">{t('Hatchback')}</option>
        <option value="sedan">{t('Sedan')}</option>
        <option value="suv">{t('SUV')}</option>
        <option value="mpv">{t('MPV')}</option>
      </Select>
      <TextArea
        label={t('Description')}
        maxLength={1500}
        value={f.description}
        onChange={(e) => setF({ ...f, description: e.target.value })}
      />
      {car && (
        <FileInput
          label={t('Photo')}
          hint={t('Only photos you have permission to use.')}
          isPublic
          accept="image/jpeg,image/png,image/webp"
          onUploaded={setImage}
        />
      )}
      <Checkbox checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })}>
        {t('Show this car on the website')}
      </Checkbox>
      <Problem error={act.error} />
      <Button type="submit" busy={act.busy}>
        {t('Save car')}
      </Button>
    </form>
  )
}
/** Adds or edits a variant. */
function VariantForm({
  carId,
  variant,
  onDone,
}: {
  carId: string
  variant?: CatVariant
  onDone: () => void
}) {
  const [f, setF] = useState({
    name: variant?.name ?? '',
    fuel: variant?.fuel ?? 'petrol',
    gearbox: variant?.gearbox ?? 'manual',
    active: variant?.active ?? true,
  })
  const [price, setPrice] = useState<number | null>(variant?.exShowroomPaise ?? null)
  const [colours, setColours] = useState(variant?.colours.join(', ') ?? '')
  const act = useAction(async () => {
    await api(
      variant ? `/admin/variants/${variant.id}` : `/admin/cars/${carId}/variants`,
      variant ? 'PATCH' : 'POST',
      {
        ...f,
        exShowroomPaise: price,
        colours: colours
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean),
      },
    )
    onDone()
  })
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void act.run()
      }}
    >
      <Input
        label={t('Variant name')}
        required
        maxLength={60}
        value={f.name}
        onChange={(e) => setF({ ...f, name: e.target.value })}
      />
      <Select
        label={t('Fuel')}
        value={f.fuel}
        onChange={(e) => setF({ ...f, fuel: e.target.value })}
      >
        {['petrol', 'diesel', 'cng', 'electric', 'hybrid'].map((x) => (
          <option key={x} value={x}>
            {x === 'cng' ? 'CNG' : sentence(x)}
          </option>
        ))}
      </Select>
      <Select
        label={t('Gearbox')}
        value={f.gearbox}
        onChange={(e) => setF({ ...f, gearbox: e.target.value })}
      >
        <option value="manual">{t('Manual')}</option>
        <option value="automatic">{t('Automatic')}</option>
      </Select>
      <MoneyInput
        label={t('Ex-showroom price in Dehradun (₹)')}
        required
        paise={price}
        onPaise={setPrice}
      />
      <Input
        label={t('Colours')}
        hint={t('Separate with commas.')}
        value={colours}
        onChange={(e) => setColours(e.target.value)}
      />
      <Checkbox checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })}>
        {t('Show this variant')}
      </Checkbox>
      <Problem error={act.error} />
      <Button type="submit" busy={act.busy}>
        {t('Save variant')}
      </Button>
    </form>
  )
}
/** Proposes minimum discounts to a dealer. */
function AgreementForm({ car, onDone }: { car: CatCar; onDone: () => void }) {
  const dealers = useAdmin<{
    dealers: { id: string; legalName: string; brandIds: string[] }[]
  }>('/dealer-names').data?.dealers.filter((d) => d.brandIds.includes(car.brandId))
  const sizes = useRules().data?.tierSizes ?? []
  const variants = car.variants.filter((v) => v.active)
  const [dealerId, setDealer] = useState('')
  const [validUntil, setValid] = useState('')
  const [amounts, setAmounts] = useState<Record<string, number | null>>({})
  const act = useAction(async () => {
    await api('/admin/agreements', 'POST', {
      dealerId,
      carId: car.id,
      validUntil,
      minimums: variants.map((v) => ({
        variantId: v.id,
        tiers: sizes.map((size) => ({ size, discountPaise: amounts[`${v.id}-${size}`] ?? 0 })),
      })),
    })
    onDone()
  })
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault()
        void act.run()
      }}
    >
      <p className="text-ink-soft">
        {t('The dealer must accept this before a group can open for {car}.', {
          car: `${car.brand} ${car.name}`,
        })}
      </p>
      <Select
        label={t('Dealer')}
        required
        value={dealerId}
        onChange={(e) => setDealer(e.target.value)}
      >
        <option value="">{t('Choose')}</option>
        {dealers?.map((d) => (
          <option key={d.id} value={d.id}>
            {d.legalName}
          </option>
        ))}
      </Select>
      <Input
        label={t('Valid until')}
        type="date"
        required
        value={validUntil}
        onChange={(e) => setValid(e.target.value)}
      />
      {variants.map((v) => (
        <fieldset key={v.id}>
          <legend className="mb-1 font-semibold">
            {v.name}, {v.fuel} {v.gearbox}
          </legend>
          <div className="grid grid-cols-3 gap-3">
            {sizes.map((s) => (
              <MoneyInput
                key={s}
                label={t('{n} buyers', { n: s })}
                required
                paise={amounts[`${v.id}-${s}`] ?? null}
                onPaise={(p) => setAmounts({ ...amounts, [`${v.id}-${s}`]: p })}
              />
            ))}
          </div>
        </fieldset>
      ))}
      <Problem error={act.error} />
      <Button type="submit" busy={act.busy}>
        {t('Send to dealer')}
      </Button>
    </form>
  )
}

// ---------- People and reviews ----------
/** Finds and suspends buyers. */
function Buyers() {
  const [search, setSearch] = useState('')
  const [applied, setApplied] = useState('')
  const { query, pager, reset } = usePaged<{
    id: string
    name: string
    phone?: string
    email?: string
    status: string
    reservations: number
    joined: string
  }>('/buyers', applied && `&search=${encodeURIComponent(applied)}`)
  const act = useAction((id: string, status: string) =>
    api(`/admin/buyers/${id}/status`, 'POST', { status }),
  )
  return (
    <>
      <Head title={t('Buyers')}>
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            setApplied(search.trim())
            reset()
          }}
        >
          <Input
            hideLabel
            label={t('Name or phone')}
            type="search"
            placeholder={t('Name or phone')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Button type="submit" look="quiet">
            {t('Search')}
          </Button>
        </form>
      </Head>
      <Problem error={act.error} />
      <Loaded query={query}>
        {(d) => (
          <Table
            caption={t('Buyers')}
            empty={t('No buyers found')}
            rows={d.rows}
            columns={[
              { head: t('Name'), cell: (b) => b.name || t('Profile not finished') },
              { head: t('Phone'), cell: (b) => b.phone ?? '' },
              { head: t('Places held'), cell: (b) => b.reservations, right: true },
              { head: t('Joined'), cell: (b) => date(b.joined) },
              {
                head: t('Status'),
                cell: (b) => (
                  <Tag tone={b.status === 'active' ? 'good' : 'bad'}>{sentence(b.status)}</Tag>
                ),
              },
              {
                head: t('Action'),
                cell: (b) =>
                  b.status === 'deleted' ? (
                    ''
                  ) : (
                    <Button
                      small
                      look="quiet"
                      busy={act.busy}
                      onClick={() =>
                        void act.run(b.id, b.status === 'active' ? 'suspended' : 'active')
                      }
                    >
                      {b.status === 'active' ? t('Suspend') : t('Restore')}
                    </Button>
                  ),
              },
            ]}
          />
        )}
      </Loaded>
      {pager}
    </>
  )
}
/** Hides or shows reviews. */
function Reviews() {
  const { query, key, pager } = usePaged<{
    id: string
    buyer: string
    dealer: string
    rating: number
    comment: string
    hidden: boolean
    at: string
  }>('/reviews')
  const act = useAction(
    (id: string, hidden: boolean) => api(`/admin/reviews/${id}/hidden`, 'POST', { hidden }),
    {
      key,
      update: (d: Page<{ id: string }>, id, hidden) => ({
        ...d,
        rows: d.rows.map((r) => (r.id === id ? { ...r, hidden } : r)),
      }),
    },
  )
  return (
    <>
      <Head title={t('Reviews')} />
      <Problem error={act.error} />
      <Loaded query={query}>
        {(d) => (
          <Table
            caption={t('Reviews')}
            empty={t('No reviews yet')}
            rows={d.rows}
            columns={[
              { head: t('Buyer'), cell: (r) => r.buyer },
              { head: t('Dealer'), cell: (r) => r.dealer },
              { head: t('Rating'), cell: (r) => r.rating, right: true },
              { head: t('Comment'), cell: (r) => r.comment || t('None') },
              { head: t('Date'), cell: (r) => date(r.at) },
              {
                head: t('Action'),
                cell: (r) => (
                  <Button
                    small
                    look="quiet"
                    busy={act.busy}
                    onClick={() => void act.run(r.id, !r.hidden)}
                  >
                    {r.hidden ? t('Show') : t('Hide')}
                  </Button>
                ),
              },
            ]}
          />
        )}
      </Loaded>
      {pager}
    </>
  )
}
/** Who did what. */
function AuditLog() {
  const { query, pager } = usePaged<{
    id: string
    actor: string
    action: string
    target?: string
    at: string
  }>('/audit')
  return (
    <>
      <Head title={t('Activity log')} />
      <Loaded query={query}>
        {(d) => (
          <Table
            caption={t('Activity log')}
            empty={t('Nothing yet')}
            rows={d.rows}
            columns={[
              { head: t('When'), cell: (a) => dateTime(a.at) },
              { head: t('Who'), cell: (a) => a.actor },
              { head: t('Action'), cell: (a) => sentence(a.action.replace('.', ': ')) },
              {
                head: t('Record'),
                cell: (a) => <span className="font-mono text-sm break-all">{a.target}</span>,
              },
            ]}
          />
        )}
      </Loaded>
      {pager}
    </>
  )
}

// ---------- System ----------
interface SystemData {
  cache: 'off' | 'working' | 'down'
  /** Outside services, and whether we have stopped calling them for now. */
  breakers: Record<string, 'working' | 'resting'>
  speed: {
    requests: number
    p95Ms: number
    errors: number
    targetMs: number
    routes: { id: string; route: string; requests: number; p95Ms: number; errors: number }[]
  }
  rules: DealRules
  owner: boolean
  services: Record<string, string>
  jobs: { id: string; type: string; error?: string; at: string }[]
  staff: { id: string; name: string; email: string; role: string; status: string; you: boolean }[]
}
/** Services, failed jobs, the team and deal rules. */
function System() {
  const query = useAdmin<SystemData>('/system')
  const retry = useAction((id: string) => api(`/admin/jobs/${id}/retry`, 'POST'))
  return (
    <>
      <Head title={t('System')} />
      <Loaded query={query}>
        {(d) => (
          <div className="space-y-14">
            <section className="max-w-xl">
              <h2 className="mb-2 text-xl">{t('Connected services')}</h2>
              <Facts
                items={Object.entries({ ...d.services, cache: d.cache }).map(([k, v]) => [
                  sentence(k),
                  ['test', 'console', 'local'].includes(v) ? (
                    <Tag key={k} tone="warn">
                      {t('Test mode')}
                    </Tag>
                  ) : (
                    v
                  ),
                ])}
              />
              {Object.entries(d.breakers)
                .filter(([, state]) => state === 'resting')
                .map(([name]) => (
                  <Notice key={name} tone="bad" className="mt-3">
                    {t('The {name} service is not responding. We try it again every 30 seconds.', {
                      name,
                    })}
                  </Notice>
                ))}
            </section>
            <section>
              <h2 className="mb-2 text-xl">{t('Speed in the last 24 hours')}</h2>
              <p className="mb-4 max-w-prose text-ink-soft">
                {d.speed.requests
                  ? t('95% of {n} requests finished within {ms} ms. The target is {target} ms.', {
                      n: d.speed.requests,
                      ms: d.speed.p95Ms,
                      target: d.speed.targetMs,
                    })
                  : t('Figures appear about a minute after the first requests.')}
              </p>
              <Table
                caption={t('Slowest requests')}
                empty={t('No requests yet')}
                rows={d.speed.routes}
                columns={[
                  { head: t('Request'), cell: (r) => r.route.replace('/api/v1', '') },
                  { head: t('Count'), cell: (r) => r.requests, right: true },
                  { head: t('95% within'), cell: (r) => `${r.p95Ms} ms`, right: true },
                  { head: t('Errors'), cell: (r) => r.errors, right: true },
                ]}
              />
            </section>
            <section>
              <h2 className="mb-2 text-xl">{t('Failed background tasks')}</h2>
              <Problem error={retry.error} />
              <Table
                caption={t('Failed tasks')}
                empty={t('None')}
                rows={d.jobs}
                columns={[
                  { head: t('Task'), cell: (j) => sentence(j.type) },
                  { head: t('Problem'), cell: (j) => j.error ?? '' },
                  { head: t('When'), cell: (j) => dateTime(j.at) },
                  {
                    head: t('Action'),
                    cell: (j) => (
                      <Button
                        small
                        look="quiet"
                        busy={retry.busy}
                        onClick={() => void retry.run(j.id)}
                      >
                        {t('Try again')}
                      </Button>
                    ),
                  },
                ]}
              />
            </section>
            <Staff staff={d.staff} owner={d.owner} />
            <Rules rules={d.rules} owner={d.owner} />
          </div>
        )}
      </Loaded>
    </>
  )
}
/** The admin team. Only the owner can change it. */
function Staff({ staff, owner }: { staff: SystemData['staff']; owner: boolean }) {
  const [asking, setAsking] = useState<{
    id: string
    name: string
    action: 'suspend' | 'restore' | 'reset-authenticator'
  } | null>(null)
  const [adding, setAdding] = useState(false)
  const [f, setF] = useState({ name: '', email: '' })
  const [link, setLink] = useState<string>()
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl">{t('Admin team')}</h2>
        {owner && (
          <Button small look="quiet" onClick={() => setAdding(true)}>
            {t('Invite an admin')}
          </Button>
        )}
      </div>
      <TestLink link={link} />
      <Table
        caption={t('Admin team')}
        empty=""
        rows={staff}
        columns={[
          { head: t('Name'), cell: (s) => s.name + (s.you ? ` (${t('you')})` : '') },
          { head: t('Email'), cell: (s) => s.email },
          { head: t('Role'), cell: (s) => sentence(s.role) },
          { head: t('Status'), cell: (s) => sentence(s.status) },
          ...(owner
            ? [
                {
                  head: t('Actions'),
                  cell: (s: SystemData['staff'][number]) =>
                    s.role === 'admin' ? (
                      <span className="flex flex-wrap justify-end gap-2 md:justify-start">
                        <Button
                          small
                          look="quiet"
                          onClick={() =>
                            setAsking({
                              ...s,
                              action: s.status === 'suspended' ? 'restore' : 'suspend',
                            })
                          }
                        >
                          {s.status === 'suspended' ? t('Restore') : t('Suspend')}
                        </Button>
                        <Button
                          small
                          look="quiet"
                          onClick={() => setAsking({ ...s, action: 'reset-authenticator' })}
                        >
                          {t('Reset authenticator')}
                        </Button>
                      </span>
                    ) : (
                      ''
                    ),
                },
              ]
            : []),
        ]}
      />
      <CodeDialog
        open={Boolean(asking)}
        title={
          asking?.action === 'suspend'
            ? t('Suspend {name}?', { name: asking.name })
            : asking?.action === 'restore'
              ? t('Restore {name}?', { name: asking.name })
              : t('Reset the authenticator for {name}?', { name: asking?.name ?? '' })
        }
        body={
          asking?.action === 'reset-authenticator'
            ? t('Check their identity first. They are logged out everywhere.')
            : t('They are logged out everywhere.')
        }
        action={t('Confirm')}
        onClose={() => setAsking(null)}
        onSubmit={async (code) =>
          setLink(
            (
              await api<{ testLink?: string }>(
                `/admin/staff/${asking!.id}/${asking!.action}`,
                'POST',
                { code },
              )
            ).testLink,
          )
        }
      />
      <CodeDialog
        open={adding}
        title={t('Invite an admin')}
        action={t('Send invitation')}
        onClose={() => setAdding(false)}
        onSubmit={async (code) => {
          setLink(
            (await api<{ testLink?: string }>('/admin/staff', 'POST', { ...f, code })).testLink,
          )
          setF({ name: '', email: '' })
        }}
        body={
          <div className="space-y-4">
            <Input
              label={t('Name')}
              required
              minLength={2}
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value })}
            />
            <Input
              label={t('Email')}
              type="email"
              required
              value={f.email}
              onChange={(e) => setF({ ...f, email: e.target.value })}
            />
          </div>
        }
      />
    </section>
  )
}
/** Labels for the deal rules form. */
const ruleNames: [keyof DealRules, string][] = [
  ['minBuyers', t('Minimum buyers')],
  ['maxBuyers', t('Maximum buyers')],
  ['waitlistMax', t('Waitlist places')],
  ['maxReservations', t('Free places per buyer')],
  ['openDays', t('Joining, days')],
  ['paymentHours', t('Payment, hours')],
  ['extensionDays', t('Payment extension, days')],
  ['biddingHours', t('Bidding, hours')],
  ['bidExtensionHours', t('Bidding extension, hours')],
  ['negotiationHours', t('Final round, hours')],
  ['confirmationHours', t('Buyer decision, hours')],
  ['repricingHours', t('Second decision, hours')],
  ['dealerDecisionHours', t('Dealer decision, hours')],
  ['dropoutPercent', t('Drop-out limit, %')],
  ['gstPercent', t('GST on commission, %')],
  ['bookingDays', t('Dealer booking, days')],
  ['bookingExtensionDays', t('Booking extension, days')],
  ['receiptReviewHours', t('Receipt check, hours')],
]
/** The deal rules form. Only the owner can save it. */
function Rules({ rules, owner }: { rules: DealRules; owner: boolean }) {
  const [f, setF] = useState(rules)
  const [tiers, setTiers] = useState(rules.tierSizes.join(', '))
  const [saving, setSaving] = useState(false)
  const { user } = useUser()
  const next: DealRules = {
    ...f,
    tierSizes: tiers
      .split(',')
      .map(Number)
      .filter((n) => n > 0),
  }
  const problems = validateRules(next)
  const split = splitToken(next)
  return (
    <section>
      <h2 className="text-xl">{t('Deal rules')}</h2>
      <p className="mt-1 mb-5 max-w-prose text-ink-soft">
        {t(
          'Changes apply to new groups only. Agreements that lack a discount for a new level stop working until they are renewed.',
        )}{' '}
        {!owner && t('Only the owner can change these.')}
      </p>
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault()
          setSaving(true)
        }}
      >
        <fieldset
          disabled={!owner}
          className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-4"
        >
          <Input
            label={t('Discount levels')}
            hint={t('Separate with commas.')}
            value={tiers}
            onChange={(e) => setTiers(e.target.value)}
          />
          <MoneyInput
            label={t('Token (₹)')}
            paise={f.tokenPaise}
            onPaise={(v) => setF({ ...f, tokenPaise: v ?? 0 })}
          />
          <MoneyInput
            label={t('Commission (₹)')}
            paise={f.commissionPaise}
            onPaise={(v) => setF({ ...f, commissionPaise: v ?? 0 })}
          />
          {ruleNames.map(([key, name]) => (
            <Input
              key={key}
              label={name}
              type="number"
              min={0}
              required
              value={String(f[key])}
              onChange={(e) => setF({ ...f, [key]: Number(e.target.value) })}
            />
          ))}
        </fieldset>
        <p className="num">
          {t('From each {token} token: GroupDrive {fee} including GST, dealer {dealer}.', {
            token: rupees(next.tokenPaise),
            fee: rupees(split.platformPaise),
            dealer: rupees(split.dealerPaise),
          })}
        </p>
        {problems.length > 0 && (
          <Notice tone="bad">
            <ul>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </Notice>
        )}
        {owner && user && (
          <Button
            type="submit"
            disabled={problems.length > 0 || JSON.stringify(next) === JSON.stringify(rules)}
          >
            {t('Save rules')}
          </Button>
        )}
      </form>
      <CodeDialog
        open={saving}
        title={t('Save new deal rules?')}
        body={t(
          'New groups will use these rules. Existing groups keep the rules they opened with.',
        )}
        action={t('Save rules')}
        onClose={() => setSaving(false)}
        onSubmit={(code) => api('/admin/rules', 'PUT', { rules: next, code })}
      />
    </section>
  )
}
