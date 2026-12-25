// A tiny stand-in for Redis, so the tests need nothing installed. It supports only the
// commands this app uses. Set TEST_REDIS_URL to run the same tests against a real Redis.
import { createServer, type AddressInfo, type Socket } from 'node:net'

const bulk = (value: Buffer | string) => {
  const b = Buffer.from(value)
  return Buffer.concat([Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n')])
}
const array = (...items: Buffer[]) => Buffer.concat([Buffer.from(`*${items.length}\r\n`), ...items])
const number = (n: number) => Buffer.from(`:${n}\r\n`)

/** Reads one command from the start of the buffer, or returns null if it has not all arrived. */
function readCommand(buffer: Buffer): { args: Buffer[]; rest: Buffer } | null {
  const line = (from: number) => {
    const end = buffer.indexOf('\r\n', from)
    return end < 0 ? null : { value: Number(buffer.toString('utf8', from + 1, end)), next: end + 2 }
  }
  const head = line(0)
  if (!head) return null
  let at = head.next
  const args: Buffer[] = []
  for (let i = 0; i < head.value; i++) {
    const size = line(at)
    if (!size || buffer.length < size.next + size.value + 2) return null
    args.push(buffer.subarray(size.next, size.next + size.value))
    at = size.next + size.value + 2
  }
  return { args, rest: buffer.subarray(at) }
}

export async function startRedisStandIn() {
  const data = new Map<string, Buffer>()
  const channels = new Map<Socket, Set<string>>()
  const patterns = new Map<Socket, Set<string>>()

  function run(socket: Socket, args: Buffer[]): Buffer {
    const [name = '', a = ''] = args.map(String)
    switch (name.toLowerCase()) {
      case 'get':
        return data.has(a) ? bulk(data.get(a)!) : Buffer.from('$-1\r\n')
      case 'set':
        data.set(a, args[2]!)
        return Buffer.from('+OK\r\n')
      case 'incr':
        data.set(a, Buffer.from(String(Number(data.get(a) ?? 0) + 1)))
        return number(Number(data.get(a)))
      case 'subscribe':
      case 'psubscribe': {
        const all = name.toLowerCase() === 'subscribe' ? channels : patterns
        const mine = all.get(socket) ?? new Set()
        all.set(socket, mine)
        return Buffer.concat(
          args.slice(1).map((c) => {
            mine.add(String(c))
            return array(bulk(name.toLowerCase()), bulk(c), number(mine.size))
          }),
        )
      }
      case 'publish': {
        let sent = 0
        for (const [s, names] of channels)
          if (names.has(a)) {
            s.write(array(bulk('message'), bulk(a), bulk(args[2]!)))
            sent += 1
          }
        for (const [s, names] of patterns)
          for (const p of names)
            if (a.startsWith(p.replace(/\*$/, '')))
              s.write(array(bulk('pmessage'), bulk(p), bulk(a), bulk(args[2]!)))
        return number(sent)
      }
      case 'info':
        return bulk('redis_version:7.2.0\r\nloading:0\r\n')
      case 'hello':
        return Buffer.from('-ERR unknown command\r\n')
      default:
        return Buffer.from('+OK\r\n')
    }
  }

  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    let waiting: Buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      waiting = Buffer.concat([waiting, chunk])
      for (let c = readCommand(waiting); c; c = readCommand(waiting)) {
        waiting = c.rest
        socket.write(run(socket, c.args))
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      sockets.delete(socket)
      channels.delete(socket)
      patterns.delete(socket)
    })
  })
  await new Promise<void>((r) => server.listen(0, r))
  return {
    url: `redis://localhost:${(server.address() as AddressInfo).port}`,
    stop: () => {
      for (const s of sockets) s.destroy()
      server.close()
    },
  }
}
