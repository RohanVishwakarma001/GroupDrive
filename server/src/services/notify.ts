// In-app alerts, email, SMS and the activity log.
import type { ClientSession } from 'mongoose'
import { config } from '../config.ts'
import { enqueueMany, onJob } from '../lib/jobs.ts'
import { emit } from '../lib/realtime.ts'
import { Audit, Notification, User, type UserDoc } from '../models.ts'
import { sendAlertSms, sendEmail } from '../providers/messages.ts'

/** The current transaction, plus a way to run work after it is saved. */
export interface Tx {
  session: ClientSession
  after: (fn: () => unknown) => void
}
interface Message {
  /** Same key, same message: repeats are ignored. */
  key: string
  title: string
  body?: string
  link?: string
  /** For actions that expire. */
  sms?: boolean
}

/** Saves an alert with the change that caused it. Email and SMS go out later as jobs. */
export async function notify(tx: Tx, userIds: { toString(): string }[], message: Message) {
  const people = await User.find(
    { _id: { $in: userIds.map(String) }, status: { $ne: 'deleted' } },
    '_id',
  ).session(tx.session)
  if (!people.length) return
  const alerts = people.map((user) => ({
    user: user.id as string,
    dedupeKey: `${message.key}:${user.id}`,
  }))
  const { title, body = '', link } = message
  const result = await Notification.bulkWrite(
    alerts.map(({ user, dedupeKey }) => ({
      updateOne: {
        filter: { dedupeKey },
        update: { $setOnInsert: { user, title, body, link, dedupeKey } },
        upsert: true,
      },
    })),
    { session: tx.session },
  )
  // Only people who did not already have this alert get an email or SMS
  const added = alerts.filter((_, i) => i in result.upsertedIds)
  const jobs = (type: string) =>
    added.map(({ user, dedupeKey }) => ({
      key: `${type}:${dedupeKey}`,
      data: { userId: user, title, body, link: link ?? '' },
    }))
  await enqueueMany('email', jobs('email'), tx.session)
  if (message.sms) await enqueueMany('sms', jobs('sms'), tx.session)
  tx.after(() => added.forEach(({ user }) => emit(`user:${user}`, 'notification.new')))
}

/** Sends an alert to every active admin and owner. */
export async function notifyAdmins(tx: Tx, message: Message) {
  const admins = await User.find(
    { role: { $in: ['admin', 'owner'] }, status: 'active' },
    '_id',
  ).session(tx.session)
  await notify(
    tx,
    admins.map((a) => a._id),
    message,
  )
  tx.after(() => emit('admin', 'ops.changed'))
}

// Skips anyone without an email address or an active account
onJob('email', async ({ userId, title, body, link }) => {
  const user = await User.findById(userId)
  if (!user?.email || user.status !== 'active') return
  await sendEmail(user.email, title!, `${body}\n\n${link ? config.WEB_ORIGIN + link : ''}`.trim())
})
// Only for alerts marked as urgent
onJob('sms', async ({ userId, title }) => {
  const user = await User.findById(userId)
  if (user?.phone && user.status === 'active') await sendAlertSms(user.phone, title!)
})

/** Records who did what, for sensitive admin actions. */
export async function audit(
  actor: Pick<UserDoc, '_id'> | null,
  action: string,
  target?: string,
  details?: unknown,
  session?: ClientSession,
) {
  await Audit.create([{ actor: actor?._id, action, target, details }], { session })
}
