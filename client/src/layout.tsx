// The frame around every page: header, footer and access messages.
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Link,
  NavLink,
  Navigate,
  Outlet,
  ScrollRestoration,
  useLocation,
  useNavigate,
} from 'react-router'
import { api } from './lib/api.ts'
import { homeFor, useTitle } from './lib/hooks.ts'
import { t } from './lib/i18n.ts'
import { useLogin, useUser } from './lib/session.tsx'
import type { Role } from './lib/types.ts'
import { Button, ButtonLink, Loading } from './ui.tsx'

/** Two filled places and one still free: a group filling up. */
function Logo() {
  return (
    <Link
      to="/"
      className="flex items-center gap-2 text-xl font-bold tracking-[-0.01em] text-white"
    >
      <svg viewBox="0 0 26 20" className="h-5" aria-hidden>
        <rect x="1" y="1" width="6.5" height="18" rx="2.4" className="fill-amber" />
        <rect x="9.5" y="1" width="6.5" height="18" rx="2.4" className="fill-amber" />
        <rect
          x="18.75"
          y="1.75"
          width="5.5"
          height="16.5"
          rx="2"
          fill="none"
          strokeWidth="1.5"
          className="stroke-amber"
        />
      </svg>
      GroupDrive
    </Link>
  )
}

const links: [string, string][] = [
  ['/cars', t('Cars')],
  ['/how-it-works', t('How it works')],
  ['/dealers', t('For dealers')],
]

/** The top bar. On phones the links open from a menu button. */
function Header() {
  const { user, loading } = useUser()
  const { signOut } = useLogin()
  const navigate = useNavigate()
  const location = useLocation()
  // The phone menu is open only on the page where it was opened, so changing page closes it
  const [openedOn, setOpenedOn] = useState<string | null>(null)
  const open = openedOn === location.pathname
  const alerts = useQuery({
    queryKey: ['notifications', 1], // Shared with the first page of the alerts list
    queryFn: () => api<{ unread: number }>('/notifications?page=1'),
    enabled: Boolean(user),
    refetchInterval: 60_000,
  })
  const unread = alerts.data?.unread ?? 0
  const item = ({ isActive }: { isActive: boolean }) =>
    `rounded-md px-3 py-2 font-medium ${isActive ? 'text-amber' : 'text-white hover:bg-white/10'}`
  return (
    <header className="on-ink sticky top-0 z-20 bg-ink text-white">
      <div className="page flex min-h-16 flex-wrap items-center gap-x-4">
        <Logo />
        <button
          type="button"
          className="ml-auto rounded-md px-3 py-2 font-medium hover:bg-white/10 md:hidden"
          aria-expanded={open}
          aria-controls="menu"
          onClick={() => setOpenedOn(open ? null : location.pathname)}
        >
          {open ? t('Close') : unread ? t('Menu ({n} new)', { n: unread }) : t('Menu')}
        </button>
        <nav
          id="menu"
          aria-label={t('Main')}
          className={`${open ? 'flex' : 'hidden'} w-full flex-col pb-3 md:flex md:w-auto md:flex-1 md:flex-row md:items-center md:pb-0`}
        >
          {links.map(([to, name]) => (
            <NavLink key={to} to={to} className={item}>
              {name}
            </NavLink>
          ))}
          <span className="md:ml-auto" />
          {user ? (
            <>
              <NavLink to="/notifications" className={item}>
                {t('Alerts')}
                {unread > 0 && (
                  <span className="num ml-1.5 rounded-md bg-amber px-1.5 text-sm font-semibold text-ink">
                    {unread}
                    <span className="sr-only"> {t('unread')}</span>
                  </span>
                )}
              </NavLink>
              <NavLink to={homeFor(user.role)} className={item}>
                {user.role === 'buyer'
                  ? t('My account')
                  : user.role === 'dealer'
                    ? t('Dealer desk')
                    : t('Admin')}
              </NavLink>
              <button
                type="button"
                className="rounded-md px-3 py-2 text-left font-medium hover:bg-white/10"
                onClick={async () => {
                  await signOut()
                  void navigate('/')
                }}
              >
                {t('Log out')}
              </button>
            </>
          ) : (
            !loading && (
              <NavLink to="/login" className={item}>
                {t('Log in')}
              </NavLink>
            )
          )}
        </nav>
      </div>
    </header>
  )
}

/** Wraps every page. */
export function Layout() {
  const { pathname } = useLocation()
  const main = useRef<HTMLElement>(null)
  const first = useRef(true)
  // After moving to another page, it fades in, and keyboard and screen-reader users start at its content.
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    main.current?.focus({ preventScroll: true })
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      main.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' })
  }, [pathname])
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only z-30 rounded-lg bg-white px-4 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        {t('Skip to content')}
      </a>
      <Header />
      <main id="main" ref={main} tabIndex={-1} className="flex-1 outline-none">
        <Outlet />
      </main>
      <footer className="mt-20 border-t border-line py-8 text-[0.95rem] text-ink-soft">
        <div className="page flex flex-col gap-4 md:flex-row md:justify-between">
          <p className="max-w-prose">
            {t(
              'GroupDrive is a pilot in Dehradun. We are not affiliated with any car manufacturer. You buy your car directly from the dealer.',
            )}
          </p>
          <nav aria-label={t('Footer')} className="flex flex-wrap gap-x-5 gap-y-2">
            {(
              [
                ['/support', t('Support')],
                ['/terms', t('Terms')],
                ['/privacy', t('Privacy')],
                ['/staff/login', t('Dealer and staff login')],
              ] as const
            ).map(([to, name]) => (
              <Link key={to} to={to} className="hover:text-ink hover:underline">
                {name}
              </Link>
            ))}
          </nav>
        </div>
      </footer>
      <ScrollRestoration />
    </div>
  )
}

/** For convenience only. The API makes every access decision. */
export function Area({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const { user, loading } = useUser()
  const location = useLocation()
  if (loading)
    return (
      <div className="page py-8">
        <Loading />
      </div>
    )
  if (!user)
    return (
      <Navigate
        to={`${roles.includes('buyer') ? '/login' : '/staff/login'}?next=${encodeURIComponent(location.pathname + location.search)}`}
        replace
      />
    )
  if (!roles.includes(user.role))
    return (
      <Message title={t('This page is for a different account')}>
        <ButtonLink to={homeFor(user.role)}>{t('Go to my pages')}</ButtonLink>
      </Message>
    )
  return children
}

/** A simple full-page message. */
function Message({ title, children }: { title: string; children: ReactNode }) {
  useTitle(title)
  return (
    <div className="page py-16">
      <h1>{title}</h1>
      <div className="mt-6">{children}</div>
    </div>
  )
}
/** Shown for unknown addresses. */
export const NotFound = () => (
  <Message title={t('We could not find that page')}>
    <ButtonLink to="/cars">{t('Browse cars')}</ButtonLink>
  </Message>
)
/** Shown if a page fails to draw. */
export const Crash = () => (
  <Message title={t('Something went wrong on this page')}>
    <Button onClick={() => window.location.reload()}>{t('Reload')}</Button>
  </Message>
)
