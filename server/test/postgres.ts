// Starts one temporary PostgreSQL for all test files. Each file makes its own database in it.
// Set TEST_DATABASE_URL to use a PostgreSQL that is already running.
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { TestProject } from 'vitest/node'
import { startLocalPostgres } from '../src/local-postgres.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string
  }
}

/** Asks the operating system for a port nobody is using. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })

export default async function setup(project: TestProject) {
  if (process.env.TEST_DATABASE_URL) {
    project.provide('postgresUrl', process.env.TEST_DATABASE_URL)
    return
  }
  const folder = await mkdtemp(path.join(tmpdir(), 'groupdrive-test-'))
  const postgres = await startLocalPostgres(path.join(folder, 'data'), await freePort(), true)
  project.provide('postgresUrl', await postgres.database('postgres'))
  return async () => {
    await postgres.stop()
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
