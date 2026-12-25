// Errors whose message is safe to show to users. Anything else becomes a general server error.
/** An expected problem, with its HTTP status and a code the website can check. */
export class AppError extends Error {
  status: number
  code: string
  fields?: Record<string, string>
  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message)
    this.status = status
    this.code = code
    this.fields = fields
  }
}
/** One shortcut for each common kind of problem. */
export const badRequest = (message: string, code = 'bad_request') =>
  new AppError(400, code, message)
export const unauthorized = (message = 'Please log in to continue.', code = 'unauthorized') =>
  new AppError(401, code, message)
export const forbidden = (message = 'You do not have access to this.') =>
  new AppError(403, 'forbidden', message)
export const notFound = (what = 'Page') => new AppError(404, 'not_found', `${what} not found.`)
export const conflict = (message: string, code = 'conflict') => new AppError(409, code, message)
export const tooMany = (message: string) => new AppError(429, 'too_many_requests', message)
