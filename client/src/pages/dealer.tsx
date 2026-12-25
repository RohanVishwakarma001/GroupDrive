// The dealer area.
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, Route, Routes, useParams } from 'react-router'
import {
  discountAt,
  onRoadPrice,
  quoteTotal,
  type GroupState,
  type QuoteLine,
  type TierDiscount,
} from '../../../shared/rules.ts'
import { Desk, Figures, Head } from '../desk.tsx'
import { NotFound } from '../layout.tsx'
import { api, fileUrl } from '../lib/api.ts'
import {
  date,
  dateTime,
  groupStates,
  orderSteps,
  rupees,
  sentence,
  tokenStates,
} from '../lib/format.ts'
import { t } from '../lib/i18n.ts'
import { useAction } from '../lib/session.tsx'
import type { OrderDetail, OrderStep } from '../lib/types.ts'
import {
  Button,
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
  type Tone,
} from '../ui.tsx'
import { CaseList, OrderFacts } from './account.tsx'

interface AuctionSummary {
  id: string
  state: GroupState
  phaseEndsAt?: string
  buyers: number
  confirmed: number | null
  myStatus: 'none' | 'submitted' | 'won' | 'lost' | 'withdrawn'
  myTotalPaise: number | null
  rank: number | null
}
interface Overview {
  dealer: { name: string; status: string; vendorApproved: boolean }
  agreementsWaiting: number
  auctions: (AuctionSummary & { carName: string })[]
  stats: {
    quoted: number
    won: number
    activeOrders: number
    delivered: number
    tokensPaise: number
  }
}
/** Loads dealer data and refreshes it every minute. */
const useDealer = <T,>(path: string) =>
  useQuery({
    queryKey: ['dealer', path],
    queryFn: () => api<T>(`/dealer${path}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  })
/** Quotes are accepted only in these stages. */
const canBid = (s: GroupState) => s === 'bidding' || s === 'negotiation'
/** The status label for an auction. */
const auctionTag = (a: AuctionSummary): [Tone, string] =>
  a.state === 'dealer_decision' && a.myStatus === 'won'
    ? ['bad', t('Decision needed')]
    : a.myStatus === 'won'
      ? ['good', t('You won')]
      : a.myStatus === 'none' && canBid(a.state)
        ? ['warn', t('Offer needed')]
        : a.state === 'negotiation' && a.rank
          ? ['warn', t('Rank {n}, final round', { n: a.rank })]
          : canBid(a.state)
            ? ['info', t('Offer sent')]
            : a.myStatus === 'none'
              ? ['info', t('No offer sent')]
              : ['info', a.rank ? t('Not chosen, rank {n}', { n: a.rank }) : t('Not chosen')]

/** Side menu and pages. */
export default function DealerArea() {
  const overview = useDealer<Overview>('/overview').data
  return (
    <Desk
      label={t('Dealer desk')}
      links={[
        [
          '/dealer',
          t('Auctions'),
          overview?.auctions.filter(
            (a) => ['warn', 'bad'].includes(auctionTag(a)[0]) && a.myStatus !== 'submitted',
          ).length,
        ],
        ['/dealer/orders', t('Orders')],
        ['/dealer/agreements', t('Agreements'), overview?.agreementsWaiting],
        ['/dealer/inventory', t('Stock')],
        ['/dealer/profile', t('Profile')],
      ]}
    >
      <Routes>
        <Route index element={<OverviewPage />} />
        <Route path="auctions/:id" element={<AuctionPage />} />
        <Route path="agreements" element={<Agreements />} />
        <Route path="inventory" element={<Stock />} />
        <Route path="orders" element={<Orders />} />
        <Route path="orders/:id" element={<DealerOrder />} />
        <Route path="profile" element={<Profile />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Desk>
  )
}

/** Auctions and orders that need attention. */
function OverviewPage() {
  const query = useDealer<Overview>('/overview')
  return (
    <>
      <Head title={t('Auctions')} />
      <Loaded query={query}>
        {(d) => (
          <div className="space-y-10">
            {d.dealer.status !== 'verified' && (
              <Notice tone="warn">
                {t('Your dealership is not verified yet, so you cannot be invited to auctions.')}{' '}
                <Link className="font-semibold underline" to="/dealer/profile">
                  {t('Check your documents')}
                </Link>
              </Notice>
            )}
            {d.dealer.status === 'verified' && !d.dealer.vendorApproved && (
              <Notice tone="warn">
                {t(
                  'The payment company has not approved your dealership yet. You can join auctions after that.',
                )}
              </Notice>
            )}
            <Table
              caption={t('Auctions')}
              empty={t('No auctions yet. We will alert you when a group is ready for offers.')}
              rows={d.auctions}
              columns={[
                {
                  head: t('Car'),
                  cell: (a) => (
                    <Link className="prose-link" to={`/dealer/auctions/${a.id}`}>
                      {a.carName}
                    </Link>
                  ),
                },
                { head: t('Buyers'), cell: (a) => a.buyers, right: true },
                {
                  head: t('Stage'),
                  cell: (a) => (
                    <>
                      {groupStates[a.state]}
                      {a.phaseEndsAt && canBid(a.state) && (
                        <span className="block text-ink-soft">
                          <Countdown to={a.phaseEndsAt} />
                        </span>
                      )}
                    </>
                  ),
                },
                {
                  head: t('My offer'),
                  cell: (a) => (a.myTotalPaise === null ? t('None') : rupees(a.myTotalPaise)),
                  right: true,
                },
                {
                  head: t('Status'),
                  cell: (a) => {
                    const [tone, text] = auctionTag(a)
                    return <Tag tone={tone}>{text}</Tag>
                  },
                },
              ]}
            />
            <section>
              <h2 className="mb-4 text-xl">{t('So far')}</h2>
              <Figures
                items={[
                  [t('Offers sent'), d.stats.quoted],
                  [t('Groups won'), d.stats.won],
                  [t('Active orders'), d.stats.activeOrders],
                  [t('Cars delivered'), d.stats.delivered],
                  [t('Token money released'), rupees(d.stats.tokensPaise)],
                ]}
              />
            </section>
          </div>
        )}
      </Loaded>
    </>
  )
}

interface AuctionData {
  auction: AuctionSummary & {
    carName: string
    tier: number
    tierSizes: number[]
    dropoutPercent: number
  }
  lines: {
    variantId: string
    name: string
    count: number
    listPaise: number
    minimums: TierDiscount[]
    colours: { colour: string; count: number }[]
  }[]
  quote: null | {
    lines: QuoteLine[]
    perks: string
    colourNote: string
    deliveryDays: number
    totalPaise: number
  }
}
/** Loads one auction. */
function AuctionPage() {
  const { id } = useParams()
  const query = useDealer<AuctionData>(`/auctions/${id}`)
  return <Loaded query={query}>{(d) => <Auction data={d} />}</Loaded>
}
/** Details, rank and quote for one auction. Other dealers' prices are never shown. */
function Auction({ data: { auction: a, lines, quote } }: { data: AuctionData }) {
  const [asking, setAsking] = useState<boolean | null>(null)
  const decide = useAction(async (honour: boolean) => {
    await api(`/dealer/auctions/${a.id}/decision`, 'POST', { honour })
    setAsking(null)
  })
  const [tone, text] = auctionTag(a)
  return (
    <div className="space-y-8">
      <div>
        <Head title={a.carName}>
          <Tag tone={tone}>{text}</Tag>
        </Head>
        <p>
          {t('{n} paid buyers', { n: a.buyers })}. {groupStates[a.state]}
          {a.phaseEndsAt && ['bidding', 'negotiation', 'dealer_decision'].includes(a.state) && (
            <>
              ,{' '}
              <strong>
                <Countdown to={a.phaseEndsAt} />
              </strong>{' '}
              ({dateTime(a.phaseEndsAt)})
            </>
          )}
          .
        </p>
      </div>
      {a.state === 'negotiation' && a.rank && (
        <Notice tone="warn" className="max-w-2xl">
          {a.rank === 1
            ? t('You are ranked first. Another dealer can still go lower before the round ends.')
            : t('You are ranked {n}. This is your last chance to lower your offer.', { n: a.rank })}
        </Notice>
      )}
      {a.state === 'dealer_decision' && a.myStatus === 'won' && (
        <div className="max-w-2xl rounded-box bg-amber-wash p-5">
          <h2 className="text-xl">{t('Keep your price for a smaller group?')}</h2>
          <p className="mt-2">
            {t(
              '{n} of {base} buyers confirmed, which is below the agreed limit. If you keep the price, their orders start now. If you withdraw, everyone is refunded and the group ends.',
              { n: a.confirmed ?? 0, base: a.buyers },
            )}
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button onClick={() => setAsking(true)}>{t('Keep the price')}</Button>
            <Button look="danger" onClick={() => setAsking(false)}>
              {t('Withdraw')}
            </Button>
          </div>
        </div>
      )}
      <section>
        <h2 className="mb-3 text-xl">{t('What the buyers want')}</h2>
        <Table
          caption={t('Variants and colours')}
          empty=""
          rows={lines.map((l) => ({ ...l, id: l.variantId }))}
          columns={[
            { head: t('Variant'), cell: (l) => l.name },
            { head: t('Cars'), cell: (l) => l.count, right: true },
            { head: t('Listed price'), cell: (l) => rupees(l.listPaise), right: true },
            {
              head: t('Colours'),
              cell: (l) => l.colours.map((c) => `${c.colour} × ${c.count}`).join(', '),
            },
          ]}
        />
      </section>
      {canBid(a.state) && !(a.state === 'negotiation' && !quote) ? (
        <QuoteForm key={a.id} a={a} lines={lines} quote={quote} />
      ) : quote ? (
        <section className="max-w-2xl">
          <h2 className="mb-3 text-xl">{t('My offer')}</h2>
          <Facts
            items={[
              ...quote.lines.map((l): [string, string] => [
                lines.find((x) => x.variantId === l.variantId)?.name ?? '',
                t('{price} on road', { price: rupees(onRoadPrice(l, a.tier)) }),
              ]),
              [t('Total for the group'), rupees(quote.totalPaise)],
              [t('Delivery'), t('{n} days', { n: quote.deliveryDays })],
              [t('Extras'), quote.perks || t('None')],
            ]}
          />
        </section>
      ) : (
        <Empty title={t('You did not send an offer')} />
      )}
      <Dialog
        open={asking !== null}
        title={asking ? t('Keep the price?') : t('Withdraw from this group?')}
        onClose={() => {
          setAsking(null)
          decide.clear()
        }}
      >
        <div className="space-y-4">
          <p>
            {asking
              ? t('You agree to sell to the remaining buyers at the price you offered.')
              : t('Every buyer is refunded and the group ends. This cannot be undone.')}
          </p>
          <Problem error={decide.error} />
          <Button
            look={asking ? 'primary' : 'danger'}
            busy={decide.busy}
            onClick={() => void decide.run(asking!)}
          >
            {asking ? t('Yes, keep the price') : t('Yes, withdraw')}
          </Button>
        </div>
      </Dialog>
    </div>
  )
}

/** Prices being typed for one variant, in paise. */
type Draft = Record<'ex' | 'rto' | 'insurance' | 'other', number | null> & {
  tiers: Record<number, number | null>
}
/** Prices for every variant, with a running total. */
function QuoteForm({
  a,
  lines,
  quote,
}: {
  a: AuctionData['auction']
  lines: AuctionData['lines']
  quote: AuctionData['quote']
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(
      lines.map((l) => {
        const q = quote?.lines.find((x) => x.variantId === l.variantId)
        return [
          l.variantId,
          {
            ex: q?.exShowroomPaise ?? l.listPaise,
            rto: q?.rtoPaise ?? null,
            insurance: q?.insurancePaise ?? null,
            other: q?.otherPaise ?? 0,
            tiers: Object.fromEntries(
              a.tierSizes.map((s) => [s, q ? discountAt(q.tiers, s) : discountAt(l.minimums, s)]),
            ),
          },
        ]
      }),
    ),
  )
  const [perks, setPerks] = useState(quote?.perks ?? '')
  const [colourNote, setColourNote] = useState(quote?.colourNote ?? '')
  const [days, setDays] = useState(String(quote?.deliveryDays ?? 30))
  const [saved, setSaved] = useState(false)
  const change = (id: string, patch: Partial<Draft>) => {
    setSaved(false)
    setDrafts((d) => ({ ...d, [id]: { ...d[id]!, ...patch } }))
  }
  const built: QuoteLine[] = lines.map((l) => {
    const d = drafts[l.variantId]!
    return {
      variantId: l.variantId,
      exShowroomPaise: d.ex ?? 0,
      rtoPaise: d.rto ?? 0,
      insurancePaise: d.insurance ?? 0,
      otherPaise: d.other ?? 0,
      tiers: a.tierSizes.map((size) => ({ size, discountPaise: d.tiers[size] ?? 0 })),
    }
  })
  const complete = Object.values(drafts).every(
    (d) =>
      d.ex !== null &&
      d.rto !== null &&
      d.insurance !== null &&
      d.other !== null &&
      Object.values(d.tiers).every((v) => v !== null),
  )
  const send = useAction(async () => {
    await api(`/dealer/auctions/${a.id}/quote`, 'PUT', {
      lines: built,
      perks,
      colourNote,
      deliveryDays: Number(days),
    })
    setSaved(true)
  })
  return (
    <form
      className="space-y-8"
      onSubmit={(e) => {
        e.preventDefault()
        void send.run()
      }}
    >
      <div>
        <h2 className="text-xl">{quote ? t('Change my offer') : t('Make an offer')}</h2>
        <p className="mt-1 max-w-prose text-ink-soft">
          {a.state === 'bidding'
            ? t(
                'Enter amounts in rupees per car. You can change your offer until bidding closes. Other dealers cannot see it.',
              )
            : t('On-road prices can only go down in this round.')}{' '}
          {a.tierSizes.length > 1 && t('The smaller levels apply if too many buyers drop out.')}
        </p>
      </div>
      {lines.map((l, i) => {
        const d = drafts[l.variantId]!
        return (
          <fieldset key={l.variantId} className="border-t border-line pt-5">
            <legend className="float-left mb-4 w-full text-lg font-semibold">
              {l.name}{' '}
              <span className="font-normal text-ink-soft">{t('{n} cars', { n: l.count })}</span>
            </legend>
            <div className="clear-both grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <MoneyInput
                label={t('Ex-showroom')}
                hint={t('Up to {price}', { price: rupees(l.listPaise) })}
                required
                paise={d.ex}
                onPaise={(ex) => change(l.variantId, { ex })}
              />
              <MoneyInput
                label={t('Registration (RTO)')}
                required
                paise={d.rto}
                onPaise={(rto) => change(l.variantId, { rto })}
              />
              <MoneyInput
                label={t('Insurance')}
                required
                paise={d.insurance}
                onPaise={(insurance) => change(l.variantId, { insurance })}
              />
              <MoneyInput
                label={t('Other charges')}
                hint={t('Every compulsory charge')}
                required
                paise={d.other}
                onPaise={(other) => change(l.variantId, { other })}
              />
              {a.tierSizes.map((s) => (
                <MoneyInput
                  key={s}
                  label={t('Discount, {n} buyers', { n: s })}
                  hint={t('At least {amount}', { amount: rupees(discountAt(l.minimums, s)) })}
                  required
                  paise={d.tiers[s] ?? null}
                  onPaise={(v) => change(l.variantId, { tiers: { ...d.tiers, [s]: v } })}
                />
              ))}
            </div>
            <p className="num mt-4 font-medium">
              {t('On-road price per car')}: {rupees(onRoadPrice(built[i]!, a.tier))}
            </p>
          </fieldset>
        )
      })}
      <div className="grid gap-4 border-t border-line pt-5 sm:grid-cols-2">
        <Input
          label={t('Delivery, in days from booking')}
          type="number"
          min={1}
          max={365}
          required
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
        <Input
          label={t('Colour note (optional)')}
          hint={t('For example, extra cost for special colours.')}
          maxLength={300}
          value={colourNote}
          onChange={(e) => setColourNote(e.target.value)}
        />
        <div className="sm:col-span-2">
          <TextArea
            label={t('Extras (optional)')}
            hint={t('Buyers see these, but they do not affect your rank.')}
            maxLength={500}
            value={perks}
            onChange={(e) => setPerks(e.target.value)}
          />
        </div>
      </div>
      <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center justify-between gap-3 border-t border-line bg-white px-4 py-4 sm:mx-0 sm:px-0">
        {(send.error || saved) && (
          <div className="w-full" role="status">
            {send.error ? (
              <Problem error={send.error} />
            ) : (
              <Notice tone="good">{t('Your offer is saved.')}</Notice>
            )}
          </div>
        )}
        <p className="num text-lg">
          {t('Total for {n} cars', { n: a.buyers })}:{' '}
          <strong>
            {complete ? rupees(quoteTotal(built, lines, a.tier)) : t('fill in every price')}
          </strong>
        </p>
        <Button type="submit" busy={send.busy} disabled={!complete}>
          {quote ? t('Update offer') : t('Send offer')}
        </Button>
      </div>
    </form>
  )
}

/** Accept or decline minimum discounts. */
function Agreements() {
  interface A {
    id: string
    carName: string
    status: string
    validUntil: string
    minimums: { variant: string; tiers: TierDiscount[] }[]
  }
  const query = useDealer<{ agreements: A[] }>('/agreements')
  const answer = useAction((id: string, accept: boolean) =>
    api(`/dealer/agreements/${id}/answer`, 'POST', { accept }),
  )
  return (
    <>
      <Head title={t('Discount agreements')} />
      <p className="mb-6 max-w-prose text-ink-soft">
        {t(
          'Accepting lets GroupDrive open groups for this car. If the group reaches a level, every offer, including yours, must be at least this good.',
        )}
      </p>
      <Problem error={answer.error} />
      <Loaded query={query}>
        {(d) =>
          d.agreements.length ? (
            <ul className="divide-y divide-line border-y border-line">
              {d.agreements.map((a) => (
                <li key={a.id} className="space-y-3 py-5">
                  <div className="flex flex-wrap items-center gap-3">
                    <h2 className="text-xl">{a.carName}</h2>
                    <Tag
                      tone={
                        a.status === 'accepted' ? 'good' : a.status === 'proposed' ? 'warn' : 'info'
                      }
                    >
                      {a.status === 'proposed' ? t('Waiting for you') : sentence(a.status)}
                    </Tag>
                    <span className="text-ink-soft">
                      {t('Valid until {date}', { date: date(a.validUntil) })}
                    </span>
                  </div>
                  <ul className="num space-y-1">
                    {a.minimums.map((m, i) => (
                      <li key={i}>
                        <strong>{m.variant}:</strong>{' '}
                        {m.tiers
                          .map((x) =>
                            t('{amount} for {n} buyers', {
                              amount: rupees(x.discountPaise),
                              n: x.size,
                            }),
                          )
                          .join(', ')}
                      </li>
                    ))}
                  </ul>
                  {a.status === 'proposed' && (
                    <div className="flex gap-3">
                      <Button small busy={answer.busy} onClick={() => void answer.run(a.id, true)}>
                        {t('Accept')}
                      </Button>
                      <Button
                        small
                        look="quiet"
                        busy={answer.busy}
                        onClick={() => void answer.run(a.id, false)}
                      >
                        {t('Decline')}
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <Empty title={t('No agreements yet')}>
              {t('GroupDrive proposes agreements after talking to you.')}
            </Empty>
          )
        }
      </Loaded>
    </>
  )
}

interface StockVariant {
  id: string
  name: string
  listPaise: number
  available: number
  leadDays: number
}
/** Cars in stock. */
function Stock() {
  const query = useDealer<{
    cars: { id: string; name: string; interested: number; variants: StockVariant[] }[]
  }>('/inventory')
  return (
    <>
      <Head title={t('Stock')} />
      <p className="mb-6 max-w-prose text-ink-soft">
        {t('Keep this current so GroupDrive knows what you can supply. Buyers do not see it.')}
      </p>
      <Loaded query={query}>
        {(d) =>
          d.cars.length ? (
            <div className="space-y-10">
              {d.cars.map((c) => (
                <section key={c.id}>
                  <h2 className="text-xl">
                    {c.name}{' '}
                    <span className="text-base font-normal text-ink-soft">
                      {t('{n} people interested', { n: c.interested })}
                    </span>
                  </h2>
                  <ul className="mt-2 divide-y divide-line">
                    {c.variants.map((v) => (
                      <StockRow key={v.id} v={v} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ) : (
            <Empty title={t('No cars for your brands yet')} />
          )
        }
      </Loaded>
    </>
  )
}
/** Stock for one variant. */
function StockRow({ v }: { v: StockVariant }) {
  const [available, setAvailable] = useState(String(v.available))
  const [leadDays, setLead] = useState(String(v.leadDays))
  const save = useAction(() =>
    api(`/dealer/inventory/${v.id}`, 'PUT', {
      available: Number(available),
      leadDays: Number(leadDays),
    }),
  )
  const dirty = Number(available) !== v.available || Number(leadDays) !== v.leadDays
  return (
    <li className="py-3">
      <form
        className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[1fr_8rem_8rem_6rem]"
        onSubmit={(e) => {
          e.preventDefault()
          void save.run()
        }}
      >
        <p className="col-span-2 sm:col-span-1 sm:pb-2.5">{v.name}</p>
        <Input
          label={t('In stock')}
          type="number"
          min={0}
          max={10000}
          required
          value={available}
          onChange={(e) => setAvailable(e.target.value)}
        />
        <Input
          label={t('Lead days')}
          type="number"
          min={0}
          max={365}
          required
          value={leadDays}
          onChange={(e) => setLead(e.target.value)}
        />
        <Button type="submit" look="quiet" busy={save.busy} disabled={!dirty}>
          {dirty ? t('Save') : t('Saved')}
        </Button>
      </form>
      <Problem error={save.error} />
    </li>
  )
}

/** Orders won. */
function Orders() {
  interface Row {
    id: string
    buyer: string
    carName: string
    variant: string
    colour: string
    step: OrderStep
    bookBy: string
    expectedDelivery?: string
    totalPaise: number
  }
  const [page, setPage] = useState(1)
  const query = useDealer<{ total: number; rows: Row[] }>(`/orders?page=${page}`)
  return (
    <>
      <Head title={t('Orders')} />
      <Loaded query={query}>
        {(d) => (
          <Table
            caption={t('Orders')}
            empty={t('No orders yet. They appear here when a group you won is confirmed.')}
            rows={d.rows}
            columns={[
              {
                head: t('Buyer'),
                cell: (o) => (
                  <Link className="prose-link" to={`/dealer/orders/${o.id}`}>
                    {o.buyer}
                  </Link>
                ),
              },
              { head: t('Car'), cell: (o) => `${o.carName} ${o.variant}, ${o.colour}` },
              {
                head: t('Step'),
                cell: (o) => (
                  <Tag tone={o.step === 'awaiting_booking' ? 'warn' : 'info'}>
                    {orderSteps[o.step]}
                  </Tag>
                ),
              },
              {
                head: t('Next date'),
                cell: (o) =>
                  o.step === 'awaiting_booking'
                    ? t('Book by {date}', { date: date(o.bookBy) })
                    : o.expectedDelivery
                      ? t('Deliver {date}', { date: date(o.expectedDelivery) })
                      : t('Not set'),
              },
              { head: t('On-road price'), cell: (o) => rupees(o.totalPaise), right: true },
            ]}
          />
        )}
      </Loaded>
      <Pager page={page} total={query.data?.total ?? 0} onPage={setPage} />
    </>
  )
}

/** The next step a dealer can mark. */
const nextStep: Partial<Record<OrderStep, [string, string]>> = {
  booked: ['invoiced', t('Mark as invoiced')],
  invoiced: ['registered', t('Mark as registered')],
  registered: ['delivered', t('Mark as delivered')],
}
/** Loads one order. */
function DealerOrder() {
  const { id } = useParams()
  const query = useDealer<{ order: OrderDetail }>(`/orders/${id}`)
  return <Loaded query={query}>{({ order }) => <OrderEditor o={order} />}</Loaded>
}
/** Receipt upload, delivery date and next step. */
function OrderEditor({ o }: { o: OrderDetail }) {
  const [file, setFile] = useState('')
  const [when, setWhen] = useState(o.expectedDelivery?.slice(0, 10) ?? '')
  const act = useAction((path: string, method: string, body: object) =>
    api(`/dealer/orders/${o.id}${path}`, method, body),
  )
  const next = nextStep[o.step]
  const before = ['awaiting_booking', 'receipt_review'].includes(o.step)
  return (
    <div className="space-y-10">
      <Head title={`${o.carName}: ${o.buyer.name}`}>
        <Tag tone={before ? 'warn' : 'info'}>{orderSteps[o.step]}</Tag>
      </Head>
      <Problem error={act.error} />
      {before && (
        <form
          className="max-w-xl space-y-4 rounded-box bg-amber-wash p-5"
          onSubmit={(e) => {
            e.preventDefault()
            void act.run('/receipt', 'POST', { fileId: file })
          }}
        >
          <h2 className="text-xl">
            {o.step === 'receipt_review'
              ? t('Waiting for the buyer to check the receipt')
              : t('Book this car by {date}', { date: date(o.bookBy) })}
          </h2>
          <p>
            {t(
              'Upload a booking receipt that shows the car, the agreed price and the full {token} token credited.',
              { token: rupees(o.token.amountPaise) },
            )}
          </p>
          {o.receipt && (
            <p>
              <a className="prose-link" href={fileUrl(o.receipt)} target="_blank" rel="noreferrer">
                {t('Open the current receipt')}
              </a>
            </p>
          )}
          <FileInput
            key={o.receipt}
            label={o.receipt ? t('Replace the receipt') : t('Booking receipt')}
            hint={t('JPG, PNG, WebP or PDF, up to 5 MB.')}
            onUploaded={setFile}
          />
          <Button type="submit" busy={act.busy} disabled={!file}>
            {t('Send to buyer')}
          </Button>
        </form>
      )}
      {!['completed', 'cancelled', 'delivered'].includes(o.step) && (
        <form
          className="flex max-w-xl flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void act.run('', 'PATCH', { expectedDelivery: when })
          }}
        >
          <div className="min-w-48 flex-1">
            <Input
              label={t('Expected delivery date')}
              type="date"
              required
              value={when}
              onChange={(e) => setWhen(e.target.value)}
            />
          </div>
          <Button type="submit" look="quiet" busy={act.busy}>
            {t('Save date')}
          </Button>
          {next && (
            <Button busy={act.busy} onClick={() => void act.run('', 'PATCH', { step: next[0] })}>
              {next[1]}
            </Button>
          )}
        </form>
      )}
      <OrderFacts order={o} />
      <div className="grid gap-10 md:grid-cols-2">
        <section>
          <h2 className="mb-2 text-xl">{t('Buyer')}</h2>
          <p className="font-semibold">{o.buyer.name}</p>
          {o.buyer.phone && (
            <p>
              <a className="prose-link" href={`tel:${o.buyer.phone}`}>
                {o.buyer.phone}
              </a>
            </p>
          )}
          {o.buyer.email && <p>{o.buyer.email}</p>}
          <p className="mt-1 text-ink-soft">{t('Use these details only for this order.')}</p>
        </section>
        <section>
          <h2 className="mb-2 text-xl">{t('Token')}</h2>
          <p>
            {tokenStates[o.token.state]}.{' '}
            {t('Your share is {amount}.', { amount: rupees(o.token.dealerPaise) })}
          </p>
        </section>
      </div>
      <CaseList cases={o.cases} />
    </div>
  )
}

/** Loads the dealership profile. */
function Profile() {
  interface P {
    profile: {
      legalName: string
      gstin: string
      phone: string
      address: string
      status: string
      statusReason?: string
      vendorApproved: boolean
      brands: string[]
    }
    documents: { id: string; type: string; status: string; url: string; at: string }[]
  }
  const query = useDealer<P>('/profile')
  return (
    <>
      <Head title={t('Profile')} />
      <Loaded query={query}>{(d) => <ProfileBody {...d} />}</Loaded>
    </>
  )
}
/** Papers a dealer can upload. */
const documentTypes: Record<string, string> = {
  gst: t('GST certificate'),
  licence: t('Dealership licence'),
  authorisation: t('Manufacturer authorisation'),
  other: t('Other'),
}
/** Contact details and documents. */
function ProfileBody({
  profile: p,
  documents,
}: {
  profile: {
    legalName: string
    gstin: string
    phone: string
    address: string
    status: string
    statusReason?: string
    vendorApproved: boolean
    brands: string[]
  }
  documents: { id: string; type: string; status: string; url: string; at: string }[]
}) {
  const [phone, setPhone] = useState(p.phone)
  const [address, setAddress] = useState(p.address)
  const [type, setType] = useState('gst')
  const [file, setFile] = useState('')
  const save = useAction(() => api('/dealer/profile', 'PATCH', { phone, address }))
  const add = useAction(async () => {
    await api('/dealer/documents', 'POST', { type, fileId: file })
    setFile('')
  })
  return (
    <div className="max-w-2xl space-y-12">
      <Facts
        items={[
          [t('Dealership'), p.legalName],
          [t('GSTIN'), p.gstin],
          [t('Brands'), p.brands.join(', ')],
          [t('Verification'), sentence(p.status) + (p.statusReason ? `: ${p.statusReason}` : '')],
          [t('Payment company'), p.vendorApproved ? t('Approved') : t('Not approved yet')],
        ]}
      />
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          void save.run()
        }}
      >
        <h2 className="text-xl">{t('Contact details for buyers')}</h2>
        <Input
          label={t('Phone')}
          type="tel"
          required
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />
        <TextArea
          label={t('Address')}
          maxLength={400}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
        <Problem error={save.error} />
        <Button
          type="submit"
          busy={save.busy}
          disabled={phone === p.phone && address === p.address}
        >
          {t('Save')}
        </Button>
      </form>
      <section>
        <h2 className="mb-3 text-xl">{t('Documents')}</h2>
        <Table
          caption={t('Documents')}
          empty={t('No documents uploaded')}
          rows={documents}
          columns={[
            {
              head: t('Document'),
              cell: (x) => (
                <a className="prose-link" href={fileUrl(x.url)} target="_blank" rel="noreferrer">
                  {documentTypes[x.type]}
                </a>
              ),
            },
            { head: t('Uploaded'), cell: (x) => date(x.at) },
            {
              head: t('Status'),
              cell: (x) => (
                <Tag
                  tone={x.status === 'approved' ? 'good' : x.status === 'rejected' ? 'bad' : 'warn'}
                >
                  {sentence(x.status)}
                </Tag>
              ),
            },
          ]}
        />
        <form
          className="mt-6 space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            void add.run()
          }}
        >
          <Select label={t('Document type')} value={type} onChange={(e) => setType(e.target.value)}>
            {Object.entries(documentTypes).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
          <FileInput
            key={documents.length}
            label={t('File')}
            hint={t('JPG, PNG, WebP or PDF, up to 5 MB.')}
            onUploaded={setFile}
          />
          <Problem error={add.error} />
          <Button type="submit" busy={add.busy} disabled={!file}>
            {t('Add document')}
          </Button>
        </form>
      </section>
    </div>
  )
}
