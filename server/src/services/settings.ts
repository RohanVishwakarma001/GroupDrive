// Default deal rules that admins can change.
import { eq } from 'drizzle-orm'
import { DEFAULT_RULES, validateRules, type DealRules } from '../../../shared/rules.ts'
import { db } from '../db.ts'
import { badRequest } from '../lib/errors.ts'
import { settings } from '../schema.ts'

/** Saved rules on top of the built-in defaults. */
export async function getRules(): Promise<DealRules> {
  const saved = await db.query.settings.findFirst({ where: eq(settings.key, 'rules') })
  return { ...DEFAULT_RULES, ...(saved?.value as Partial<DealRules> | undefined) }
}
/** Affects new groups only; existing groups keep their own copy. */
export async function saveRules(rules: DealRules) {
  const problems = validateRules(rules)
  if (problems.length) throw badRequest(problems.join(' '), 'invalid_rules')
  await db
    .insert(settings)
    .values({ key: 'rules', value: rules })
    .onConflictDoUpdate({ target: settings.key, set: { value: rules, updatedAt: new Date() } })
}
