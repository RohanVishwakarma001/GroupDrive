// Structured logs. Phone numbers, codes, passwords and tokens are hidden.
import pino from 'pino'
import { config } from '../config.ts'

export const logger = pino({
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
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
