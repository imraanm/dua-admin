import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// Load settings from .env if present (Node's built-in loader)
if (fs.existsSync(path.join(root, '.env'))) process.loadEnvFile(path.join(root, '.env'));

const port = Number(process.env.PORT || 3100);

export const config = {
  root,
  port,
  appName: process.env.APP_NAME || 'DUA Admin',
  appUrl: (process.env.APP_URL || `http://localhost:${port}`).replace(/\/$/, ''),
  dataDir: path.resolve(root, process.env.DATA_DIR || 'data'),

  // Sessions
  sessionCookie: 'dua_sid',
  sessionIdleMinutes: Number(process.env.SESSION_IDLE_MINUTES || 480), // 8 h of inactivity
  sessionMaxDays: Number(process.env.SESSION_MAX_DAYS || 7),
  cookieSecure: process.env.COOKIE_SECURE === 'true', // set true behind HTTPS

  // Password reset / invite links
  resetTokenMinutes: Number(process.env.RESET_TOKEN_MINUTES || 60),
  inviteTokenHours: Number(process.env.INVITE_TOKEN_HOURS || 72),

  // First-run seed
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@institution.local').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || 'ChangeMe!2026',
  seedDemo: process.env.SEED_DEMO !== 'false',

  // Optional SMTP. Without it, emails are written to data/outbox and the console.
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'DUA Admin <no-reply@institution.local>',
  },
};
