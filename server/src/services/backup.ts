// Encrypted copies of the whole database, stored with the uploaded files.
// MongoDB Atlas takes its own snapshots too; this is a second copy outside the database host.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import mongoose from 'mongoose'
import { config } from '../config.ts'
import { onJob } from '../lib/jobs.ts'
import { logger } from '../lib/logger.ts'
import { getFile, putFile } from '../providers/storage.ts'

const { EJSON } = mongoose.mongo.BSON
/** Short-lived records that are useless or unsafe to bring back. */
const SKIP = new Set(['Session', 'Otp', 'Rate', 'Idempotency', 'Metric'])
const encryptionKey = () => Buffer.from(config.ENCRYPTION_KEY, 'hex')

type Row = { c: string; d: Record<string, unknown> }

/**
 * Seven daily copies and four weekly ones. Each name is reused, so old copies are
 * replaced on their own and deleted accounts leave every backup within five weeks.
 */
export function backupKeys(now = new Date()): string[] {
  const day = Math.floor(now.getTime() / 86_400_000)
  const daily = `backup-day-${day % 7}.bin`
  return day % 7 === 0 ? [daily, `backup-week-${Math.floor(day / 7) % 4}.bin`] : [daily]
}

/** Reads every collection as it was at one moment. EJSON keeps dates and IDs exact. */
async function snapshot(): Promise<string[]> {
  const session = await mongoose.startSession()
  const lines: string[] = []
  try {
    session.startTransaction({ readConcern: { level: 'snapshot' } })
    for (const model of Object.values(mongoose.models)) {
      if (SKIP.has(model.modelName)) continue
      for await (const d of model.collection.find({}, { session }))
        lines.push(EJSON.stringify({ c: model.modelName, d }, { relaxed: false }))
    }
    await session.commitTransaction()
    return lines
  } finally {
    await session.endSession()
  }
}

/** Compresses and encrypts. The result holds the IV, the tag and the data. */
async function pack(lines: string[]): Promise<Buffer> {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const zipped = await promisify(gzip)(lines.join('\n'))
  const data = Buffer.concat([cipher.update(zipped), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data])
}
/** Reverses pack. Throws if the file was damaged or the encryption key is different. */
async function unpack(raw: Buffer): Promise<Row[]> {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  const zipped = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()])
  const content = (await promisify(gunzip)(zipped)).toString('utf8')
  return content ? content.split('\n').map((line) => EJSON.parse(line, { relaxed: false })) : []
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
  logger.info({ keys, documents: lines.length, bytes: file.length }, 'Backup saved')
  return { keys, documents: lines.length }
}

/** Fills an empty database from a backup. Refuses to touch a database that is in use. */
export async function restoreBackup(key: string) {
  for (const model of Object.values(mongoose.models))
    if (await model.collection.findOne({}))
      throw new Error(`Restore needs an empty database, but ${model.modelName} has data`)
  const rows = await unpack(await getFile(key))
  const groups = Map.groupBy(rows, (row) => row.c)
  for (const [name, found] of groups) {
    const model = mongoose.models[name]
    if (!model) throw new Error(`Unknown collection in backup: ${name}`)
    for (let i = 0; i < found.length; i += 1000)
      await model.collection.insertMany(found.slice(i, i + 1000).map((row) => row.d) as never[])
  }
  return { documents: rows.length }
}

// Queued once a day by index.ts
onJob('backup', async () => void (await runBackup()))
