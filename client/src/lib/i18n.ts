// Translations.
/**
 * English text is the key. To add Hindi, fill in a dictionary here and set `language`.
 * Example: hi['Join this group'] = 'इस ग्रुप में शामिल हों'
 */
const dictionaries: Record<string, Record<string, string>> = { en: {}, hi: {} }
const language = 'en'

/** Translates text and fills in values, for example t('{n} buyers', { n: 10 }). */
export function t(text: string, values: Record<string, string | number> = {}): string {
  const template = dictionaries[language]?.[text] ?? text
  return template.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match))
}
