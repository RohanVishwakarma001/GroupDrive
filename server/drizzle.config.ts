// Settings for "npm run db:generate", which writes a migration from the changes in src/schema.ts.
import { defineConfig } from 'drizzle-kit'
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
  casing: 'snake_case',
})
