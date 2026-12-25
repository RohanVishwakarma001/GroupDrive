// Default deal rules that admins can change.
import { DEFAULT_RULES, validateRules, type DealRules } from '../../../shared/rules.ts'
import { badRequest } from '../lib/errors.ts'
import { Setting } from '../models.ts'

/** Saved rules on top of the built-in defaults. */
export async function getRules(): Promise<DealRules> {
  const saved = await Setting.findById('rules').lean()
  return { ...DEFAULT_RULES, ...(saved?.value as Partial<DealRules> | undefined) }
}
/** Affects new groups only; existing groups keep their own copy. */
export async function saveRules(rules: DealRules) {
  const problems = validateRules(rules)
  if (problems.length) throw badRequest(problems.join(' '), 'invalid_rules')
  await Setting.updateOne({ _id: 'rules' }, { $set: { value: rules } }, { upsert: true })
}
