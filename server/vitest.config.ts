// Settings for the server tests.
import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    env: { NODE_ENV: 'test', MONGODB_URI: '' },
    testTimeout: 60_000,
    hookTimeout: 120_000,
    maxWorkers: 3,
  },
})
