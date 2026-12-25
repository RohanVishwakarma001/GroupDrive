// Circuit breakers. When an outside service keeps failing, we stop calling it for a while,
// so buyers get a quick answer and the service has time to recover.
import { AppError } from './errors.ts'
import { logger } from './logger.ts'

/** Thrown without calling the service while it is resting. Background jobs try again later. */
export class ServiceDown extends AppError {
  retryInMs: number
  constructor(name: string, retryInMs: number) {
    super(503, 'service_down', `Our ${name} service is not responding. Please try again shortly.`)
    this.retryInMs = retryInMs
  }
}

const states = new Map<string, () => 'working' | 'resting'>()
/** The current state of each service, for the admin System page. */
export const breakerStates = () =>
  Object.fromEntries([...states].map(([name, state]) => [name, state()]))

/**
 * Wraps calls to one service. After `failures` outages in a row it rests for `restMs`,
 * then lets a single call through to see whether the service is back.
 * `isOutage` separates a service that is down from one that correctly refused a request.
 */
export function breaker(
  name: string,
  isOutage: (error: any) => boolean = () => true,
  { failures = 5, restMs = 30_000 } = {},
) {
  let failed = 0
  let restUntil = 0
  states.set(name, () => (failed >= failures ? 'resting' : 'working'))
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (failed >= failures) {
      const wait = restUntil - Date.now()
      if (wait > 0) throw new ServiceDown(name, wait)
      restUntil = Date.now() + restMs // Other callers keep waiting while this one tries.
    }
    try {
      const result = await work()
      failed = 0
      return result
    } catch (error) {
      if (!isOutage(error)) failed = 0
      else if (++failed >= failures) {
        restUntil = Date.now() + restMs
        logger.error({ err: error, service: name }, 'Service is down; pausing calls')
      }
      throw error
    }
  }
}
