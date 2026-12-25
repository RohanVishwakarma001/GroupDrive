// Prints the current authenticator code for a local test account.
import { currentStep, totpAt } from '../src/lib/crypto.ts'
import { TEST_ACCOUNTS } from '../src/seed.ts'

const email = process.argv[2] ?? 'owner@test.local'
const secret = TEST_ACCOUNTS[email]
if (!secret)
  throw new Error(`Unknown test account. Choose one of: ${Object.keys(TEST_ACCOUNTS).join(', ')}`)
console.log(totpAt(secret, currentStep()))
process.exit(0)
