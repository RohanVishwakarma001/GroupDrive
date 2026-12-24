import type { Server as HttpServer } from 'node:http'
import { Server } from 'socket.io'
import { config } from '../config.ts'
import { userFromAccessToken } from '../services/auth.ts'
import { Dealer } from '../models.ts'
import { logger } from './logger.ts'

let io: Server | undefined

/**
 * Live updates only tell clients that something changed. Clients then reload it through
 * the API, where access rules apply, so no private data is ever sent here.
 */
export function startRealtime(server: HttpServer): Server {
  io = new Server(server, { cors: { origin: config.WEB_ORIGIN, credentials: true }, maxHttpBufferSize: 10_000 })
  io.use(async (socket, next) => {
    const origin = socket.handshake.headers.origin
    if (origin && origin !== config.WEB_ORIGIN) return next(new Error('Origin not allowed'))
    next()
  })
  io.on('connection', async (socket) => {
    socket.on('group:join', (groupId: unknown) => {
      if (typeof groupId === 'string' && /^[0-9a-f]{24}$/.test(groupId) && socket.rooms.size < 20) void socket.join(`group:${groupId}`)
    })
    socket.on('group:leave', (groupId: unknown) => {
      if (typeof groupId === 'string') void socket.leave(`group:${groupId}`)
    })
    try {
      const token = /(?:^|;\s*)gd_access=([^;]+)/.exec(socket.handshake.headers.cookie ?? '')?.[1]
      const user = token ? (await userFromAccessToken(token))?.user : undefined
      socket.emit('hello', { signedIn: Boolean(user) })
      if (!user) return
      await socket.join(`user:${user.id}`)
      if (user.role === 'admin' || user.role === 'owner') await socket.join('admin')
      if (user.role === 'dealer') {
        const dealer = await Dealer.findOne({ user: user._id })
        if (dealer) await socket.join(`dealer:${dealer.id}`)
      }
    } catch (error) {
      logger.warn({ err: error }, 'Live connection could not be linked to a user')
    }
  })
  return io
}

export function emit(room: string, event: string, data: object = {}): void {
  io?.to(room).emit(event, data)
}
/** Ends live access immediately, for example on logout or suspension. */
export function disconnectUser(userId: string): void {
  io?.in(`user:${userId}`).disconnectSockets(true)
}
