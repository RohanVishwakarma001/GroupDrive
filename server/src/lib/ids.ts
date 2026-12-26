// Checks for record IDs.
import { z } from 'zod'

/** The ID of any saved record. */
export const recordId = z.uuid('Not a valid ID')
/** For IDs that did not come through a request check, such as those in cookies. */
export const isId = (value: unknown): value is string => recordId.safeParse(value).success
