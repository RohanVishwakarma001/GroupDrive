// Structured logs. Phone numbers, codes, passwords and tokens are hidden.
import { trace } from '@opentelemetry/api'
import pino from 'pino'
import { config } from '../config.ts'

export const logger = pino({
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
