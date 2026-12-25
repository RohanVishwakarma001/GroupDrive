// Reusable building blocks: buttons, fields, dialogs, tables and messages.
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react'
import { Link, type LinkProps } from 'react-router'
import { upload, type ApiError } from './lib/api.ts'
import { t } from './lib/i18n.ts'
import { useAction } from './lib/session.tsx'

/** Button styles. */
const looks = {
  primary: 'bg-amber text-ink hover:bg-[#e08f05]',
  dark: 'bg-ink text-white hover:bg-ink-deep',
  quiet: 'border border-field bg-white text-ink hover:bg-wash',
  danger: 'border border-bad bg-white text-bad hover:bg-bad-wash',
}
const buttonClass = (look: keyof typeof looks, small?: boolean) =>
  `inline-flex items-center justify-center gap-2 rounded-lg text-center font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${small ? 'min-h-9 px-3 py-1 text-base' : 'min-h-12 px-5 py-2'} ${looks[look]}`

/** Shows "Please wait" and can't be clicked again while busy. */
export function Button({
  look = 'primary',
  small,
  busy,
  children,
  className = '',
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  look?: keyof typeof looks
  small?: boolean
  busy?: boolean
}) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      aria-busy={busy}
      className={`${buttonClass(look, small)} ${className}`}
    >
      {busy ? t('Please wait…') : children}
    </button>
  )
}
/** A link that looks like a button. */
export function ButtonLink({
  look = 'primary',
  small,
  className = '',
  ...rest
}: LinkProps & { look?: keyof typeof looks; small?: boolean }) {
  return <Link {...rest} className={`${buttonClass(look, small)} ${className}`} />
}

/** Colours for messages and labels. */
const tones = {
  info: 'bg-wash text-ink',
  good: 'bg-good-wash text-good',
  bad: 'bg-bad-wash text-bad',
  warn: 'bg-amber-wash text-amber-deep',
}
export type Tone = keyof typeof tones
/** A message box. Problems are read out by screen readers. */
export function Notice({
  tone = 'info',
  children,
  className = '',
}: {
  tone?: Tone
  children: ReactNode
  className?: string
}) {
  return (
    <div
      role={tone === 'bad' ? 'alert' : undefined}
      className={`rounded-box px-4 py-3 ${tones[tone]} ${className}`}
    >
      {children}
    </div>
  )
}
/** Shows an error, or nothing. */
export function Problem({ error }: { error: ApiError | Error | null | undefined }) {
  return error ? <Notice tone="bad">{t(error.message)}</Notice> : null
}
/** A small status label. */
export function Tag({ tone = 'info', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-block rounded-md px-2 py-0.5 text-sm font-medium whitespace-nowrap ${tones[tone]}`}
    >
      {children}
    </span>
  )
}

type FieldProps = { label: string; hint?: ReactNode; error?: string; hideLabel?: boolean }
/** Connects a field with its label, hint and error for screen readers. */
function Field({
  label,
  hint,
  error,
  hideLabel,
  children,
}: FieldProps & {
  children: (ids: {
    id: string
    'aria-describedby'?: string
    'aria-invalid'?: boolean
  }) => ReactNode
}) {
  const id = useId()
  return (
    <div>
      <label htmlFor={id} className={hideLabel ? 'sr-only' : 'mb-1 block font-medium'}>
        {label}
      </label>
      {children({
        id,
        'aria-describedby': hint || error ? `${id}-note` : undefined,
        'aria-invalid': error ? true : undefined,
      })}
      {(hint || error) && (
        <p
          id={`${id}-note`}
          className={`mt-1 text-[0.95rem] ${error ? 'text-bad' : 'text-ink-soft'}`}
        >
          {error ?? hint}
        </p>
      )}
    </div>
  )
}
/** A text field. */
export function Input({
  label,
  hint,
  error,
  hideLabel,
  className = '',
  ...rest
}: FieldProps & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <Field {...{ label, hint, error, hideLabel }}>
      {(ids) => <input {...ids} {...rest} className={`control ${className}`} />}
    </Field>
  )
}
/** A drop-down list. */
export function Select({
  label,
  hint,
  error,
  hideLabel,
  children,
  ...rest
}: FieldProps & SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <Field {...{ label, hint, error, hideLabel }}>
      {(ids) => (
        <select {...ids} {...rest} className="control">
          {children}
        </select>
      )}
    </Field>
  )
}
/** A larger text field. */
export function TextArea({
  label,
  hint,
  error,
  hideLabel,
  ...rest
}: FieldProps & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <Field {...{ label, hint, error, hideLabel }}>
      {(ids) => <textarea rows={3} {...ids} {...rest} className="control" />}
    </Field>
  )
}
/** A tick box. */
export function Checkbox({
  children,
  error,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { children: ReactNode; error?: string }) {
  return (
    <div>
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          {...rest}
          aria-invalid={error ? true : undefined}
          className="mt-1 size-5 shrink-0 accent-ink"
        />
        <span>{children}</span>
      </label>
      {error && <p className="mt-1 text-bad">{error}</p>}
    </div>
  )
}
/** Shows rupees, but gives the page paise. */
export function MoneyInput({
  paise,
  onPaise,
  ...rest
}: FieldProps & {
  paise: number | null
  onPaise: (paise: number | null) => void
  disabled?: boolean
  required?: boolean
}) {
  return (
    <Input
      {...rest}
      type="number"
      inputMode="numeric"
      min={0}
      step={1}
      className="num"
      value={paise === null ? '' : paise / 100}
      onChange={(e) =>
        onPaise(e.target.value === '' ? null : Math.round(Number(e.target.value) * 100))
      }
    />
  )
}

/** Uploads as soon as a file is chosen, then passes on its ID. */
export function FileInput({
  label,
  hint,
  onUploaded,
  isPublic,
  accept = 'image/jpeg,image/png,image/webp,application/pdf',
}: {
  label: string
  hint?: string
  onUploaded: (id: string) => void
  isPublic?: boolean
  accept?: string
}) {
  const { run, busy, error } = useAction(upload)
  const [name, setName] = useState('')
  return (
    <div className="space-y-2">
      <Input
        label={label}
        hint={busy ? t('Uploading…') : name ? t('Uploaded: {name}', { name }) : hint}
        error={error?.message}
        type="file"
        accept={accept}
        disabled={busy}
        onChange={async (e) => {
          const file = e.target.files?.[0]
          setName('')
          onUploaded('')
          if (!file) return
          const result = await run(file, isPublic)
          if (result) {
            setName(file.name)
            onUploaded(result.id)
          }
        }}
      />
    </div>
  )
}

/** A pop-up window. The browser handles the Escape key and keeps the keyboard inside it. */
export function Dialog({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    if (open && !ref.current?.open) {
      ref.current?.showModal()
      ref.current?.querySelector<HTMLElement>('input:not([type=hidden]), select, textarea')?.focus()
    }
    if (!open && ref.current?.open) ref.current.close()
  }, [open])
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onClose={onClose}
      className="m-auto max-h-[90dvh] w-[min(34rem,calc(100vw-2rem))] overflow-y-auto rounded-box bg-white p-5 text-ink sm:p-6"
    >
      {open && (
        <>
          <div className="mb-4 flex items-start justify-between gap-4">
            <h2 id={id}>{title}</h2>
            <button
              type="button"
              onClick={onClose}
              className="-mt-1 -mr-2 shrink-0 rounded-md px-2 py-1 font-medium text-ink-soft hover:bg-wash hover:text-ink"
            >
              {t('Close')}
            </button>
          </div>
          {children}
        </>
      )}
    </dialog>
  )
}

/** Grey lines shown while content loads. */
export function Loading({ lines = 4 }: { lines?: number }) {
  return (
    <div role="status" className="space-y-3 py-4">
      <span className="sr-only">{t('Loading…')}</span>
      {Array.from({ length: lines }, (_, i) => (
        <div
          key={i}
          className="h-6 rounded-md bg-wash motion-safe:animate-pulse"
          style={{ width: `${[92, 70, 84, 58][i % 4]}%` }}
        />
      ))}
    </div>
  )
}
const block = 'rounded-md bg-wash motion-safe:animate-pulse'
/** The outline of a car list, shown while it loads. Matches the size of the real list. */
export function CarsSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div role="status" className="grid gap-x-8 gap-y-10 sm:grid-cols-2">
      <span className="sr-only">{t('Loading…')}</span>
      {Array.from({ length: count }, (_, i) => (
        <div key={i}>
          <div className="rounded-box bg-wash px-6 pt-5 motion-safe:animate-pulse">
            <div className="mx-auto aspect-[16/9] w-full max-w-sm" />
          </div>
          <div className={`mt-3 h-6 w-1/2 ${block}`} />
          <div className={`mt-2 h-6 w-2/5 ${block}`} />
          <div className={`mt-2 h-6 w-4/5 ${block}`} />
        </div>
      ))}
    </div>
  )
}
/** The outline of a page with a main column and a side column, such as one car or group. */
export function DetailSkeleton() {
  return (
    <div
      role="status"
      className="grid gap-8 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:gap-14"
    >
      <span className="sr-only">{t('Loading…')}</span>
      <div className={`h-72 rounded-box! ${block}`} />
      <div>
        <div className={`h-10 w-3/4 ${block}`} />
        <div className={`mt-4 h-6 ${block}`} />
        <div className={`mt-2 h-6 w-5/6 ${block}`} />
        <div className={`mt-8 h-12 ${block}`} />
        <div className={`mt-4 h-12 ${block}`} />
      </div>
    </div>
  )
}
/** Shown when there is nothing to list. */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-box bg-wash px-5 py-8">
      <p className="text-lg font-semibold">{title}</p>
      {children && <div className="mt-1 max-w-prose text-ink-soft">{children}</div>}
    </div>
  )
}
/** Shows loading, error with retry, or the content. */
export function Loaded<T>({
  query,
  skeleton = <Loading />,
  children,
}: {
  query: { data?: T; error: Error | null; isPending: boolean; refetch: () => unknown }
  /** An outline shaped like the content, so nothing jumps when it arrives. */
  skeleton?: ReactNode
  children: (data: T) => ReactNode
}) {
  if (query.data !== undefined) return <>{children(query.data)}</>
  if (query.error)
    return (
      <Notice tone="bad">
        <p>{t(query.error.message)}</p>
        <Button look="quiet" small className="mt-3" onClick={() => void query.refetch()}>
          {t('Try again')}
        </Button>
      </Notice>
    )
  return skeleton
}

/** Time left, updated every second. The server decides when time is really up. */
export function Countdown({ to }: { to: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const s = Math.max(0, Math.floor((new Date(to).getTime() - now) / 1000))
  const [d, h, m] = [
    Math.floor(s / 86400),
    Math.floor((s % 86400) / 3600),
    Math.floor((s % 3600) / 60),
  ]
  return (
    <span className="num whitespace-nowrap">
      {s === 0
        ? t('closing now')
        : d
          ? t('{d}d {h}h left', { d, h })
          : h
            ? t('{h}h {m}m left', { h, m })
            : t('{m}m {s}s left', { m, s: s % 60 })}
    </span>
  )
}

export interface Column<T> {
  head: string
  cell: (row: T) => ReactNode
  right?: boolean
}
/** A table on wide screens; labelled blocks on phones. */
export function Table<T extends { id: string }>({
  caption,
  columns,
  rows,
  empty,
}: {
  caption: string
  columns: Column<T>[]
  rows: T[]
  empty: string
}) {
  if (!rows.length) return <Empty title={empty} />
  return (
    <table className="block w-full md:table">
      <caption className="sr-only">{caption}</caption>
      <thead className="hidden md:table-header-group">
        <tr className="border-b border-field text-left text-[0.95rem] text-ink-soft">
          {columns.map((c) => (
            <th
              key={c.head}
              scope="col"
              className={`py-2 pr-4 font-medium lg:pr-6 ${c.right ? 'text-right' : ''}`}
            >
              {c.head}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="block md:table-row-group">
        {rows.map((row) => (
          <tr key={row.id} className="block border-b border-line py-3 md:table-row md:py-0">
            {columns.map((c) => (
              <td
                key={c.head}
                className={`flex justify-between gap-4 py-1 md:table-cell md:py-3 md:pr-4 md:align-top lg:pr-6 ${c.right ? 'num md:text-right' : ''}`}
              >
                <span className="text-ink-soft md:hidden" aria-hidden>
                  {c.head}
                </span>
                <span className="min-w-0 text-right break-words md:text-left">{c.cell(row)}</span>
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}
/** Previous and next buttons for long lists. */
export function Pager({
  page,
  total,
  onPage,
  size = 25,
}: {
  page: number
  total: number
  onPage: (page: number) => void
  size?: number
}) {
  const pages = Math.max(1, Math.ceil(total / size))
  if (pages === 1) return null
  return (
    <nav aria-label={t('Pages')} className="mt-4 flex items-center gap-3">
      <Button look="quiet" small disabled={page === 1} onClick={() => onPage(page - 1)}>
        {t('Previous')}
      </Button>
      <span className="num">{t('Page {page} of {pages}', { page, pages })}</span>
      <Button look="quiet" small disabled={page === pages} onClick={() => onPage(page + 1)}>
        {t('Next')}
      </Button>
    </nav>
  )
}
/** A list of names and values. */
export function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="divide-y divide-line">
      {items.map(([name, value]) => (
        <div key={name} className="flex justify-between gap-6 py-2">
          <dt className="text-ink-soft">{name}</dt>
          <dd className="num text-right font-medium break-words">{value}</dd>
        </div>
      ))}
    </dl>
  )
}
