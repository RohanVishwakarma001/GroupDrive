// Saves a backup now, or restores one into an empty database.
//   npm run backup
//   npm run restore -- backup-day-3.bin
import { config } from '../src/config.ts'
import { closeDatabase, connectDatabase } from '../src/db.ts'
import { restoreBackup, runBackup } from '../src/services/backup.ts'

const [action, key] = process.argv.slice(2)
if (action !== 'backup' && !(action === 'restore' && key))
  throw new Error('Use "backup", or "restore" with a backup name')
if (!config.DATABASE_URL) throw new Error('Set DATABASE_URL to the database you want to use')
await connectDatabase()
try {
  console.log(action === 'backup' ? await runBackup() : await restoreBackup(key!))
} finally {
  await closeDatabase()
}
process.exit(0)
