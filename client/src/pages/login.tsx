// Login for buyers and staff, and staff account setup.
import { useEffect, useRef, useState } from 'react'
import { Link, Navigate } from 'react-router'
import { api } from '../lib/api.ts'
import { homeFor, useNext, useTitle } from '../lib/hooks.ts'
import { t } from '../lib/i18n.ts'
import { useAction, useLogin, useUser } from '../lib/session.tsx'
import type { User } from '../lib/types.ts'
import { Button, ButtonLink, Input, Loading, Notice, Problem } from '../ui.tsx'

/** A narrow page for short forms. */
const Narrow = ({ title, children }: { title: string; children: React.ReactNode }) => {
  useTitle(title)
  return (
    <div className="mx-auto w-full max-w-md px-4 py-12">
      <h1 className="mb-6">{title}</h1>
      {children}
    </div>
  )
}
/** Lets phones fill in the code from an SMS. */
const codeInput = {
  inputMode: 'numeric',
  autoComplete: 'one-time-code',
  maxLength: 6,
  required: true,
  className: 'num',
} as const

/** Phone number first, then the code. New buyers continue to their profile. */
export function LoginPage() {
  const next = useNext('/account')
  const { user } = useUser()
  const { signedIn } = useLogin()
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [sent, setSent] = useState<{ testCode?: string; at: number } | null>(null)
  const [wait, setWait] = useState(0)
  const request = useAction(async () => {
    const result = await api<{ testCode?: string }>('/auth/otp/request', 'POST', { phone })
    setSent({ testCode: result.testCode, at: Date.now() })
    setCode('')
  })
  const verify = useAction(async () => {
    const result = await api<{ user: User }>('/auth/otp/verify', 'POST', { phone, code })
    signedIn(result.user) // The redirect below then runs.
  })
  useEffect(() => {
    if (!sent) return
    const tick = () => setWait(Math.max(0, Math.ceil((sent.at + 60_000 - Date.now()) / 1000)))
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [sent])
  if (user)
    return (
      <Navigate
        to={
          user.role !== 'buyer'
            ? homeFor(user.role)
            : user.profileComplete
              ? next
              : `/account/settings?next=${encodeURIComponent(next)}`
        }
        replace
      />
    )
  return (
    <Narrow title={t('Log in or sign up')}>
      {!sent ? (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault()
            void request.run()
          }}
        >
          <Input
            label={t('Mobile number')}
            hint={t('We will text you a 6-digit code. Indian numbers only.')}
            error={request.error?.fields.phone}
            type="tel"
            autoComplete="tel"
            required
            maxLength={16}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          {!request.error?.fields.phone && <Problem error={request.error} />}
          <Button type="submit" busy={request.busy} className="w-full">
            {t('Send code')}
          </Button>
        </form>
      ) : (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault()
            void verify.run()
          }}
        >
          <p>
            {t('Enter the code sent to {phone}.', { phone })}{' '}
            <button type="button" className="prose-link" onClick={() => setSent(null)}>
              {t('Change number')}
            </button>
          </p>
          {sent.testCode && (
            <Notice tone="warn">
              {t('Test mode: no SMS was sent. Your code is {code}.', { code: sent.testCode })}
            </Notice>
          )}
          <Input
            label={t('6-digit code')}
            {...codeInput}
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          />
          <Problem error={verify.error ?? request.error} />
          <Button type="submit" busy={verify.busy} disabled={code.length !== 6} className="w-full">
            {t('Continue')}
          </Button>
          <Button
            look="quiet"
            className="w-full"
            disabled={wait > 0}
            busy={request.busy}
            onClick={() => void request.run()}
          >
            {wait > 0 ? t('Send again in {n}s', { n: wait }) : t('Send a new code')}
          </Button>
        </form>
      )}
    </Narrow>
  )
}

/** Email, password and authenticator code. */
export function StaffLoginPage() {
  const next = useNext('')
  const { user } = useUser()
  const { signedIn } = useLogin()
  const [form, setForm] = useState({ email: '', password: '', code: '' })
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm({ ...form, [key]: e.target.value })
  const login = useAction(async () => {
    const result = await api<{ user: User }>('/auth/staff/login', 'POST', form)
    signedIn(result.user)
  })
  if (user) return <Navigate to={next || homeFor(user.role)} replace />
  return (
    <Narrow title={t('Dealer and staff login')}>
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault()
          void login.run()
        }}
      >
        <Input
          label={t('Email')}
          type="email"
          autoComplete="username"
          required
          value={form.email}
          onChange={set('email')}
        />
        <Input
          label={t('Password')}
          type="password"
          autoComplete="current-password"
          required
          value={form.password}
          onChange={set('password')}
        />
        <Input
          label={t('Authenticator code')}
          hint={t('Lost your phone? Enter a recovery code instead.')}
          autoComplete="one-time-code"
          required
          maxLength={20}
          value={form.code}
          onChange={set('code')}
        />
        <Problem error={login.error} />
        <Button type="submit" busy={login.busy} className="w-full">
          {t('Log in')}
        </Button>
      </form>
      <p className="mt-6">
        <Link className="prose-link" to="/staff/forgot">
          {t('Forgot your password?')}
        </Link>
      </p>
      <p className="mt-2 text-ink-soft">
        {t('Buying a car?')}{' '}
        <Link className="prose-link" to="/login">
          {t('Log in with your phone')}
        </Link>
      </p>
    </Narrow>
  )
}

/** Asks for a password reset link. */
export function ForgotPage() {
  const [email, setEmail] = useState('')
  const [done, setDone] = useState(false)
  const send = useAction(async () => {
    await api('/auth/staff/forgot', 'POST', { email })
    setDone(true)
  })
  return (
    <Narrow title={t('Reset your password')}>
      {done ? (
        <Notice tone="good">
          {t('If that address has a dealer or staff account, we have emailed a reset link.')}
        </Notice>
      ) : (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault()
            void send.run()
          }}
        >
          <Input
            label={t('Email')}
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Problem error={send.error} />
          <Button type="submit" busy={send.busy} className="w-full">
            {t('Send reset link')}
          </Button>
        </form>
      )}
    </Narrow>
  )
}

/** What the API returns for a setup link. */
type Setup =
  | { email: string; needsAuthenticator: false }
  | { email: string; needsAuthenticator: true; secret: string; qr: string }
/** Sets a password and authenticator from an emailed link. */
export function SetupPage() {
  // The token is after the # so it never reaches server logs. It is removed from the address once read.
  const [token] = useState(() => window.location.hash.slice(1))
  const [setup, setSetup] = useState<Setup | null>(null)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [codes, setCodes] = useState<string[] | null>(null)
  const begin = useAction(async () =>
    setSetup(await api<Setup>('/auth/staff/setup/begin', 'POST', { token })),
  )
  const finish = useAction(async () =>
    setCodes(
      (
        await api<{ recoveryCodes: string[] }>('/auth/staff/setup/finish', 'POST', {
          token,
          password,
          code,
        })
      ).recoveryCodes,
    ),
  )
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    window.history.replaceState(window.history.state, '', window.location.pathname)
    if (token) void begin.run()
  }, [token, begin])
  if (codes)
    return (
      <Narrow title={t('Your account is ready')}>
        {codes.length > 0 && (
          <>
            <p className="mb-4">
              {t(
                'Save these recovery codes somewhere safe. Each one works once if you lose your phone. They will not be shown again.',
              )}
            </p>
            <ul className="num mb-6 grid grid-cols-2 gap-2 rounded-box bg-wash p-4 font-mono">
              {codes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </>
        )}
        <ButtonLink to="/staff/login" className="w-full">
          {t('Log in')}
        </ButtonLink>
      </Narrow>
    )
  if (!token || begin.error)
    return (
      <Narrow title={t('This link does not work')}>
        <p className="mb-4">{begin.error?.message ?? t('Open the full link from your email.')}</p>
        <ButtonLink look="quiet" to="/staff/forgot">
          {t('Get a new link')}
        </ButtonLink>
      </Narrow>
    )
  if (!setup)
    return (
      <Narrow title={t('Set up your account')}>
        <Loading />
      </Narrow>
    )
  return (
    <Narrow title={t('Set up your account')}>
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault()
          void finish.run()
        }}
      >
        <p>{setup.email}</p>
        <input type="hidden" autoComplete="username" value={setup.email} readOnly />
        <Input
          label={t('New password')}
          hint={t('At least 12 characters.')}
          error={finish.error?.fields.password}
          type="password"
          autoComplete="new-password"
          minLength={12}
          maxLength={200}
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {setup.needsAuthenticator && (
          <div>
            <p className="font-medium">{t('Scan this with an authenticator app')}</p>
            <img
              src={setup.qr}
              alt={t('QR code for your authenticator app')}
              width={220}
              height={220}
              className="my-3"
            />
            <p className="text-ink-soft">
              {t('Or type this key:')} <span className="font-mono break-all">{setup.secret}</span>
            </p>
          </div>
        )}
        <Input
          label={t('Code from your authenticator app')}
          {...codeInput}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        />
        <Problem error={finish.error} />
        <Button type="submit" busy={finish.busy} className="w-full">
          {t('Save and continue')}
        </Button>
      </form>
    </Narrow>
  )
}
