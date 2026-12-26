// Structured logs. Phone numbers, codes, passwords and tokens are hidden.
import { trace } from '@opentelemetry/api'
import { DrizzleQueryError } from 'drizzle-orm'
import pg from 'pg'
import pino from 'pino'
import { config } from '../config.ts'

/** A failed query's error contains the values in it, which can be personal. Only these are logged. */
function describeError(error: Error) {
  const cause = error instanceof DrizzleQueryError ? error.cause : error
  if (!(cause instanceof pg.DatabaseError)) return pino.stdSerializers.err(cause ?? error)
  const { code, message, table, constraint } = cause
  const query = error instanceof DrizzleQueryError ? error.query : undefined
  // The first lines of the stack repeat the values, so only the code locations are kept
  const stack = error.stack?.split('\n').filter((line) => line.startsWith('    at '))
  return { type: 'DatabaseError', code, message, table, constraint, query, stack }
}

export const logger = pino({
  serializers: { err: describeError },
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  // Links each log line to its trace, when tracing is on
  mixin: () => {
    const span = trace.getActiveSpan()?.spanContext()
    return span ? { traceId: span.traceId } : {}
  },
  redact: {
    paths: [
      '*.phone',
      '*.code',
      '*.token',
      '*.password',
      '*.totp',
      'phone',
      'code',
      'token',
      'password',
      'totp',
    ],
    censor: '[hidden]',
  },
})
