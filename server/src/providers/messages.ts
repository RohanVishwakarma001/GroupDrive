// Sends SMS and email. Without a real service, messages are only written to the terminal or log.
import nodemailer from 'nodemailer'
import { config } from '../config.ts'
import { breaker } from '../lib/breaker.ts'
import { logger } from '../lib/logger.ts'

const callSms = breaker('SMS')
// SMTP codes from 500 mean this one message was refused, not that the service is down
const callEmail = breaker('email', (error) => !(error?.responseCode >= 500))

/** Sends one SMS from a template registered with MSG91. */
async function msg91(phone: string, templateId: string, variables: Record<string, string>) {
  const response = await callSms(async () => {
    const r = await fetch('https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: { authkey: config.MSG91_AUTH_KEY!, 'content-type': 'application/json' },
      body: JSON.stringify({
        template_id: templateId,
        short_url: '0',
        recipients: [{ mobiles: `91${phone}`, ...variables }],
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (r.status >= 500) throw new Error(`SMS provider is down (${r.status})`)
    return r
  })
  const body = (await response.json().catch(() => ({}))) as { type?: string }
  if (!response.ok || body.type === 'error')
    throw new Error(`SMS provider refused the message (${response.status})`)
}

/** Sends a login code. */
export async function sendOtp(phone: string, code: string) {
  if (config.SMS_PROVIDER === 'msg91')
    return msg91(phone, config.MSG91_OTP_TEMPLATE!, { otp: code })
  // The logger hides codes, so the terminal is used directly. Development only.
  // eslint-disable-next-line no-console
  if (config.NODE_ENV === 'development') console.log(`[test SMS] Login code for ${phone}: ${code}`)
}

/** Sends an urgent reminder, such as "pay your token". */
export async function sendAlertSms(phone: string, text: string) {
  if (config.SMS_PROVIDER === 'msg91')
    return msg91(phone, config.MSG91_ALERT_TEMPLATE!, { message: text })
  logger.info(`[test SMS] ${text}`)
}

const transport =
  config.EMAIL_PROVIDER === 'smtp'
    ? nodemailer.createTransport({
        url: config.SMTP_URL!,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      })
    : undefined
/** Sends a plain-text email. */
export async function sendEmail(to: string, subject: string, text: string) {
  if (transport)
    await callEmail(() => transport.sendMail({ from: config.EMAIL_FROM, to, subject, text }))
  else if (config.NODE_ENV === 'development')
    // eslint-disable-next-line no-console
    console.log(`[test email] To ${to}: ${subject}\n${text}\n`)
}
