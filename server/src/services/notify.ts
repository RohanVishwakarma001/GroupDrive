// In-app alerts, email, SMS and the activity log.
import { and, eq, inArray, ne } from 'drizzle-orm'
import { config } from '../config.ts'
import { db, type Db, type Tx } from '../db.ts'
import { enqueueMany, onJob } from '../lib/jobs.ts'
import { emit } from '../lib/realtime.ts'
import { sendAlertSms, sendEmail } from '../providers/messages.ts'
import { audits, notifications, users, type User } from '../schema.ts'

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
export async function notify(tx: Tx, userIds: string[], message: Message) {
  if (!userIds.length) return
  const people = await tx.db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, userIds), ne(users.status, 'deleted')))
    .orderBy(users.id)
  if (!people.length) return
  const { title, body = '', link } = message
  // Only people who did not already have this alert are returned, and get an email or SMS
  const added = await tx.db
    .insert(notifications)
    .values(
      people.map(({ id }) => ({
        userId: id,
        title,
        body,
        link,
        dedupeKey: `${message.key}:${id}`,
      })),
    )
    .onConflictDoNothing()
    .returning({ userId: notifications.userId, dedupeKey: notifications.dedupeKey })
  const jobs = (type: string) =>
    added.map(({ userId, dedupeKey }) => ({
      key: `${type}:${dedupeKey}`,
      data: { userId, title, body, link: link ?? '' },
    }))
  await enqueueMany('email', jobs('email'), tx.db)
  if (message.sms) await enqueueMany('sms', jobs('sms'), tx.db)
  tx.after(() => added.forEach(({ userId }) => emit(`user:${userId}`, 'notification.new')))
}

/** Sends an alert to every active admin and owner. */
export async function notifyAdmins(tx: Tx, message: Message) {
  const admins = await tx.db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.role, ['admin', 'owner']), eq(users.status, 'active')))
  await notify(
    tx,
    admins.map((a) => a.id),
    message,
  )
  tx.after(() => emit('admin', 'ops.changed'))
}

const findUser = (id: string) => db.query.users.findFirst({ where: eq(users.id, id) })
// Skips anyone without an email address or an active account
onJob('email', async ({ userId, title, body, link }) => {
  const user = await findUser(userId!)
  if (!user?.email || user.status !== 'active') return
  await sendEmail(user.email, title!, `${body}\n\n${link ? config.WEB_ORIGIN + link : ''}`.trim())
})
// Only for alerts marked as urgent
onJob('sms', async ({ userId, title }) => {
  const user = await findUser(userId!)
  if (user?.phone && user.status === 'active') await sendAlertSms(user.phone, title!)
})

/** Records who did what, for sensitive admin actions. */
export async function audit(
  actor: Pick<User, 'id'> | null,
  action: string,
  target?: string,
  details?: unknown,
  on: Db = db,
) {
  await on.insert(audits).values({ actorId: actor?.id, action, target, details })
}
