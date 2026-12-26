/**
 * Enrollment: mail intake.
 *
 * Applications arrive by email at an intake mailbox. Every few minutes the app reads that mailbox over IMAP and turns
 * each message into an application that is Awaiting processing: the applicant's name, email and phone are read from
 * the form's labels and values, every other labelled field is kept on the application as it was written, and the
 * mail's attachments are saved on the application. Messages are then moved to a "Processed" folder. A message the app
 * can't read goes to "Needs attention", where an Application Coordinator can log it by hand or dismiss it.
 *
 * Built on the same pattern as Ifta Admin's question intake. The website's enrollment form (Drupal Webform, "Student
 * Enrollment on Website") is read by its labels: First Name + Surname, Email Address and Contact Number fill the
 * application; every other answer (Nationality, ID Number, Course Selection, ...) is kept as written.
 *
 * Settings (in .env):
 *   ENROLLMENT_IMAP_HOST, ENROLLMENT_IMAP_PORT (993), ENROLLMENT_IMAP_SECURE (true),
 *   ENROLLMENT_IMAP_USER, ENROLLMENT_IMAP_PASS, ENROLLMENT_IMAP_MAILBOX (INBOX),
 *   ENROLLMENT_IMAP_PROCESSED (Processed; empty = leave messages where they are),
 *   ENROLLMENT_IMAP_INTERVAL_SECONDS (120), ENROLLMENT_IMAP_TLS_INSECURE (false)
 */
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { db, now, tx } from '../db.js';
import { audit } from '../audit.js';

export const MAIL_SCHEMA = `
CREATE TABLE IF NOT EXISTS enrollment_inbound_mails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox TEXT NOT NULL,
  uid_validity TEXT,
  uid INTEGER,
  message_id TEXT,
  received_at TEXT NOT NULL,
  from_addr TEXT,
  from_name TEXT,
  from_email TEXT,
  subject TEXT,
  status TEXT NOT NULL CHECK (status IN ('application','attention','duplicate','entered','dismissed')),
  problem TEXT,
  application_id INTEGER REFERENCES enrollment_applications(id) ON DELETE SET NULL,
  body_text TEXT,
  raw TEXT,
  moved INTEGER NOT NULL DEFAULT 0,
  dismiss_reason TEXT,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (mailbox, uid_validity, uid)
);
CREATE INDEX IF NOT EXISTS idx_enrollment_inbound_status ON enrollment_inbound_mails(status, received_at);
CREATE INDEX IF NOT EXISTS idx_enrollment_inbound_msgid ON enrollment_inbound_mails(message_id);
`;

const env = (k, d = '') => process.env[`ENROLLMENT_IMAP_${k}`] ?? d;
export const mailConfig = () => ({
  host: env('HOST'),
  port: Number(env('PORT', '993')),
  secure: env('SECURE') !== 'false',
  user: env('USER'),
  pass: env('PASS'),
  mailbox: env('MAILBOX') || 'INBOX',
  processed: env('PROCESSED', 'Processed'),
  intervalSeconds: Math.max(30, Number(env('INTERVAL_SECONDS', '120')) || 120),
  tlsInsecure: env('TLS_INSECURE') === 'true',
});
export const mailConfigured = () => { const c = mailConfig(); return !!(c.host && c.user && c.pass); };

/** The files attached to a mail (not the pictures inside its text, such as a logo in the signature). */
export const realAttachments = (parsed) => (parsed.attachments || []).filter((a) => !a.related && a.content?.length);

/* ---------- reading the form ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The form's labels (as they appear in the mail) and the application field each one fills. Every other label is kept
// as an extra detail on the application, under its own label.
const LABELS = [
  [/^(name|full name|full names|your name|applicant|applicant name|applicant's name|student name|student's name|name of applicant|submitted by)$/, 'name'],
  [/^(first name|first names|given name|given names|name\(s\))$/, 'firstName'],
  [/^(surname|last name|family name)$/, 'surname'],
  [/^(e-?mail|e-?mail address|your e-?mail|applicant e-?mail|applicant's e-?mail)$/, 'email'],
  [/^(telephone|telephone number|tel|phone|phone number|cell|cell number|cellphone|cellphone number|mobile|mobile number|contact number|whatsapp|whatsapp number)$/, 'phone'],
];
const keyOf = (label) => label.toLowerCase().replace(/[*]/g, '').replace(/\s+/g, ' ').trim();
const fieldOf = (label) => LABELS.find(([re]) => re.test(keyOf(label)))?.[1] ?? null;
/** "Label:" on its own line, or "Label: value" on one line. */
const splitLabel = (line) => {
  const m = /^([^:]{1,60}?)\s*:\s*(.*)$/.exec(line);
  if (!m || /https?$|^\d+$/i.test(m[1]) || m[1].split(' ').length > 8) return null;
  return { label: m[1].replace(/^[*•\-\s]+/, '').trim(), value: m[2].trim() };
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…' };
const decode = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

/** The mail's HTML as plain text: one table cell or paragraph per line. */
export function htmlToText(html) {
  return decode(String(html)
    .replace(/<(head|style|script|title)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n\n')
    .replace(/<\/(td|th|tr|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .split('\n').map((l) => l.replace(/[ \t ]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Where the element opened at `from` (a <div> or <fieldset>) closes, counting nested ones. */
function closeOf(src, from, tag) {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = from;
  let depth = 0;
  let m;
  while ((m = re.exec(src))) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return { innerEnd: m.index, end: re.lastIndex };
  }
  return { innerEnd: src.length, end: src.length };
}

/**
 * The website's application form (Drupal Webform) mails each answer as a <div> that starts with its <label>:
 *   <div id="webform-component-<key>"><label>Label </label> value</div>   (older mails)
 *   <div><label>Label </label> value</div>                                (current mails)
 * with repeated groups (previous institutes, report cards, previous students) in numbered fieldsets: the number is at
 * the end of the fieldset's id, or at the start of its legend ("2 - Previous Institute Details").
 * Reads the answers in order: [{label, value}], or null when the mail is not in that format.
 * - An answer in a numbered group gets the number after its label: "Institute Name (2)", unless the label already
 *   ends with it ("Report Card 2").
 * - A file answer is the file's name followed by its link on the website: "ID.pdf (https://...)".
 * - A list answer (several options ticked) has one option per line.
 */
export function readWebform(html) {
  const src = String(html || '');
  const byId = /id=["']?webform-component-/i.test(src);
  if (!byId && !/<div\b[^>]*>\s*<label\b/i.test(src)) return null;
  const groups = [];
  for (const m of src.matchAll(/<fieldset\b[^>]*>/gi)) {
    const { end, innerEnd } = closeOf(src, m.index, 'fieldset');
    const id = /id=["']?webform-component-([^"'\s>]+)/i.exec(m[0]);
    const legend = /<legend\b[^>]*>([\s\S]*?)<\/legend>/i.exec(src.slice(m.index, innerEnd));
    const n = (id && /-(\d+)$/.exec(id[1])) || (legend && /^\s*(\d+)\s*[-–—.:)]/.exec(htmlToText(legend[1])));
    if (n) groups.push({ start: m.index, end, n: Number(n[1]) });
  }
  const out = [];
  const seen = new Map();
  const answers = byId ? /<div\b[^>]*id=["']?webform-component-[^"'\s>]+["']?[^>]*>/gi : /<div\b[^>]*>(?=\s*<label\b)/gi;
  for (const m of src.matchAll(answers)) {
    const { innerEnd } = closeOf(src, m.index, 'div');
    const inner = src.slice(m.index + m[0].length, innerEnd);
    const lab = /<label[^>]*>([\s\S]*?)<\/label>/i.exec(inner);
    if (!lab) continue;
    let label = htmlToText(lab[1]).replace(/\s+/g, ' ').replace(/[\s:*]+$/, '').trim();
    if (!label) continue;
    let value = htmlToText(inner.slice(lab.index + lab[0].length)
      .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => `${htmlToText(text)} (${href})\n`)
      .replace(/<\/li>/gi, '\n'))
      .split('\n').map((l) => l.replace(/^[*•·\-\t ]+/, '').trim()).filter(Boolean).join('\n');
    // Some answers repeat their label first: "Medication Details * none".
    if (value.toLowerCase().startsWith(label.toLowerCase())) {
      const rest = value.slice(label.length);
      if (/^\s*\*/.test(rest)) value = rest.replace(/^\s*\*\s*/, '');
    }
    const group = groups.filter((g) => g.start < m.index && m.index < g.end).sort((x, y) => y.start - x.start)[0];
    if (group && !new RegExp(`\\b${group.n}$`).test(label)) label = `${label} (${group.n})`;
    const count = (seen.get(label) || 0) + 1;
    seen.set(label, count);
    if (count > 1) label = `${label} (${count})`;
    out.push({ label, value });
  }
  return out.length ? out : null;
}

/** Reads the labelled fields out of a mail's text, in order: [{label, value}]. */
export function readForm(text) {
  const out = [];
  let current = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const l = splitLabel(line);
    if (l && l.label) {
      current = { label: l.label, value: l.value };
      out.push(current);
    } else if (current) {
      current.value = current.value ? `${current.value}\n${line}` : line;
    }
  }
  return out.filter((f) => f.label);
}

/**
 * Turns a parsed mail into the values of an application, or explains why it can't.
 * replyTo: website forms usually set Reply-To to the applicant, used when the Email field is missing or unusable.
 */
export function applicationFromMail({ html, text, replyTo, fromName }) {
  const body = html ? htmlToText(html) : String(text || '').trim();
  const pairs = readWebform(html) || readForm(body);
  const known = {};
  const extra = {};
  for (const { label, value } of pairs) {
    const field = fieldOf(label);
    if (field) { if (!known[field]) known[field] = value.trim(); }
    else if (value.trim()) extra[label.slice(0, 80)] = value.trim().slice(0, 5000);
  }
  const typed = (known.email || '').trim().toLowerCase();
  const email = [typed, (replyTo || '').toLowerCase()].find((e) => EMAIL_RE.test(e)) || null;
  const name = (known.name || [known.firstName, known.surname].filter(Boolean).join(' ') || '').replace(/\s+/g, ' ').trim();
  if (!name && !typed) {
    return { problem: pairs.length ? 'The applicant’s name and email address could not be found in the mail.' : 'This does not look like an application form.', body };
  }
  if (!name && !email) return { problem: 'The form has no name, and the email address is not valid.', body };
  if (typed && !EMAIL_RE.test(typed)) extra['Email (as typed)'] = known.email;
  return {
    body,
    application: {
      name: (name || fromName || email.split('@')[0]).slice(0, 150),
      email,
      phone: known.phone ? known.phone.slice(0, 50) : null,
      fields: extra,
    },
  };
}

/* ---------- storing a message ---------- */

let onApplication = null;
/** enrollment.js creates the application (number, files, audit, notifications): fn(values, mail, attachments) → id */
export const setApplicationCreator = (fn) => { onApplication = fn; };

const insertMail = (m) => Number(db.prepare(`INSERT INTO enrollment_inbound_mails
    (mailbox, uid_validity, uid, message_id, received_at, from_addr, from_name, from_email, subject, status, problem, body_text, raw, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  .run(m.mailbox, m.uidValidity ?? null, m.uid ?? null, m.messageId, m.receivedAt, m.from, m.fromName, m.fromEmail, m.subject, m.status, m.problem ?? null, m.body ?? null, m.raw ?? null, now()).lastInsertRowid);

/**
 * Reads one message and files it: a new application, Needs attention, or a duplicate of one already read.
 * meta: { mailbox, uidValidity, uid, internalDate }
 */
export async function processMessage(source, meta = {}) {
  const parsed = await simpleParser(source, { skipImageLinks: true });
  const raw = Buffer.isBuffer(source) ? source.toString('utf8') : String(source);
  const messageId = parsed.messageId || null;
  const receivedAt = new Date(meta.internalDate || parsed.date || Date.now()).toISOString();
  const sender = parsed.replyTo?.value?.[0] || parsed.from?.value?.[0] || {};
  const base = {
    mailbox: meta.mailbox || 'INBOX', uidValidity: meta.uidValidity, uid: meta.uid, messageId, receivedAt, raw,
    from: parsed.from?.text?.slice(0, 300) || null, fromName: sender.name?.slice(0, 150) || null, fromEmail: sender.address?.toLowerCase().slice(0, 254) || null,
    subject: parsed.subject?.slice(0, 300) || null,
  };
  if (messageId && db.prepare("SELECT 1 FROM enrollment_inbound_mails WHERE message_id = ? AND status <> 'duplicate'").get(messageId)) {
    insertMail({ ...base, status: 'duplicate', raw: null });
    return { status: 'duplicate' };
  }
  const result = applicationFromMail({ html: parsed.html || null, text: parsed.text || '', replyTo: parsed.replyTo?.value?.[0]?.address, fromName: parsed.replyTo?.value?.[0]?.name });
  if (result.problem || !onApplication) {
    const problem = result.problem || 'The enrollment app is not ready to take applications.';
    const id = insertMail({ ...base, status: 'attention', problem, body: (result.body || parsed.text || '').slice(0, 100000) });
    audit(null, 'enrollment.mail_attention', { actor: { id: null, name: 'Mail intake', email: 'system' }, targetType: 'enrollment_mail', targetId: id, targetLabel: base.from || base.subject || 'Mail',
      details: { problem, subject: base.subject, from: base.from, receivedAt, messageId } });
    return { status: 'attention', mailId: id, problem };
  }
  return tx(() => {
    const mailId = insertMail({ ...base, status: 'application', body: result.body.slice(0, 100000) });
    const applicationId = onApplication(result.application, { id: mailId, receivedAt, messageId, subject: base.subject }, realAttachments(parsed));
    db.prepare('UPDATE enrollment_inbound_mails SET application_id = ? WHERE id = ?').run(applicationId, mailId);
    return { status: 'application', mailId, applicationId };
  });
}

/** The attachments of a stored mail, read again from the original message. */
/**
 * Reads the emails that need attention again: one the app couldn't read before (the website changed its email, say)
 * becomes an application once it can. → the number of applications made.
 */
export async function rereadAttention() {
  if (!onApplication) return 0;
  let made = 0;
  for (const m of db.prepare("SELECT id, raw, received_at, message_id, subject FROM enrollment_inbound_mails WHERE status = 'attention' AND raw IS NOT NULL ORDER BY id").all()) {
    try {
      const parsed = await simpleParser(m.raw, { skipImageLinks: true });
      const result = applicationFromMail({ html: parsed.html || null, text: parsed.text || '', replyTo: parsed.replyTo?.value?.[0]?.address, fromName: parsed.replyTo?.value?.[0]?.name });
      if (result.problem) continue;
      tx(() => {
        if (db.prepare("SELECT status FROM enrollment_inbound_mails WHERE id = ?").get(m.id)?.status !== 'attention') return;
        db.prepare("UPDATE enrollment_inbound_mails SET status = 'application', problem = NULL, body_text = ? WHERE id = ?").run(result.body.slice(0, 100000), m.id);
        const applicationId = onApplication(result.application, { id: m.id, receivedAt: m.received_at, messageId: m.message_id, subject: m.subject }, realAttachments(parsed));
        db.prepare('UPDATE enrollment_inbound_mails SET application_id = ? WHERE id = ?').run(applicationId, m.id);
        made++;
      });
    } catch (err) { console.error(`[enrollment] could not read email ${m.id} again:`, err.message); }
  }
  return made;
}

export async function mailAttachments(mailId) {
  const raw = db.prepare('SELECT raw FROM enrollment_inbound_mails WHERE id = ?').get(mailId)?.raw;
  return raw ? realAttachments(await simpleParser(raw, { skipImageLinks: true })) : [];
}

/* ---------- the mailbox ---------- */

const STATUS_KEY = 'enrollment:mail-status';
let running = null;
export const mailStatus = () => {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(STATUS_KEY);
  const s = row ? JSON.parse(row.value) : {};
  return {
    configured: mailConfigured(), mailbox: mailConfig().user || null, intervalSeconds: mailConfig().intervalSeconds, running: !!running, ...s,
    attention: db.prepare("SELECT COUNT(*) AS n FROM enrollment_inbound_mails WHERE status = 'attention'").get().n,
  };
};
const saveStatus = (s) => {
  let prev = {};
  try { prev = JSON.parse(db.prepare('SELECT value FROM app_meta WHERE key = ?').get(STATUS_KEY)?.value || '{}'); } catch { /* reset */ }
  db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(STATUS_KEY, JSON.stringify({ ...prev, ...s }));
};

/** Finds the Processed folder (servers often keep folders under INBOX.), creating it if needed. */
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

/** Checks the mailbox once (at most one check runs at a time). Never throws; the result is saved as the status. */
export function checkMailbox() {
  if (!running) running = runCheck().finally(() => { running = null; });
  return running;
}

async function runCheck() {
  const cfg = mailConfig();
  if (!mailConfigured()) return { ok: false, configured: false };
  const started = now();
  const result = { applications: await rereadAttention(), attention: 0, duplicates: 0, fetched: 0 };
  const client = new ImapFlow({
    host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.pass },
    logger: false, disableAutoIdle: true, socketTimeout: 60_000, tls: { rejectUnauthorized: !cfg.tlsInsecure },
  });
  client.on('error', () => {}); // reported through the status instead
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
        const known = db.prepare('SELECT id FROM enrollment_inbound_mails WHERE mailbox = ? AND uid_validity = ? AND uid = ?').get(cfg.mailbox, uidValidity, m.uid);
        if (!known) {
          const r = await processMessage(m.source, { mailbox: cfg.mailbox, uidValidity, uid: m.uid, internalDate: m.internalDate });
          result[r.status === 'application' ? 'applications' : r.status === 'attention' ? 'attention' : 'duplicates']++;
        }
        handled.push(m.uid);
      }
      if (cfg.processed && handled.length) {
        await client.messageMove(handled, await processedPath(client, cfg.processed), { uid: true });
        db.prepare(`UPDATE enrollment_inbound_mails SET moved = 1 WHERE mailbox = ? AND uid_validity = ? AND uid IN (${handled.map(() => '?').join(',')})`).run(cfg.mailbox, uidValidity, ...handled);
      }
    } finally { lock.release(); }
    await client.logout();
    saveStatus({ lastRunAt: started, lastOkAt: now(), lastError: null, last: result });
    if (result.applications || result.attention) console.log(`Enrollment mail intake: ${result.applications} new application(s), ${result.attention} need attention.`);
    return { ok: true, ...result };
  } catch (err) {
    const message = err.authenticationFailed ? 'The mailbox refused the user name or password.'
      : err.code === 'ENOTFOUND' ? `The mail server ${cfg.host} could not be found.`
      : err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' ? `Could not connect to ${cfg.host}:${cfg.port}.`
      : err.responseText || err.message || 'The mailbox could not be read.';
    saveStatus({ lastRunAt: started, lastError: message });
    console.error('Enrollment mail intake failed:', message);
    try { client.close(); } catch { /* already closed */ }
    return { ok: false, error: message };
  }
}
