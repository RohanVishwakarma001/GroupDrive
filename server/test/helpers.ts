// Shared tools for the tests.
import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, inject } from 'vitest'
import request from 'supertest'
import { app } from '../src/app.ts'
import { closeDatabase, connectDatabase, db } from '../src/db.ts'
import { currentStep, encrypt, totpAt } from '../src/lib/crypto.ts'
import { drainJobs } from '../src/lib/jobs.ts'
import { DEFAULT_RULES, type DealRules } from '../../shared/rules.ts'
import { signedTestWebhook } from '../src/providers/payments.ts'
import {
  agreements,
  brands,
  cars,
  dealerBrands,
  dealers,
  files,
  groups,
  settings,
  users,
  variants,
  type Dealer,
  type User,
} from '../src/schema.ts'
import { startSession } from '../src/services/auth.ts'
import { advanceGroup } from '../src/services/groups.ts'

/** The authenticator secret of every test staff account. */
export const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
let phone = 9_000_000_000
let serial = 0

/** Gives a test file its own temporary database, and returns its address. */
export function useDatabase() {
  const name = `test_${randomBytes(8).toString('hex')}`
  const url = new URL(inject('postgresUrl'))
  url.pathname = name
  const run = async (command: string) => {
    const server = new pg.Client({ connectionString: inject('postgresUrl') })
    await server.connect()
    await server.query(command).finally(() => server.end())
  }
  beforeAll(async () => {
    await run(`create database ${name}`)
    await connectDatabase(url.href)
  })
  afterAll(async () => {
    await closeDatabase()
    await run(`drop database ${name} with (force)`)
  })
  return url.href
}

/** Sends requests to the API as a user, or as a visitor. */
export async function client(user?: User) {
  const cookie = user ? `gd_access=${(await startSession(user)).access}` : ''
  const send = (
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    body?: object,
  ) => {
    const r = request(app)[method](`/api/v1${path}`).set('x-groupdrive', '1').set('cookie', cookie)
    return body ? r.send(body) : r
  }
  return {
    user: user!,
    get: (p: string) => send('get', p),
    post: (p: string, b: object = {}) => send('post', p, b),
    put: (p: string, b: object) => send('put', p, b),
    patch: (p: string, b: object) => send('patch', p, b),
    delete: (p: string) => send('delete', p),
  }
}
export type Client = Awaited<ReturnType<typeof client>>

const addUser = async (values: typeof users.$inferInsert) =>
  (await db.insert(users).values(values).returning())[0]!
/** A logged-in buyer with a complete profile. */
export const newBuyer = async () =>
  client(
    await addUser({
      role: 'buyer',
      name: `Buyer ${++serial}`,
      phone: String(phone++),
      adultConfirmedAt: new Date(),
      termsAcceptedAt: new Date(),
    }),
  )
export const newBuyers = (n: number) => Promise.all(Array.from({ length: n }, newBuyer))
/** A logged-in dealer, admin or owner. */
export const newStaff = async (role: 'owner' | 'admin' | 'dealer') =>
  client(
    await addUser({
      role,
      name: role,
      email: `${role}${++serial}@test.local`,
      totpSecret: encrypt(SECRET),
      totpEnabled: true,
    }),
  )
/** Allows the same code to be used again within a test. */
export const freshCode = async (user: User) => {
  await db.update(users).set({ totpLastStep: 0 }).where(eq(users.id, user.id))
  return totpAt(SECRET, currentStep())
}

/** A car with two variants and dealers who are ready to quote. */
export async function market(rules: Partial<DealRules> = {}, dealerCount = 3) {
  const n = ++serial
  const value = { ...DEFAULT_RULES, ...rules }
  await db
    .insert(settings)
    .values({ key: 'rules', value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
  const [brand] = await db
    .insert(brands)
    .values({ name: `Brand ${n}`, slug: `brand-${n}` })
    .returning()
  const [added] = await db
    .insert(cars)
    .values({ brandId: brand!.id, name: `Car ${n}`, slug: `car-${n}`, body: 'suv' })
    .returning()
  const car = added!
  const versions = await db
    .insert(variants)
    .values([
      {
        carId: car.id,
        name: 'Base',
        fuel: 'petrol',
        gearbox: 'manual',
        exShowroomPaise: 100_000_000,
        colours: ['White'],
      },
      {
        carId: car.id,
        name: 'Top',
        fuel: 'petrol',
        gearbox: 'automatic',
        exShowroomPaise: 150_000_000,
        colours: ['White', 'Red'],
      },
    ])
    .returning()
  const sellers: (Client & { dealer: Dealer })[] = []
  for (let i = 0; i < dealerCount; i++) {
    const c = await newStaff('dealer')
    const [dealer] = await db
      .insert(dealers)
      .values({
        userId: c.user.id,
        legalName: `Dealer ${n}-${i}`,
        gstin: `GST${n}-${i}`,
        phone: '01350000000',
        status: 'verified',
        vendorId: `v${n}-${i}`,
        vendorApproved: true,
      })
      .returning()
    await db.insert(dealerBrands).values({ dealerId: dealer!.id, brandId: brand!.id })
    sellers.push({ ...c, dealer: dealer! })
  }
  const sizes = rules.tierSizes ?? DEFAULT_RULES.tierSizes
  await db.insert(agreements).values({
    dealerId: sellers[0]!.dealer.id,
    carId: car.id,
    status: 'accepted',
    validUntil: new Date(Date.now() + 86_400_000 * 30),
    minimums: versions.map((v) => ({
      variantId: v.id,
      tiers: sizes.map((size, i) => ({ size, discountPaise: 1_000_000 * (i + 1) })),
    })),
  })
  return { car, variants: versions, dealers: sellers, sizes }
}
export type Market = Awaited<ReturnType<typeof market>>

/** Pays a token through the test gateway. */
export async function pay(buyer: Client, groupId: string) {
  const started = await buyer.post(`/groups/${groupId}/token`)
  if (started.status !== 200) throw new Error(`Payment refused: ${JSON.stringify(started.body)}`)
  const orderId = started.body.checkout.path.split('/').pop() as string
  const webhook = signedTestWebhook(orderId, 500_000, true)
  await sendWebhook(webhook)
  return { orderId, webhook }
}
/** Sends a gateway message and runs the jobs it creates. */
export async function sendWebhook(w: { body: Buffer; headers: Record<string, string> }) {
  const res = await request(app)
    .post('/api/v1/webhooks/payments')
    .set(w.headers)
    .send(w.body.toString())
  await drainJobs()
  return res
}

/** Starts a group and fills it. Buyers alternate between the two variants. */
export async function filledGroup(m: Market, buyers: Client[]) {
  const created = await buyers[0]!.post('/groups', {
    carId: m.car.id,
    variantId: m.variants[0]!.id,
  })
  if (created.status !== 201) throw new Error(JSON.stringify(created.body))
  const id = created.body.id as string
  for (const [i, buyer] of buyers.entries())
    if (i > 0)
      await buyer.post(`/groups/${id}/join`, { variantId: m.variants[i % 2]!.id }).expect(200)
  return id
}
/** Fills a group, pays every token and opens bidding. */
export async function toBidding(m: Market, buyers: Client[]) {
  const id = await filledGroup(m, buyers)
  for (const b of buyers) await pay(b, id)
  if ((await stateOf(id)) !== 'bidding') await advanceGroup(id, true)
  return id
}
/** A valid quote. A higher extraPaise gives a bigger discount. */
export const quoteBody = (m: Market, extraPaise = 0, sizes = [10]) => ({
  deliveryDays: 20,
  lines: m.variants.map((v) => ({
    variantId: v.id,
    exShowroomPaise: v.exShowroomPaise,
    rtoPaise: 8_000_000,
    insurancePaise: 4_000_000,
    otherPaise: 0,
    tiers: sizes.map((size, i) => ({ size, discountPaise: 1_000_000 * (i + 1) + extraPaise })),
  })),
})
export const loadGroup = async (id: string) =>
  (await db.query.groups.findFirst({ where: eq(groups.id, id) }))!
export const stateOf = async (id: string) => (await loadGroup(id)).state
/** Ends the current stage now. */
export const advance = (id: string) => advanceGroup(id, true)
/** A saved file that can be used as a receipt. */
export const receiptFile = async (user: User) => {
  const [file] = await db
    .insert(files)
    .values({ key: `k${++serial}`, contentType: 'application/pdf', uploadedById: user.id })
    .returning()
  return file!.id
}
export { drainJobs }
