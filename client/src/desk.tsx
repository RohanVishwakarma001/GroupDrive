// Shared layout for the dealer and admin areas.
import type { ReactNode } from 'react'
import { NavLink } from 'react-router'
import { useTitle } from './lib/hooks.ts'

/** Shared frame for the dealer and admin areas: a side list on desktop, a scrolling strip on phones. */
export function Desk({
  label,
  links,
  children,
}: {
  label: string
  links: [string, string, number?][]
  children: ReactNode
}) {
  return (
    <div className="mx-auto grid w-full max-w-6xl gap-x-10 px-4 py-6 sm:px-6 lg:grid-cols-[12rem_minmax(0,1fr)] lg:py-10">
      <nav
        aria-label={label}
        className="-mx-4 mb-6 overflow-x-auto border-b border-line px-4 sm:-mx-6 sm:px-6 lg:sticky lg:top-24 lg:m-0 lg:self-start lg:border-0 lg:p-0"
      >
        <ul className="flex gap-1 pb-2 lg:flex-col">
          {links.map(([to, name, count]) => (
            <li key={to}>
              <NavLink
                to={to}
                end={to === '/admin' || to === '/dealer'}
                className={({ isActive }) =>
                  `flex items-center justify-between gap-2 rounded-md px-3 py-1.5 font-medium whitespace-nowrap ${isActive ? 'bg-ink text-white' : 'hover:bg-wash'}`
                }
              >
                {name}
                {Boolean(count) && (
                  <span className="num rounded-md bg-amber px-1.5 text-sm font-semibold text-ink">
                    {count}
                  </span>
                )}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-w-0">{children}</div>
    </div>
  )
}
/** A page heading with room for buttons. */
export function Head({ title, children }: { title: string; children?: ReactNode }) {
  useTitle(title)
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <h1 className="!text-3xl">{title}</h1>
      {children}
    </div>
  )
}
/** A row of figures separated by space, not boxes. */
export function Figures({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="flex flex-wrap gap-x-12 gap-y-5">
      {items.map(([name, value]) => (
        <div key={name} className="flex flex-col-reverse">
          <dt className="text-ink-soft">{name}</dt>
          <dd className="num text-3xl leading-tight font-semibold">{value}</dd>
        </div>
      ))}
    </dl>
  )
}
