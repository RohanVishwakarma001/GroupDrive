// All requests to the API go through this file.
/** Empty in development, where Vite passes requests on. */
export const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? ''

/** A problem reported by the API, with a message that can be shown. */
export class ApiError extends Error {
  status: number
  code: string
  fields: Record<string, string>
  constructor(status: number, code: string, message: string, fields: Record<string, string> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.fields = fields
  }
}

/** Sends one request. The x-groupdrive header proves it came from our site. */
async function send(
  path: string,
  method: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<Response> {
  const raw = body instanceof Blob
  try {
    return await fetch(`${API_URL}/api/v1${path}`, {
      method,
      credentials: 'include',
      headers: {
        'x-groupdrive': '1',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        ...(body && !raw ? { 'content-type': 'application/json' } : {}),
      },
      body: raw ? body : body ? JSON.stringify(body) : undefined,
      // Slightly longer than the server's own limits, so its explanation arrives first
      signal: AbortSignal.timeout(raw ? 125_000 : 35_000),
    })
  } catch {
    throw new ApiError(
      0,
      'offline',
      'We could not reach GroupDrive. Check your connection and try again.',
    )
  }
}

/** Keys of changes whose result we never heard, so trying again can't run them twice. */
const unanswered = new Map<string, string>()

let refreshing: Promise<boolean> | null = null
/** Several requests may expire together, so they share one refresh. */
export function refreshLogin(): Promise<boolean> {
  refreshing ??= send('/auth/refresh', 'POST')
    .then(
      (r) => r.ok,
      () => false,
    )
    .finally(() => {
      refreshing = null
    })
  return refreshing
}

/** Sends a request and returns its data. If the login has expired, it renews it and tries once more. */
export async function api<T = { ok: true }>(
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const change = `${method} ${path} ${JSON.stringify(body)}`
  const key =
    method === 'GET' || body instanceof Blob
      ? undefined
      : (unanswered.get(change) ?? crypto.randomUUID())
  if (key) unanswered.set(change, key)
  let response = await send(path, method, body, key)
  if (response.status === 401 && !path.startsWith('/auth/') && (await refreshLogin()))
    response = await send(path, method, body, key)
  const data = await response.json().catch(() => null)
  // Keep the key only while the outcome is unknown: no proper answer, too slow, or still running
  if (data && !['timeout', 'in_progress'].includes(data.error?.code)) unanswered.delete(change)
  if (!response.ok || !data)
    throw new ApiError(
      response.status,
      data?.error?.code ?? 'server_error',
      data?.error?.message ?? 'Something went wrong. Please try again.',
      data?.error?.fields,
    )
  return data as T
}

/** Uploads a file and returns its ID. */
export const upload = (file: File, isPublic = false) => {
  if (file.size > 5 * 1024 * 1024)
    return Promise.reject(new ApiError(413, 'too_large', 'Choose a file smaller than 5 MB.'))
  return api<{ id: string }>(
    `/files?name=${encodeURIComponent(file.name)}${isPublic ? '&public=1' : ''}`,
    'POST',
    file,
  )
}
/** The full address of an uploaded file. */
export const fileUrl = (path: string) => API_URL + path
