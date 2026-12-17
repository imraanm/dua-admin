/**
 * Enrollment Applications.
 *
 * Workflow (as described so far; see README → Enrollment Applications):
 *
 *   awaiting_processing ──(Application Coordinator verifies the checks)──┬─ all fine ──> awaiting_approval
 *                                                                         └─ any not ──> failed_validation  (applicant emailed: re-apply)
 *   awaiting_approval ──(Approver)──┬─ approve (comment optional) ──> awaiting_letter
 *                                   └─ reject  (comment required) ──> rejected  (applicant emailed)
 *   awaiting_letter ──(ATII Letter Generator)──┬─ ATII reference + letter → application pack emailed ──> pack_sent
 *     pack_sent: every visaFollowUpDays (14) the applicant is emailed to ask about their visa application,
 *     until staff record that the visa was granted or refused, or stop the follow-ups. Each email has a link
 *     (/p/enrollment/visa/<token>, valid for a while after each email) where the applicant reports their visa status;
 *     once granted they give their arrival date and upload their visa; or they stop the emails.
 *   pack_sent ──(staff mark the student as arrived)──> arrived
 *                                              └─ decline (reason required) ──> back to awaiting_processing,
 *                                                 marked as returned, for the coordinator to verify again
 *
 * An application number is given when an application passes verification. Coordinators are reminded
 * about applications that wait in "Awaiting processing" too long. The checks, applicant emails,
 * reminder timing and number prefix are settings (Enrollment → Settings).
 *
 * Still to come: reading applications from the applications mailbox, the real application number
 * format, and which documents make up the application pack (uploaded under Settings).
 */
import fs from 'node:fs';
import path from 'node:path';
import express, { Router } from 'express';
import { db, now, tx } from '../db.js';
import { config } from '../config.js';
import { audit } from '../audit.js';
import { sendMail } from '../mailer.js';
import { notify } from '../notify.js';
import { registerJob } from '../jobs.js';
import { httpError, requirePerm, str, intParam, date, oneOf } from '../middleware.js';
import { localDate } from '../time.js';
import { randomToken } from '../security.js';
import * as intake from './enrollment-mail.js';
import * as quality from './enrollment-docquality.js';

export const STATUSES = [
  { key: 'awaiting_processing', label: 'Awaiting processing' },
  { key: 'awaiting_approval', label: 'Awaiting approval' },
  { key: 'awaiting_letter', label: 'With letter generator' },
  { key: 'pack_sent', label: 'Application pack sent' },
  { key: 'arrived', label: 'Arrived' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'failed_validation', label: 'Failed verification' },
];
const STATUS_KEYS = STATUSES.map((s) => s.key);
const statusLabel = (k) => STATUSES.find((s) => s.key === k)?.label || k;

const FIELDS = {
  applicantName: { col: 'applicant_name' },
  email: { col: 'email' },
  phone: { col: 'phone' },
  receivedOn: { col: 'received_on' },
  notes: { col: 'notes' },
};

/* ---------- settings ---------- */

export const DEFAULT_SETTINGS = {
  reminderAfterHours: 48,
  reminderRepeatHours: 24,
  visaFollowUpDays: 14,
  emails: {
    failed_validation: {
      subject: 'Your application could not be processed',
      body: `Dear {{applicantName}},

Thank you for your application to {{institution}}.

Unfortunately we could not process it, because the following details were missing or incorrect:
{{failedChecks}}
{{reason}}

Please submit a new application with the correct details.

Kind regards,
{{institution}}`,
    },
    pack: {
      subject: 'Your application pack: {{applicationNumber}}',
      body: `Dear {{applicantName}},

We are pleased to let you know that your application to {{institution}} (application number {{applicationNumber}}) has been approved.

Please find your application pack attached, including your ATII letter (reference {{letterReference}}).

Kind regards,
{{institution}}`,
    },
    visa_followup: {
      subject: 'Your visa application: {{applicationNumber}}',
      body: `Dear {{applicantName}},

We sent you your application pack for {{institution}} on {{packSentOn}} (application number {{applicationNumber}}).

Please let us know the status of your visa application (have you applied yet, and have you received a decision?) using this link, which works for a limited time:
{{updateLink}}

We will send you this reminder every few weeks until we hear that you have your visa. If you have decided not to continue with your application, you can stop these reminders on the same page.

Kind regards,
{{institution}}`,
    },
    arrival: {
      subject: 'Congratulations on your visa: when will you arrive?',
      body: `Dear {{applicantName}},

Congratulations on your visa! Please use this link to tell us when you expect to arrive, and to upload a copy of your visa:
{{updateLink}}

The link works for a limited time; we will send you a new one if needed.

Kind regards,
{{institution}}`,
    },
    document_retake: {
      subject: 'Please send a clearer copy of your {{documents}}',
      body: `Dear {{applicantName}},

Thank you for your application to {{institution}}.

We could not read the copy of your {{documents}} that came with your application:
{{documentProblems}}

Please take a new photo and upload it using this link, which works for a limited time:
{{retakeLink}}

For a clear photo: lay the document on a dark, flat surface, make sure all four corners show, and turn the flash off so there is no glare. We accept JPG, PNG, HEIC or PDF files up to about 10 MB.

Kind regards,
{{institution}}`,
    },
    rejected: {
      subject: 'Your application {{applicationNumber}}',
      body: `Dear {{applicantName}},

Thank you for your application to {{institution}} (application number {{applicationNumber}}).

We regret to inform you that your application has been declined.
{{reason}}

Kind regards,
{{institution}}`,
    },
  },
  institutionName: '',
  // ID and passport copies: how clear they must be, and whether the applicant is emailed for a retake
  documentQuality: { ...quality.QUALITY_DEFAULTS, emailApplicant: true },
};

function getSettings() {
  const row = db.prepare("SELECT value FROM enrollment_settings WHERE key = 'settings'").get();
  const saved = row ? JSON.parse(row.value) : {};
  return {
    ...DEFAULT_SETTINGS, ...saved,
    documentQuality: { ...DEFAULT_SETTINGS.documentQuality, ...(saved.documentQuality || {}) },
    emails: Object.fromEntries(Object.keys(DEFAULT_SETTINGS.emails).map((k) => [k, { ...DEFAULT_SETTINGS.emails[k], ...(saved.emails?.[k] || {}) }])),
  };
}
const saveSettings = (s) => db.prepare("INSERT INTO enrollment_settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(s));

// The verification checks Imraan gave (8 Dec 2026). Administrators can change them under Settings.
// The third value lists the form answers shown under the check, so the coordinator sees the documents next to it:
// each matches the start of a form label ("Applicant name" is the application's own name).
const SAMPLE_CHECKS = [
  ['Name and surname match the documents', 'The name and surname on the form match those on the uploaded ID or passport copy and the other documents.', 'Applicant name, ID Copy, Passport'],
  ['ID or passport number matches', 'The ID number or passport number on the form matches the uploaded ID or passport copy.', 'ID Number, ID Copy, Passport'],
  ['Previous academic records verified', 'The previous institute’s report cards or academic records are uploaded and in order.', 'Previous Institute, Previous Institues, Previous Studies'],
  ['Letter of recommendation verified', 'The letter of recommendation is uploaded and in order.', 'Letter of recommendation'],
];
const docList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const checkShape = (c) => ({ id: c.id, label: c.label, description: c.description, documents: docList(c.documents) });
const PLACEHOLDER_CHECKS = ['Applicant details are complete', 'Required documents are attached', 'Applicant meets the entry requirements'];
const activeChecks = () => db.prepare('SELECT * FROM enrollment_checks WHERE active = 1 ORDER BY sort, id').all();

/* ---------- shaping ---------- */

const SELECT = `SELECT a.*, cu.name AS created_by_name, vu.name AS verified_by_name, du.name AS decided_by_name, ru.name AS returned_by_name, lu.name AS letter_by_name, au.name AS arrived_by_name
                FROM enrollment_applications a
                LEFT JOIN users cu ON cu.id = a.created_by
                LEFT JOIN users vu ON vu.id = a.verified_by
                LEFT JOIN users du ON du.id = a.decided_by
                LEFT JOIN users ru ON ru.id = a.returned_by
                LEFT JOIN users lu ON lu.id = a.letter_by
                LEFT JOIN users au ON au.id = a.arrived_by`;
const get = (id) => db.prepare(`${SELECT} WHERE a.id = ?`).get(id);
const label = (a) => `${a.application_number || a.reference} · ${a.applicant_name}`;
const person = (id, name) => (id ? { id, name: name || 'Former user' } : null);

const shape = (a, { full = false } = {}) => ({
  id: a.id, reference: a.reference, applicationNumber: a.application_number,
  letterReference: a.letter_reference,
  applicantName: a.applicant_name, email: a.email, phone: a.phone,
  receivedOn: a.received_on, status: a.status, statusLabel: statusLabel(a.status), notes: a.notes,
  createdBy: person(a.created_by, a.created_by_name), createdAt: a.created_at, updatedAt: a.updated_at,
  waitingSince: a.status === 'awaiting_processing' ? (a.returned_at || a.created_at) : null,
  visaStatus: a.visa_status, arrivalDate: a.arrival_date,
  returnedReason: a.status === 'awaiting_processing' && a.returned_at ? a.return_reason : null,
  source: a.source || 'manual',
  ...(full && {
    verification: a.verified_at ? {
      by: person(a.verified_by, a.verified_by_name), at: a.verified_at,
      checks: JSON.parse(a.verification_checks || '[]'), note: a.verification_note, passed: a.status !== 'failed_validation',
    } : null,
    decision: a.decided_at ? {
      by: person(a.decided_by, a.decided_by_name), at: a.decided_at,
      decision: a.status === 'rejected' ? 'rejected' : 'approved', comment: a.decision_comment,
    } : null,
    returned: a.returned_at ? { by: person(a.returned_by, a.returned_by_name), at: a.returned_at, reason: a.return_reason } : null,
    arrived: a.arrived_at ? { at: a.arrived_at, by: person(a.arrived_by, a.arrived_by_name) } : null,
    visaDocument: fileInfo(latestFile('visa', a.id)),
    formFields: a.fields ? JSON.parse(a.fields) : null,
    applicationFiles: db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND active = 1 ORDER BY id").all(a.id).map(fileInfo),
    documentCheck: documentCheckState(a),
    mail: a.mail_id ? db.prepare('SELECT id, from_addr, subject, received_at FROM enrollment_inbound_mails WHERE id = ?').get(a.mail_id) : null,
    visa: ['pack_sent', 'arrived'].includes(a.status) ? {
      status: a.visa_status, note: a.visa_note, updatedAt: a.visa_updated_at, arrivalDate: a.arrival_date,
      every: Number(getSettings().visaFollowUpDays) || 14,
      followUps: a.followup_count, lastFollowUpAt: a.last_followup_at, stoppedAt: a.followups_stopped_at,
      stoppedByApplicant: a.applicant_stopped_at ? { at: a.applicant_stopped_at, reason: a.applicant_stop_reason } : null,
      nextFollowUpAt: a.followups_stopped_at ? null : new Date(Date.parse(a.last_followup_at || a.letter_at) + (Number(getSettings().visaFollowUpDays) || 14) * 864e5).toISOString(),
    } : null,
    letter: a.letter_at ? { by: person(a.letter_by, a.letter_by_name), at: a.letter_at, reference: a.letter_reference } : null,
    emails: db.prepare('SELECT id, kind, to_addr, subject, body, status, error, attachments, created_at FROM enrollment_emails WHERE application_id = ? ORDER BY id DESC').all(a.id)
      .map((e) => ({ id: e.id, kind: e.kind, to: e.to_addr, subject: e.subject, body: e.body, status: e.status, error: e.error, attachments: e.attachments ? JSON.parse(e.attachments) : [], at: e.created_at })),
    letterFile: fileInfo(db.prepare("SELECT * FROM enrollment_files WHERE kind = 'letter' AND application_id = ? AND active = 1 ORDER BY id DESC LIMIT 1").get(a.id)),
  }),
});

/* ---------- files (application pack documents, ATII letters) ---------- */

const filesDir = () => path.join(config.dataDir, 'files', 'enrollment');
const fileInfo = (f) => (f ? {
  id: f.id, name: f.name, size: f.size, at: f.created_at,
  ...(f.doc_type && { docType: f.doc_type, quality: f.quality ? JSON.parse(f.quality) : null, byApplicant: !!f.by_applicant, replaced: !f.active }),
} : null);
const latestFile = (kind, appId) => db.prepare('SELECT * FROM enrollment_files WHERE kind = ? AND application_id = ? AND active = 1 ORDER BY id DESC LIMIT 1').get(kind, appId);
const packDocuments = () => db.prepare("SELECT * FROM enrollment_files WHERE kind = 'pack' AND active = 1 ORDER BY id").all();

/** Saves an uploaded file (raw request body; name in ?name=). */
function saveUpload(req, kind, applicationId = null) {
  const name = String(req.query.name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 150);
  if (!name) throw httpError(400, 'The file needs a name.');
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw httpError(400, 'The file is empty.');
  const dir = path.join(filesDir(), kind === 'pack' ? 'pack' : `applications/${applicationId}`);
  fs.mkdirSync(dir, { recursive: true });
  const stored = `${Date.now()}-${name}`;
  fs.writeFileSync(path.join(dir, stored), req.body);
  const { lastInsertRowid } = db.prepare(`INSERT INTO enrollment_files (kind, application_id, name, mime, size, path, active, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(kind, applicationId, name, String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), req.body.length, path.relative(filesDir(), path.join(dir, stored)), req.user?.id ?? null, now());
  return db.prepare('SELECT * FROM enrollment_files WHERE id = ?').get(Number(lastInsertRowid));
}
/** Saves a file that came with an application email (kind 'application'). */
function saveBuffer(kind, applicationId, name, mime, content, userId = null) {
  const clean = String(name || 'attachment').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 150) || 'attachment';
  const dir = path.join(filesDir(), `applications/${applicationId}`);
  fs.mkdirSync(dir, { recursive: true });
  const stored = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${clean}`;
  fs.writeFileSync(path.join(dir, stored), content);
  const { lastInsertRowid } = db.prepare(`INSERT INTO enrollment_files (kind, application_id, name, mime, size, path, active, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
    .run(kind, applicationId, clean, String(mime || 'application/octet-stream').slice(0, 100), content.length, path.relative(filesDir(), path.join(dir, stored)), userId, now());
  return db.prepare('SELECT * FROM enrollment_files WHERE id = ?').get(Number(lastInsertRowid));
}

/**
 * Creates an application from an email: by the mail intake (req null), or by a coordinator from a mail that needed
 * attention. The mail's attachments are saved on the application.
 */
function createFromMail(v, mail, attachments, req = null) {
  const receivedOn = localDate(new Date(mail.receivedAt));
  const ts = now();
  return tx(() => {
    const reference = nextReference(receivedOn);
    const fields = v.fields && Object.keys(v.fields).length ? JSON.stringify(v.fields) : null;
    const id = Number(db.prepare(`INSERT INTO enrollment_applications
      (reference, applicant_name, email, phone, received_on, status, notes, created_by, created_at, updated_at, source, mail_id, fields)
      VALUES (?, ?, ?, ?, ?, 'awaiting_processing', ?, ?, ?, ?, 'email', ?, ?)`)
      .run(reference, v.name, v.email ?? null, v.phone ?? null, receivedOn, v.notes ?? null, req?.user?.id ?? null, ts, ts, mail.id ?? null, fields).lastInsertRowid);
    for (const att of attachments) saveBuffer('application', id, att.filename, att.contentType, att.content, req?.user?.id ?? null);
    const a = get(id);
    const details = { reference, applicantName: a.applicant_name, receivedOn, via: 'email', subject: mail.subject || null, attachments: attachments.map((x) => x.filename || 'attachment') };
    if (req) audit(req, 'enrollment.create', { targetType: TARGET, targetId: id, targetLabel: label(a), details });
    else audit(null, 'enrollment.create', { actor: { id: null, name: 'Mail intake', email: 'system' }, targetType: TARGET, targetId: id, targetLabel: label(a), details });
    if (!req) {
      for (const uid of usersWithPermission('enrollment.validate')) {
        notify(uid, { type: 'enrollment_received', title: `New application from ${a.applicant_name}`, body: `Received by email${mail.subject ? `: ${mail.subject}` : ''}`, link: `#/app/enrollment/${id}` });
      }
    }
    return id;
  });
}
intake.setApplicationCreator((v, mail, attachments) => {
  const id = createFromMail(v, mail, attachments);
  setImmediate(() => checkDocuments(id).catch((err) => console.error('[enrollment] document check failed:', err.message)));
  return id;
});

/* ---------- ID and passport copies: are they clear enough? ---------- */

// The applicant's link to upload a clearer copy works this long, and only while the application is still being processed
const DOCS_LINK_DAYS = 21;
const DOCS_LINK_STATUSES = ['awaiting_processing', 'awaiting_approval', 'awaiting_letter'];
const running = new Map(); // application id → the check in progress

/** Hosts the website's form links to (files on the website are fetched from these only). */
const documentHosts = () => String(process.env.ENROLLMENT_DOCUMENT_HOSTS ?? 'dua.org.za').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
const allowedLink = (u) => {
  try {
    const url = new URL(u);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.port && documentHosts().some((h) => host === h || host.endsWith(`.${h}`)) ? url : null;
  } catch { return null; }
};

/** Downloads a file the form links to (an ID or passport copy on the website). null when it can't. */
async function download(url) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'DUA-Admin document check' } });
    if (!res.ok || !res.body) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > quality.MAX_BYTES + 1) break; // keep enough to know it's too big
      chunks.push(chunk);
    }
    return { content: Buffer.concat(chunks), mime: res.headers.get('content-type') || 'application/octet-stream' };
  } catch { return null; }
}

/**
 * The application's ID and passport copies: attachments named like one (id-copy.png, passport.pdf) or named in a form
 * answer labelled like one ("ID Copy", "Passport"). A form answer whose file didn't come with the email is downloaded
 * from the website and saved on the application.
 */
async function identifyDocuments(a) {
  const files = db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND active = 1 ORDER BY id").all(a.id);
  const fields = a.fields ? JSON.parse(a.fields) : {};
  const linked = []; // [{type, name, url}]
  for (const [lbl, value] of Object.entries(fields)) {
    const type = quality.documentType(lbl);
    if (!type || /number|\bno\b/i.test(lbl)) continue;
    for (const line of String(value).split('\n')) {
      const m = /^(.*) \((https:\/\/[^\s)]+)\)$/.exec(line.trim());
      if (m) linked.push({ type, name: m[1].trim(), url: m[2] });
    }
  }
  const setType = (f, type) => { if (f.doc_type !== type) db.prepare('UPDATE enrollment_files SET doc_type = ? WHERE id = ?').run(type, f.id); f.doc_type = type; };
  for (const f of files) {
    if (f.doc_type) continue;
    const named = linked.find((l) => l.name.toLowerCase() === f.name.toLowerCase());
    const type = named?.type || quality.documentType(f.name.replace(/\.[a-z0-9]+$/i, ''));
    if (type) setType(f, type);
  }
  for (const l of linked) {
    if (files.some((f) => f.doc_type === l.type) || db.prepare('SELECT 1 FROM enrollment_files WHERE application_id = ? AND source_url = ?').get(a.id, l.url)) continue;
    const url = allowedLink(l.url);
    if (!url) continue;
    const got = await download(url);
    if (!got) continue;
    const f = saveBuffer('application', a.id, l.name, got.mime, got.content);
    db.prepare('UPDATE enrollment_files SET source_url = ? WHERE id = ?').run(l.url, f.id);
    setType(f, l.type);
    files.push(f);
  }
  return db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND active = 1 AND doc_type IS NOT NULL ORDER BY id").all(a.id);
}

/** The ID or passport number the applicant typed on the form, if any. */
const formNumber = (a, type) => {
  const fields = a.fields ? JSON.parse(a.fields) : {};
  // Each copy is compared with its own number only: an ID copy with "ID Number", a passport copy with "Passport Number".
  const number = (re) => Object.entries(fields).find(([k]) => re.test(k) && /number|\bno\b/i.test(k));
  const hit = type === 'passport' ? number(/passport/i) : number(/\b(id|identity)\b/i);
  return hit ? hit[1] : null;
};

/** Checks one saved file and records the result on it. */
async function checkFile(a, f) {
  const settings = getSettings().documentQuality;
  let content;
  try { content = fs.readFileSync(path.join(filesDir(), f.path)); } catch { content = null; }
  const result = await quality.checkDocument(content, { type: f.doc_type, name: f.name, mime: f.mime, formNumber: formNumber(a, f.doc_type), settings });
  db.prepare('UPDATE enrollment_files SET quality = ? WHERE id = ?').run(JSON.stringify(result), f.id);
  return { ...f, quality: JSON.stringify(result), result };
}

const unclear = (files) => files.filter((f) => f.result.verdict === 'poor').map((f) => ({ type: f.doc_type, name: f.name, problems: f.result.problems }));

/** A fresh private link for the applicant to upload clearer copies. */
function docsLink(a) {
  const token = a.docs_token && a.docs_token_expires_at > now() ? a.docs_token : randomToken();
  db.prepare('UPDATE enrollment_applications SET docs_token = ?, docs_token_expires_at = ? WHERE id = ?').run(token, new Date(Date.now() + DOCS_LINK_DAYS * 864e5).toISOString(), a.id);
  return get(a.id);
}

/** Emails the applicant to retake the unclear copies (with their private upload link). */
async function askForRetake(a, documents, req = null) {
  const after = docsLink(a);
  db.prepare('UPDATE enrollment_applications SET docs_retake_requested_at = ? WHERE id = ?').run(now(), a.id);
  await emailApplicant(after, 'document_retake', { documents });
  const actor = req ? undefined : { actor: { id: null, name: 'Document check', email: 'system' } };
  audit(req, 'enrollment.document_retake', { ...actor, targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { documents: documents.map((d) => `${quality.DOCUMENT_LABEL[d.type]}: ${d.name}`) } });
}

/**
 * Checks the application's ID and passport copies. Unclear ones are flagged for the coordinator and, unless switched
 * off in Settings, the applicant is emailed once to upload a clearer copy. emailApplicant: false only re-checks.
 */
export function checkDocuments(id, { emailApplicant: email = true } = {}) {
  if (running.has(id)) return running.get(id);
  const job = (async () => {
    let a = get(id);
    if (!a) return [];
    const docs = await identifyDocuments(a);
    const checked = [];
    for (const f of docs) checked.push(await checkFile(a, f));
    a = get(id);
    const poor = unclear(checked);
    db.prepare('UPDATE enrollment_applications SET docs_checked_at = ? WHERE id = ?').run(now(), id);
    if (poor.length) {
      audit(null, 'enrollment.document_unclear', { actor: { id: null, name: 'Document check', email: 'system' }, targetType: TARGET, targetId: id, targetLabel: label(a),
        details: { documents: poor.map((d) => `${quality.DOCUMENT_LABEL[d.type]} (${d.name}): ${d.problems.join(' ')}`) } });
      if (email && getSettings().documentQuality.emailApplicant && !a.docs_retake_requested_at && a.email && DOCS_LINK_STATUSES.includes(a.status)) await askForRetake(a, poor);
    }
    return checked.map((f) => fileInfo(f));
  })().finally(() => running.delete(id));
  running.set(id, job);
  return job;
}
/** Resolves once every document check in progress has finished (tests). */
export const documentChecksIdle = async () => { while (running.size) await Promise.allSettled([...running.values()]); };

/** For the application page: the ID/passport copies and whether any is unclear. */
function documentCheckState(a) {
  const docs = db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND doc_type IS NOT NULL ORDER BY id").all(a.id).map(fileInfo);
  const current = docs.filter((d) => !d.replaced);
  return {
    running: running.has(a.id),
    checkedAt: a.docs_checked_at,
    documents: current,
    replaced: docs.filter((d) => d.replaced),
    unclear: current.filter((d) => d.quality?.verdict === 'poor').length,
    retakeRequestedAt: a.docs_retake_requested_at,
    linkExpiresAt: a.docs_token && DOCS_LINK_STATUSES.includes(a.status) ? a.docs_token_expires_at : null,
  };
}

const attachment = (f) => ({ filename: f.name, path: path.join(filesDir(), f.path), contentType: f.mime });
const upload = express.raw({ type: () => true, limit: '25mb' });

function counts() {
  const c = Object.fromEntries(STATUS_KEYS.map((k) => [k, 0]));
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM enrollment_applications GROUP BY status').all()) c[r.status] = r.n;
  return c;
}

/* ---------- numbering ---------- */

/** Intake reference for the year the application was received, e.g. ENR-2026-0001. */
function nextReference(receivedOn) {
  const year = receivedOn.slice(0, 4);
  const last = db.prepare('SELECT reference FROM enrollment_applications WHERE reference LIKE ? ORDER BY reference DESC LIMIT 1').get(`ENR-${year}-%`);
  return `ENR-${year}-${String(last ? Number(last.reference.split('-')[2]) + 1 : 1).padStart(4, '0')}`;
}

/** Application number, given when an application passes verification. Placeholder format: <prefix>-<year>-<0001>. */
/** The application number: the year and a number that starts again at 0001 each year, e.g. 2026-0001. */
function nextApplicationNumber() {
  const stem = `${localDate(new Date()).slice(0, 4)}-`;
  const last = db.prepare('SELECT application_number AS n FROM enrollment_applications WHERE application_number LIKE ? ORDER BY length(application_number) DESC, application_number DESC LIMIT 1').get(`${stem}%`);
  return `${stem}${String(last ? Number(last.n.slice(stem.length)) + 1 : 1).padStart(4, '0')}`;
}

/* ---------- applicant emails ---------- */

const fill = (tpl, vars) => tpl.replace(/\{\{(\w+)\}\}/g, (_m, k) => vars[k] ?? '');

/** Writes the email to the application (always) and sends it when there is an address. Never throws. */
async function emailApplicant(a, kind, { reason = '', failedChecks = [], attachments = [], documents = [] } = {}) {
  const s = getSettings();
  const tpl = s.emails[kind];
  const vars = {
    applicantName: a.applicant_name, reference: a.reference, applicationNumber: a.application_number || '', letterReference: a.letter_reference || '',
    updateLink: a.followup_token ? `${config.appUrl}/p/enrollment/visa/${a.followup_token}` : '',
    arrivalDate: a.arrival_date ? new Date(`${a.arrival_date}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
    packSentOn: a.letter_at ? new Date(a.letter_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
    institution: s.institutionName || config.appName,
    reason: reason ? `\n${kind === 'rejected' ? 'Reason' : 'Note'}: ${reason}\n` : '',
    failedChecks: failedChecks.map((c) => `- ${c}`).join('\n'),
    retakeLink: a.docs_token ? `${config.appUrl}/p/enrollment/documents/${a.docs_token}` : '',
    documents: documents.map((d) => quality.DOCUMENT_LABEL[d.type].replace(/ copy$/, '').replace(/^ID$/, 'ID')).filter((v, i, x) => x.indexOf(v) === i).join(' and ') || 'ID or passport',
    documentProblems: documents.map((d) => `- ${quality.DOCUMENT_LABEL[d.type]} (${d.name}): ${d.problems.join(' ') || 'it could not be read.'}`).join('\n'),
  };
  const subject = fill(tpl.subject, vars).trim();
  const body = fill(tpl.body, vars).replace(/\n{3,}/g, '\n\n').trim();
  const files = attachments.length ? JSON.stringify(attachments.map((f) => f.filename)) : null;
  const ins = (status, error = null) => db.prepare(`INSERT INTO enrollment_emails (application_id, kind, to_addr, subject, body, status, error, attachments, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(a.id, kind, a.email, subject, body, status, error, files, now());
  if (!a.email) return ins('no_address', 'The application has no email address.');
  try {
    const r = await sendMail({ to: a.email, subject, text: body, attachments });
    ins(r.delivered ? 'sent' : 'saved', r.delivered ? null : 'Email is not set up (SMTP); saved to data/outbox instead.');
  } catch (err) {
    console.error('[enrollment mail]', err.message);
    ins('failed', String(err.message || err).slice(0, 500));
  }
}

/* ---------- who to tell ---------- */

// access.js depends on the app catalog, which includes this module: load it once everything is set up
let computeAccess = null;
import('../access.js').then((m) => { computeAccess = m.computeAccess; });

/** Active, non-administrator users who hold this permission (administrators aren't sent workflow notices). */
function usersWithPermission(perm) {
  return db.prepare('SELECT id FROM users WHERE is_active = 1').all().map((u) => u.id)
    .filter((id) => { const acc = computeAccess(id); return !acc.isAdmin && acc.permissions.includes(perm); });
}

export const VISA_STATUSES = [
  { key: 'not_applied', label: 'Not applied yet' },
  { key: 'applied', label: 'Applied, waiting for a decision' },
  { key: 'granted', label: 'Visa granted' },
  { key: 'refused', label: 'Visa refused' },
];

/**
 * After the pack is sent the applicant is asked about their visa every visaFollowUpDays; once the visa is granted,
 * the question becomes their arrival date. The emails stop when the arrival date is known, the visa is refused,
 * the applicant stops them, or staff stop them.
 */
const followUpsDone = (visa, arrival, hasVisaDoc) => visa === 'refused' || (visa === 'granted' && !!arrival && hasVisaDoc);
const hasVisaDoc = (id) => !!latestFile('visa', id);
/** The link in follow-up emails works for a while after each email. */
const linkLifetime = () => (Math.max(1, Number(getSettings().visaFollowUpDays) || 14) + 7) * 864e5;
const followUpKind = (a) => (a.visa_status === 'granted' ? 'arrival' : 'visa_followup');

async function sendFollowUp(a, at = Date.now()) {
  db.prepare('UPDATE enrollment_applications SET last_followup_at = ?, followup_count = followup_count + 1, followup_token = COALESCE(followup_token, ?), followup_token_expires_at = ? WHERE id = ?')
    .run(new Date(at).toISOString(), randomToken(), new Date(at + linkLifetime()).toISOString(), a.id);
  await emailApplicant(get(a.id), followUpKind(a));
}

/** Sends the follow-up emails that are due. Returns the number sent. */
export async function runVisaFollowUps(at = Date.now()) {
  const every = Math.max(1, Number(getSettings().visaFollowUpDays) || 14) * 864e5;
  let sent = 0;
  for (const a of db.prepare("SELECT * FROM enrollment_applications WHERE status = 'pack_sent' AND followups_stopped_at IS NULL AND email IS NOT NULL").all()) {
    if (at - Date.parse(a.last_followup_at || a.letter_at) < every) continue;
    await sendFollowUp(a, at);
    sent++;
  }
  return sent;
}

/**
 * Records a visa update from staff or the applicant. When the visa is newly granted and the arrival date isn't known,
 * the applicant is asked for it straight away.
 */
async function applyVisaUpdate(a, { visa, note, arrivalDate, followUps }, { req = null, applicant = false } = {}) {
  let stopped = a.followups_stopped_at;
  if (followUps === true) {
    if (a.applicant_stopped_at) throw httpError(400, 'The applicant asked not to receive these emails, so they can’t be restarted.');
    if (followUpsDone(visa, arrivalDate, hasVisaDoc(a.id))) throw httpError(400, 'Nothing left to ask: the visa was refused, or the arrival date and visa are in.');
    stopped = null;
  }
  if (followUps === false || followUpsDone(visa, arrivalDate, hasVisaDoc(a.id))) stopped ||= now();
  const ts = now();
  db.prepare('UPDATE enrollment_applications SET visa_status = ?, visa_note = ?, arrival_date = ?, visa_updated_at = ?, followups_stopped_at = ?, updated_at = ? WHERE id = ?')
    .run(visa, note, arrivalDate, ts, stopped, ts, a.id);
  const details = { status: VISA_STATUSES.find((x) => x.key === visa)?.label ?? null, arrivalDate, note, followUps: stopped ? 'stopped' : 'on', ...(applicant && { byApplicant: true }) };
  audit(req, 'enrollment.visa', { ...(applicant && { actor: { id: null, name: a.applicant_name, email: a.email || 'applicant' } }), targetType: TARGET, targetId: a.id, targetLabel: label(a), details });
  if (applicant) {
    for (const id of usersWithPermission('enrollment.visa')) {
      notify(id, { type: 'enrollment_visa', title: `${a.applicant_name} (${a.application_number}) updated their visa status: ${details.status}${arrivalDate ? `, arriving ${arrivalDate}` : ''}`, body: note || '', link: `#/app/enrollment/${a.id}` });
    }
  }
  const after = get(a.id);
  if (visa === 'granted' && a.visa_status !== 'granted' && !arrivalDate && !stopped && after.email) await sendFollowUp(after);
  return get(a.id);
}

/** Reminds coordinators about applications waiting in "Awaiting processing" too long. Returns the number of people reminded. */
export function runReminders(at = Date.now()) {
  const s = getSettings();
  const after = Math.max(1, Number(s.reminderAfterHours) || 48) * 36e5;
  const repeat = Math.max(1, Number(s.reminderRepeatHours) || 24) * 36e5;
  const due = [];
  for (const a of db.prepare("SELECT id, COALESCE(returned_at, created_at) AS since FROM enrollment_applications WHERE status = 'awaiting_processing'").all()) {
    const age = at - Date.parse(a.since);
    if (age < after) continue;
    const key = `enrollment.waiting:${a.id}:${Math.floor((age - after) / repeat)}`;
    if (db.prepare('SELECT 1 FROM notification_sent WHERE key = ?').get(key)) continue;
    db.prepare('INSERT INTO notification_sent (key, sent_at) VALUES (?, ?)').run(key, now());
    due.push(a);
  }
  if (!due.length) return 0;
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM enrollment_applications WHERE status = 'awaiting_processing'").get().n;
  const people = usersWithPermission('enrollment.validate');
  const hours = Math.round(after / 36e5);
  const span = hours % 24 === 0 ? `${hours / 24} day${hours === 24 ? '' : 's'}` : `${hours} hours`;
  for (const id of people) {
    notify(id, {
      type: 'enrollment_waiting',
      title: due.length === 1 ? 'An application has been awaiting processing for more than ' + span : `${due.length} applications have been awaiting processing for more than ${span}`,
      body: `${waiting} application${waiting === 1 ? ' is' : 's are'} awaiting processing in total.`,
      link: '#/app/enrollment?status=awaiting_processing',
    });
  }
  return people.length;
}

/* ---------- input ---------- */

function readInput(b, creating) {
  const out = {};
  if (b.applicantName !== undefined || creating) out.applicantName = str(b.applicantName, { field: 'Applicant name', max: 150, required: true });
  if (b.email !== undefined) {
    const e = str(b.email, { field: 'Email', max: 254 });
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw httpError(400, 'Enter a valid email address.');
    out.email = e ? e.toLowerCase() : null;
  }
  if (b.phone !== undefined) out.phone = str(b.phone, { field: 'Phone', max: 40 });
  if (b.receivedOn !== undefined) out.receivedOn = date(b.receivedOn, 'Received on');
  if (b.notes !== undefined) out.notes = str(b.notes, { field: 'Notes', max: 5000 });
  return out;
}

const TARGET = 'enrollment_application';

/* ---------- module ---------- */

export default {
  key: 'enrollment',
  name: 'Enrollment Applications',
  description: 'Track enrollment applications sent to the institution.',
  order: 10,
  permissions: [
    { key: 'enrollment.create', label: 'Log new applications by hand' },
    { key: 'enrollment.edit', label: 'Edit application details (before verification)' },
    { key: 'enrollment.validate', label: 'Verify applications (Application Coordinator)' },
    { key: 'enrollment.decide', label: 'Approve or reject applications (Approver)' },
    { key: 'enrollment.letters', label: 'Send application packs, or decline approved applications (ATII Letter Generator)' },
    { key: 'enrollment.visa', label: 'Record visa status, visa document and arrival; stop follow-up emails' },
    { key: 'enrollment.delete', label: 'Delete applications' },
    { key: 'enrollment.settings', label: 'Manage checks, applicant emails and reminders' },
  ],
  roles: [
    {
      key: 'application_coordinator',
      name: 'Application Coordinator',
      description: 'Logs applications, verifies their details and sends verified applications for approval.',
      sections: ['enrollment'],
      permissions: ['enrollment.create', 'enrollment.edit', 'enrollment.validate', 'enrollment.visa'],
    },
    {
      key: 'approver',
      name: 'Approver',
      description: 'Approves or rejects verified applications.',
      sections: ['enrollment'],
      permissions: ['enrollment.decide'],
    },
    {
      key: 'letter_generator',
      name: 'ATII Letter Generator',
      description: 'Enters the ATII reference, uploads the ATII letter and sends the application pack; or declines back to the coordinators with a reason.',
      sections: ['enrollment'],
      permissions: ['enrollment.letters', 'enrollment.visa'],
    },
  ],
  notificationTypes: {
    enrollment_waiting: 'Applications awaiting processing too long',
    enrollment_approval: 'Applications waiting for approval',
    enrollment_letter: 'Approved applications waiting for their pack',
    enrollment_returned: 'Applications sent back to coordinators',
    enrollment_optout: 'Applicants who stop the visa reminders',
    enrollment_visa: 'Applicants who update their visa status or arrival date',
    enrollment_received: 'New applications received by email, and emails that need attention',
    enrollment_documents: 'Applicants who send a new ID or passport copy',
  },
  schema: `
    CREATE TABLE IF NOT EXISTS enrollment_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reference TEXT NOT NULL UNIQUE,
      applicant_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      received_on TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'awaiting_processing',
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_enrollment_status ON enrollment_applications(status);
    CREATE TABLE IF NOT EXISTS enrollment_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      description TEXT,
      sort INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS enrollment_emails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL REFERENCES enrollment_applications(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      to_addr TEXT,
      subject TEXT,
      body TEXT,
      status TEXT NOT NULL,              -- sent | saved (no SMTP) | failed | no_address
      error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS enrollment_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS enrollment_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,                 -- pack (standard document in every pack) | letter (an application's ATII letter) | visa (the applicant's visa)
      application_id INTEGER REFERENCES enrollment_applications(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      mime TEXT,
      size INTEGER,
      path TEXT NOT NULL,                 -- relative to data/files/enrollment
      active INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );`,

  migrate() {
    const cols = db.prepare('PRAGMA table_info(enrollment_applications)').all().map((c) => c.name);
    const add = (col, type) => { if (!cols.includes(col)) db.exec(`ALTER TABLE enrollment_applications ADD COLUMN ${col} ${type}`); };
    add('application_number', 'TEXT');
    add('verified_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('verified_at', 'TEXT');
    add('verification_checks', 'TEXT');
    add('verification_note', 'TEXT');
    add('decided_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('decided_at', 'TEXT');
    add('decision_comment', 'TEXT');
    add('returned_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('returned_at', 'TEXT');
    add('return_reason', 'TEXT');
    add('letter_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('letter_at', 'TEXT');
    add('letter_reference', 'TEXT');
    add('visa_status', 'TEXT');
    add('visa_note', 'TEXT');
    add('visa_updated_at', 'TEXT');
    add('followups_stopped_at', 'TEXT');
    add('last_followup_at', 'TEXT');
    add('followup_count', 'INTEGER NOT NULL DEFAULT 0');
    add('followup_token', 'TEXT');
    add('applicant_stop_reason', 'TEXT');
    add('applicant_stopped_at', 'TEXT');
    add('arrival_date', 'TEXT');
    add('followup_token_expires_at', 'TEXT');
    add('arrived_at', 'TEXT');
    add('arrived_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('source', "TEXT NOT NULL DEFAULT 'manual'"); // manual | email
    add('mail_id', 'INTEGER');
    add('fields', 'TEXT'); // the application form's other details, as written: {label: value}
    db.exec(intake.MAIL_SCHEMA);
    if (!db.prepare('PRAGMA table_info(enrollment_checks)').all().some((c) => c.name === 'documents')) db.exec('ALTER TABLE enrollment_checks ADD COLUMN documents TEXT');
    const ecols = db.prepare('PRAGMA table_info(enrollment_emails)').all().map((c) => c.name);
    if (!ecols.includes('attachments')) db.exec('ALTER TABLE enrollment_emails ADD COLUMN attachments TEXT');
    add('docs_checked_at', 'TEXT');           // when the ID / passport copies were last checked for clarity
    add('docs_retake_requested_at', 'TEXT');  // when the applicant was asked for a clearer copy
    add('docs_token', 'TEXT');                // the applicant's private link to upload clearer copies
    add('docs_token_expires_at', 'TEXT');
    const fcols = db.prepare('PRAGMA table_info(enrollment_files)').all().map((c) => c.name);
    for (const [col, type] of [['doc_type', 'TEXT'], ['quality', 'TEXT'], ['source_url', 'TEXT'], ['by_applicant', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!fcols.includes(col)) db.exec(`ALTER TABLE enrollment_files ADD COLUMN ${col} ${type}`); // doc_type: id | passport; quality: the clarity check (JSON)
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_enrollment_number ON enrollment_applications(application_number)');
    // The first version's placeholder statuses
    db.exec(`UPDATE enrollment_applications SET status = 'awaiting_processing' WHERE status NOT IN (${STATUS_KEYS.map((k) => `'${k}'`).join(',')})`);
    if (!db.prepare('SELECT 1 FROM enrollment_checks LIMIT 1').get()) {
      const ins = db.prepare('INSERT INTO enrollment_checks (label, description, sort, active, created_at, documents) VALUES (?, ?, ?, 1, ?, ?)');
      SAMPLE_CHECKS.forEach(([l, d, docs], i) => ins.run(l, d, i + 1, now(), docs));
    }
  },

  upgrades: [
    {
      // The real checks show their documents
      id: 'enrollment-check-documents',
      run() {
        for (const [l, , docs] of SAMPLE_CHECKS) db.prepare('UPDATE enrollment_checks SET documents = ? WHERE label = ? AND documents IS NULL').run(docs, l);
      },
    },
    {
      // The placeholder checks of the first version give way to the real ones, unless an administrator changed them
      id: 'enrollment-real-checks',
      run() {
        const rows = db.prepare('SELECT label FROM enrollment_checks').all().map((r) => r.label);
        if (rows.length !== PLACEHOLDER_CHECKS.length || !rows.every((l) => PLACEHOLDER_CHECKS.includes(l))) return;
        db.prepare('UPDATE enrollment_checks SET active = 0').run();
        const ins = db.prepare('INSERT INTO enrollment_checks (label, description, sort, active, created_at, documents) VALUES (?, ?, ?, 1, ?, ?)');
        SAMPLE_CHECKS.forEach(([l, d, docs], i) => ins.run(l, d, 10 + i, now(), docs));
      },
    },
    {
      // The first version's Enrollment Administrator / Officer roles give way to the workflow roles
      id: 'enrollment-workflow-roles',
      run() {
        const role = (k) => db.prepare('SELECT * FROM roles WHERE key = ?').get(k);
        const REPLACE = { enrollment_admin: ['application_coordinator', 'approver'], enrollment_officer: ['application_coordinator'] };
        for (const [oldKey, newKeys] of Object.entries(REPLACE)) {
          const old = role(oldKey);
          if (!old) continue;
          for (const u of db.prepare('SELECT u.* FROM users u JOIN user_roles ur ON ur.user_id = u.id WHERE ur.role_id = ?').all(old.id)) {
            for (const nk of newKeys) {
              const nr = role(nk);
              if (nr && db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)').run(u.id, nr.id, now()).changes) {
                audit(null, 'user.role_add', { targetType: 'user', targetId: u.id, targetLabel: `${u.name} <${u.email}>`, details: { role: nr.name, upgrade: `Replaces the ${old.name} role` } });
              }
            }
          }
          db.prepare('DELETE FROM roles WHERE id = ?').run(old.id);
          audit(null, 'role.delete', { targetType: 'role', targetId: old.id, targetLabel: old.name, details: { upgrade: 'Replaced by the enrollment workflow roles' } });
        }
      },
    },
  ],

  router() {
    const r = Router();

    /* ----- mail intake: mails that need attention ----- */
    const mailShape = (m, full = false) => ({
      id: m.id, receivedAt: m.received_at, from: m.from_addr, fromName: m.from_name, fromEmail: m.from_email, subject: m.subject,
      status: m.status, problem: m.problem, applicationId: m.application_id, dismissReason: m.dismiss_reason, decidedAt: m.decided_at,
      ...(full && { body: m.body_text }),
    });
    r.get('/inbox', requirePerm('enrollment.create'), (req, res) => {
      const mails = db.prepare("SELECT * FROM enrollment_inbound_mails WHERE status = 'attention' ORDER BY received_at DESC").all();
      res.json({ status: intake.mailStatus(), mails: mails.map((m) => mailShape(m)) });
    });
    r.post('/inbox/check', requirePerm('enrollment.create'), async (req, res) => {
      if (!intake.mailConfigured()) throw httpError(400, 'The applications mailbox is not set up yet. Add the ENROLLMENT_IMAP_ settings to the .env file and restart.');
      res.json({ result: await intake.checkMailbox(), status: intake.mailStatus() });
    });
    const loadMail = (req) => {
      const m = db.prepare('SELECT * FROM enrollment_inbound_mails WHERE id = ?').get(intParam(req.params.mailId, 'mail'));
      if (!m) throw httpError(404, 'Email not found.');
      return m;
    };
    r.get('/inbox/:mailId', requirePerm('enrollment.create'), async (req, res) => {
      const m = loadMail(req);
      const atts = await intake.mailAttachments(m.id);
      res.json({ mail: { ...mailShape(m, true), attachments: atts.map((x) => ({ name: x.filename || 'attachment', size: x.content.length })) } });
    });
    r.post('/inbox/:mailId/create', requirePerm('enrollment.create'), async (req, res) => {
      const m = loadMail(req);
      if (m.status !== 'attention') throw httpError(409, 'This email has already been dealt with.');
      const v = readInput(req.body || {}, true);
      const atts = await intake.mailAttachments(m.id);
      const id = createFromMail({ name: v.applicantName, email: v.email, phone: v.phone, notes: v.notes }, { id: m.id, receivedAt: m.received_at, subject: m.subject }, atts, req);
      setImmediate(() => checkDocuments(id).catch((err) => console.error('[enrollment] document check failed:', err.message)));
      db.prepare("UPDATE enrollment_inbound_mails SET status = 'entered', application_id = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(id, req.user.id, now(), m.id);
      res.status(201).json({ application: shape(get(id), { full: true }) });
    });
    r.post('/inbox/:mailId/dismiss', requirePerm('enrollment.create'), (req, res) => {
      const m = loadMail(req);
      if (m.status !== 'attention') throw httpError(409, 'This email has already been dealt with.');
      const reason = str(req.body?.reason, { field: 'Reason', max: 500 }) || null;
      db.prepare("UPDATE enrollment_inbound_mails SET status = 'dismissed', dismiss_reason = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(reason, req.user.id, now(), m.id);
      audit(req, 'enrollment.mail_dismissed', { targetType: 'enrollment_mail', targetId: m.id, targetLabel: m.from_addr || m.subject || 'Email', details: { subject: m.subject, from: m.from_addr, reason } });
      res.json({ ok: true });
    });
    const load = (req) => {
      const a = get(intParam(req.params.id));
      if (!a) throw httpError(404, 'Application not found.');
      return a;
    };

    r.get('/', (req, res) => {
      const where = [];
      const args = [];
      if (req.query.status && STATUS_KEYS.includes(req.query.status)) { where.push('a.status = ?'); args.push(req.query.status); }
      const q = String(req.query.q || '').trim();
      if (q) {
        where.push('(a.applicant_name LIKE ? OR a.email LIKE ? OR a.reference LIKE ? OR a.application_number LIKE ? OR a.phone LIKE ? OR a.letter_reference LIKE ?)');
        args.push(...Array(6).fill(`%${q}%`));
      }
      const order = ['awaiting_processing', 'awaiting_approval', 'awaiting_letter'].includes(req.query.status) ? 'a.created_at ASC, a.id ASC' : 'a.received_on DESC, a.id DESC';
      const rows = db.prepare(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}`).all(...args);
      const s = getSettings();
      res.json({ applications: rows.map((a) => shape(a)), statuses: STATUSES, counts: counts(), reminderAfterHours: s.reminderAfterHours,
        mail: req.can('enrollment.create') ? { configured: intake.mailConfigured(), attention: intake.mailStatus().attention } : null });
    });

    /* settings (registered before /:id) */
    r.get('/settings', requirePerm('enrollment.settings'), (_req, res) => {
      res.json({ settings: getSettings(), defaults: DEFAULT_SETTINGS, packDocuments: packDocuments().map(fileInfo), checks: db.prepare('SELECT * FROM enrollment_checks ORDER BY active DESC, sort, id').all()
        .map((c) => ({ ...checkShape(c), active: !!c.active })) });
    });

    r.put('/settings', requirePerm('enrollment.settings'), (req, res) => {
      const b = req.body || {};
      const cur = getSettings();
      const num = (v, field, min, max) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${field} must be between ${min} and ${max}.`);
        return Math.round(n);
      };
      const next = {
        reminderAfterHours: b.reminderAfterHours !== undefined ? num(b.reminderAfterHours, 'Remind after (hours)', 1, 24 * 60) : cur.reminderAfterHours,
        reminderRepeatHours: b.reminderRepeatHours !== undefined ? num(b.reminderRepeatHours, 'Repeat every (hours)', 1, 24 * 60) : cur.reminderRepeatHours,
        visaFollowUpDays: b.visaFollowUpDays !== undefined ? num(b.visaFollowUpDays, 'Visa follow-up (days)', 1, 365) : cur.visaFollowUpDays,
        institutionName: b.institutionName !== undefined ? str(b.institutionName, { field: 'Institution name', max: 150 }) || '' : cur.institutionName,
        documentQuality: b.documentQuality === undefined ? cur.documentQuality : {
          minShortSide: b.documentQuality.minShortSide !== undefined ? num(b.documentQuality.minShortSide, 'Smallest photo size (pixels)', 100, 5000) : cur.documentQuality.minShortSide,
          minSharpness: b.documentQuality.minSharpness !== undefined ? num(b.documentQuality.minSharpness, 'Sharpness needed', 1, 1000) : cur.documentQuality.minSharpness,
          minReadableWords: b.documentQuality.minReadableWords !== undefined ? num(b.documentQuality.minReadableWords, 'Readable words needed', 1, 100) : cur.documentQuality.minReadableWords,
          emailApplicant: b.documentQuality.emailApplicant !== undefined ? !!b.documentQuality.emailApplicant : cur.documentQuality.emailApplicant,
        },
        emails: Object.fromEntries(Object.keys(DEFAULT_SETTINGS.emails).map((k) => [k, {
          subject: b.emails?.[k]?.subject !== undefined ? str(b.emails[k].subject, { field: 'Subject', max: 200, required: true }) : cur.emails[k].subject,
          body: b.emails?.[k]?.body !== undefined ? str(b.emails[k].body, { field: 'Email text', max: 10000, required: true }) : cur.emails[k].body,
        }])),
      };
      const changes = {};
      for (const k of ['reminderAfterHours', 'reminderRepeatHours', 'visaFollowUpDays', 'institutionName']) if (cur[k] !== next[k]) changes[k] = { from: cur[k], to: next[k] };
      for (const k of Object.keys(next.documentQuality)) if (cur.documentQuality[k] !== next.documentQuality[k]) changes[`documentQuality.${k}`] = { from: cur.documentQuality[k], to: next.documentQuality[k] };
      for (const k of Object.keys(next.emails)) if (JSON.stringify(cur.emails[k]) !== JSON.stringify(next.emails[k])) changes[`email:${k}`] = { from: '(previous text)', to: '(new text)' };
      saveSettings(next);
      if (Object.keys(changes).length) audit(req, 'enrollment.settings', { targetType: 'enrollment_settings', targetLabel: 'Enrollment settings', details: { changes } });
      res.json({ settings: getSettings() });
    });

    r.post('/settings/checks', requirePerm('enrollment.settings'), (req, res) => {
      const lbl = str(req.body?.label, { field: 'Check', max: 200, required: true });
      const desc = str(req.body?.description, { field: 'Description', max: 500 });
      const sort = (db.prepare('SELECT MAX(sort) AS m FROM enrollment_checks').get().m || 0) + 1;
      const docs = docList(str(req.body?.documents, { field: 'Documents', max: 500 })).join(', ') || null;
      const { lastInsertRowid } = db.prepare('INSERT INTO enrollment_checks (label, description, sort, active, created_at, documents) VALUES (?, ?, ?, 1, ?, ?)').run(lbl, desc, sort, now(), docs);
      audit(req, 'enrollment.check_add', { targetType: 'enrollment_check', targetId: Number(lastInsertRowid), targetLabel: lbl });
      res.status(201).json({ ok: true });
    });

    r.patch('/settings/checks/:id', requirePerm('enrollment.settings'), (req, res) => {
      const c = db.prepare('SELECT * FROM enrollment_checks WHERE id = ?').get(intParam(req.params.id));
      if (!c) throw httpError(404, 'Check not found.');
      const b = req.body || {};
      const next = {
        label: b.label !== undefined ? str(b.label, { field: 'Check', max: 200, required: true }) : c.label,
        description: b.description !== undefined ? str(b.description, { field: 'Description', max: 500 }) : c.description,
        active: b.active !== undefined ? (b.active ? 1 : 0) : c.active,
        documents: b.documents !== undefined ? (docList(str(b.documents, { field: 'Documents', max: 500 })).join(', ') || null) : c.documents,
      };
      db.prepare('UPDATE enrollment_checks SET label = ?, description = ?, active = ?, documents = ? WHERE id = ?').run(next.label, next.description, next.active, next.documents, c.id);
      const changes = {};
      for (const k of Object.keys(next)) if ((c[k] ?? null) !== (next[k] ?? null)) changes[k] = { from: c[k], to: next[k] };
      if (Object.keys(changes).length) audit(req, 'enrollment.check_update', { targetType: 'enrollment_check', targetId: c.id, targetLabel: next.label, details: { changes } });
      res.json({ ok: true });
    });

    r.post('/settings/pack-documents', requirePerm('enrollment.settings'), upload, (req, res) => {
      const f = saveUpload(req, 'pack');
      audit(req, 'enrollment.pack_document_add', { targetType: 'enrollment_file', targetId: f.id, targetLabel: f.name });
      res.status(201).json({ file: fileInfo(f) });
    });

    r.delete('/settings/pack-documents/:id', requirePerm('enrollment.settings'), (req, res) => {
      const f = db.prepare("SELECT * FROM enrollment_files WHERE id = ? AND kind = 'pack' AND active = 1").get(intParam(req.params.id));
      if (!f) throw httpError(404, 'Document not found.');
      db.prepare('UPDATE enrollment_files SET active = 0 WHERE id = ?').run(f.id); // the file is kept: packs already sent list it
      audit(req, 'enrollment.pack_document_remove', { targetType: 'enrollment_file', targetId: f.id, targetLabel: f.name });
      res.json({ ok: true });
    });

    r.get('/files/:fileId', (req, res) => {
      const f = db.prepare('SELECT * FROM enrollment_files WHERE id = ?').get(intParam(req.params.fileId, 'file'));
      if (!f) throw httpError(404, 'File not found.');
      res.setHeader('Content-Type', f.mime || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`);
      res.sendFile(path.join(filesDir(), f.path));
    });

    r.post('/settings/run-reminders', requirePerm('enrollment.settings'), async (req, res) => {
      const at = req.body?.at ? Date.parse(req.body.at) : Date.now(); // `at` lets the tests look ahead in time
      res.json({ reminded: runReminders(at), visaFollowUps: await runVisaFollowUps(at) });
    });

    /* applications */
    r.get('/:id', (req, res) => {
      const a = load(req);
      res.json({ visaStatuses: VISA_STATUSES, application: shape(a, { full: true }), packDocuments: packDocuments().map(fileInfo), checks: activeChecks().map(checkShape), statuses: STATUSES });
    });

    r.get('/:id/history', (req, res) => {
      const a = load(req);
      const entries = db.prepare(`SELECT id, at, actor_label, action, details FROM audit_log WHERE target_type = ? AND target_id = ? ORDER BY id DESC`).all(TARGET, String(a.id));
      res.json({
        entries: entries.map((e) => ({
          id: e.id, at: e.at, action: e.action,
          actor: (/^(.*) <.*>$/.exec(e.actor_label || '')?.[1]) || e.actor_label,
          details: e.details ? JSON.parse(e.details) : null,
        })),
      });
    });

    r.post('/', requirePerm('enrollment.create'), (req, res) => {
      const v = readInput(req.body || {}, true);
      const receivedOn = v.receivedOn || localDate(new Date());
      const ts = now();
      const id = tx(() => {
        const reference = nextReference(receivedOn);
        const { lastInsertRowid } = db.prepare(`INSERT INTO enrollment_applications
          (reference, applicant_name, email, phone, received_on, status, notes, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'awaiting_processing', ?, ?, ?, ?)`)
          .run(reference, v.applicantName, v.email ?? null, v.phone ?? null, receivedOn, v.notes ?? null, req.user.id, ts, ts);
        const a = get(Number(lastInsertRowid));
        audit(req, 'enrollment.create', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { reference, applicantName: a.applicant_name, receivedOn, via: 'by hand' } });
        return a.id;
      });
      res.status(201).json({ application: shape(get(id), { full: true }) });
    });

    r.patch('/:id', requirePerm('enrollment.edit'), (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_processing') throw httpError(409, 'Only applications awaiting processing can be edited.');
      const v = readInput(req.body || {}, false);
      if ('receivedOn' in v && !v.receivedOn) throw httpError(400, 'Received on is required.');
      const changes = {};
      for (const [k, val] of Object.entries(v)) {
        const col = FIELDS[k].col;
        if ((a[col] ?? null) !== (val ?? null)) changes[k] = { from: a[col] ?? null, to: val ?? null };
      }
      if (Object.keys(changes).length) {
        db.prepare(`UPDATE enrollment_applications SET ${Object.keys(changes).map((k) => `${FIELDS[k].col} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
          .run(...Object.keys(changes).map((k) => changes[k].to), now(), a.id);
        audit(req, 'enrollment.update', { targetType: TARGET, targetId: a.id, targetLabel: label(get(a.id)), details: { changes } });
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** Application Coordinator: answers every check. All fine → awaiting approval (numbered); any not → failed verification. */
    r.post('/:id/verify', requirePerm('enrollment.validate'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_processing') throw httpError(409, 'This application has already been verified.');
      const answers = req.body?.checks || {};
      const checks = activeChecks();
      if (!checks.length) throw httpError(400, 'There are no checks set up. Ask an administrator to add them under Enrollment → Settings.');
      const results = checks.map((c) => {
        const v = answers[c.id];
        if (v !== true && v !== false) throw httpError(400, `Answer every check: “${c.label}” is not answered.`);
        return { id: c.id, label: c.label, ok: v };
      });
      const note = str(req.body?.note, { field: 'Note', max: 2000 });
      const passed = results.every((x) => x.ok);
      if (!passed && !note) throw httpError(400, 'Add a note explaining what is missing or incorrect; it is included in the email to the applicant.');
      const ts = now();
      tx(() => {
        const number = passed ? (a.application_number || nextApplicationNumber()) : a.application_number;
        db.prepare(`UPDATE enrollment_applications SET status = ?, application_number = ?, verified_by = ?, verified_at = ?, verification_checks = ?, verification_note = ?, updated_at = ? WHERE id = ?`)
          .run(passed ? 'awaiting_approval' : 'failed_validation', number, req.user.id, ts, JSON.stringify(results), note, ts, a.id);
        audit(req, passed ? 'enrollment.verified' : 'enrollment.verification_failed', { targetType: TARGET, targetId: a.id, targetLabel: label(get(a.id)),
          details: { applicationNumber: number, failed: results.filter((x) => !x.ok).map((x) => x.label), note } });
      });
      const after = get(a.id);
      if (passed) {
        for (const id of usersWithPermission('enrollment.decide')) {
          notify(id, { type: 'enrollment_approval', title: `Application ${after.application_number} (${after.applicant_name}) is waiting for approval`, link: `#/app/enrollment/${a.id}` });
        }
      } else {
        await emailApplicant(after, 'failed_validation', { reason: note, failedChecks: results.filter((x) => !x.ok).map((x) => x.label) });
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** Checks the ID and passport copies again (e.g. after changing the settings). Doesn't email the applicant. */
    r.post('/:id/documents/check', requirePerm('enrollment.validate'), async (req, res) => {
      const a = load(req);
      await checkDocuments(a.id, { emailApplicant: false });
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** Coordinator: emails the applicant a link to upload a clearer ID or passport copy. */
    r.post('/:id/documents/retake', requirePerm('enrollment.validate'), async (req, res) => {
      const a = load(req);
      if (!DOCS_LINK_STATUSES.includes(a.status)) throw httpError(409, 'Clearer copies can be asked for while the application is being processed.');
      if (!a.email) throw httpError(400, 'The application has no email address. Add one first.');
      const docs = db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND active = 1 AND doc_type IS NOT NULL ORDER BY id").all(a.id);
      if (!docs.length) throw httpError(400, 'This application has no ID or passport copy to retake.');
      const poor = docs.map((f) => ({ f, q: f.quality ? JSON.parse(f.quality) : null })).filter(({ q }) => q?.verdict !== 'good');
      const list = (poor.length ? poor : docs.map((f) => ({ f, q: null }))).map(({ f, q }) => ({ type: f.doc_type, name: f.name, problems: q?.problems || [] }));
      await askForRetake(a, list, req);
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** ATII Letter Generator: uploads the ATII letter for an approved application (replaces an earlier upload). */
    r.post('/:id/letter-file', requirePerm('enrollment.letters'), upload, (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_letter') throw httpError(409, 'Letters can only be added to approved applications waiting for their pack.');
      db.prepare("UPDATE enrollment_files SET active = 0 WHERE kind = 'letter' AND application_id = ?").run(a.id);
      const f = saveUpload(req, 'letter', a.id);
      audit(req, 'enrollment.letter_upload', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { file: f.name } });
      res.status(201).json({ file: fileInfo(f) });
    });

    /**
     * ATII Letter Generator: either sends the application pack (ATII reference number + letter + the standard documents),
     * or declines with a reason and sends the application back to the coordinators.
     */
    r.post('/:id/letter', requirePerm('enrollment.letters'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_letter') throw httpError(409, 'Only approved applications waiting for their pack can be handled here.');
      const action = oneOf(req.body?.action, ['send_pack', 'decline'], 'Action', null);
      if (!action) throw httpError(400, 'Choose send pack or decline.');
      const ts = now();
      if (action === 'send_pack') {
        const ref = str(req.body?.reference, { field: 'ATII reference number', max: 100, required: true });
        const letter = db.prepare("SELECT * FROM enrollment_files WHERE kind = 'letter' AND application_id = ? AND active = 1 ORDER BY id DESC LIMIT 1").get(a.id);
        if (!letter) throw httpError(400, 'Upload the ATII letter first.');
        if (!a.email) throw httpError(400, 'The application has no email address, so the pack can’t be emailed. Ask a coordinator to add one.');
        db.prepare("UPDATE enrollment_applications SET status = 'pack_sent', letter_by = ?, letter_at = ?, letter_reference = ?, followup_token = COALESCE(followup_token, ?), followup_token_expires_at = ?, updated_at = ? WHERE id = ?").run(req.user.id, ts, ref, randomToken(), new Date(Date.now() + linkLifetime()).toISOString(), ts, a.id);
        const docs = [...packDocuments(), letter];
        audit(req, 'enrollment.pack_sent', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { reference: ref, documents: docs.map((d) => d.name) } });
        await emailApplicant(get(a.id), 'pack', { attachments: docs.map(attachment) });
      } else {
        const reason = str(req.body?.reason, { field: 'Reason', max: 2000 });
        if (!reason) throw httpError(400, 'A reason is required when declining an application.');
        db.prepare(`UPDATE enrollment_applications SET status = 'awaiting_processing', returned_by = ?, returned_at = ?, return_reason = ?,
                    verified_by = NULL, verified_at = NULL, verification_checks = NULL, verification_note = NULL,
                    decided_by = NULL, decided_at = NULL, decision_comment = NULL, updated_at = ? WHERE id = ?`).run(req.user.id, ts, reason, ts, a.id);
        audit(req, 'enrollment.returned', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { reason, previous: { verifiedAt: a.verified_at, decidedAt: a.decided_at, approvalComment: a.decision_comment } } });
        for (const id of usersWithPermission('enrollment.validate')) {
          notify(id, { type: 'enrollment_returned', title: `Application ${a.application_number} (${a.applicant_name}) was sent back by the letter generator`, body: `Reason: ${reason}`, link: `#/app/enrollment/${a.id}` });
        }
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    r.post('/:id/visa-document', requirePerm('enrollment.visa'), upload, (req, res) => {
      const a = load(req);
      if (a.status !== 'pack_sent' || a.visa_status !== 'granted') throw httpError(409, 'The visa can be added once the visa is recorded as granted.');
      const f = saveUpload(req, 'visa', a.id);
      audit(req, 'enrollment.visa_document', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { file: f.name } });
      if (a.arrival_date && !a.followups_stopped_at) db.prepare('UPDATE enrollment_applications SET followups_stopped_at = ? WHERE id = ?').run(now(), a.id);
      res.status(201).json({ application: shape(get(a.id), { full: true }) });
    });

    /** Staff mark the student as arrived. */
    r.post('/:id/arrived', requirePerm('enrollment.visa'), (req, res) => {
      const a = load(req);
      if (a.status !== 'pack_sent') throw httpError(409, 'Only applications whose pack was sent can be marked as arrived.');
      const on = date(req.body?.date, 'Arrival date') || localDate(new Date());
      const ts = now();
      db.prepare("UPDATE enrollment_applications SET status = 'arrived', arrived_at = ?, arrived_by = ?, arrival_date = ?, followups_stopped_at = COALESCE(followups_stopped_at, ?), updated_at = ? WHERE id = ?")
        .run(on, req.user.id, on, ts, ts, a.id);
      audit(req, 'enrollment.arrived', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { date: on } });
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** Staff record the visa status and arrival date, or stop / restart the follow-up emails. */
    r.post('/:id/visa', requirePerm('enrollment.visa'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'pack_sent') throw httpError(409, 'Visa status is recorded once the application pack has been sent.');
      const b = req.body || {};
      const visa = b.status !== undefined ? (b.status ? oneOf(b.status, VISA_STATUSES.map((x) => x.key), 'Visa status', null) : null) : a.visa_status;
      const note = b.note !== undefined ? str(b.note, { field: 'Note', max: 2000 }) : a.visa_note;
      const arrivalDate = b.arrivalDate !== undefined ? date(b.arrivalDate, 'Arrival date') : a.arrival_date;
      if (arrivalDate && visa !== 'granted') throw httpError(400, 'An arrival date can only be recorded once the visa is granted.');
      const after = await applyVisaUpdate(a, { visa, note, arrivalDate, followUps: b.followUps }, { req });
      res.json({ application: shape(after, { full: true }) });
    });

    /** Approver: approve (comment optional) or reject (comment required; the applicant is emailed). */
    r.post('/:id/decision', requirePerm('enrollment.decide'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_approval') throw httpError(409, 'Only applications awaiting approval can be approved or rejected.');
      const decision = oneOf(req.body?.decision, ['approve', 'reject'], 'Decision', null);
      if (!decision) throw httpError(400, 'Choose approve or reject.');
      const comment = str(req.body?.comment, { field: 'Comment', max: 2000 });
      if (decision === 'reject' && !comment) throw httpError(400, 'A reason is required when rejecting an application.');
      const ts = now();
      db.prepare('UPDATE enrollment_applications SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, updated_at = ? WHERE id = ?')
        .run(decision === 'approve' ? 'awaiting_letter' : 'rejected', req.user.id, ts, comment, ts, a.id);
      audit(req, decision === 'approve' ? 'enrollment.approved' : 'enrollment.rejected', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { comment } });
      if (decision === 'reject') await emailApplicant(get(a.id), 'rejected', { reason: comment });
      else {
        for (const id of usersWithPermission('enrollment.letters')) {
          notify(id, { type: 'enrollment_letter', title: `Application ${a.application_number} (${a.applicant_name}) was approved and needs its application pack`, link: `#/app/enrollment/${a.id}` });
        }
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    r.delete('/:id', requirePerm('enrollment.delete'), (req, res) => {
      const a = load(req);
      db.prepare('DELETE FROM enrollment_applications WHERE id = ?').run(a.id);
      audit(req, 'enrollment.delete', { targetType: TARGET, targetId: a.id, targetLabel: label(a),
        details: { reference: a.reference, applicationNumber: a.application_number, applicantName: a.applicant_name, receivedOn: a.received_on, status: statusLabel(a.status) } });
      res.json({ ok: true });
    });

    return r;
  },

  /**
   * Public pages (no sign-in), reached from the link in the follow-up emails: the applicant reports their visa
   * status and arrival date, or stops the emails (e.g. if they no longer want to continue).
   */
  publicRouter() {
    const r = Router();
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const page = (title, body, script = 'visa-upload') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${esc(title)}</title><link rel="stylesheet" href="/css/app.css"><meta name="robots" content="noindex"></head>
      <body class="min-h-dvh bg-slate-50"><main class="mx-auto max-w-lg px-4 py-12"><div class="card p-6">
      <p class="mb-4 text-sm font-semibold text-slate-500">${esc(getSettings().institutionName || config.appName)}</p>${body}</div></main>
      <script type="module" src="/js/public/${script}.js"></script></body></html>`;
    const done = (h, p) => page(h, `<h1 class="text-xl font-semibold text-slate-900">${esc(h)}</h1><p class="mt-2 text-sm text-slate-600">${esc(p)}</p>`);
    const gone = done('This link is no longer valid', 'Links in our emails work for a limited time. Please reply to our latest email, or wait for our next one with a new link.');
    /** The application for a link, or null when the link is unknown, expired, or there is nothing left to ask. */
    const find = (token) => {
      if (typeof token !== 'string' || token.length < 20) return null;
      const a = db.prepare("SELECT * FROM enrollment_applications WHERE followup_token = ? AND status = 'pack_sent'").get(token);
      if (!a || (a.followup_token_expires_at && a.followup_token_expires_at < now())) return null;
      return a;
    };
    const fmt = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    const radio = (value, text, checked, extra = '') => `<label class="flex items-start gap-3 rounded-lg border border-slate-200 p-3 text-sm has-[:checked]:border-brand-300 has-[:checked]:bg-brand-50/60"><input type="radio" name="answer" value="${value}" class="mt-0.5 accent-brand-600" ${checked ? 'checked' : ''}><span class="flex-1">${esc(text)}${extra}</span></label>`;
    const stopOption = radio('stop', 'I don’t want to continue with my application: please stop these emails', false);
    const noteField = '<label class="block pt-2"><span class="label">Anything you’d like to add <span class="opt">(optional)</span></span><textarea name="note" rows="3" maxlength="1000" class="input"></textarea></label>';

    const show = (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const a = find(req.params.token);
      if (!a) return res.status(404).send(gone);
      if (a.applicant_stopped_at) return res.send(done('You won’t receive these reminders any more', 'If you change your mind, just reply to one of our emails.'));
      const doc = latestFile('visa', a.id);
      if (a.visa_status === 'refused') return res.send(done('Thank you for letting us know', 'We’re sorry to hear your visa was refused.'));
      if (a.visa_status === 'granted') {
        if (a.arrival_date && doc) return res.send(done('Thank you, we have everything we need', `We look forward to welcoming you on ${fmt(a.arrival_date)}.`));
        return res.send(page('Your arrival', `
          <h1 class="text-xl font-semibold text-slate-900">Congratulations on your visa!</h1>
          <p class="mt-2 text-sm text-slate-600">Application ${esc(a.application_number)}, ${esc(a.applicant_name)}. Please tell us when you expect to arrive and upload a copy of your visa.</p>
          <section class="mt-5 rounded-lg border border-slate-200 p-4">
            <h2 class="text-sm font-semibold text-slate-900">1. Copy of your visa</h2>
            ${doc ? `<p class="mt-1 text-sm text-emerald-700">Received: ${esc(doc.name)}. Thank you.</p>` : ''}
            <label class="btn btn-secondary mt-2 cursor-pointer">${doc ? 'Upload a different file' : 'Choose file to upload'}<input type="file" class="sr-only" data-visa-upload="/p/enrollment/visa/${esc(req.params.token)}/document" accept=".pdf,image/*"></label>
            <p class="mt-2 hidden text-sm" data-upload-status></p>
          </section>
          <form method="post" class="mt-4 space-y-2">
            <input type="hidden" name="answer" value="granted">
            <section class="rounded-lg border border-slate-200 p-4">
              <h2 class="text-sm font-semibold text-slate-900">2. Your arrival date</h2>
              <input type="date" name="arrivalDate" class="input mt-2" value="${esc(a.arrival_date || '')}" required>
            </section>
            ${noteField}
            <button class="btn btn-primary">Save arrival date</button>
          </form>
          <form method="post" class="mt-6 border-t border-slate-200 pt-4"><input type="hidden" name="answer" value="stop">
            <button class="text-sm text-slate-500 underline">I don’t want to continue with my application: stop these emails</button></form>`));
      }
      res.send(page('Your visa application', `
        <h1 class="text-xl font-semibold text-slate-900">Your visa application</h1>
        <p class="mt-2 text-sm text-slate-600">Application ${esc(a.application_number)}, ${esc(a.applicant_name)}. Where are you with your visa application?</p>
        <form method="post" class="mt-5 space-y-2">
          ${radio('not_applied', 'I haven’t applied for my visa yet', !a.visa_status || a.visa_status === 'not_applied')}
          ${radio('applied', 'I have applied and am waiting for a decision', a.visa_status === 'applied')}
          ${radio('granted', 'My visa was granted', false)}
          ${radio('refused', 'My visa was refused', false)}
          ${stopOption}
          ${noteField}
          <button class="btn btn-primary">Send</button>
        </form>`));
    };
    r.get('/visa/:token', show);
    r.get('/stop/:token', show);

    const save = async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const a = find(req.params.token);
      if (!a) return res.status(404).send(gone);
      if (a.applicant_stopped_at) return show(req, res);
      const answer = String(req.body?.answer || '');
      const note = String(req.body?.note || '').trim().slice(0, 1000) || null;
      if (answer === 'stop') {
        const ts = now();
        const text = note ? `Does not want to continue: ${note}` : 'Does not want to continue with the application';
        db.prepare('UPDATE enrollment_applications SET followups_stopped_at = ?, applicant_stopped_at = ?, applicant_stop_reason = ?, updated_at = ? WHERE id = ?').run(ts, ts, text, ts, a.id);
        audit(null, 'enrollment.applicant_stopped', { actor: { id: null, name: a.applicant_name, email: a.email || 'applicant' }, targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { reason: text } });
        for (const id of usersWithPermission('enrollment.visa')) {
          notify(id, { type: 'enrollment_optout', title: `${a.applicant_name} (${a.application_number}) stopped the follow-up emails`, body: text, link: `#/app/enrollment/${a.id}` });
        }
        return res.send(done('Done: you won’t receive these emails any more', 'Thank you for letting us know. If you change your mind, just reply to one of our emails.'));
      }
      if (!VISA_STATUSES.some((x) => x.key === answer) || (a.visa_status === 'granted' && answer !== 'granted')) return show(req, res);
      const arrival = answer === 'granted' && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.arrivalDate || '')) ? req.body.arrivalDate : a.arrival_date;
      await applyVisaUpdate(a, { visa: answer, note: note ?? a.visa_note, arrivalDate: answer === 'granted' ? arrival : null }, { applicant: true });
      if (answer === 'granted') return res.redirect(303, req.originalUrl.replace('/stop/', '/visa/'));
      res.send(done('Thank you for letting us know', answer === 'refused' ? 'We’re sorry to hear your visa was refused.' : 'We will check in with you again in a few weeks.'));
    };
    r.post('/visa/:token', (req, res, next) => save(req, res).catch(next));
    r.post('/stop/:token', (req, res, next) => save(req, res).catch(next));

    // The applicant uploads a copy of their visa (raw body, name in ?name=), from the page above
    r.post('/visa/:token/document', express.raw({ type: () => true, limit: '15mb' }), (req, res) => {
      const a = find(req.params.token);
      if (!a || a.visa_status !== 'granted' || a.applicant_stopped_at) return res.status(404).json({ error: 'This link is no longer valid.' });
      let f;
      try { f = saveUpload(req, 'visa', a.id); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
      audit(null, 'enrollment.visa_document', { actor: { id: null, name: a.applicant_name, email: a.email || 'applicant' }, targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { file: f.name, byApplicant: true } });
      if (a.arrival_date && !a.followups_stopped_at) db.prepare('UPDATE enrollment_applications SET followups_stopped_at = ? WHERE id = ?').run(now(), a.id);
      for (const id of usersWithPermission('enrollment.visa')) {
        notify(id, { type: 'enrollment_visa', title: `${a.applicant_name} (${a.application_number}) uploaded their visa`, link: `#/app/enrollment/${a.id}` });
      }
      res.status(201).json({ ok: true, name: f.name });
    });

    /* ----- the applicant uploads a clearer ID or passport copy (link in the document_retake email) ----- */
    const findDocs = (token) => {
      if (typeof token !== 'string' || token.length < 20) return null;
      const a = db.prepare('SELECT * FROM enrollment_applications WHERE docs_token = ?').get(token);
      if (!a || !DOCS_LINK_STATUSES.includes(a.status) || !a.docs_token_expires_at || a.docs_token_expires_at < now()) return null;
      return a;
    };
    const TIPS = `<ul class="mt-3 list-disc space-y-1 pl-5 text-sm text-slate-600">
      <li>Lay the document on a <strong>dark, flat surface</strong>.</li>
      <li>Make sure <strong>all four corners</strong> show, and the document fills most of the photo.</li>
      <li>Turn the flash off and avoid <strong>glare</strong> or shadows over the writing.</li>
      <li>Hold the phone still and let it focus before you take the photo.</li>
      <li>JPG, PNG, HEIC or PDF, up to about 10 MB.</li></ul>`;
    r.get('/documents/:token', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const a = findDocs(req.params.token);
      if (!a) return res.status(404).send(gone);
      const docs = db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND active = 1 AND doc_type IS NOT NULL ORDER BY id").all(a.id);
      const isClear = (t) => { const d = docs.filter((x) => x.doc_type === t).at(-1); return !!d?.quality && JSON.parse(d.quality).verdict === 'good'; };
      const types = [...new Set(docs.map((d) => d.doc_type))].sort((x, y) => isClear(x) - isClear(y) || x.localeCompare(y)); // unclear ones first
      if (!types.length) types.push('id');
      const named = (ts) => ts.map((t) => (t === 'id' ? 'ID copy' : 'passport copy')).join(' and ');
      const unclearTypes = types.filter((t) => !isClear(t));
      const block = (type, i) => {
        const latest = docs.filter((d) => d.doc_type === type).at(-1);
        const q = latest?.quality ? JSON.parse(latest.quality) : null;
        const fine = q?.verdict === 'good';
        const state = !latest ? ''
          : fine ? `<p class="mt-1 text-sm text-emerald-700">${latest.by_applicant ? 'Received' : 'We have'}: ${esc(latest.name)}. This copy is clear, thank you.</p>`
          : `<div class="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <p class="font-medium">${latest.by_applicant ? `The copy you just sent (${esc(latest.name)}) still isn’t clear enough:` : `The copy we have (${esc(latest.name)}) isn’t clear enough:`}</p>
              <ul class="mt-1 list-disc pl-5">${(q?.problems?.length ? q.problems : ['It could not be read.']).map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
              <p class="mt-1">Please take a new photo and upload it.</p></div>`;
        return `<section class="mt-4 rounded-lg border border-slate-200 p-4">
          <h2 class="text-sm font-semibold text-slate-900">${i + 1}. ${quality.DOCUMENT_LABEL[type]}</h2>${state}
          <label class="btn ${fine ? 'btn-secondary' : 'btn-primary'} mt-3 cursor-pointer">${latest && fine ? 'Upload a different copy' : 'Take or choose a photo'}<input type="file" class="sr-only" data-document-upload="/p/enrollment/documents/${esc(req.params.token)}/upload?type=${type}" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif,application/pdf,.pdf"></label>
          <p class="mt-2 hidden text-sm" data-upload-status></p></section>`;
      };
      res.send(page('A clearer copy of your documents', `
        <h1 class="text-xl font-semibold text-slate-900">Please send a clearer copy</h1>
        <p class="mt-2 text-sm text-slate-600">${unclearTypes.length
          ? `${esc(a.applicant_name)}, we couldn’t clearly read the ${named(unclearTypes)} that came with your application. Please upload a new photo below.`
          : `${esc(a.applicant_name)}, thank you: we have everything we need. You can still upload a different copy below.`} For a clear photo:</p>
        ${TIPS}${types.map(block).join('')}`, 'document-upload'));
    });
    r.post('/documents/:token/upload', express.raw({ type: () => true, limit: '12mb' }), async (req, res, next) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const a = findDocs(req.params.token);
        if (!a) return res.status(404).json({ error: 'This link is no longer valid.' });
        const type = req.query.type === 'passport' ? 'passport' : 'id';
        if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'The file is empty.' });
        if (req.body.length > quality.MAX_BYTES) return res.status(413).json({ error: 'The file is larger than 10 MB. Please send a smaller photo or scan.' });
        const name = String(req.query.name || `${type}.jpg`);
        const result = await quality.checkDocument(req.body, { type, name, mime: req.headers['content-type'], formNumber: formNumber(a, type), settings: getSettings().documentQuality });
        if (result.verdict === 'unchecked') return res.status(400).json({ error: result.problems[0] || 'This file can’t be used. Please send a JPG, PNG, HEIC or PDF.' });
        const f = tx(() => {
          db.prepare("UPDATE enrollment_files SET active = 0 WHERE kind = 'application' AND application_id = ? AND doc_type = ? AND active = 1").run(a.id, type);
          const saved = saveBuffer('application', a.id, name, req.headers['content-type'], req.body);
          db.prepare('UPDATE enrollment_files SET doc_type = ?, quality = ?, by_applicant = 1 WHERE id = ?').run(type, JSON.stringify(result), saved.id);
          return saved;
        });
        audit(null, 'enrollment.document_uploaded', { actor: { id: null, name: a.applicant_name, email: a.email || 'applicant' }, targetType: TARGET, targetId: a.id, targetLabel: label(a),
          details: { document: quality.DOCUMENT_LABEL[type], file: f.name, clear: result.verdict === 'good', problems: result.problems } });
        for (const id of usersWithPermission('enrollment.validate')) {
          notify(id, { type: 'enrollment_documents', title: `${a.applicant_name} sent a new ${quality.DOCUMENT_LABEL[type].toLowerCase()}`, body: result.verdict === 'good' ? 'The new copy is clear.' : 'The new copy still looks unclear.', link: `#/app/enrollment/${a.id}` });
        }
        res.status(201).json({ ok: true, name: f.name, verdict: result.verdict, problems: result.problems });
      } catch (err) { next(err); }
    });
    return r;
  },

  registerJobs() {
    registerJob({
      key: 'enrollment.mail-intake',
      name: 'Applications mailbox check',
      description: 'Reads new application emails from the applications mailbox and logs them as applications awaiting processing.',
      everyMinutes: Math.max(1, Math.round(intake.mailConfig().intervalSeconds / 60)),
      ready: () => intake.mailConfigured() || 'Not set up: add the ENROLLMENT_IMAP_ settings to the .env file and restart.',
      run: () => intake.checkMailbox(),
      summarize: (s) => (s.ok === false ? s.error : s.fetched ? `${s.applications} new, ${s.attention} need attention, ${s.duplicates} already known` : 'No new mail'),
    });
    registerJob({
      key: 'enrollment.reminders',
      name: 'Enrollment reminders',
      description: 'Reminds Application Coordinators about applications awaiting processing too long, and sends visa follow-up emails.',
      everyMinutes: 30,
      run: async () => ({ reminded: runReminders(), visaFollowUps: await runVisaFollowUps() }),
      summarize: (s) => `${s.reminded} coordinator(s) reminded, ${s.visaFollowUps} visa follow-up email(s)`,
    });
  },

  summary(req) {
    return { enrollment: { counts: counts(), statuses: STATUSES, role: req.can('enrollment.validate') ? 'coordinator' : req.can('enrollment.decide') ? 'approver' : req.can('enrollment.letters') ? 'letters' : null } };
  },

  seed({ users }) {
    const ins = db.prepare(`INSERT INTO enrollment_applications
      (reference, applicant_name, email, phone, received_on, status, notes, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'awaiting_processing', ?, ?, ?, ?)`);
    const daysAgo = (n) => new Date(Date.now() - n * 864e5);
    const demo = [
      ['Aisha Patel', 'aisha.patel@example.com', '+27 82 555 0141', 6, 'Sample application (demo data).'],
      ['Yusuf Khan', 'yusuf.khan@example.com', '+27 83 555 0177', 3, null],
      ['Maryam Adams', 'maryam.adams@example.com', null, 1, null],
      ['Zaid Moosa', 'zaid.moosa@example.com', '+27 84 555 0190', 0, null],
    ];
    for (const [name, email, phone, ago, notes] of demo) {
      const received = localDate(daysAgo(ago));
      const ts = daysAgo(ago).toISOString();
      const reference = nextReference(received);
      const { lastInsertRowid } = ins.run(reference, name, email, phone, received, notes, users.coordinator ?? users.admin, ts, ts);
      audit(null, 'enrollment.create', { targetType: TARGET, targetId: Number(lastInsertRowid), targetLabel: `${reference} · ${name}`, details: { reference, applicantName: name, receivedOn: received, seeded: true } });
    }
    // The oldest one has already been verified and waits for the Approver
    const first = db.prepare("SELECT * FROM enrollment_applications ORDER BY id LIMIT 1").get();
    const results = activeChecks().map((c) => ({ id: c.id, label: c.label, ok: true }));
    db.prepare("UPDATE enrollment_applications SET status = 'awaiting_approval', application_number = ?, verified_by = ?, verified_at = ?, verification_checks = ? WHERE id = ?")
      .run(nextApplicationNumber(), users.coordinator ?? users.admin, daysAgo(5).toISOString(), JSON.stringify(results), first.id);
  },
};
