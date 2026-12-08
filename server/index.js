import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { db, migrate } from './db.js';
import { seed } from './seed.js';
import { apps } from './apps/index.js';
import { cookies, loadSession, requireAuth, requireSection, csrfGuard, HttpError } from './middleware.js';
import authRoutes from './routes/auth.js';
import meRoutes from './routes/me.js';
import adminRoutes from './routes/admin.js';
import notificationRoutes from './routes/notifications.js';
import { SCHEMA as NOTIFY_SCHEMA, registerNotificationTypes } from './notify.js';
import { JOBS_SCHEMA, startJobs } from './jobs.js';
import { registerBackupJob } from './backup.js';

migrate(apps);
db.exec(JOBS_SCHEMA);
db.exec(NOTIFY_SCHEMA);
await seed(apps);
for (const sub of apps) registerNotificationTypes(sub.notificationTypes);

const app = express();
app.disable('x-powered-by');
// Behind a reverse proxy (e.g. `tailscale serve`), take the client IP from X-Forwarded-For —
// but only when the proxy is on this machine, so the address can't be spoofed.
// TRUST_PROXY=true|loopback trusts local proxies; any other value is passed to Express as-is.
const trustProxy = process.env.TRUST_PROXY;
app.set('trust proxy', !trustProxy || trustProxy === 'false' ? false : trustProxy === 'true' ? 'loopback' : trustProxy);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  next();
});

/* ---------- API ---------- */
const api = express.Router();
api.use(express.json({ limit: '200kb' }));
api.use(cookies, loadSession, csrfGuard);
api.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

api.get('/health', (_req, res) => res.json({ ok: true }));
api.use('/auth', authRoutes);
api.use('/me', meRoutes);
api.use('/admin', adminRoutes);
api.use('/notifications', notificationRoutes);
for (const sub of apps) api.use(`/apps/${sub.key}`, requireAuth, requireSection(sub.key), sub.router());

api.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
api.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra && { details: err.extra }) });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body.' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});
app.use('/api', api);

/* ---------- static PWA ---------- */
const pub = path.join(config.root, 'public');
app.use(express.static(pub, {
  setHeaders(res, file) {
    if (file.endsWith('sw.js') || file.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    if (file.endsWith('.webmanifest')) res.setHeader('Content-Type', 'application/manifest+json');
  },
}));
// Pages for people without an account (e.g. applicants stopping reminder emails), at /p/<section>/...
for (const sub of apps) if (sub.publicRouter) app.use(`/p/${sub.key}`, express.urlencoded({ extended: false, limit: '20kb' }), sub.publicRouter());
app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(pub, 'index.html')));

// Housekeeping: purge expired sessions and reset tokens hourly
setInterval(() => {
  const t = new Date().toISOString();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(t);
  db.prepare('DELETE FROM password_resets WHERE expires_at < ?').run(t);
}, 36e5).unref();

// Scheduled jobs (sub-apps can add their own with registerJob in server/jobs.js)
registerBackupJob();
for (const sub of apps) sub.registerJobs?.();
if (process.env.JOBS_DISABLED !== 'true') startJobs();

app.listen(config.port, () => console.log(`${config.appName} running at ${config.appUrl}`));
