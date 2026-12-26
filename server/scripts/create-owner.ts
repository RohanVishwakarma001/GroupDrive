// Creates the first owner account and sends (or prints) its setup link.
import { eq } from 'drizzle-orm'
import { closeDatabase, connectDatabase, db } from '../src/db.ts'
import { config } from '../src/config.ts'
import { users } from '../src/schema.ts'
import { sendSetupLink } from '../src/services/auth.ts'

const [email, name] = process.argv.slice(2)
if (!email || !name)
  throw new Error('Usage: npm run create-owner --prefix server -- you@example.com "Your Name"')
await connectDatabase()
try {
  if (await db.$count(users, eq(users.role, 'owner'))) throw new Error('An owner already exists.')
  const [user] = await db
    .insert(users)
    .values({ role: 'owner', status: 'invited', email: email.trim().toLowerCase(), name })
    .returning()
  const link = await sendSetupLink(user!, 'invite')
  console.log(
    config.EMAIL_PROVIDER === 'console'
      ? `Open this link to finish: ${link}`
      : `A setup link was sent to ${email}.`,
  )
} finally {
  await closeDatabase()
}
