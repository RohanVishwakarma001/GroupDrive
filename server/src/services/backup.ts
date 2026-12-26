// Encrypted copies of the whole database, stored with the uploaded files.
// The database host keeps its own backups too; this is a second copy outside it.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { getTableName, sql } from 'drizzle-orm'
import { config } from '../config.ts'
import { db } from '../db.ts'
import { onJob } from '../lib/jobs.ts'
import { logger } from '../lib/logger.ts'
import { getFile, putFile } from '../providers/storage.ts'
import * as t from '../schema.ts'

/**
 * Every table worth keeping, with linked tables after the ones they point to.
 * Logins, codes, counters and timings are left out: they are useless or unsafe to bring back.
 */
export const BACKUP_TABLES = [
  t.users,
  t.files,
  t.brands,
  t.dealers,
  t.dealerBrands,
  t.dealerDocuments,
  t.cars,
  t.variants,
  t.inventory,
  t.interests,
  t.agreements,
  t.groups,
  t.members,
  t.groupEvents,
  t.invitations,
  t.quotes,
  t.quoteRevisions,
  t.payments,
  t.refunds,
  t.ledger,
  t.webhookEvents,
  t.orders,
  t.cases,
  t.reviews,
  t.notifications,
  t.audits,
  t.settings,
  t.jobs,
]
const encryptionKey = () => Buffer.from(config.ENCRYPTION_KEY, 'hex')
/** PostgreSQL writes and reads the rows itself, so no value is rounded or changed on the way. */
type Line = { table: string; row: string }

/**
 * Seven daily copies and four weekly ones. Each name is reused, so old copies are
 * replaced on their own and deleted accounts leave every backup within five weeks.
 */
export function backupKeys(now = new Date()): string[] {
  const day = Math.floor(now.getTime() / 86_400_000)
  const daily = `backup-day-${day % 7}.bin`
  return day % 7 === 0 ? [daily, `backup-week-${Math.floor(day / 7) % 4}.bin`] : [daily]
}

/** Reads every table as it was at one moment. */
const snapshot = () =>
  db.transaction(
    async (tx) => {
      const lines: string[] = []
      for (const table of BACKUP_TABLES) {
        const found = await tx.execute<{ row: string }>(
          sql`select to_jsonb(saved)::text as row from ${table} as saved`,
        )
        for (const { row } of found.rows)
          lines.push(JSON.stringify({ table: getTableName(table), row } satisfies Line))
      }
      return lines
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  )

/** Compresses and encrypts. The result holds the IV, the tag and the data. */
async function pack(lines: string[]): Promise<Buffer> {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const zipped = await promisify(gzip)(lines.join('\n'))
  const data = Buffer.concat([cipher.update(zipped), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data])
}
/** Reverses pack. Throws if the file was damaged or the encryption key is different. */
async function unpack(raw: Buffer): Promise<Line[]> {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  const zipped = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()])
  const content = (await promisify(gunzip)(zipped)).toString('utf8')
  return content ? content.split('\n').map((line) => JSON.parse(line) as Line) : []
}

/** Saves a backup, then reads it back to prove that it can be opened. */
export async function runBackup(keys = backupKeys()) {
  const lines = await snapshot()
  const file = await pack(lines)
  for (const key of keys) {
    await putFile(key, file, 'application/octet-stream')
    const found = (await unpack(await getFile(key))).length
    if (found !== lines.length) throw new Error(`Backup ${key} is incomplete`)
  }
  logger.info({ keys, rows: lines.length, bytes: file.length }, 'Backup saved')
  return { keys, rows: lines.length }
}

/** Fills an empty database from a backup. Refuses to touch a database that is in use. */
export async function restoreBackup(key: string) {
  const lines = await unpack(await getFile(key))
  const rowsOf = Map.groupBy(lines, (line) => line.table)
  const known = new Set<string>(BACKUP_TABLES.map((table) => getTableName(table)))
  for (const name of rowsOf.keys())
    if (!known.has(name)) throw new Error(`Unknown table in backup: ${name}`)
  // Everything is restored, or nothing is
  await db.transaction(async (tx) => {
    for (const table of BACKUP_TABLES)
      if (await tx.$count(table))
        throw new Error(`Restore needs an empty database, but ${getTableName(table)} has data`)
    for (const table of BACKUP_TABLES) {
      const rows = (rowsOf.get(getTableName(table)) ?? []).map((line) => line.row)
      for (let i = 0; i < rows.length; i += 1000) {
        const part = `[${rows.slice(i, i + 1000).join(',')}]`
        // Groups and quotes point at each other, so the winning quote is filled in afterwards
        const source =
          table === t.groups
            ? sql`(select jsonb_agg(item - 'winning_quote_id') from jsonb_array_elements(${part}::jsonb) as item)`
            : sql`${part}::jsonb`
        await tx.execute(
          sql`insert into ${table} select * from jsonb_populate_recordset(null::${table}, ${source})`,
        )
      }
    }
    const groups = `[${(rowsOf.get('groups') ?? []).map((line) => line.row).join(',')}]`
    await tx.execute(sql`
      update groups set winning_quote_id = saved.winning_quote_id
      from jsonb_populate_recordset(null::groups, ${groups}::jsonb) as saved
      where groups.id = saved.id and saved.winning_quote_id is not null`)
  })
  return { rows: lines.length }
}

// Queued once a day by index.ts
onJob('backup', async () => void (await runBackup()))
