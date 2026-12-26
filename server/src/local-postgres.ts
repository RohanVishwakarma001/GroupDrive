// Runs a real PostgreSQL on this computer for development and tests, with nothing to install.
// The programs come from the embedded-postgres package. Production never loads this file.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import pg from 'pg'

const run = promisify(execFile)
/** Not a secret: the database only accepts connections from this computer. */
const PASSWORD = 'local-only'

/** Finds the PostgreSQL programs for this computer. */
async function programs(): Promise<{ initdb: string; pg_ctl: string }> {
  const system = process.platform === 'win32' ? 'windows' : process.platform
  return import(`@embedded-postgres/${system}-${process.arch}`)
}

/** Runs pg_ctl without sharing our output, because the database would keep it open. */
const control = (program: string, args: string[]) =>
  new Promise<boolean>((resolve, reject) => {
    spawn(program, args, { stdio: 'ignore', windowsHide: true })
      .on('error', reject)
      .on('exit', (code) => resolve(code === 0))
  })

/** Starts the database kept in a folder, creating it on first use. */
export async function startLocalPostgres(folder: string, port = 5433, fast = false) {
  const { initdb, pg_ctl } = await programs()
  if (!existsSync(path.join(folder, 'PG_VERSION'))) {
    await mkdir(path.dirname(folder), { recursive: true })
    const passwordFile = `${folder}.password`
    await writeFile(passwordFile, PASSWORD)
    try {
      await run(initdb, [
        `--pgdata=${folder}`,
        '--username=postgres',
        '--auth=scram-sha-256',
        `--pwfile=${passwordFile}`,
        '--encoding=UTF8',
        '--locale=C',
        // The same sorting and capital-letter rules on every operating system
        '--locale-provider=builtin',
        '--builtin-locale=C.UTF-8',
      ])
    } finally {
      await rm(passwordFile, { force: true })
    }
  }
  // It may still be running if the API was stopped suddenly, for example by --watch
  if (!(await control(pg_ctl, ['status', '-D', folder]))) {
    const options = [`-p ${port}`, '-c listen_addresses=127.0.0.1', '-c unix_socket_directories=']
    // Tests throw their data away, so they do not need to wait for the disk
    if (fast) options.push('-c fsync=off -c synchronous_commit=off -c full_page_writes=off')
    const log = path.join(folder, 'server.log')
    if (!(await control(pg_ctl, ['start', '-w', '-D', folder, '-l', log, '-o', options.join(' ')])))
      throw new Error(`PostgreSQL did not start:\n${await readFile(log, 'utf8').catch(() => '')}`)
  }

  const urlFor = (name: string) => `postgres://postgres:${PASSWORD}@127.0.0.1:${port}/${name}`
  /** Is another program, such as the API or a script, using this database right now? */
  const inUse = async () => {
    const client = new pg.Client({ connectionString: urlFor('postgres') })
    await client.connect()
    try {
      const others = await client.query(
        `select 1 from pg_stat_activity
         where backend_type = 'client backend' and pid <> pg_backend_pid()`,
      )
      return Boolean(others.rowCount)
    } finally {
      await client.end()
    }
  }
  return {
    /** Returns the address of a database, creating it if needed. */
    async database(name: string) {
      const client = new pg.Client({ connectionString: urlFor('postgres') })
      await client.connect()
      try {
        const found = await client.query('select 1 from pg_database where datname = $1', [name])
        if (!found.rowCount) await client.query(`create database ${client.escapeIdentifier(name)}`)
      } finally {
        await client.end()
      }
      return urlFor(name)
    },
    /** Stops the database, unless another program still needs it. */
    async stop() {
      if (fast || !(await inUse()))
        await control(pg_ctl, ['stop', '-w', '-m', 'fast', '-D', folder])
    },
  }
}
