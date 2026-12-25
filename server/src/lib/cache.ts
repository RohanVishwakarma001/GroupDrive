// Caches public answers in Redis. Without Redis, every call simply loads fresh data.
import type { RequestHandler } from 'express'
import { redis } from './redis.ts'

/** Everything visitors see about cars, brands, open groups and deal rules. */
const PREFIX = 'gd:catalogue'
const GENERATION = `${PREFIX}:generation`

/**
 * Returns a saved answer, or loads and saves it. Never use this for private data.
 * The generation is read before loading, so data loaded just before a change
 * is saved under the old generation and is never served afterwards.
 */
export async function cached<T>(key: string, seconds: number, load: () => Promise<T>): Promise<T> {
  if (!redis) return load()
  let fullKey: string
  try {
    fullKey = `${PREFIX}:${(await redis.get(GENERATION)) ?? 0}:${key}`
    const saved = await redis.get(fullKey)
    if (saved) return JSON.parse(saved) as T
  } catch {
    return load()
  }
  const value = await load()
  await redis.set(fullKey, JSON.stringify(value), 'EX', seconds).catch(() => {})
  return value
}

/** Makes every saved answer out of date. If Redis is down, old answers still expire within seconds. */
export async function clearCache(): Promise<void> {
  await redis?.incr(GENERATION).catch(() => {})
}

/** Clears the cache after any successful staff change, before the reply is sent. */
export const clearCacheOnChange: RequestHandler = (req, res, next) => {
  if (req.method === 'GET') return next()
  const json = res.json.bind(res)
  res.json = (body) => {
    void clearCache().then(() => json(body))
    return res
  }
  next()
}
