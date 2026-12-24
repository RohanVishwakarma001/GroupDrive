import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import { api, API_URL, ApiError, refreshLogin } from './api.ts'
import type { User } from './types.ts'

/** Remembers only that someone logged in here, so visitors don't trigger pointless refresh requests. */
const FLAG = 'groupdrive-signed-in'

async function loadUser(): Promise<User | null> {
  let { user } = await api<{ user: User | null }>('/auth/me')
  if (!user && localStorage.getItem(FLAG)) {
    if (await refreshLogin()) ({ user } = await api<{ user: User | null }>('/auth/me'))
    if (!user) localStorage.removeItem(FLAG)
  }
  return user
}

export function useUser() {
  const query = useQuery({ queryKey: ['me'], queryFn: loadUser, staleTime: 5 * 60_000 })
  return { user: query.data ?? null, loading: query.isPending }
}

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
export const socket: Socket = io(API_URL || undefined, { withCredentials: true, autoConnect: false, reconnectionDelayMax: 20_000 })
export function reconnect() {
  socket.disconnect().connect()
}

/** Runs an action once at a time, keeps its error for display, and reloads what is on screen afterwards. */
export function useAction<A extends unknown[], R>(work: (...args: A) => Promise<R>) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const run = async (...args: A): Promise<R | undefined> => {
    if (busy) return undefined
    setBusy(true)
    setError(null)
    try {
      const result = await work(...args)
      void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' })
      return result
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, 'unknown', 'Something went wrong. Please try again.'))
      return undefined
    } finally {
      setBusy(false)
    }
  }
  return { run, busy, error, clear: useCallback(() => setError(null), []) }
}
