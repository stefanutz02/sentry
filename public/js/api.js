export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status; // 0 means the server was not reached
    this.code = code;
  }
}

export async function api(method, path, body, { timeout = 15_000, keepalive = false } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method, keepalive, credentials: 'same-origin',
      headers: { 'X-Sentry': '1', ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new ApiError(0, 'offline', 'No connection. Check your internet and try again.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new ApiError(res.ok ? 502 : res.status, data?.error ?? 'error', data?.message ?? 'The server is not answering. Try again in a moment.');
  return data;
}

export const get = (path) => api('GET', path);
export const post = (path, body = {}, options) => api('POST', path, body, options);

export const store = {
  get(key) { try { return JSON.parse(localStorage.getItem(`sentry.${key}`)); } catch { return null; } },
  set(key, value) {
    try {
      if (value == null) localStorage.removeItem(`sentry.${key}`);
      else localStorage.setItem(`sentry.${key}`, JSON.stringify(value));
    } catch { /* private mode */ }
  },
};
