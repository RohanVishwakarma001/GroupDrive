// Tests for the deal rules and security helpers. No server needed.
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { currentStep, decrypt, encrypt, totpAt, verifyTotp } from '../src/lib/crypto.ts'
import {
  DEFAULT_RULES,
  quoteTotal,
  rankQuotes,
  resolveConfirmation,
  splitToken,
  tierFor,
  validateQuote,
  validateRules,
} from '../../shared/rules.ts'

/** A quote line with small round numbers that are easy to check by hand. */
const line = (variantId: string, ex: number, d10: number, d15 = d10) => ({
  variantId,
  exShowroomPaise: ex,
  rtoPaise: 100,
  insurancePaise: 50,
  otherPaise: 10,
  tiers: [
    { size: 10, discountPaise: d10 },
    { size: 15, discountPaise: d15 },
  ],
})

describe('deal rules', () => {
  it('splits the pilot token as agreed', () => {
    expect(splitToken(DEFAULT_RULES)).toEqual({
      commissionPaise: 300_000,
      gstPaise: 54_000,
      platformPaise: 354_000,
      dealerPaise: 146_000,
    })
    expect(validateRules(DEFAULT_RULES)).toEqual([])
    expect(validateRules({ ...DEFAULT_RULES, commissionPaise: 1_000_000 })).toHaveLength(1)
  })
  it('chooses the tier for a group size', () => {
    expect([8, 10, 14, 15, 19, 20, 24].map((n) => tierFor(n, [10, 15, 20]))).toEqual([
      10, 10, 10, 15, 15, 20, 20,
    ])
  })
  it('totals a mixed group by hand-checked arithmetic', () => {
    const lines = [line('a', 1000, 100, 150), line('b', 2000, 200, 300)]
    // a: 1000-150+160 = 1010 x 9; b: 2000-300+160 = 1860 x 6
    expect(
      quoteTotal(
        lines,
        [
          { variantId: 'a', count: 9 },
          { variantId: 'b', count: 6 },
        ],
        15,
      ),
    ).toBe(1010 * 9 + 1860 * 6)
  })
  it('ranks by total, then by who reached the price first', () => {
    const at = (s: number) => new Date(s * 1000)
    expect(
      rankQuotes([
        { id: 1, totalPaise: 50, pricedAt: at(9) },
        { id: 2, totalPaise: 40, pricedAt: at(8) },
        { id: 3, totalPaise: 40, pricedAt: at(7) },
      ]).map((q) => q.id),
    ).toEqual([3, 2, 1])
  })
  it('refuses quotes that break the agreement', () => {
    const base = {
      mix: [{ variantId: 'a', count: 15 }],
      minimums: [
        {
          variantId: 'a',
          tiers: [
            { size: 10, discountPaise: 100 },
            { size: 15, discountPaise: 150 },
          ],
        },
      ],
      tierSizes: [10, 15, 20],
      tier: 15,
      listPrices: { a: 1000 },
    }
    expect(validateQuote({ ...base, lines: [line('a', 1000, 100, 150)] })).toEqual([])
    expect(validateQuote({ ...base, lines: [line('a', 1000, 100, 149)] })).toHaveLength(1)
    expect(validateQuote({ ...base, lines: [line('a', 1001, 100, 150)] })).toHaveLength(1)
    expect(validateQuote({ ...base, lines: [line('a', 1000, 200, 150)] })).toHaveLength(1)
    expect(validateQuote({ ...base, lines: [] }).length).toBeGreaterThan(0)
    expect(
      validateQuote({
        ...base,
        lines: [line('a', 1000, 100, 160)],
        previous: [line('a', 1000, 100, 170)],
      }),
    ).toHaveLength(1)
  })
  it('handles drop-outs', () => {
    const r = (base: number, confirmed: number, tier: number, alreadyRepriced = false) =>
      resolveConfirmation({ base, confirmed, tier, alreadyRepriced, rules: DEFAULT_RULES }).kind
    expect(r(15, 12, 15)).toBe('book')
    expect(r(15, 11, 15)).toBe('reprice')
    expect(r(10, 8, 10)).toBe('book')
    expect(r(10, 7, 10)).toBe('dealer_decision')
    expect(r(14, 10, 10)).toBe('book')
    expect(r(20, 15, 15, true)).toBe('dealer_decision')
    expect(r(10, 0, 10)).toBe('fail')
  })
})

describe('security helpers', () => {
  it('matches the published authenticator test value', () => {
    expect(totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(1111111109 / 30))).toBe('081804')
  })
  it('refuses a used authenticator code', () => {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
    const step = currentStep()
    expect(verifyTotp(secret, totpAt(secret, step))).toBe(step)
    expect(verifyTotp(secret, totpAt(secret, step), step)).toBeNull()
  })
  it('encrypts and decrypts', () => expect(decrypt(encrypt('secret'))).toBe('secret'))
  it('will not start in production with test services', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(
      /PAYMENT_PROVIDER must not be "test"[\s\S]*SMS_PROVIDER/,
    )
    expect(() =>
      loadConfig({
        PAYMENT_PROVIDER: 'cashfree',
        CASHFREE_ENV: 'production',
        CASHFREE_CLIENT_ID: 'a',
        CASHFREE_CLIENT_SECRET: 'b',
      }),
    ).toThrow(/LIVE_PAYMENTS_APPROVED/)
  })
})
