/**
 * Enrollment: applicants' replies.
 *
 * Every email to an applicant asks them to reply (Reply-To) to the feedback mailbox, application_feedback@. Every few
 * minutes the app reads that mailbox over IMAP and hands each message to the enrollment app, which files it under the
 * application it belongs to (by the email it answers, the reference in its subject, or the sender's address), or lists
 * it for staff to assign. Messages are then moved to a "Processed" folder. Only the app reads this mailbox: staff read
 * and answer the replies in the app.
 *
 * Settings (in .env): ENROLLMENT_REPLIES_IMAP_USER and ENROLLMENT_REPLIES_IMAP_PASS (the feedback mailbox), and
 * optionally ENROLLMENT_REPLIES_IMAP_HOST / _PORT / _SECURE / _MAILBOX / _PROCESSED / _INTERVAL_SECONDS /
 * _TLS_INSECURE; the server settings default to the applications mailbox's (ENROLLMENT_IMAP_*).
 */
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { db, now } from '../db.js';

const env = (k, d = '') => process.env[`ENROLLMENT_REPLIES_IMAP_${k}`] ?? process.env[`ENROLLMENT_IMAP_${k}`] ?? d;
const own = (k, d = '') => process.env[`ENROLLMENT_REPLIES_IMAP_${k}`] ?? d;
export const repliesConfig = () => ({
  host: env('HOST'),
  port: Number(env('PORT', '993')),
  secure: env('SECURE') !== 'false',
  user: own('USER'),
  pass: own('PASS'),
  mailbox: own('MAILBOX') || 'INBOX',
  processed: own('PROCESSED', 'Processed'),
  intervalSeconds: Math.max(30, Number(own('INTERVAL_SECONDS', '120')) || 120),
  tlsInsecure: env('TLS_INSECURE') === 'true',
});
export const repliesConfigured = () => { const c = repliesConfig(); return !!(c.host && c.user && c.pass); };

let onReply = null; // set by the enrollment app: (message) → 'filed' | 'unassigned' | 'duplicate'
export const setReplyHandler = (fn) => { onReply = fn; };

/**
 * The new part of a reply: the text above the quoted earlier email ("On … wrote:", "-----Original Message-----",
 * lines starting with ">").
 */
export function newPart(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*>/.test(l)) break;
    if (/^\s*On .+wrote:\s*$/i.test(l) || (/^\s*On .+/i.test(l) && /wrote:\s*$/i.test(lines[i + 1] || ''))) break;
    if (/^\s*-{2,}\s*(Original Message|Forwarded message)/i.test(l)) break;
    if (/^\s*From:\s.+/i.test(l) && /^\s*(Sent|Date):\s/i.test(lines[i + 1] || '')) break;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Reads one message and hands it to the enrollment app. meta: { mailbox, uidValidity, uid, internalDate } */
export async function processReply(source, meta = {}) {
  const parsed = await simpleParser(source, { skipImageLinks: true });
  const sender = parsed.from?.value?.[0] || {};
  const refs = [].concat(parsed.references || []).filter(Boolean);
  const text = parsed.text || '';
  const message = {
    mailbox: meta.mailbox || 'INBOX', uidValidity: meta.uidValidity ?? null, uid: meta.uid ?? null,
    messageId: parsed.messageId || null, inReplyTo: parsed.inReplyTo || null, references: refs,
    receivedAt: new Date(meta.internalDate || parsed.date || Date.now()).toISOString(),
    from: parsed.from?.text?.slice(0, 300) || null, fromName: sender.name?.slice(0, 150) || null, fromEmail: sender.address?.toLowerCase().slice(0, 254) || null,
    subject: parsed.subject?.slice(0, 300) || null,
    body: (newPart(text) || text.trim()).slice(0, 50000), fullText: text.slice(0, 200000),
    attachments: (parsed.attachments || []).filter((a) => !a.related && a.content?.length),
  };
  if (!onReply) throw new Error('The enrollment app is not ready to take replies.');
  return onReply(message);
}

/* ---------- the mailbox ---------- */

const STATUS_KEY = 'enrollment:replies-status';
let running = null;
export const repliesStatus = () => {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(STATUS_KEY);
  return { configured: repliesConfigured(), mailbox: repliesConfig().user || null, intervalSeconds: repliesConfig().intervalSeconds, running: !!running, ...(row ? JSON.parse(row.value) : {}) };
};
const saveStatus = (s) => {
  let prev = {};
  try { prev = JSON.parse(db.prepare('SELECT value FROM app_meta WHERE key = ?').get(STATUS_KEY)?.value || '{}'); } catch { /* reset */ }
  db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(STATUS_KEY, JSON.stringify({ ...prev, ...s }));
};

async function processedPath(client, name) {
  const list = await client.list();
  const hit = list.find((m) => m.path.toLowerCase() === name.toLowerCase() || m.name?.toLowerCase() === name.toLowerCase());
  if (hit) return hit.path;
  try { await client.mailboxCreate(name); return name; }
  catch {
    const nested = `INBOX${list.find((m) => m.path.toUpperCase() === 'INBOX')?.delimiter || '.'}${name}`;
    await client.mailboxCreate(nested);
    return nested;
  }
}

/** Checks the feedback mailbox once (one check at a time). Never throws; the result is saved as the status. */
export function checkReplies() {
  if (!running) running = runCheck().finally(() => { running = null; });
  return running;
}

async function runCheck() {
  const cfg = repliesConfig();
  if (!repliesConfigured()) return { ok: false, configured: false };
  const started = now();
  const result = { filed: 0, unassigned: 0, duplicates: 0, fetched: 0 };
  const client = new ImapFlow({
    host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.pass },
    logger: false, disableAutoIdle: true, socketTimeout: 60_000, tls: { rejectUnauthorized: !cfg.tlsInsecure },
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const lock = await client.getMailboxLock(cfg.mailbox);
    try {
      const uidValidity = String(client.mailbox.uidValidity);
      const messages = [];
      if (client.mailbox.exists) for await (const m of client.fetch('1:*', { uid: true, internalDate: true, source: true })) messages.push(m);
      result.fetched = messages.length;
      const handled = [];
      for (const m of messages) {
        const known = db.prepare('SELECT 1 FROM enrollment_messages WHERE mailbox = ? AND uid_validity = ? AND uid = ?').get(cfg.mailbox, uidValidity, m.uid);
        if (!known) {
          try {
            const r = await processReply(m.source, { mailbox: cfg.mailbox, uidValidity, uid: m.uid, internalDate: m.internalDate });
            result[r === 'filed' ? 'filed' : r === 'unassigned' ? 'unassigned' : 'duplicates']++;
          } catch (err) { // leave it in the mailbox for the next check
            console.error('Enrollment reply could not be read:', err.message);
            result.failed = (result.failed || 0) + 1;
            continue;
          }
        }
        handled.push(m.uid);
      }
      if (cfg.processed && handled.length) await client.messageMove(handled, await processedPath(client, cfg.processed), { uid: true });
    } finally { lock.release(); }
    await client.logout();
    saveStatus({ lastRunAt: started, lastOkAt: now(), lastError: null, last: result });
    return { ok: true, ...result };
  } catch (err) {
    const message = err.authenticationFailed ? 'The feedback mailbox refused the user name or password.'
      : err.code === 'ENOTFOUND' ? `The mail server ${cfg.host} could not be found.`
      : err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' ? `Could not connect to ${cfg.host}:${cfg.port}.`
      : err.responseText || err.message || 'The feedback mailbox could not be read.';
    saveStatus({ lastRunAt: started, lastError: message });
    console.error('Enrollment replies check failed:', message);
    try { client.close(); } catch { /* already closed */ }
    return { ok: false, error: message };
  }
}
