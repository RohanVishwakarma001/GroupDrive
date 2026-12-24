export const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? ''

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

async function send(path: string, method: string, body?: unknown): Promise<Response> {
  const raw = body instanceof Blob
  try {
    return await fetch(`${API_URL}/api/v1${path}`, {
      method,
      credentials: 'include',
      headers: { 'x-groupdrive': '1', ...(body && !raw ? { 'content-type': 'application/json' } : {}) },
      body: raw ? body : body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError(0, 'offline', 'We could not reach GroupDrive. Check your connection and try again.')
  }
}

let refreshing: Promise<boolean> | null = null
/** Several requests may expire together, so they share one refresh. */
export function refreshLogin(): Promise<boolean> {
  refreshing ??= send('/auth/refresh', 'POST')
    .then((r) => r.ok, () => false)
    .finally(() => { refreshing = null })
  return refreshing
}

export async function api<T = { ok: true }>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response = await send(path, method, body)
  if (response.status === 401 && !path.startsWith('/auth/') && (await refreshLogin())) response = await send(path, method, body)
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new ApiError(response.status, data?.error?.code ?? 'server_error', data?.error?.message ?? 'Something went wrong. Please try again.', data?.error?.fields)
  return data as T
}

export const upload = (file: File, isPublic = false) => {
  if (file.size > 5 * 1024 * 1024) return Promise.reject(new ApiError(413, 'too_large', 'Choose a file smaller than 5 MB.'))
  return api<{ id: string }>(`/files?name=${encodeURIComponent(file.name)}${isPublic ? '&public=1' : ''}`, 'POST', file)
}
export const fileUrl = (path: string) => API_URL + path
