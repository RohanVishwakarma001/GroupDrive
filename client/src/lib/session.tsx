// Who is logged in, the live connection, and running actions.
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import { api, API_URL, ApiError, refreshLogin } from './api.ts'
import type { User } from './types.ts'

/** Remembers only that someone logged in here, so visitors don't trigger pointless refresh requests. */
const FLAG = 'groupdrive-signed-in'

/** Asks the API who is logged in, renewing the login if it has expired. */
async function loadUser(): Promise<User | null> {
  let { user } = await api<{ user: User | null }>('/auth/me')
  if (!user && localStorage.getItem(FLAG)) {
    if (await refreshLogin()) ({ user } = await api<{ user: User | null }>('/auth/me'))
    if (!user) localStorage.removeItem(FLAG)
  }
  return user
}

/** The current user, or null for a visitor. */
export function useUser() {
  const query = useQuery({ queryKey: ['me'], queryFn: loadUser, staleTime: 5 * 60_000 })
  return { user: query.data ?? null, loading: query.isPending }
}

/** Updates the page after logging in or out. Old data is cleared so accounts never mix. */
export function useLogin() {
  const client = useQueryClient()
  return {
    signedIn(user: User) {
      localStorage.setItem(FLAG, '1')
      client.clear()
      client.setQueryData(['me'], user)
      reconnect()
    },
    async signOut() {
      await api('/auth/logout', 'POST').catch(() => {})
      localStorage.removeItem(FLAG)
      client.clear()
      client.setQueryData(['me'], null)
      reconnect()
    },
  }
}

// ---------- Live updates ----------
/** The live connection. LiveUpdates opens it. */
export const socket: Socket = io(API_URL || undefined, {
  withCredentials: true,
  autoConnect: false,
  // One steady connection, so it works through a load balancer with any number of servers
  transports: ['websocket'],
  reconnectionDelayMax: 20_000,
})
/** Reconnects so the server sees the new login. */
export function reconnect() {
  socket.disconnect().connect()
}

/** Shows the expected result before the server answers. Only for small changes that are easy to undo. */
interface Optimistic<A extends unknown[]> {
  /** Which saved data to change. */
  key: QueryKey
  // Each caller knows the shape of its own data
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  update: (data: any, ...args: A) => unknown
}

/**
 * Runs an action once at a time, keeps its error for display, and reloads what is on screen
 * afterwards. With `optimistic`, the screen changes at once and is put back if the action fails.
 */
export function useAction<A extends unknown[], R>(
  work: (...args: A) => Promise<R>,
  optimistic?: Optimistic<A>,
) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const run = async (...args: A): Promise<R | undefined> => {
    if (busy) return undefined
    setBusy(true)
    setError(null)
    let before: [QueryKey, unknown][] = []
    if (optimistic) {
      const queryKey = optimistic.key
      // A reload already under way would overwrite the change with old data
      await client.cancelQueries({ queryKey })
      before = client.getQueriesData({ queryKey })
      client.setQueriesData({ queryKey }, (data: unknown) =>
        data ? optimistic.update(data, ...args) : data,
      )
    }
    try {
      const result = await work(...args)
      void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' })
      return result
    } catch (e) {
      for (const [key, data] of before) client.setQueryData(key, data)
      setError(
        e instanceof ApiError
          ? e
          : new ApiError(0, 'unknown', 'Something went wrong. Please try again.'),
      )
      return undefined
    } finally {
      setBusy(false)
    }
  }
  return { run, busy, error, clear: useCallback(() => setError(null), []) }
}
