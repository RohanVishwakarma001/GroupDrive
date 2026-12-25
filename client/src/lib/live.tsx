// Keeps pages up to date without reloading.
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { refreshLogin } from './api.ts'
import { reconnect, socket, useUser } from './session.tsx'

/** Groups on screen, and how many parts of the page are watching each one. */
const joined = new Map<string, number>()

/** Mounted once. Live messages only say what changed; the data is always reloaded through the API. */
export function LiveUpdates() {
  const client = useQueryClient()
  const { user } = useUser()
  const signedIn = Boolean(user)
  useEffect(() => {
    const reload = (...keys: string[][]) =>
      keys.forEach((queryKey) => void client.invalidateQueries({ queryKey }))
    let retried = false
    const handlers: Record<string, (data: { id: string }) => void> = {
      'group.changed': ({ id }) => reload(['group', id], ['groups'], ['cars'], ['account']),
      'notification.new': () => reload(['notifications'], ['account'], ['dealer']),
      'payment.changed': () => reload(['payment'], ['group'], ['account'], ['order']),
      'order.changed': () => reload(['order'], ['account'], ['dealer']),
      'auction.changed': () => reload(['dealer']),
      'ops.changed': () => reload(['admin']),
    }
    const onConnect = () => {
      for (const id of joined.keys()) socket.emit('group:join', id)
      // Anything may have changed while the connection was down.
      void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' })
    }
    // The server says whether it recognised the login; if the short login expired, renew it and connect again.
    const onHello = async ({ signedIn: known }: { signedIn: boolean }) => {
      if (known) retried = false
      else if (signedIn && !retried) {
        retried = true
        if (await refreshLogin()) reconnect()
      }
    }
    for (const [name, handler] of Object.entries(handlers)) socket.on(name, handler)
    socket.on('connect', onConnect)
    socket.on('hello', onHello)
    socket.connect()
    return () => {
      for (const [name, handler] of Object.entries(handlers)) socket.off(name, handler)
      socket.off('connect', onConnect)
      socket.off('hello', onHello)
    }
  }, [client, signedIn])
  return null
}

/** Whether live updates are working right now. */
export function useConnected() {
  const [connected, setConnected] = useState(socket.connected)
  useEffect(() => {
    const update = () => setConnected(socket.connected)
    socket.on('connect', update)
    socket.on('disconnect', update)
    update()
    return () => {
      socket.off('connect', update)
      socket.off('disconnect', update)
    }
  }, [])
  return connected
}

/** Follows one group while a component is on screen. */
export function useGroupRoom(id: string) {
  useEffect(() => {
    joined.set(id, (joined.get(id) ?? 0) + 1)
    if (socket.connected) socket.emit('group:join', id)
    return () => {
      const left = (joined.get(id) ?? 1) - 1
      if (left) return void joined.set(id, left)
      joined.delete(id)
      socket.emit('group:leave', id)
    }
  }, [id])
}
