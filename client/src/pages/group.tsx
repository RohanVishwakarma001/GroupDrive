// The group page: progress, joining, paying and answering the offer.
import { useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { useNavigate, useParams } from 'react-router'
import { discountAt, JOINABLE, onRoadPrice, PAYABLE } from '../../../shared/rules.ts'
import { Convoy } from '../convoy.tsx'
import { api } from '../lib/api.ts'
import { dateTime, groupStates, memberStates, rupees, tokenStates } from '../lib/format.ts'
import { useTitle } from '../lib/hooks.ts'
import { t } from '../lib/i18n.ts'
import { useConnected, useGroupRoom } from '../lib/live.tsx'
import { useAction, useUser } from '../lib/session.tsx'
import type { GroupDetail, Offer } from '../lib/types.ts'
import {
  Button,
  ButtonLink,
  Checkbox,
  Countdown,
  DetailSkeleton,
  Dialog,
  Loaded,
  Notice,
  Problem,
  Tag,
} from '../ui.tsx'
import { MinimumTable, SeatPicker, useBuyerGate } from './cars.tsx'

/** How to open the payment page. */
type Checkout =
  | { kind: 'test'; path: string }
  | { kind: 'cashfree'; sessionId: string; mode: 'sandbox' | 'production' }
declare global {
  interface Window {
    Cashfree?: (options: { mode: string }) => {
      checkout: (options: { paymentSessionId: string; redirectTarget: string }) => Promise<unknown>
    }
  }
}
/** Loads Cashfree's own payment script only when it is needed. */
async function openCashfree(checkout: Extract<Checkout, { kind: 'cashfree' }>) {
  if (!window.Cashfree) {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = 'https://sdk.cashfree.com/js/v3/cashfree.js'
      script.onload = () => resolve()
      script.onerror = () => {
        script.remove()
        reject(new Error('blocked'))
      }
      document.head.append(script)
    })
  }
  await window.Cashfree!({ mode: checkout.mode }).checkout({
    paymentSessionId: checkout.sessionId,
    redirectTarget: '_self',
  })
}

/** Loads one group and follows its live changes. */
export function GroupPage() {
  const { id = '' } = useParams()
  useGroupRoom(id)
  const connected = useConnected()
  const query = useQuery({
    queryKey: ['group', id],
    queryFn: () => api<GroupDetail>(`/groups/${id}`),
    refetchInterval: connected ? 60_000 : 20_000,
  })
  useTitle(
    query.data
      ? t('{car} group', { car: `${query.data.car.brand.name} ${query.data.car.name}` })
      : t('Group'),
  )
  return (
    <div className="page py-10">
      <Loaded query={query} skeleton={<DetailSkeleton />}>
        {(d) => <GroupBody {...d} connected={connected} />}
      </Loaded>
    </div>
  )
}

/** What each stage means for buyers. */
const explain: Record<string, string> = {
  open: t('Reserve a place for free. Token payments start when enough people have joined.'),
  payment: t(
    'The group is big enough. Everyone with a place now pays their token. New people can still join and pay.',
  ),
  extended: t(
    'Not enough people paid in time, so there is one extension. If it still falls short, everyone gets a full refund.',
  ),
  bidding: t('Dealers are sending sealed offers. Offers appear here once bidding closes.'),
  negotiation: t('Dealers know their rank and can lower their prices one last time.'),
  confirmation: t('The best offer has been chosen. Each paid member confirms or opts out.'),
  repricing: t(
    'Too many people left, so a lower discount level applies. Paid members choose again, and can still leave with a full refund.',
  ),
  dealer_decision: t(
    'More people left than the agreed limit. The dealer must decide whether to keep the price for the remaining buyers.',
  ),
  booking: t('The group is confirmed. The dealer is booking each car.'),
  completed: t('Every order in this group is finished.'),
  failed: t(
    'This group ended without a deal. Every token held has been refunded or is on its way back.',
  ),
  cancelled: t(
    'GroupDrive cancelled this group. Every token held has been refunded or is on its way back.',
  ),
}

/** The page layout. On phones, the buyer's own actions come first. */
function GroupBody({
  group,
  car,
  variants,
  members,
  offers,
  events,
  me,
  connected,
}: GroupDetail & { connected: boolean }) {
  const joinable = JOINABLE.includes(group.state)
  const [copied, setCopied] = useState('')
  const share = async () => {
    const link = window.location.href
    try {
      if (navigator.share)
        return await navigator.share({ title: `${car.brand.name} ${car.name}`, url: link })
      await navigator.clipboard.writeText(link)
      setCopied(t('Link copied'))
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setCopied(link)
    }
  }
  const message = encodeURIComponent(
    t('I am joining a group to buy the {car} in Dehradun. Join here: {link}', {
      car: `${car.brand.name} ${car.name}`,
      link: window.location.href,
    }),
  )
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h1>
          {car.brand.name} {car.name}
        </h1>
        <Tag
          tone={
            ['failed', 'cancelled'].includes(group.state)
              ? 'bad'
              : ['booking', 'completed'].includes(group.state)
                ? 'good'
                : 'warn'
          }
        >
          {groupStates[group.state]}
        </Tag>
        {!connected && (
          <span className="text-ink-soft">
            {t('Reconnecting. Numbers refresh every 20 seconds.')}
          </span>
        )}
      </div>
      <p className="mt-2 max-w-prose text-ink-soft">
        {explain[group.state]}{' '}
        {group.state === 'failed' && group.failReason && `${t('Reason')}: ${group.failReason}.`}
      </p>
      {group.phaseEndsAt &&
        !['booking', 'completed', 'failed', 'cancelled'].includes(group.state) && (
          <p className="mt-2 text-lg font-semibold">
            <Countdown to={group.phaseEndsAt} />{' '}
            <span className="font-normal text-ink-soft">({dateTime(group.phaseEndsAt)})</span>
          </p>
        )}

      <div className="mt-8 grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:grid-rows-[auto_1fr] lg:gap-x-14">
        <div className="lg:col-start-2 lg:row-start-1">
          <MyPlace {...{ group, car, variants, members, offers, events, me }} />
        </div>
        <div className="space-y-12 lg:col-start-1 lg:row-span-2 lg:row-start-1">
          <Convoy group={group} />
          {offers && <Offers offers={offers} tier={group.tier ?? group.rules.tierSizes[0]!} />}
          <section>
            <h2 className="mb-4">{t('Discount levels')}</h2>
            <MinimumTable
              variants={variants}
              minimums={group.minimums}
              sizes={group.rules.tierSizes}
            />
            <p className="mt-3 text-ink-soft">
              {t(
                'Dealers can offer more than this, never less. If no dealer makes an offer, you get your token back.',
              )}
            </p>
          </section>
        </div>
        <aside className="space-y-8 lg:col-start-2">
          {joinable && (
            <div>
              <h2 className="mb-2 text-xl">{t('Invite others')}</h2>
              <div className="flex flex-wrap gap-2">
                <a
                  href={`https://wa.me/?text=${message}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-9 items-center rounded-lg border border-field px-3 font-semibold hover:bg-wash"
                >
                  {t('Share on WhatsApp')}
                </a>
                <Button look="quiet" small onClick={() => void share()}>
                  {t('Share link')}
                </Button>
              </div>
              {copied && (
                <p role="status" className="mt-2 break-all text-ink-soft">
                  {copied}
                </p>
              )}
            </div>
          )}
          <details>
            <summary className="py-1 font-semibold">
              {t('Members ({n})', { n: members.length })}
            </summary>
            <ul className="mt-2 divide-y divide-line">
              {members.map((m, i) => (
                <li key={i} className="flex justify-between gap-3 py-1.5">
                  <span>
                    {m.you ? t('You') : m.name}, {variants.find((v) => v.id === m.variantId)?.name}
                  </span>
                  <span className="text-ink-soft">{m.paid ? t('Paid') : t('Reserved')}</span>
                </li>
              ))}
            </ul>
          </details>
          <details>
            <summary className="py-1 font-semibold">{t('What has happened so far')}</summary>
            <ol className="mt-2 divide-y divide-line">
              {events.map((e, i) => (
                <li key={i} className="py-1.5">
                  <span className="block">{groupStates[e.to]}</span>
                  <span className="text-ink-soft">{dateTime(e.at)}</span>
                </li>
              ))}
            </ol>
          </details>
        </aside>
      </div>
    </>
  )
}

/** What this buyer can do now: join, pay, answer or leave. */
function MyPlace({ group, variants, me, offers }: GroupDetail) {
  const { user } = useUser()
  const navigate = useNavigate()
  const gate = useBuyerGate()
  const [asking, setAsking] = useState<'leave' | 'optOut' | 'confirm' | null>(null)
  const join = useAction((variantId: string, colour: string) =>
    api(`/groups/${group.id}/join`, 'POST', { variantId, colour }),
  )
  const leave = useAction(async () => {
    await api(`/groups/${group.id}/${asking === 'optOut' ? 'opt-out' : 'leave'}`, 'POST')
    setAsking(null)
  })
  const pay = useAction(async () => {
    const { checkout } = await api<{ checkout: Checkout }>(`/groups/${group.id}/token`, 'POST')
    if (checkout.kind === 'test') return void navigate(checkout.path)
    await openCashfree(checkout)
  })
  const token = rupees(group.rules.tokenPaise)
  const active = me && ['waitlisted', 'reserved', 'paid', 'confirmed'].includes(me.state)
  const deciding = me?.state === 'paid' && ['confirmation', 'repricing'].includes(group.state)
  const box = (title: string, body: ReactNode) => (
    <section className="rounded-box bg-wash p-5">
      <h2 className="mb-3 text-xl">{title}</h2>
      <div className="space-y-4">{body}</div>
    </section>
  )

  if (user && user.role !== 'buyer')
    return box(t('Viewing as staff'), <p>{t('Only buyers can join groups.')}</p>)
  if (!active) {
    const ended =
      me && me.payment && ['refund_pending', 'refunded'].includes(me.payment.state) ? (
        <Notice tone="good">
          {t('Your token')}: {tokenStates[me.payment.state]}.{' '}
          {t('Banks usually take a few working days.')}
        </Notice>
      ) : null
    if (!JOINABLE.includes(group.state))
      return box(
        me ? memberStates[me.state] : t('Joining has closed'),
        <>
          {ended}
          <p>{t('This group is no longer taking new members.')}</p>
          <ButtonLink look="quiet" to="/cars">
            {t('See other cars')}
          </ButtonLink>
        </>,
      )
    const full = group.reservedCount >= group.rules.maxBuyers
    const waitlist = full && group.waitlistCount < group.rules.waitlistMax
    if (full && !waitlist)
      return box(
        t('This group is full'),
        <p>{t('The waitlist is full too. Check back, as places open when someone leaves.')}</p>,
      )
    return box(
      full ? t('Join the waitlist') : t('Reserve a place'),
      <>
        {ended}
        <p>
          {full
            ? t('If someone leaves, the first person waiting gets their place.')
            : t('Reserving is free. You pay {token} later, only when {n} people have joined.', {
                token,
                n: group.rules.minBuyers,
              })}
        </p>
        <SeatPicker
          variants={variants}
          busy={join.busy}
          action={
            !user ? t('Log in to join') : full ? t('Join the waitlist') : t('Reserve my place')
          }
          onPick={(v, c) => {
            if (gate()) void join.run(v, c)
          }}
        />
        <Problem error={join.error} />
      </>,
    )
  }
  const variant = variants.find((v) => v.id === me.variantId)
  return (
    <>
      {box(
        memberStates[me.state],
        <>
          <p>
            {variant?.name}, {me.colour}
          </p>
          {me.state === 'waitlisted' && (
            <p>{t('We will move you up automatically if a place opens.')}</p>
          )}
          {me.state === 'reserved' && group.state === 'open' && (
            <p>
              {t('Nothing to pay yet. We will alert you when {n} people have joined.', {
                n: group.rules.minBuyers,
              })}
            </p>
          )}
          {me.state === 'reserved' && PAYABLE.includes(group.state) && (
            <>
              <p>
                {t(
                  'Pay {token} before the time runs out to keep your place. It is refundable until you confirm an offer.',
                  { token },
                )}
              </p>
              <Button className="w-full" busy={pay.busy} onClick={() => void pay.run()}>
                {t('Pay {token} token', { token })}
              </Button>
              {me.payment?.state === 'failed' && (
                <Notice tone="warn">
                  {t('Your last payment did not go through. You can try again.')}
                </Notice>
              )}
              {me.payment?.state === 'created' && (
                <ButtonLink look="quiet" small to={`/account/payments/${me.payment.id}`}>
                  {t('Check my last payment')}
                </ButtonLink>
              )}
              <Problem error={pay.error} />
            </>
          )}
          {me.payment &&
            ['paid', 'refund_pending', 'refunded', 'split_pending', 'split'].includes(
              me.payment.state,
            ) && (
              <p>
                {t('Token')}: <strong>{tokenStates[me.payment.state]}</strong>
              </p>
            )}
          {deciding && (
            <>
              <p>
                {group.state === 'repricing'
                  ? t(
                      'Your earlier confirmation no longer applies. Check the new price before you decide.',
                    )
                  : t(
                      'Compare the offers on this page, then decide. If you do not answer in time, you are opted out and refunded.',
                    )}
              </p>
              <Button className="w-full" onClick={() => setAsking('confirm')}>
                {t('Accept this offer')}
              </Button>
              <Button look="quiet" className="w-full" onClick={() => setAsking('optOut')}>
                {t('Opt out and get my token back')}
              </Button>
            </>
          )}
          {me.state === 'confirmed' && !me.orderId && (
            <p>{t('You have accepted. We are waiting for the others to answer.')}</p>
          )}
          {me.orderId && (
            <ButtonLink className="w-full" to={`/account/orders/${me.orderId}`}>
              {t('Go to my order')}
            </ButtonLink>
          )}
          {me.canLeave && (
            <Button look="quiet" small onClick={() => setAsking('leave')}>
              {t('Leave this group')}
            </Button>
          )}
        </>,
      )}
      <Dialog
        open={asking === 'leave' || asking === 'optOut'}
        title={asking === 'optOut' ? t('Opt out of this offer?') : t('Leave this group?')}
        onClose={() => {
          setAsking(null)
          leave.clear()
        }}
      >
        <div className="space-y-4">
          <p>
            {me.state === 'paid'
              ? t('You will lose your place and get your full {token} token back.', { token })
              : t('You will lose your place. You have not paid anything.')}
          </p>
          <Problem error={leave.error} />
          <div className="flex flex-wrap gap-3">
            <Button look="danger" busy={leave.busy} onClick={() => void leave.run()}>
              {asking === 'optOut' ? t('Opt out') : t('Leave group')}
            </Button>
            <Button look="quiet" onClick={() => setAsking(null)}>
              {t('Keep my place')}
            </Button>
          </div>
        </div>
      </Dialog>
      <ConfirmDialog
        open={asking === 'confirm'}
        onClose={() => setAsking(null)}
        groupId={group.id}
        token={token}
        tier={group.tier ?? 0}
        offer={offers?.find((o) => o.winner)}
      />
    </>
  )
}

/** Makes the token terms and contact sharing clear before accepting. */
function ConfirmDialog({
  open,
  onClose,
  groupId,
  token,
  tier,
  offer,
}: {
  open: boolean
  onClose: () => void
  groupId: string
  token: string
  tier: number
  offer?: Offer
}) {
  const [terms, setTerms] = useState(false)
  const [shareContact, setShare] = useState(false)
  const confirm = useAction(async () => {
    await api(`/groups/${groupId}/confirm`, 'POST', { terms, shareContact })
    onClose()
  })
  if (!offer) return null
  return (
    <Dialog
      open={open}
      title={t('Accept the offer from {dealer}', { dealer: offer.dealer })}
      onClose={onClose}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          void confirm.run()
        }}
      >
        <p className="num">
          {t('Your on-road price is {price}. Your {token} token counts towards it.', {
            price: rupees(onRoadPrice(offer.line, tier)),
            token,
          })}
        </p>
        <Checkbox required checked={terms} onChange={(e) => setTerms(e.target.checked)}>
          {t(
            'I understand that if I back out after accepting, I lose my {token} token. I still get it back if my loan is rejected or the dealer does not deliver, once GroupDrive has checked the evidence.',
            { token },
          )}
        </Checkbox>
        <Checkbox required checked={shareContact} onChange={(e) => setShare(e.target.checked)}>
          {t('Share my name, phone and email with {dealer} so they can book my car.', {
            dealer: offer.dealer,
          })}
        </Checkbox>
        <Problem error={confirm.error} />
        <Button
          type="submit"
          className="w-full"
          busy={confirm.busy}
          disabled={!terms || !shareContact}
        >
          {t('Accept offer')}
        </Button>
      </form>
    </Dialog>
  )
}

/** Compares dealer prices for the buyer's own variant. */
function Offers({ offers, tier }: { offers: Offer[]; tier: number }) {
  const rows: [string, (o: Offer) => ReactNode][] = [
    [t('Ex-showroom price'), (o) => rupees(o.line.exShowroomPaise)],
    [t('Group discount'), (o) => `− ${rupees(discountAt(o.line.tiers, tier))}`],
    [t('Registration (RTO)'), (o) => rupees(o.line.rtoPaise)],
    [t('Insurance'), (o) => rupees(o.line.insurancePaise)],
    [t('Other charges'), (o) => rupees(o.line.otherPaise)],
    [t('Your on-road price'), (o) => <strong>{rupees(onRoadPrice(o.line, tier))}</strong>],
    [t('Delivery'), (o) => t('{n} days', { n: o.deliveryDays })],
    [t('Extras'), (o) => o.perks || t('None')],
    [t('Colour note'), (o) => o.colourNote || t('None')],
  ]
  return (
    <section>
      <h2 className="mb-2">
        {offers.length === 1
          ? t('One dealer made an offer')
          : t('{n} dealers made offers', { n: offers.length })}
      </h2>
      <p className="mb-4 max-w-prose text-ink-soft">
        {t(
          'Prices are for your variant. The winner has the lowest total for the whole group, so another dealer may be slightly cheaper for one variant.',
        )}
      </p>
      <div className="overflow-x-auto">
        <table className="num w-full" style={{ minWidth: `${9 + offers.length * 10}rem` }}>
          <thead>
            <tr className="border-b border-field align-bottom">
              <th className="sr-only">{t('Detail')}</th>
              {offers.map((o) => (
                <th
                  key={o.id}
                  scope="col"
                  className={`px-3 py-3 text-left font-semibold ${o.winner ? 'bg-amber-wash' : ''}`}
                >
                  {o.winner && (
                    <span className="mb-1 block">
                      <Tag tone="warn">{t('Best for the group')}</Tag>
                    </span>
                  )}
                  {o.dealer}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, cell]) => (
              <tr key={name} className="border-b border-line align-top">
                <th scope="row" className="py-2.5 pr-3 text-left font-normal text-ink-soft">
                  {name}
                </th>
                {offers.map((o) => (
                  <td key={o.id} className={`px-3 py-2.5 ${o.winner ? 'bg-amber-wash' : ''}`}>
                    {cell(o)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-ink-soft">
        {t(
          'You can arrange insurance elsewhere if you prefer. Agree this with the dealer when you book.',
        )}
      </p>
    </section>
  )
}
