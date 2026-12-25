// Sends SMS and email. Without a real service, messages are only written to the terminal or log.
import nodemailer from 'nodemailer'
import { config } from '../config.ts'
import { logger } from '../lib/logger.ts'

/** Sends one SMS from a template registered with MSG91. */
async function msg91(phone: string, templateId: string, variables: Record<string, string>) {
  const response = await fetch('https://control.msg91.com/api/v5/flow', {
    method: 'POST',
    headers: { authkey: config.MSG91_AUTH_KEY!, 'content-type': 'application/json' },
    body: JSON.stringify({
      template_id: templateId,
      short_url: '0',
      recipients: [{ mobiles: `91${phone}`, ...variables }],
    }),
    signal: AbortSignal.timeout(10_000),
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
  config.EMAIL_PROVIDER === 'smtp' ? nodemailer.createTransport(config.SMTP_URL!) : undefined
/** Sends a plain-text email. */
export async function sendEmail(to: string, subject: string, text: string) {
  if (transport) await transport.sendMail({ from: config.EMAIL_FROM, to, subject, text })
  else if (config.NODE_ENV === 'development')
    // eslint-disable-next-line no-console
    console.log(`[test email] To ${to}: ${subject}\n${text}\n`)
}
