/**
 * Notifications: in-app (bell), email and web push.
 *
 * Types: 'system' (core) plus the types each sub-app declares as `notificationTypes: { key: 'label' }`.
 * Each user chooses, per type, which channels they want (notification_prefs).
 * Sub-apps call notify(userId, { type, title, body, link }).
 */
import * as webpush from 'web-push';
import { db, now } from './db.js';
import { config } from './config.js';
import { sendMail } from './mailer.js';

export const TYPES = { system: 'Messages from the app' };
/** Called at start-up with each sub-app's notificationTypes. */
export const registerNotificationTypes = (types) => Object.assign(TYPES, types || {});
export const CHANNELS = ['inapp', 'email', 'push'];
const DEFAULT = { inapp: true, email: true, push: true };

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    link TEXT,
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);
  CREATE TABLE IF NOT EXISTS notification_prefs (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    prefs TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT,
    created_at TEXT NOT NULL
  );
  -- Reminders already sent, so each is sent only once
  CREATE TABLE IF NOT EXISTS notification_sent (
    key TEXT PRIMARY KEY,
    sent_at TEXT NOT NULL
  );`;

export const emailAvailable = () => !!config.smtp.host;

/* ---------- preferences ---------- */

export function getPrefs(userId) {
  const row = db.prepare('SELECT prefs FROM notification_prefs WHERE user_id = ?').get(userId);
  const saved = row ? JSON.parse(row.prefs) : {};
  return Object.fromEntries(Object.keys(TYPES).map((t) => [t, { ...DEFAULT, ...(saved[t] || {}) }]));
}

export function setPrefs(userId, input) {
  const clean = Object.fromEntries(Object.keys(TYPES).map((t) => [t, Object.fromEntries(CHANNELS.map((c) => [c, input?.[t]?.[c] !== false]))]));
  db.prepare('INSERT INTO notification_prefs (user_id, prefs) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET prefs = excluded.prefs')
    .run(userId, JSON.stringify(clean));
  return clean;
}

/* ---------- web push (VAPID keys are created once and kept in the database) ---------- */

let vapid = null;
export function vapidKeys() {
  if (vapid) return vapid;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    db.exec('CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)');
    const row = db.prepare("SELECT value FROM app_meta WHERE key = 'vapid'").get();
    if (row) vapid = JSON.parse(row.value);
    else {
      vapid = webpush.generateVAPIDKeys();
      db.prepare("INSERT INTO app_meta (key, value) VALUES ('vapid', ?)").run(JSON.stringify(vapid));
    }
  }
  const subject = process.env.VAPID_SUBJECT || (config.appUrl.startsWith('https://') ? config.appUrl : 'mailto:admin@institution.local');
  webpush.setVapidDetails(subject, vapid.publicKey, vapid.privateKey);
  return vapid;
}

export function saveSubscription(userId, sub, userAgent) {
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) throw new Error('Invalid push subscription.');
  db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`)
    .run(userId, String(sub.endpoint), String(sub.keys.p256dh), String(sub.keys.auth), String(userAgent || '').slice(0, 300), now());
}
export const removeSubscription = (userId, endpoint) =>
  db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, String(endpoint || ''));
export const subscriptionCount = (userId) => db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').get(userId).n;

async function sendPush(userId, payload) {
  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId);
  if (!subs.length) return;
  vapidKeys();
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 24 * 3600 });
    } catch (err) {
      // The browser unsubscribed or the subscription expired: forget it
      if (err.statusCode === 404 || err.statusCode === 410) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
      else console.error('[push]', err.statusCode || '', err.body || err.message);
    }
  }));
}

/* ---------- sending ---------- */

/**
 * Notifies one user on the channels they chose for this type.
 * Never throws: a failed email or push must not break the action that caused it.
 */
export function notify(userId, { type, title, body = '', link = '' }) {
  const user = db.prepare('SELECT id, name, email, is_active FROM users WHERE id = ?').get(userId);
  if (!user || !user.is_active) return;
  const prefs = getPrefs(userId)[type] || DEFAULT;
  if (prefs.inapp) {
    db.prepare('INSERT INTO notifications (user_id, type, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, type, title, body, link, now());
  }
  const url = `${config.appUrl}/${link.replace(/^\//, '')}`;
  if (prefs.email && emailAvailable()) {
    sendMail({ to: user.email, subject: `[${config.appName}] ${title}`, text: `Hello ${user.name},\n\n${title}${body ? `\n${body}` : ''}\n\nOpen it: ${url}\n\nYou can change which notifications you receive under My profile → Notifications.` })
      .catch((err) => console.error('[mail]', err.message));
  }
  if (prefs.push) sendPush(userId, { title, body, url: `/${link.replace(/^\//, '')}`, tag: `${type}:${link}` }).catch((err) => console.error('[push]', err.message));
}
