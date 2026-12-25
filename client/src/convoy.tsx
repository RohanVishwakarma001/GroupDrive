// The group progress picture and the car outlines.
import { discountAt, JOINABLE, type VariantMinimum } from '../../shared/rules.ts'
import { rupees } from './lib/format.ts'
import { t } from './lib/i18n.ts'
import type { CarInfo, GroupInfo } from './lib/types.ts'

/** What every variant is sure to get at a tier: the lowest agreed minimum. */
const surelyAt = (minimums: VariantMinimum[], size: number) =>
  Math.min(...minimums.map((m) => discountAt(m.tiers, size)))

/** One parking place, seen from above. */
function Slot({ look }: { look: 'paid' | 'reserved' | 'empty' }) {
  return (
    <svg viewBox="0 0 20 38" className={`w-full ${look === 'empty' ? '' : 'arrive'}`} aria-hidden>
      {look === 'empty' ? (
        <path
          d="M2 4V34M18 4V34"
          className="stroke-current opacity-35"
          strokeWidth="1.5"
          strokeLinecap="round"
          fill="none"
        />
      ) : (
        <>
          <rect
            x="2.75"
            y="1.75"
            width="14.5"
            height="34.5"
            rx="5"
            strokeWidth="1.8"
            className={
              look === 'paid' ? 'fill-amber stroke-amber' : 'fill-transparent stroke-current'
            }
          />
          <path
            d="M5.4 12.2Q10 9.6 14.6 12.2L13.6 16H6.4ZM6.4 27H13.6L14.4 30Q10 31.6 5.6 30Z"
            className={look === 'paid' ? 'fill-ink' : 'fill-current'}
          />
        </>
      )}
    </svg>
  )
}

/** The group as a row of parking places: filled when a token is paid, outlined when reserved. Tiers mark the way. */
export function Convoy({
  group,
  onDark = false,
}: {
  group: Pick<GroupInfo, 'reservedCount' | 'paidCount' | 'rules' | 'minimums' | 'state'>
  onDark?: boolean
}) {
  const { maxBuyers, tierSizes } = group.rules
  const count = group.reservedCount
  const next = tierSizes.find((s) => s > count)
  const soft = onDark ? 'text-[#c3cee4]' : 'text-ink-soft'
  return (
    <div className={onDark ? 'text-white' : 'text-ink'}>
      <p aria-live="polite" className="text-lg font-semibold">
        {t('{count} of {max} places taken', { count, max: maxBuyers })}
        {group.state !== 'open' && (
          <span className={`font-normal ${soft}`}>
            , {t('{paid} paid', { paid: group.paidCount })}
          </span>
        )}
      </p>
      <div
        className="mt-3 grid gap-[2px] sm:gap-1"
        style={{ gridTemplateColumns: `repeat(${maxBuyers}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: maxBuyers }, (_, i) => {
          const look = i < group.paidCount ? 'paid' : i < count ? 'reserved' : 'empty'
          return <Slot key={`${i}-${look}`} look={look} />
        })}
      </div>
      <ol
        className="mt-1 grid"
        style={{ gridTemplateColumns: `repeat(${maxBuyers}, minmax(0, 1fr))` }}
      >
        {tierSizes.map((size, i) => {
          const start = i === 0 ? 1 : tierSizes[i - 1]! + 1
          const reached = count >= size
          return (
            <li
              key={size}
              style={{ gridColumn: `${start} / ${size + 1}` }}
              className={`mr-[2px] border-t-3 pt-1.5 text-right leading-tight sm:mr-1 ${reached ? 'border-amber' : onDark ? 'border-white/35' : 'border-line'}`}
            >
              <span className="num block text-[0.95rem] font-semibold sm:text-lg">
                {rupees(surelyAt(group.minimums, size))}
              </span>
              <span className={`text-sm ${soft}`}>{t('{size} buyers', { size })}</span>
            </li>
          )
        })}
      </ol>
      {JOINABLE.includes(group.state) && (
        <p className={`mt-3 ${soft}`}>
          {next
            ? t('{n} more buyers to reach the next discount level.', { n: next - count })
            : t('Top discount level reached.')}{' '}
          {t('Every variant gets at least this much off, or your token back.')}
        </p>
      )}
    </div>
  )
}

/** Drawn by hand, so they don't copy any real car. */
const shapes: Record<CarInfo['body'], { body: string; glass: string }> = {
  hatchback: {
    body: 'M14 62Q13 50 26 47L48 28Q53 24 61 24H100Q110 24 117 33L128 48Q139 50 139 62V68Q139 72 134 72H19Q14 72 14 68Z',
    glass: 'M50 47 65 32H79V47ZM85 32H100Q104 32 108 37L115 47H85Z',
  },
  sedan: {
    body: 'M8 62Q8 52 22 50L42 47 62 30Q67 26 75 26H98Q106 26 112 31L130 47 146 50Q153 52 153 62V68Q153 72 148 72H13Q8 72 8 68Z',
    glass: 'M56 47 70 34H82V47ZM88 34H98Q102 34 106 38L116 47H88Z',
  },
  suv: {
    body: 'M10 60Q10 47 23 45L40 42 53 23Q56 19 63 19H124Q132 19 135 27L142 45Q148 48 148 57V67Q148 72 143 72H15Q10 72 10 67Z',
    glass: 'M52 42 62 27H80V42ZM86 27H104V42H86ZM110 27H123Q126 27 127 30L131 42H110Z',
  },
  mpv: {
    body: 'M8 60Q8 50 18 46L46 24Q52 19 61 19H130Q139 19 142 28L148 48Q151 52 151 59V67Q151 72 146 72H13Q8 72 8 67Z',
    glass: 'M42 43 60 27H78V43ZM84 27H106V43H84ZM112 27H128Q132 27 134 31L138 43H112Z',
  },
}
/** A plain outline by body type, used until an approved photo is uploaded. */
export function CarPicture({
  car,
  className = '',
  eager = false,
}: {
  car: Pick<CarInfo, 'body' | 'image' | 'name'>
  className?: string
  /** For the main photo of a page. Other photos load only when they are nearly on screen. */
  eager?: boolean
}) {
  if (car.image)
    return (
      <img
        src={(import.meta.env.VITE_API_URL ?? '') + car.image}
        alt={car.name}
        width={1280}
        height={720}
        loading={eager ? 'eager' : 'lazy'}
        fetchPriority={eager ? 'high' : 'auto'}
        decoding="async"
        className={`object-cover ${className}`}
      />
    )
  const s = shapes[car.body]
  return (
    <svg
      viewBox="0 0 160 92"
      className={className}
      role="img"
      aria-label={t('Outline of a {body}', { body: car.body })}
    >
      <path d="M0 82.5H160" className="stroke-field" strokeWidth="1" />
      <path d={s.body} className="fill-ink" />
      <path d={s.glass} className="fill-[#a9b9d6]" />
      {[42, 118].map((x) => (
        <g key={x}>
          <circle cx={x} cy="71" r="11.5" className="fill-ink-deep stroke-wash" strokeWidth="2.5" />
          <circle cx={x} cy="71" r="4.5" className="fill-field" />
        </g>
      ))}
    </svg>
  )
}
