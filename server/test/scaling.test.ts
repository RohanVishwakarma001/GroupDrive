// Tests for caching and for running several servers at once.
import { spawn, type ChildProcess } from 'node:child_process'
import mongoose from 'mongoose'
import { io as connect } from 'socket.io-client'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startRedisStandIn } from './redis-stand-in.ts'

// Settings are read once on import, so Redis must be running before the app is loaded
const standIn = process.env.TEST_REDIS_URL ? undefined : await startRedisStandIn()
const REDIS_URL = process.env.TEST_REDIS_URL ?? standIn!.url
process.env.REDIS_URL = REDIS_URL
const h = await import('./helpers.ts')
const { redis, closeRedis } = await import('../src/lib/redis.ts')
const { startRealtime } = await import('../src/lib/realtime.ts')
const { Car, GroupEvent } = await import('../src/models.ts')
const { sweepGroups } = await import('../src/services/groups.ts')

const PORT = 5097
let second: ChildProcess
let io: ReturnType<typeof startRealtime>

h.useDatabase()
beforeAll(async () => {
  // This process is server one. Server two is a real second copy of the API.
  io = startRealtime((await import('node:http')).createServer())
  const uri = (mongoose.connection.getClient() as unknown as { s: { url: string } }).s.url
  second = spawn(process.execPath, ['src/index.ts'], {
    env: { ...process.env, MONGODB_URI: uri, REDIS_URL, PORT: String(PORT) },
    stdio: 'inherit',
  })
  const ready = () =>
    fetch(`http://localhost:${PORT}/api/health`).then(
      (r) => r.ok,
      () => false,
    )
  await vi.waitUntil(ready, { timeout: 30_000, interval: 200 })
})
afterAll(async () => {
  second.kill()
  await io.close()
  closeRedis()
  standIn?.stop()
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const find = (cars: { id: string }[], id: string) => cars.find((c) => c.id === id) as any

describe('Several servers with Redis', () => {
  it('serves cars from the cache, and never shows old group numbers', async () => {
    const m = await h.market({ minBuyers: 3, maxBuyers: 3, tierSizes: [3] })
    const visitor = await h.client()
    await redis!.incr('gd:catalogue:generation')
    const before = (await visitor.get('/cars')).body.cars
    expect(find(before, m.car.id)).toMatchObject({ group: null, groupReady: true })

    // A direct database change is not noticed, which proves the second answer was cached
    await Car.updateOne({ _id: m.car._id }, { $set: { description: 'Changed directly' } })
    expect(find((await visitor.get('/cars')).body.cars, m.car.id).description).toBe('')

    // A real change is visible at once, on both servers
    const buyers = await h.newBuyers(2)
    await h.filledGroup(m, buyers)
    expect(find((await visitor.get('/cars')).body.cars, m.car.id).group.reservedCount).toBe(2)
    const other = await fetch(`http://localhost:${PORT}/api/v1/cars`)
    expect(
      find(((await other.json()) as { cars: { id: string }[] }).cars, m.car.id).group.reservedCount,
    ).toBe(2)
  })

  it('sends live updates to people connected to a different server', async () => {
    const m = await h.market({ minBuyers: 3, maxBuyers: 3, tierSizes: [3] })
    const buyers = await h.newBuyers(2)
    const id = await h.filledGroup(m, [buyers[0]!])
    const visitor = connect(`http://localhost:${PORT}`, { transports: ['websocket'] })
    const events: { id: string }[] = []
    visitor.on('group.changed', (e) => events.push(e))
    await new Promise<void>((r) => visitor.on('connect', () => r()))
    visitor.emit('group:join', id)
    await new Promise((r) => setTimeout(r, 300))
    await buyers[1]!.post(`/groups/${id}/join`, { variantId: m.variants[0]!.id }).expect(200)
    await expect.poll(() => events.length).toBeGreaterThan(0)
    expect(events[0]!.id).toBe(id)
    visitor.close()
  })

  it('moves a group on only once when servers check deadlines together', async () => {
    const m = await h.market({ minBuyers: 3, maxBuyers: 3, tierSizes: [3] })
    const id = await h.filledGroup(m, await h.newBuyers(1))
    const group = await h.loadGroup(id)
    group.phaseEndsAt = new Date(Date.now() - 1000)
    await group.save()
    await Promise.all([sweepGroups(), sweepGroups(), sweepGroups()])
    expect(await h.stateOf(id)).toBe('failed')
    expect(await GroupEvent.countDocuments({ group: id, to: 'failed' })).toBe(1)
  })

  it('keeps working when Redis stops', async () => {
    if (standIn) standIn.stop()
    else redis!.disconnect()
    const m = await h.market({ minBuyers: 3, maxBuyers: 3, tierSizes: [3] })
    const id = await h.filledGroup(m, await h.newBuyers(2)) // Also sends live events
    const cars = (await (await h.client()).get('/cars').expect(200)).body.cars
    expect(find(cars, m.car.id).group.id).toBe(id)
    await new Promise((r) => setTimeout(r, 1500))
    expect((await fetch(`http://localhost:${PORT}/api/v1/cars`)).status).toBe(200)
    expect(second.exitCode).toBeNull()
  })
})
