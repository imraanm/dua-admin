import { db, now } from './db.js';
import { config } from './config.js';
import { randomToken, sha256 } from './security.js';
import { computeAccess } from './access.js';

export class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
export const httpError = (status, message, code) => new HttpError(status, message, code);

/* ---------- sessions ---------- */

export function createSession(res, req, userId) {
  const token = randomToken();
  const t = Date.now();
  db.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent)
              VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    sha256(token), userId, now(), now(),
    new Date(t + config.sessionMaxDays * 864e5).toISOString(),
    req.ip ?? null, String(req.get('user-agent') || '').slice(0, 300),
  );
  res.cookie(config.sessionCookie, token, {
    httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/',
    maxAge: config.sessionMaxDays * 864e5,
  });
}

export function destroySession(req, res) {
  const token = req.cookies?.[config.sessionCookie];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  res.clearCookie(config.sessionCookie, { path: '/' });
}

export const destroyUserSessions = (userId, exceptHash = null) =>
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ?').run(userId, exceptHash);

/** Tiny cookie parser (avoids a dependency). */
export function cookies(req, _res, next) {
  req.cookies = Object.fromEntries(
    String(req.headers.cookie || '').split(';').map((c) => c.trim()).filter(Boolean).map((c) => {
      const i = c.indexOf('=');
      return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
    })
  );
  next();
}

/** Loads req.user / req.access if a valid session cookie is present. */
export function loadSession(req, res, next) {
  const token = req.cookies[config.sessionCookie];
  if (!token) return next();
  const hash = sha256(token);
  const s = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash);
  const idleLimit = Date.now() - config.sessionIdleMinutes * 60e3;
  if (!s || new Date(s.expires_at) < new Date() || new Date(s.last_seen_at).getTime() < idleLimit) {
    if (s) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    res.clearCookie(config.sessionCookie, { path: '/' });
    return next();
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
  if (!user || !user.is_active) {
    // Inactive users lose access to the entire app immediately.
    destroyUserSessions(s.user_id);
    res.clearCookie(config.sessionCookie, { path: '/' });
    req.inactive = !!user;
    return next();
  }
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now(), hash);
  req.sessionHash = hash;
  req.user = user;
  req.access = computeAccess(user.id);
  req.can = (perm) => req.access.permissions.includes(perm);
  next();
}

const PASSWORD_CHANGE_ALLOWED = new Set(['/api/me', '/api/auth/change-password', '/api/auth/logout']);

export function requireAuth(req, _res, next) {
  if (!req.user) {
    if (req.inactive) throw httpError(401, 'Your account has been deactivated.', 'ACCOUNT_INACTIVE');
    throw httpError(401, 'Please sign in.', 'UNAUTHENTICATED');
  }
  if (req.user.must_change_password && !PASSWORD_CHANGE_ALLOWED.has(req.originalUrl.split('?')[0])) {
    throw httpError(403, 'You must change your password before continuing.', 'PASSWORD_CHANGE_REQUIRED');
  }
  next();
}

export const requireSection = (section) => (req, _res, next) => {
  if (!req.access?.sections.includes(section)) throw httpError(403, 'You do not have access to this section.', 'NO_SECTION_ACCESS');
  next();
};

/** Passes if the user has ANY of the listed permissions. */
export const requirePerm = (...perms) => (req, _res, next) => {
  if (!perms.some((p) => req.can?.(p))) throw httpError(403, 'You do not have permission to do that.', 'FORBIDDEN');
  next();
};

/** Mitigates CSRF: state-changing API calls must carry a custom header (forces a CORS preflight). */
export function csrfGuard(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('x-requested-with') !== 'fetch') throw httpError(403, 'Missing request header.', 'CSRF');
  next();
}

/* ---------- validation helpers ---------- */

export function str(v, { field, max = 200, required = false } = {}) {
  if (v == null || v === '') {
    if (required) throw httpError(400, `${field} is required.`);
    return null;
  }
  if (typeof v !== 'string') throw httpError(400, `${field} must be text.`);
  const s = v.trim();
  if (required && !s) throw httpError(400, `${field} is required.`);
  if (s.length > max) throw httpError(400, `${field} must be at most ${max} characters.`);
  return s || null;
}

export function email(v) {
  const e = str(v, { field: 'Email', max: 254, required: true }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw httpError(400, 'Enter a valid email address.');
  return e;
}

export function intParam(v, field = 'id') {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw httpError(400, `Invalid ${field}.`);
  return n;
}

export function date(v, field) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw httpError(400, `${field} must be a date (YYYY-MM-DD).`);
  return v;
}

export function oneOf(v, allowed, field, fallback) {
  if (v == null || v === '') return fallback;
  if (!allowed.includes(v)) throw httpError(400, `${field} must be one of: ${allowed.join(', ')}.`);
  return v;
}
