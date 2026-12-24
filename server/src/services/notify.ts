import type { ClientSession } from 'mongoose'
import { config } from '../config.ts'
import { enqueue, onJob } from '../lib/jobs.ts'
import { emit } from '../lib/realtime.ts'
import { Audit, Notification, User, type UserDoc } from '../models.ts'
import { sendAlertSms, sendEmail } from '../providers/messages.ts'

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

export async function notify(tx: Tx, userIds: { toString(): string }[], message: Message) {
  for (const userId of userIds) {
    if (!(await User.exists({ _id: String(userId), status: { $ne: 'deleted' } }).session(tx.session))) continue
    const dedupeKey = `${message.key}:${userId}`
    const result = await Notification.updateOne(
      { dedupeKey },
      { $setOnInsert: { user: String(userId), title: message.title, body: message.body ?? '', link: message.link, dedupeKey } },
      { upsert: true, session: tx.session },
    )
    if (!result.upsertedCount) continue
    const data = { userId: String(userId), title: message.title, body: message.body ?? '', link: message.link ?? '' }
    await enqueue('email', `email:${dedupeKey}`, data, { session: tx.session })
    if (message.sms) await enqueue('sms', `sms:${dedupeKey}`, data, { session: tx.session })
    tx.after(() => emit(`user:${userId}`, 'notification.new'))
  }
}

export async function notifyAdmins(tx: Tx, message: Message) {
  const admins = await User.find({ role: { $in: ['admin', 'owner'] }, status: 'active' }, '_id').session(tx.session)
  await notify(tx, admins.map((a) => a._id), message)
  tx.after(() => emit('admin', 'ops.changed'))
}

onJob('email', async ({ userId, title, body, link }) => {
  const user = await User.findById(userId)
  if (!user?.email || user.status !== 'active') return
  await sendEmail(user.email, title!, `${body}\n\n${link ? config.WEB_ORIGIN + link : ''}`.trim())
})
onJob('sms', async ({ userId, title }) => {
  const user = await User.findById(userId)
  if (user?.phone && user.status === 'active') await sendAlertSms(user.phone, title!)
})

export async function audit(actor: Pick<UserDoc, '_id'> | null, action: string, target?: string, details?: unknown, session?: ClientSession) {
  await Audit.create([{ actor: actor?._id, action, target, details }], { session })
}
