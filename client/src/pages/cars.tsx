// Home page, car list and car page.
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import type { VariantMinimum } from '../../../shared/rules.ts'
import { discountAt } from '../../../shared/rules.ts'
import { CarPicture, Convoy } from '../convoy.tsx'
import { api } from '../lib/api.ts'
import { date, groupStates, rupees, sentence } from '../lib/format.ts'
import { useDebounced, useRules, useTitle } from '../lib/hooks.ts'
import { t } from '../lib/i18n.ts'
import { useGroupRoom } from '../lib/live.tsx'
import { useAction, useUser } from '../lib/session.tsx'
import type { CarInfo, CarListItem, GroupInfo, VariantInfo } from '../lib/types.ts'
import {
  Button,
  ButtonLink,
  CarsSkeleton,
  Countdown,
  DetailSkeleton,
  Empty,
  Input,
  Loaded,
  Loading,
  Notice,
  Pager,
  Problem,
  Select,
  Tag,
} from '../ui.tsx'

/** Loads cars, keeping the old list visible while a new search runs. */
const carsQuery = (query = '') => ({
  queryKey: ['cars', query],
  queryFn: () => api<{ total: number; cars: CarListItem[] }>(`/cars${query}`),
  refetchInterval: 30_000,
  placeholderData: keepPreviousData,
})

/** Follows live changes for a group without drawing anything. */
function RoomWatcher({ id }: { id: string }) {
  useGroupRoom(id)
  return null
}

export function HomePage() {
  useTitle(t('Buy the same car together'))
  const cars = useQuery(carsQuery())
  const rules = useRules()
  const live = cars.data?.cars
    .filter((c) => c.group)
    .sort((a, b) => b.group!.reservedCount - a.group!.reservedCount)[0]
  const ready = live ?? cars.data?.cars.find((c) => c.groupReady)
  return (
    <>
      {live && <RoomWatcher id={live.group!.id} />}
      <section className="on-ink bg-ink pt-10 pb-12 text-white sm:pt-16 sm:pb-16">
        <div className="page">
          <h1 className="max-w-3xl text-4xl leading-[1.05] tracking-[-0.03em] sm:text-6xl">
            {t('Buy together. Save more.')}
          </h1>
          <p className="mt-5 max-w-xl text-lg text-[#d5ddec]">
            {t(
              'Join people in Dehradun who want the same car. Once the group is big enough, local dealers compete to give everyone a better price.',
            )}
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <ButtonLink to="/cars">{t('Find your car')}</ButtonLink>
            <Link
              to="/how-it-works"
              className="inline-flex min-h-12 items-center rounded-lg border border-white/45 px-5 font-semibold hover:bg-white/10"
            >
              {t('See how it works')}
            </Link>
          </div>
          <div className="mt-12">
            {cars.isPending || rules.isPending ? (
              <div className="h-[18.3rem] rounded-box bg-white/5" />
            ) : ready && rules.data ? (
              <>
                <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                  <h2>
                    {ready.brand.name} {ready.name}
                  </h2>
                  <Link
                    className="font-medium text-amber underline underline-offset-4"
                    to={live ? `/groups/${live.group!.id}` : `/cars/${ready.slug}`}
                  >
                    {live ? t('Open this group') : t('Start the first group')}
                  </Link>
                </div>
                <Convoy
                  onDark
                  group={
                    live?.group ?? {
                      reservedCount: 0,
                      paidCount: 0,
                      rules: rules.data,
                      minimums: ready.minimums,
                      state: 'open',
                    }
                  }
                />
              </>
            ) : null}
          </div>
        </div>
      </section>

      <section className="page mt-16">
        <div className="grid gap-x-14 gap-y-6 md:grid-cols-[1fr_1.4fr]">
          <h2>{t('What happens to your money')}</h2>
          <div className="space-y-4">
            {rules.data ? (
              <>
                <p>
                  {t(
                    'Reserving a place is free. When the group reaches {n} buyers, each person pays a {amount} token to show they are serious.',
                    { n: rules.data.minBuyers, amount: rupees(rules.data.tokenPaise) },
                  )}
                </p>
                <p>
                  {t(
                    'If no dealer makes an offer, or you do not like the winning offer, you get the whole token back. If you accept, the full token counts towards the price of your car.',
                  )}
                </p>
                <p>
                  <strong>
                    {t('After you confirm an offer, backing out means losing the token.')}
                  </strong>{' '}
                  {t('We ask you to agree to this before you confirm.')}
                </p>
              </>
            ) : (
              // As tall as the text it stands in for, on phones and on wider screens
              <div className="h-[19.25rem] md:h-[12.4rem]">
                <Loading lines={4} />
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="page mt-16">
        <h2 className="mb-5">{t('Cars in the pilot')}</h2>
        <Loaded query={cars} skeleton={<CarsSkeleton />}>
          {(d) =>
            d.cars.length ? (
              <CarGrid cars={d.cars.slice(0, 4)} />
            ) : (
              <Empty title={t('No cars have been added yet')} />
            )
          }
        </Loaded>
      </section>
    </>
  )
}

/** Cars with their open group, if any. */
function CarGrid({ cars }: { cars: CarListItem[] }) {
  return (
    <ul className="grid gap-x-8 gap-y-10 sm:grid-cols-2">
      {cars.map((car) => (
        <li key={car.id} className="group relative">
          <div className="rounded-box bg-wash px-6 pt-5 transition-colors group-hover:bg-[#e3e9f3]">
            <CarPicture car={car} className="mx-auto aspect-[16/9] w-full max-w-sm" />
          </div>
          <div className="mt-3 flex items-start justify-between gap-4">
            <div>
              <h3>
                <Link to={`/cars/${car.slug}`} className="after:absolute after:inset-0">
                  {car.brand.name} {car.name}
                </Link>
              </h3>
              <p className="num text-ink-soft">
                {t('From {price} ex-showroom', { price: rupees(car.fromPaise) })}
              </p>
            </div>
            {car.group ? (
              <Tag tone="warn">
                {t('{n} of {max} joined', {
                  n: car.group.reservedCount,
                  max: car.group.rules.maxBuyers,
                })}
              </Tag>
            ) : car.groupReady ? (
              <Tag tone="good">{t('Ready to start')}</Tag>
            ) : (
              <Tag>{t('Gathering interest')}</Tag>
            )}
          </div>
          {car.bestDiscountPaise !== null && (
            <p className="num mt-1">
              {t('At least {amount} off for a full group, or your token back', {
                amount: rupees(car.bestDiscountPaise),
              })}
            </p>
          )}
        </li>
      ))}
    </ul>
  )
}

/** Search and filters, kept in the address so they can be shared. */
export function CarsPage() {
  useTitle(t('Cars'))
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState(params.get('search') ?? '')
  const cars = useQuery(carsQuery(params.size ? `?${params}` : ''))
  const brands = useQuery({
    queryKey: ['brands'],
    queryFn: () => api<{ brands: { id: string; name: string }[] }>('/brands'),
  })
  const set = (key: string, value: string) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value) next.set(key, value)
        else next.delete(key)
        if (key !== 'page') next.delete('page') // A new search starts at its first page
        return next
      },
      { replace: true },
    )
  // Search after a short pause, not on every letter
  const searchSoon = useDebounced((value: string) => set('search', value.trim()))
  const filter = (key: string) => ({
    value: params.get(key) ?? '',
    onChange: (e: { target: { value: string } }) => set(key, e.target.value),
  })
  return (
    <div className="page py-10">
      <h1>{t('Cars')}</h1>
      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <Input
          label={t('Search')}
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            searchSoon(e.target.value)
          }}
          maxLength={60}
          placeholder={t('Brand or model')}
        />
        <Select label={t('Brand')} {...filter('brand')}>
          <option value="">{t('All brands')}</option>
          {brands.data?.brands.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
        <Select label={t('Body type')} {...filter('body')}>
          <option value="">{t('All types')}</option>
          <option value="hatchback">{t('Hatchback')}</option>
          <option value="sedan">{t('Sedan')}</option>
          <option value="suv">{t('SUV')}</option>
          <option value="mpv">{t('MPV')}</option>
        </Select>
        <Select label={t('Fuel')} {...filter('fuel')}>
          <option value="">{t('All fuels')}</option>
          {['petrol', 'diesel', 'cng', 'electric', 'hybrid'].map((f) => (
            <option key={f} value={f}>
              {f === 'cng' ? 'CNG' : sentence(f)}
            </option>
          ))}
        </Select>
        <Select label={t('Budget, ex-showroom')} {...filter('budget')}>
          <option value="">{t('Any budget')}</option>
          {[8, 12, 16, 25].map((n) => (
            <option key={n} value={n * 100_000}>
              {t('Up to ₹{n} lakh', { n })}
            </option>
          ))}
        </Select>
      </div>
      <div className="mt-10">
        <Loaded query={cars} skeleton={<CarsSkeleton />}>
          {(d) =>
            d.cars.length ? (
              <>
                <CarGrid cars={d.cars} />
                <Pager
                  size={24}
                  page={Number(params.get('page')) || 1}
                  total={d.total}
                  onPage={(page) => {
                    set('page', page > 1 ? String(page) : '')
                    window.scrollTo(0, 0)
                  }}
                />
              </>
            ) : (
              <Empty title={t('No cars match')}>
                <p>{t('Try removing a filter.')}</p>
                <Button
                  look="quiet"
                  small
                  className="mt-3"
                  onClick={() => {
                    setSearch('')
                    searchSoon('') // Also cancels a search that is about to start
                    setParams({})
                  }}
                >
                  {t('Clear filters')}
                </Button>
              </Empty>
            )
          }
        </Loaded>
      </div>
    </div>
  )
}

// ---------- One car ----------
/** Agreed minimum discounts by variant and group size. */
export function MinimumTable({
  variants,
  minimums,
  sizes,
}: {
  variants: VariantInfo[]
  minimums: VariantMinimum[]
  sizes: number[]
}) {
  return (
    <div className="overflow-x-auto">
      <table className="num w-full min-w-[30rem] text-right">
        <caption className="mb-2 text-left text-ink-soft">
          {t('Agreed minimum discount on the ex-showroom price, by group size')}
        </caption>
        <thead>
          <tr className="border-b border-field text-ink-soft">
            <th scope="col" className="py-2 text-left font-medium">
              {t('Variant')}
            </th>
            {sizes.map((s) => (
              <th key={s} scope="col" className="py-2 pl-4 font-medium">
                {t('{n} buyers', { n: s })}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {variants.map((v) => (
            <tr key={v.id} className="border-b border-line">
              <th scope="row" className="py-2.5 text-left font-medium">
                {v.name}{' '}
                <span className="font-normal text-ink-soft">
                  {v.fuel === 'cng' ? 'CNG' : v.fuel} {v.gearbox}
                </span>
              </th>
              {sizes.map((s) => (
                <td key={s} className="py-2.5 pl-4">
                  {rupees(discountAt(minimums.find((m) => m.variantId === v.id)?.tiers ?? [], s))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Chooses a variant and colour. */
export function SeatPicker({
  variants,
  busy,
  action,
  onPick,
}: {
  variants: VariantInfo[]
  busy: boolean
  action: string
  onPick: (variantId: string, colour: string) => void
}) {
  const [variantId, setVariant] = useState(variants[0]?.id ?? '')
  const [colour, setColour] = useState('Any colour')
  const chosen = variants.find((v) => v.id === variantId)
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        onPick(variantId, colour)
      }}
    >
      <Select
        label={t('Variant')}
        value={variantId}
        onChange={(e) => {
          setVariant(e.target.value)
          setColour('Any colour')
        }}
      >
        {variants.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}, {v.fuel === 'cng' ? 'CNG' : v.fuel} {v.gearbox}: {rupees(v.exShowroomPaise)}
          </option>
        ))}
      </Select>
      <Select
        label={t('Preferred colour')}
        hint={t('The dealer confirms colour and any extra charge.')}
        value={colour}
        onChange={(e) => setColour(e.target.value)}
      >
        <option value="Any colour">{t('Any colour')}</option>
        {chosen?.colours.map((c) => (
          <option key={c}>{c}</option>
        ))}
      </Select>
      <Button type="submit" busy={busy} disabled={!variantId} className="w-full">
        {action}
      </Button>
    </form>
  )
}

interface CarDetail {
  car: CarInfo
  variants: VariantInfo[]
  group: GroupInfo | null
  groupReady: boolean
  minimums: VariantMinimum[]
  interested: boolean
  reviews: {
    id: string
    rating: number
    comment: string
    buyer: string
    dealer: string
    at: string
  }[]
}
/** Sends people who are not ready to join to the right place, then back again. */
export function useBuyerGate() {
  const { user } = useUser()
  const navigate = useNavigate()
  return () => {
    const next = encodeURIComponent(window.location.pathname)
    if (!user) return void navigate(`/login?next=${next}`)
    if (!user.profileComplete) return void navigate(`/account/settings?next=${next}`)
    return true
  }
}

/** Loads one car. */
export function CarPage() {
  const { slug } = useParams()
  const query = useQuery({
    queryKey: ['cars', 'one', slug],
    queryFn: () => api<CarDetail>(`/cars/${slug}`),
  })
  useTitle(query.data ? `${query.data.car.brand.name} ${query.data.car.name}` : t('Car'))
  return (
    <div className="page py-10">
      <Loaded query={query} skeleton={<DetailSkeleton />}>
        {(d) => <CarBody {...d} />}
      </Loaded>
    </div>
  )
}
/** Joining, starting a group or registering interest in a car. */
function CarBody({ car, variants, group, groupReady, minimums, interested, reviews }: CarDetail) {
  const navigate = useNavigate()
  const gate = useBuyerGate()
  const { user } = useUser()
  const rules = useRules().data
  const start = useAction((variantId: string, colour: string) =>
    api<{ id: string }>('/groups', 'POST', { carId: car.id, variantId, colour }),
  )
  const interest = useAction(() => api(`/cars/${car.id}/interest`, 'POST'), {
    key: ['cars', 'one', car.slug],
    update: (d: CarDetail) => ({ ...d, interested: true }),
  })
  const staff = user && user.role !== 'buyer'
  const sizes = (group?.rules ?? rules)?.tierSizes ?? []
  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:gap-14">
        <div>
          <div className="rounded-box bg-wash px-6 pt-6">
            <CarPicture eager car={car} className="mx-auto aspect-[16/9] w-full max-w-lg" />
          </div>
          {!car.image && (
            <p className="mt-2 text-sm text-ink-soft">
              {t('A simple outline, not a picture of this car.')}
            </p>
          )}
        </div>
        <div>
          <h1>
            {car.brand.name} {car.name}
          </h1>
          <p className="mt-2 text-ink-soft">{car.description}</p>
          <div className="mt-6">
            {group ? (
              <>
                <Convoy group={group} />
                <p className="mt-4">
                  {groupStates[group.state]}
                  {group.phaseEndsAt && (
                    <>
                      , <Countdown to={group.phaseEndsAt} />
                    </>
                  )}
                </p>
                <ButtonLink to={`/groups/${group.id}`} className="mt-4 w-full">
                  {t('View and join this group')}
                </ButtonLink>
              </>
            ) : staff ? (
              <Notice>{t('Log in as a buyer to start or join a group.')}</Notice>
            ) : groupReady ? (
              <div className="space-y-4">
                <p>
                  {t(
                    'No group is open for this car. Start one and share the link. It is free to reserve.',
                  )}
                </p>
                <SeatPicker
                  variants={variants.filter((v) => minimums.some((m) => m.variantId === v.id))}
                  busy={start.busy}
                  action={user ? t('Start a group') : t('Log in to start a group')}
                  onPick={async (v, c) => {
                    if (!gate()) return
                    const made = await start.run(v, c)
                    if (made) void navigate(`/groups/${made.id}`)
                  }}
                />
                <Problem error={start.error} />
              </div>
            ) : (
              <div className="space-y-4">
                <p>
                  {t(
                    'No dealer has agreed discounts for this car yet. Tell us you want it. We use these numbers when we talk to dealers.',
                  )}
                </p>
                {interested ? (
                  <Notice tone="good">{t('Your interest is recorded.')}</Notice>
                ) : (
                  <Button
                    busy={interest.busy}
                    onClick={() => {
                      if (gate()) void interest.run()
                    }}
                  >
                    {t('I want this car')}
                  </Button>
                )}
                <Problem error={interest.error} />
              </div>
            )}
          </div>
        </div>
      </div>

      <section className="mt-14">
        <h2 className="mb-4">{t('Variants and discounts')}</h2>
        {groupReady || group ? (
          <MinimumTable variants={variants} minimums={group?.minimums ?? minimums} sizes={sizes} />
        ) : (
          <ul className="divide-y divide-line">
            {variants.map((v) => (
              <li key={v.id} className="num flex justify-between gap-4 py-2.5">
                <span>
                  {v.name}, {v.fuel} {v.gearbox}
                </span>
                <span>{rupees(v.exShowroomPaise)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-ink-soft">
          {t(
            'Prices are listed ex-showroom prices. Registration, insurance and other charges are extra, and are shown in full in each dealer offer.',
          )}
        </p>
      </section>

      {reviews.length > 0 && (
        <section className="mt-14">
          <h2 className="mb-4">{t('Reviews from buyers who took delivery')}</h2>
          <ul className="max-w-3xl divide-y divide-line">
            {reviews.map((r) => (
              <li key={r.id} className="py-4">
                <p className="font-medium">{t('{n} out of 5', { n: r.rating })}</p>
                {r.comment && <p>{r.comment}</p>}
                <p className="text-ink-soft">
                  {r.buyer}, {r.dealer}, {date(r.at)}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}
