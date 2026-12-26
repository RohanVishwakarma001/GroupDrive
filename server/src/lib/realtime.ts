// Live updates over Socket.IO.
import type { Server as HttpServer } from 'node:http'
import { createAdapter } from '@socket.io/redis-adapter'
import { eq } from 'drizzle-orm'
import { Server, type Socket } from 'socket.io'
import { config } from '../config.ts'
import { db } from '../db.ts'
import { userFromAccessToken } from '../services/auth.ts'
import { dealers } from '../schema.ts'
import { isId } from './ids.ts'
import { logger } from './logger.ts'
import { openPubSub } from './redis.ts'

let io: Server | undefined

/**
 * Live updates only tell clients that something changed. Clients then reload it through
 * the API, where access rules apply, so no private data is ever sent here.
 */
export function startRealtime(server: HttpServer): Server {
  io = new Server(server, {
    cors: { origin: config.WEB_ORIGIN, credentials: true },
    maxHttpBufferSize: 10_000,
    // With Redis, an event sent by one server reaches people connected to every other server
    ...(config.REDIS_URL ? { adapter: createAdapter(...openPubSub()) } : {}),
  })
  io.use((socket, next) => {
    const origin = socket.handshake.headers.origin
    if (origin && origin !== config.WEB_ORIGIN) return next(new Error('Origin not allowed'))
    next()
  })
  io.on('connection', (socket) => {
    socket.on('group:join', (groupId: unknown) => {
      if (isId(groupId) && socket.rooms.size < 20) void socket.join(`group:${groupId}`)
    })
    socket.on('group:leave', (groupId: unknown) => {
      if (typeof groupId === 'string') void socket.leave(`group:${groupId}`)
    })
    void linkUser(socket)
  })
  return io
}

/** Adds a logged-in connection to its private rooms: the user, plus the admin or dealer room for staff. */
async function linkUser(socket: Socket) {
  try {
    const token = /(?:^|;\s*)gd_access=([^;]+)/.exec(socket.handshake.headers.cookie ?? '')?.[1]
    const user = token ? (await userFromAccessToken(token))?.user : undefined
    socket.emit('hello', { signedIn: Boolean(user) })
    if (!user) return
    await socket.join(`user:${user.id}`)
    if (user.role === 'admin' || user.role === 'owner') await socket.join('admin')
    if (user.role === 'dealer') {
      const dealer = await db.query.dealers.findFirst({ where: eq(dealers.userId, user.id) })
      if (dealer) await socket.join(`dealer:${dealer.id}`)
    }
  } catch (error) {
    logger.warn({ err: error }, 'Live connection could not be linked to a user')
  }
}

/** Tells everyone in a room that something changed. Does nothing before the server has started. */
export function emit(room: string, event: string, data: object = {}): void {
  io?.to(room).emit(event, data)
}
/** Ends live access immediately, for example on logout or suspension. */
export function disconnectUser(userId: string): void {
  io?.in(`user:${userId}`).disconnectSockets(true)
}
