// Reads and checks every setting from the environment. Other files use `config`, never process.env.
import { z } from 'zod'

const optional = z.string().optional()

/** Defaults suit local development. Production must set the real values. */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(5000),
  WEB_ORIGIN: z.string().default('http://localhost:5173'),
  API_ORIGIN: z.string().default('http://localhost:5000'),
  COOKIE_DOMAIN: optional,
  DATABASE_URL: optional,
  // Optional. Needed for live updates when running more than one server.
  REDIS_URL: optional,
  JWT_SECRET: z.string().min(32).default('development-only-secret-change-me-please'),
  // 32 bytes, hex encoded. Encrypts authenticator secrets.
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .default('00'.repeat(32)),
  PAYMENT_PROVIDER: z.enum(['test', 'cashfree']).default('test'),
  CASHFREE_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
  CASHFREE_CLIENT_ID: optional,
  CASHFREE_CLIENT_SECRET: optional,
  // Set to "yes" only after the launch checklist in plan.md is complete.
  LIVE_PAYMENTS_APPROVED: optional,
  SMS_PROVIDER: z.enum(['console', 'msg91']).default('console'),
  MSG91_AUTH_KEY: optional,
  MSG91_OTP_TEMPLATE: optional,
  MSG91_ALERT_TEMPLATE: optional,
  EMAIL_PROVIDER: z.enum(['console', 'smtp']).default('console'),
  SMTP_URL: optional,
  EMAIL_FROM: z.string().default('GroupDrive <no-reply@example.com>'),
  FILE_STORAGE: z.enum(['local', 's3']).default('local'),
  S3_BUCKET: optional,
  S3_REGION: z.string().default('ap-south-1'),
  LOG_LEVEL: z.string().default('info'),
  // Set by Render, so a deployment can check which version is running.
  RENDER_GIT_COMMIT: optional,
})

export type Config = z.infer<typeof schema>

/** Refuses unsafe production settings, so test services can never serve real buyers. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // Blank values in .env mean "not set".
  const c = schema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')))
  const problems: string[] = []
  const need = (when: boolean, keys: (keyof Config)[]) => {
    if (when) for (const key of keys) if (!c[key]) problems.push(`${key} is required`)
  }
  need(c.PAYMENT_PROVIDER === 'cashfree', ['CASHFREE_CLIENT_ID', 'CASHFREE_CLIENT_SECRET'])
  need(c.SMS_PROVIDER === 'msg91', ['MSG91_AUTH_KEY', 'MSG91_OTP_TEMPLATE', 'MSG91_ALERT_TEMPLATE'])
  need(c.EMAIL_PROVIDER === 'smtp', ['SMTP_URL'])
  need(c.FILE_STORAGE === 's3', ['S3_BUCKET'])
  if (c.CASHFREE_ENV === 'production' && c.LIVE_PAYMENTS_APPROVED !== 'yes')
    problems.push('LIVE_PAYMENTS_APPROVED must be "yes" for live payments')
  if (c.NODE_ENV === 'production') {
    need(true, ['DATABASE_URL'])
    if (c.PAYMENT_PROVIDER === 'test') problems.push('PAYMENT_PROVIDER must not be "test"')
    if (c.PAYMENT_PROVIDER === 'cashfree' && c.CASHFREE_ENV === 'sandbox')
      problems.push('CASHFREE_ENV must be "production"')
    if (c.SMS_PROVIDER === 'console') problems.push('SMS_PROVIDER must not be "console"')
    if (c.EMAIL_PROVIDER === 'console') problems.push('EMAIL_PROVIDER must not be "console"')
    if (c.FILE_STORAGE === 'local') problems.push('FILE_STORAGE must not be "local"')
    if (c.JWT_SECRET.startsWith('development-only')) problems.push('JWT_SECRET must be set')
    if (/^0+$/.test(c.ENCRYPTION_KEY)) problems.push('ENCRYPTION_KEY must be set')
    if (!c.WEB_ORIGIN.startsWith('https://') || !c.API_ORIGIN.startsWith('https://'))
      problems.push('WEB_ORIGIN and API_ORIGIN must use https')
  }
  if (problems.length) throw new Error(`Invalid configuration:\n- ${problems.join('\n- ')}`)
  return c
}

export const config = loadConfig(process.env)
export const isProduction = config.NODE_ENV === 'production'
