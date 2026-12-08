export class ApiError extends Error {
  constructor(status, message, code, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let authLostHandler = null;
let mutationHook = null;
/** Awaited after every successful save/delete, before the caller continues (used by motion.js). */
export const setMutationHook = (fn) => { mutationHook = fn; };
/** Called when the server says the session is gone, the account is inactive, or a password change is required. */
export const onAuthLost = (fn) => { authLostHandler = fn; };

/*
 * While a save or action is on its way (anything but reading), a "Working…" notice covers the page after a short
 * moment, so a slow step (sending a mail, uploading) doesn't look stuck and can't be clicked twice. Quick actions
 * finish before it shows. Dialogs show their own spinner on their button.
 */
let pending = 0;
let busyTimer = null;
let busyEl = null;
function busyStart() {
  pending++;
  if (busyTimer || busyEl) return;
  busyTimer = setTimeout(() => {
    busyTimer = null;
    if (!pending) return;
    busyEl = document.createElement('div');
    busyEl.setAttribute('role', 'status');
    busyEl.setAttribute('aria-live', 'polite');
    busyEl.style.cssText = 'position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.18);cursor:progress';
    busyEl.innerHTML = `<div style="display:flex;align-items:center;gap:.75rem;background:#fff;border-radius:.75rem;padding:.9rem 1.25rem;box-shadow:0 10px 30px rgba(15,23,42,.18);font-size:.875rem;color:#334155;max-width:calc(100vw - 2rem)">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" style="flex-shrink:0;animation:om-busy-spin 1s linear infinite;color:#2563eb"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity=".2" stroke-width="3"/><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>
      <span><strong style="font-weight:600;color:#0f172a">Working…</strong><br><span style="color:#64748b">This can take a few seconds.</span></span></div>
      <style>@keyframes om-busy-spin{to{transform:rotate(360deg)}}</style>`;
    document.body.append(busyEl);
    document.body.setAttribute('aria-busy', 'true');
  }, 400);
}
function busyEnd() {
  pending = Math.max(0, pending - 1);
  if (pending) return;
  clearTimeout(busyTimer);
  busyTimer = null;
  busyEl?.remove();
  busyEl = null;
  document.body.removeAttribute('aria-busy');
}

export async function api(path, opts = {}) {
  const quiet = (opts.method || 'GET') === 'GET' || path.startsWith('/notifications') || path.startsWith('/auth/');
  if (quiet) return request(path, opts);
  busyStart();
  try { return await request(path, opts); } finally { busyEnd(); }
}

async function request(path, { method = 'GET', body, file } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: {
        'X-Requested-With': 'fetch',
        ...(file ? { 'Content-Type': file.type || 'application/octet-stream' } : body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: file || (body !== undefined ? JSON.stringify(body) : undefined),
    });
  } catch {
    throw new ApiError(0, 'You appear to be offline. Check your connection and try again.', 'OFFLINE');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new ApiError(res.status, data.error || `Request failed (${res.status}).`, data.code, data.details);
    const authProblem = res.status === 401 || err.code === 'PASSWORD_CHANGE_REQUIRED';
    if (authProblem && authLostHandler && !path.startsWith('/auth/login')) authLostHandler(err);
    throw err;
  }
  if (method !== 'GET' && mutationHook && !path.startsWith('/notifications') && !path.startsWith('/auth/')) await mutationHook(method, path);
  return data;
}

api.get = (p) => api(p);
api.post = (p, body = {}) => api(p, { method: 'POST', body });
api.patch = (p, body = {}) => api(p, { method: 'PATCH', body });
api.put = (p, body = {}) => api(p, { method: 'PUT', body });
api.del = (p) => api(p, { method: 'DELETE' });
/** Uploads a File as the request body (the server reads its name from the query string). */
api.upload = (p, file) => api(p, { method: 'POST', file });
