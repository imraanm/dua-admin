/**
 * Enrollment Applications.
 *
 * Workflow (as described so far; see README → Enrollment Applications):
 *
 *   awaiting_processing ──(Application Coordinator verifies the checks)──┬─ all fine ──> awaiting_approval
 *                                                                         ├─ answers marked invalid ──> awaiting_correction
 *                                                                         │    (the applicant is emailed a private link, valid correctionDays (14), to correct only
 *                                                                         │    those answers; reminded after correctionReminderDays (7). Corrected → back to
 *                                                                         │    awaiting_processing with the corrections highlighted. Link expired → failed_validation)
 *                                                                         └─ "Fail and ask to re-apply" ──> failed_validation  (applicant emailed: re-apply)
 *   awaiting_approval ──(Approver)──┬─ approve (comment optional) ──> awaiting_letter
 *                                   └─ reject  (comment required) ──> rejected  (applicant emailed)
 *   awaiting_letter ──(ATII Coordinator)──┬─ approve: duration of study + ATII reference; the ATII Letter is generated ──> awaiting_pack
 *                                         └─ reject (reason required) ──> back to awaiting_processing (nothing emailed)
 *   awaiting_pack ──(Application Coordinator sends the application pack: standard documents + ATII Letter)──> pack_sent
 *     pack_sent: every visaFollowUpDays (14) the applicant is emailed to ask about their visa application,
 *     until staff record that the visa was granted or refused, or stop the follow-ups. Each email has a link
 *     (/p/enrollment/visa/<token>, valid for a while after each email) where the applicant reports their visa status;
 *     once granted they give their arrival date and upload their visa; or they stop the emails.
 *   pack_sent ──(staff mark the student as arrived)──> arrived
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
import { randomToken, sha256 } from '../security.js';
import crypto from 'node:crypto';
import { cookies } from '../middleware.js';
import * as intake from './enrollment-mail.js';
import * as replies from './enrollment-replies.js';
import { atiiLetterPdf } from './enrollment-letter.js';
import * as quality from './enrollment-docquality.js';
import { applicationPdf } from './enrollment-print.js';

export const STATUSES = [
  { key: 'awaiting_processing', label: 'Awaiting processing' },
  { key: 'awaiting_correction', label: 'Awaiting correction' },
  { key: 'awaiting_approval', label: 'Awaiting approval' },
  { key: 'awaiting_letter', label: 'With ATII Coordinator' },
  { key: 'awaiting_pack', label: 'Ready to send pack' },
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
  // Answers marked invalid: how long the applicant's link to correct them works, and when they are reminded
  correctionDays: 14,
  // The ATII Letter: when the next academic year starts, and who signs it (name and title; the ID number line too, if wanted)
  academicYearStart: '',
  atiiSignatory: '',
  correctionReminderDays: 7,
  // Every email to an applicant has the same subject, so they appear as one conversation in the applicant's mailbox
  // (with the reply headers set by emailApplicant). What each one is about is in its opening line.
  emails: {
    correction_request: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

Please correct your application.

Jazakallah Khayran for your application to {{institution}} (application number {{number}}). Before we can process it, please correct the following:
{{failedChecks}}
{{reason}}

Use this private link to correct only these answers. Everything else you sent stays as it is:
{{correctionLink}}

The link works until {{correctBy}}. If we don't receive your corrections by then, you will need to submit a new application.

{{replyLine}}

Kind regards,
{{institution}}`,
    },
    correction_received: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

We have received your corrections.

Jazakallah Khayran, we have received the corrections to your application to {{institution}} (application number {{number}}). We will check your application again and let you know.

If you didn't make these corrections, please let us know straight away.

{{replyLine}}

Kind regards,
{{institution}}`,
    },
    correction_reminder: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

Reminder: please correct your application.

We are still waiting for the corrections to your application to {{institution}} (application number {{number}}):
{{failedChecks}}

Please use this private link to correct them before {{correctBy}}:
{{correctionLink}}

If we don't receive your corrections by then, you will need to submit a new application.

{{replyLine}}

Kind regards,
{{institution}}`,
    },
    failed_validation: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

Your application could not be processed.

Jazakallah Khayran for your application to {{institution}} (reference {{number}}). Unfortunately we could not process it, because the following details were missing or incorrect:
{{failedChecks}}
{{reason}}

Please submit a new application with the correct details.

{{replyLine}}

Kind regards,
{{institution}}`,
    },
    pack: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

Your application has been approved, and your application pack is attached.

We are pleased to let you know that your application to {{institution}} (application number {{applicationNumber}}) has been approved.

Please find your application pack attached, including your ATII letter (reference {{letterReference}}), for a course of study of {{studyYears}}.

{{replyLine}}

Kind regards,
{{institution}}`,
    },
    visa_followup: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

Please tell us about your visa application.

We sent you your application pack for {{institution}} on {{packSentOn}} (application number {{applicationNumber}}).

Please let us know the status of your visa application (have you applied yet, and have you received a decision?) using this link, which works for a limited time:
{{updateLink}}

We will send you this reminder every few weeks until we hear that you have your visa. If you have decided not to continue with your application, you can stop these reminders on the same page.

{{replyLine}}

Kind regards,
{{institution}}`,
    },
    arrival: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

Congratulations on your visa: when will you arrive?

Please use this link to tell us when you expect to arrive at {{institution}}, and to upload a copy of your visa (application number {{applicationNumber}}):
{{updateLink}}

The link works for a limited time; we will send you a new one if needed.

{{replyLine}}

Kind regards,
{{institution}}`,
    },
    rejected: {
      subject: 'Your application to {{institution}}: {{number}}',
      body: `Dear {{applicantName}},

Your application has been declined.

Jazakallah Khayran for your application to {{institution}} (application number {{applicationNumber}}). We regret to inform you that your application has been declined.
{{reason}}

{{replyLine}}

Kind regards,
{{institution}}`,
    },
  },
  institutionName: '',
  // Where applicants' replies go (Reply-To on every email to an applicant); the emails are sent from SMTP_FROM
  replyTo: String(process.env.ENROLLMENT_REPLY_TO || '').trim(),
  // ID and passport copies: how clear they must be to pass the check
  documentQuality: { ...quality.QUALITY_DEFAULTS },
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
  ['Previous academic records verified', 'The previous institute’s report cards or academic records are uploaded and in order.', 'Previous Studies, Previous Institute, Previous Institues, Number of Previous Institutes, Institute, Number of Report cards, Report Card'],
  ['Letter of recommendation verified', 'The letter of recommendation is uploaded and in order.', 'Letter of recommendation, Parent/Guardian Character Reference'],
];
// Answered on the name and number themselves now (what the copy shows, and Mark as not valid): kept, but switched off
// The letter and academic records are verified on their answers too (Mark as not valid on the upload)
const RETIRED_CHECKS = ['Name and surname match the documents', 'ID or passport number matches', 'Letter of recommendation verified', 'Previous academic records verified'];
const docList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const checkShape = (c) => ({ id: c.id, label: c.label, description: c.description, documents: docList(c.documents) });
const PLACEHOLDER_CHECKS = ['Applicant details are complete', 'Required documents are attached', 'Applicant meets the entry requirements'];
const activeChecks = () => db.prepare('SELECT * FROM enrollment_checks WHERE active = 1 ORDER BY sort, id').all();

/* ---------- shaping ---------- */

const SELECT = `SELECT a.*, tu.name AS atii_by_name, pp.name AS paper_printed_by_name, pu.name AS paper_sent_by_name, pr.name AS paper_returned_by_name, cu.name AS created_by_name, vu.name AS verified_by_name, du.name AS decided_by_name, ru.name AS returned_by_name, lu.name AS letter_by_name, au.name AS arrived_by_name
                FROM enrollment_applications a
                LEFT JOIN users cu ON cu.id = a.created_by
                LEFT JOIN users vu ON vu.id = a.verified_by
                LEFT JOIN users du ON du.id = a.decided_by
                LEFT JOIN users pp ON pp.id = a.paper_printed_by
                LEFT JOIN users tu ON tu.id = a.atii_by
                LEFT JOIN users pu ON pu.id = a.paper_sent_by
                LEFT JOIN users pr ON pr.id = a.paper_returned_by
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
  waitingSince: a.status === 'awaiting_processing' ? [a.created_at, a.returned_at, a.corrected_at].filter(Boolean).sort().pop() : null,
  visaStatus: a.visa_status, arrivalDate: a.arrival_date,
  returnedReason: a.status === 'awaiting_processing' && a.returned_at ? a.return_reason : null,
  source: a.source || 'manual',
  paperWith: a.status === 'awaiting_approval' && a.paper_sent_at ? { approver: a.paper_approver, back: !!a.paper_returned_at } : null,
  unreadMessages: db.prepare("SELECT COUNT(*) AS n FROM enrollment_messages WHERE application_id = ? AND direction = 'in' AND read_at IS NULL").get(a.id).n,
  ...(full && {
    verification: a.verified_at ? {
      by: person(a.verified_by, a.verified_by_name), at: a.verified_at,
      checks: JSON.parse(a.verification_checks || '[]'), flags: JSON.parse(a.verification_flags || '[]'), note: a.verification_note, passed: !['failed_validation', 'awaiting_correction'].includes(a.status),
    } : null,
    correction: a.status === 'awaiting_correction' ? { requestedAt: a.correction_requested_at, expiresAt: a.correction_expires_at, remindedAt: a.correction_reminded_at } : null,
    // The answers the applicant corrected last (highlighted until the application is verified again)
    corrections: a.corrections ? { at: a.corrected_at, fields: JSON.parse(a.corrections) } : null,
    decision: a.decided_at ? {
      by: person(a.decided_by, a.decided_by_name), at: a.decided_at,
      decision: a.status === 'rejected' ? 'rejected' : 'approved', comment: a.decision_comment, onBehalfOf: a.decided_on_behalf_of || null,
    } : null,
    paper: a.paper_printed_at || a.paper_sent_at ? {
      printedAt: a.paper_printed_at, printedBy: person(a.paper_printed_by, a.paper_printed_by_name),
      approver: a.paper_approver, sentAt: a.paper_sent_at, sentBy: person(a.paper_sent_by, a.paper_sent_by_name),
      returnedAt: a.paper_returned_at, returnedBy: person(a.paper_returned_by, a.paper_returned_by_name),
    } : null,
    returned: a.returned_at ? { by: person(a.returned_by, a.returned_by_name), at: a.returned_at, reason: a.return_reason } : null,
    arrived: a.arrived_at ? { at: a.arrived_at, by: person(a.arrived_by, a.arrived_by_name) } : null,
    visaDocument: fileInfo(latestFile('visa', a.id)),
    formFields: a.fields ? JSON.parse(a.fields) : null,
    locked: fromForm(a), // the applicant's details came from the website form: they can't be changed
    formFileLinks: a.form_files ? JSON.parse(a.form_files) : {},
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
    studyYears: a.study_years,
    atii: a.atii_at ? { by: person(a.atii_by, a.atii_by_name), at: a.atii_at, years: a.atii_years, reference: a.letter_reference, comment: a.atii_comment } : null,
    // The application pack was sent (by the Application Coordinator)
    letter: a.letter_at ? { by: person(a.letter_by, a.letter_by_name), at: a.letter_at, reference: a.letter_reference } : null,
    emails: db.prepare('SELECT e.id, e.kind, e.to_addr, e.subject, e.body, e.status, e.error, e.attachments, e.created_at, e.sent_by, u.name AS sent_by_name FROM enrollment_emails e LEFT JOIN users u ON u.id = e.sent_by WHERE e.application_id = ? ORDER BY e.id DESC').all(a.id)
      .map((e) => ({ id: e.id, kind: e.kind, to: e.to_addr, subject: e.subject, body: e.body, status: e.status, error: e.error, attachments: e.attachments ? JSON.parse(e.attachments) : [], at: e.created_at, by: person(e.sent_by, e.sent_by_name) })),
    // The applicant's replies and staff notes (phone calls); with the emails above, the whole conversation
    messages: db.prepare('SELECT m.*, u.name AS created_by_name FROM enrollment_messages m LEFT JOIN users u ON u.id = m.created_by WHERE m.application_id = ? ORDER BY COALESCE(m.received_at, m.created_at)').all(a.id).map(messageShape),
    letterFile: fileInfo(db.prepare("SELECT * FROM enrollment_files WHERE kind = 'letter' AND application_id = ? AND active = 1 ORDER BY id DESC LIMIT 1").get(a.id)),
  }),
});

/* ---------- files (application pack documents, ATII letters) ---------- */

const filesDir = () => path.join(config.dataDir, 'files', 'enrollment');
const fileInfo = (f) => (f ? {
  id: f.id, name: f.name, size: f.size, at: f.created_at,
  ...(f.doc_type && { docType: f.doc_type, quality: f.quality ? JSON.parse(f.quality) : null }),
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
  const dir = path.join(filesDir(), applicationId ? `applications/${applicationId}` : 'messages');
  fs.mkdirSync(dir, { recursive: true });
  const stored = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${clean}`;
  fs.writeFileSync(path.join(dir, stored), content);
  const { lastInsertRowid } = db.prepare(`INSERT INTO enrollment_files (kind, application_id, name, mime, size, path, active, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
    .run(kind, applicationId, clean, String(mime || 'application/octet-stream').slice(0, 100), content.length, path.relative(filesDir(), path.join(dir, stored)), userId, now());
  return db.prepare('SELECT * FROM enrollment_files WHERE id = ?').get(Number(lastInsertRowid));
}

/**
 * Pairs each file answer on the form ("name (https://link)") with the copy of that file attached to the email, in
 * order, so two different files with the same name each open their own copy: {link: fileId}.
 */
function linkFormFiles(fields, saved) {
  const unused = [...saved];
  const links = {};
  for (const v of Object.values(fields || {})) {
    for (const line of String(v).split('\n')) {
      const m = /^(.*) \((https:\/\/[^\s)]+)\)$/.exec(line);
      if (!m) continue;
      const i = unused.findIndex((f) => f.name.toLowerCase() === m[1].trim().toLowerCase());
      if (i >= 0) links[m[2]] = unused.splice(i, 1)[0].id;
    }
  }
  return links;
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
    const saved = attachments.map((att) => saveBuffer('application', id, att.filename, att.contentType, att.content, req?.user?.id ?? null));
    const links = linkFormFiles(v.fields, saved);
    if (Object.keys(links).length) db.prepare('UPDATE enrollment_applications SET form_files = ? WHERE id = ?').run(JSON.stringify(links), id);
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
  const result = await quality.checkDocument(content, { type: f.doc_type, name: f.name, mime: f.mime, formNumber: formNumber(a, f.doc_type), formName: a.applicant_name, settings });
  db.prepare('UPDATE enrollment_files SET quality = ? WHERE id = ?').run(JSON.stringify(result), f.id);
  return { ...f, quality: JSON.stringify(result), result };
}

const unclear = (files) => files.filter((f) => f.result.verdict === 'poor').map((f) => ({ type: f.doc_type, name: f.name, problems: f.result.problems }));
/** Copies whose name or number differs from the form: [{type, name, problems}] (a copy that couldn't be read isn't one). */
const mismatched = (files) => files.map((f) => {
  const r = f.result;
  const problems = [];
  if (r.nameMatch && ['partial', 'mismatch'].includes(r.nameMatch.verdict)) problems.push(`Not found on the copy: ${r.nameMatch.missing.join(' ')}.`);
  if (r.numberMatch?.verdict === 'mismatch') problems.push(`The copy shows ${r.numberMatch.read}; the form says ${r.numberMatch.form}.`);
  return problems.length ? { type: f.doc_type, name: f.name, problems } : null;
}).filter(Boolean);


/**
 * Checks the application's ID and passport copies. Unclear ones are flagged on the application, and the coordinators
 * are told in the app (never the applicant). notify: false only re-checks quietly.
 */
export function checkDocuments(id, { notify: tell = true } = {}) {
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
      if (tell) {
        for (const uid of usersWithPermission('enrollment.validate')) {
          notify(uid, { type: 'enrollment_documents', title: `${a.applicant_name}: ${poor.length === 1 ? `the ${poor[0].type === 'id' ? 'ID' : 'passport'} copy is` : 'the ID and passport copies are'} blurry or hard to read`,
            body: 'Check it carefully before verifying.', link: `#/app/enrollment/${id}` });
        }
      }
    }
    const differ = mismatched(checked);
    if (differ.length) {
      audit(null, 'enrollment.document_mismatch', { actor: { id: null, name: 'Document check', email: 'system' }, targetType: TARGET, targetId: id, targetLabel: label(a),
        details: { documents: differ.map((d) => `${quality.DOCUMENT_LABEL[d.type]} (${d.name}): ${d.problems.join(' ')}`) } });
      if (tell) {
        for (const uid of usersWithPermission('enrollment.validate')) {
          notify(uid, { type: 'enrollment_documents', title: `${a.applicant_name}: the name or number on the ${differ.length === 1 && differ[0].type === 'passport' ? 'passport' : 'ID'} copy may not match the form`,
            body: differ.flatMap((d) => d.problems).join(' '), link: `#/app/enrollment/${id}` });
        }
      }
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
  const docs = db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND active = 1 AND doc_type IS NOT NULL ORDER BY id").all(a.id).map(fileInfo);
  return {
    running: running.has(a.id),
    checkedAt: a.docs_checked_at,
    documents: docs,
    unclear: docs.filter((d) => d.quality?.verdict === 'poor').length,
    mismatches: docs.filter((d) => ['partial', 'mismatch'].includes(d.quality?.nameMatch?.verdict) || d.quality?.numberMatch?.verdict === 'mismatch').length,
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

/** The application number: the year and a number that starts again at 0001 each year, e.g. 2026-0001. */
function nextApplicationNumber() {
  const stem = `${localDate(new Date()).slice(0, 4)}-`;
  const last = db.prepare('SELECT application_number AS n FROM enrollment_applications WHERE application_number LIKE ? ORDER BY length(application_number) DESC, application_number DESC LIMIT 1').get(`${stem}%`);
  return `${stem}${String(last ? Number(last.n.slice(stem.length)) + 1 : 1).padStart(4, '0')}`;
}

/* ---------- applicant emails ---------- */

const fill = (tpl, vars) => tpl.replace(/\{\{(\w+)\}\}/g, (_m, k) => vars[k] ?? '');

/** Writes the email to the application (always) and sends it when there is an address. Never throws. */
/** The domain in the From address, for the emails' Message-IDs. */
const mailDomain = () => /@([^>\s]+)/.exec(config.smtp.from || '')?.[1] || 'dua-admin.local';

async function emailApplicant(a, kind, { reason = '', failedChecks = [], attachments = [] } = {}) {
  const s = getSettings();
  const tpl = s.emails[kind];
  const vars = {
    applicantName: a.applicant_name, reference: a.reference, applicationNumber: a.application_number || '', number: a.application_number || a.reference, letterReference: a.letter_reference || '', studyYears: a.atii_years ? `${a.atii_years} year${a.atii_years === 1 ? '' : 's'}` : '',
    updateLink: a.followup_token ? `${config.appUrl}/p/enrollment/visa/${a.followup_token}` : '',
    correctionLink: a.correction_token ? `${config.appUrl}/p/enrollment/correct/${a.correction_token}` : '',
    correctBy: a.correction_expires_at ? new Date(a.correction_expires_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
    arrivalDate: a.arrival_date ? new Date(`${a.arrival_date}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
    packSentOn: a.letter_at ? new Date(a.letter_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
    institution: s.institutionName || config.appName,
    reason: reason ? `\n${kind === 'rejected' ? 'Reason' : 'Note'}: ${reason}\n` : '',
    failedChecks: failedChecks.map((c) => `- ${c}`).join('\n'),
    replyTo: s.replyTo || '',
    replyLine: s.replyTo ? `If you have any questions, reply to this email or write to ${s.replyTo}.` : '',
  };
  return deliver(a, kind, fill(tpl.subject, vars).trim(), fill(tpl.body, vars).replace(/\n{3,}/g, '\n\n').trim(), { attachments });
}

/** The subject every email about an application shares (one conversation in the applicant's mailbox). */
const threadSubject = (a) => a.thread_subject || fill(getSettings().emails.correction_request.subject || DEFAULT_SETTINGS.emails.correction_request.subject,
  { institution: getSettings().institutionName || config.appName, reference: a.reference, applicationNumber: a.application_number || '', number: a.application_number || a.reference }).trim();

/**
 * Sends one email to the applicant and records it. One conversation per application and address: each email answers
 * the latest one in it, theirs included (a reply they sent to the feedback mailbox).
 */
async function deliver(a, kind, subject, body, { attachments = [], sentBy = null } = {}) {
  const s = getSettings();
  // The conversation keeps the subject of its first email (the number in it stays the same once the applicant has it)
  if (a.thread_subject) subject = a.thread_subject;
  else if (a.email) db.prepare('UPDATE enrollment_applications SET thread_subject = ? WHERE id = ?').run(subject, a.id);
  const files = attachments.length ? JSON.stringify(attachments.map((f) => f.filename)) : null;
  const thread = db.prepare(`SELECT message_id FROM (
      SELECT message_id, created_at FROM enrollment_emails WHERE application_id = ? AND to_addr = ? AND message_id IS NOT NULL
      UNION ALL SELECT message_id, created_at FROM enrollment_messages WHERE application_id = ? AND direction = 'in' AND message_id IS NOT NULL
    ) ORDER BY created_at`).all(a.id, a.email ?? '', a.id).map((r) => r.message_id);
  const messageId = `<enrollment-${a.id}-${randomToken().slice(0, 16)}@${mailDomain()}>`;
  const ins = (status, error = null) => db.prepare(`INSERT INTO enrollment_emails (application_id, kind, to_addr, subject, body, status, error, attachments, created_at, message_id, sent_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(a.id, kind, a.email, subject, body, status, error, files, now(), status === 'no_address' ? null : messageId, sentBy);
  if (!a.email) return ins('no_address', 'The application has no email address.');
  try {
    const r = await sendMail({ to: a.email, subject, text: body, attachments, replyTo: s.replyTo || null, messageId,
      ...(thread.length && { inReplyTo: thread[thread.length - 1], references: [...new Set([thread[0], ...thread.slice(-9)])] }) });
    return ins(r.delivered ? 'sent' : 'saved', r.delivered ? null : 'Email is not set up (SMTP); saved to data/outbox instead.');
  } catch (err) {
    console.error('[enrollment mail]', err.message);
    return ins('failed', String(err.message || err).slice(0, 500));
  }
}

/* ---------- applicants' replies (the feedback mailbox) ---------- */

/** The application a reply belongs to: the email it answers, then the reference in its subject, then the sender. */
function matchReply(m) {
  for (const id of [m.inReplyTo, ...[...m.references].reverse()].filter(Boolean)) {
    const hit = db.prepare('SELECT application_id AS id FROM enrollment_emails WHERE message_id = ?').get(id)
      || db.prepare('SELECT application_id AS id FROM enrollment_messages WHERE message_id = ? AND application_id IS NOT NULL').get(id);
    if (hit?.id && get(hit.id)) return { id: hit.id, by: 'reply' };
  }
  const ref = /\bENR-\d{4}-\d{3,}\b/i.exec(m.subject || '')?.[0];
  const byRef = ref && db.prepare('SELECT id FROM enrollment_applications WHERE UPPER(reference) = ?').get(ref.toUpperCase());
  if (byRef) return { id: byRef.id, by: 'reference' };
  const num = /\b(\d{4}-\d{4,})\b/.exec(m.subject || '')?.[1];
  const byNum = num && db.prepare('SELECT id FROM enrollment_applications WHERE application_number = ?').get(num);
  if (byNum) return { id: byNum.id, by: 'reference' };
  if (m.fromEmail) {
    const same = db.prepare('SELECT id FROM enrollment_applications WHERE LOWER(email) = ?').all(m.fromEmail);
    if (same.length === 1) return { id: same[0].id, by: 'sender' };
  }
  return null;
}

const tellAboutReply = (a, m) => {
  for (const uid of new Set([...usersWithPermission('enrollment.validate'), ...(a.status === 'pack_sent' ? usersWithPermission('enrollment.visa') : [])])) {
    notify(uid, { type: 'enrollment_message', title: `${a.applicant_name} replied: ${m.subject || '(no subject)'}`, body: String(m.body || '').slice(0, 200), link: `#/app/enrollment/${a.id}` });
  }
};

replies.setReplyHandler((m) => {
  if (m.messageId && db.prepare('SELECT 1 FROM enrollment_messages WHERE message_id = ?').get(m.messageId)) return 'duplicate';
  const match = matchReply(m);
  return tx(() => {
    const id = Number(db.prepare(`INSERT INTO enrollment_messages (application_id, direction, status, mailbox, uid_validity, uid, message_id, in_reply_to, refs,
        from_addr, from_email, subject, body, full_text, matched_by, received_at, created_at) VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(match?.id ?? null, match ? 'filed' : 'unassigned', m.mailbox, m.uidValidity, m.uid, m.messageId, m.inReplyTo, m.references.join(' ') || null,
        m.from, m.fromEmail, m.subject, m.body, m.fullText, match?.by ?? null, m.receivedAt, now()).lastInsertRowid);
    const files = m.attachments.map((att) => saveBuffer('message', match?.id ?? null, att.filename, att.contentType, att.content).id);
    if (files.length) db.prepare('UPDATE enrollment_messages SET attachments = ? WHERE id = ?').run(JSON.stringify(files), id);
    if (match) {
      const a = get(match.id);
      audit(null, 'enrollment.message_in', { actor: { id: null, name: a.applicant_name, email: m.fromEmail || 'applicant' }, targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { subject: m.subject } });
      tellAboutReply(a, m);
    } else {
      for (const uid of usersWithPermission('enrollment.validate')) {
        notify(uid, { type: 'enrollment_message', title: `A reply needs to be filed: ${m.subject || '(no subject)'}`, body: `From ${m.from || 'unknown'}`, link: '#/app/enrollment/replies' });
      }
    }
    return match ? 'filed' : 'unassigned';
  });
});

const messageFiles = (ids) => (ids ? JSON.parse(ids) : []).map((id) => fileInfo(db.prepare('SELECT * FROM enrollment_files WHERE id = ?').get(id))).filter(Boolean);
const messageShape = (m) => ({
  id: m.id, direction: m.direction, kind: m.kind, status: m.status, from: m.from_addr, fromEmail: m.from_email, subject: m.subject, body: m.body,
  fullText: m.full_text && m.full_text.trim() !== (m.body || '').trim() ? m.full_text : null, attachments: messageFiles(m.attachments),
  at: m.received_at || m.created_at, by: person(m.created_by, m.created_by_name), unread: m.direction === 'in' && !m.read_at, matchedBy: m.matched_by,
});
const canMessage = (req) => req.can('enrollment.validate') || req.can('enrollment.visa');
const requireMessaging = (req, _res, next) => (canMessage(req) ? next() : next(httpError(403, 'You can’t answer applicants’ messages.')));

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
  for (const a of db.prepare("SELECT id, MAX(created_at, COALESCE(returned_at, ''), COALESCE(corrected_at, '')) AS since FROM enrollment_applications WHERE status = 'awaiting_processing'").all()) {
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

/* ---------- applicant pages: a code emailed to the applicant opens them ---------- */

// The private links in emails only open their page after the applicant enters a code sent to the email address on
// the application, so a forwarded or leaked link isn't enough. Once entered, that browser stays unlocked for a while.
export const ACCESS = { codeMinutes: 10, maxTries: 5, sessionMinutes: 30, resendSeconds: 60, maxCodesPerHour: 5 };
const ACCESS_COOKIE = 'dua_applicant';
const accessKey = (a, code) => sha256(`${a.id}:${code}`);
/** "im•••@gmail.com" */
const maskEmail = (e) => String(e || '').replace(/^(.{1,2})[^@]*@/, '$1•••@');
const codesSent = (a) => JSON.parse(a.access_codes_sent || '[]').filter((t) => Date.now() - Date.parse(t) < 36e5);

/** Emails a new 6-digit code. Returns an error message when one can't be sent yet. */
async function sendAccessCode(a) {
  if (!a.email) return 'There is no email address on this application.';
  const sent = codesSent(a);
  const last = sent.length ? Date.parse(sent[sent.length - 1]) : 0;
  if (Date.now() - last < ACCESS.resendSeconds * 1000) return 'A code was sent less than a minute ago. Please check your inbox (and spam folder), or wait a moment before asking for another.';
  if (sent.length >= ACCESS.maxCodesPerHour) return 'Too many codes were asked for. Please try again in an hour.';
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const ts = now();
  db.prepare('UPDATE enrollment_applications SET access_code_hash = ?, access_code_expires_at = ?, access_code_tries = 0, access_codes_sent = ? WHERE id = ?')
    .run(accessKey(a, code), new Date(Date.now() + ACCESS.codeMinutes * 6e4).toISOString(), JSON.stringify([...sent, ts]), a.id);
  const s = getSettings();
  const institution = s.institutionName || config.appName;
  const subject = `Your code: ${code}`;
  const body = (c) => `Dear ${a.applicant_name},\n\nYour code to open your application page is:\n\n${c}\n\nIt works for ${ACCESS.codeMinutes} minutes. If you didn't ask for it, you can ignore this email: nobody can open the page without the code.\n\nKind regards,\n${institution}`;
  // The record staff see leaves the code out
  const ins = (status, error = null) => db.prepare(`INSERT INTO enrollment_emails (application_id, kind, to_addr, subject, body, status, error, created_at) VALUES (?, 'access_code', ?, ?, ?, ?, ?, ?)`)
    .run(a.id, a.email, 'Your code: ••••••', body('••••••'), status, error, ts);
  try {
    const r = await sendMail({ to: a.email, subject, text: body(code), replyTo: s.replyTo || null });
    ins(r.delivered ? 'sent' : 'saved', r.delivered ? null : 'Email is not set up (SMTP); saved to data/outbox instead.');
  } catch (err) {
    ins('failed', String(err.message || err).slice(0, 500));
    return 'The code could not be sent. Please try again later.';
  }
  return null;
}

/** Checks a code. Returns an error message, or null when it's right (the code is then used up). */
function checkAccessCode(a, code) {
  if (!a.access_code_hash || Date.parse(a.access_code_expires_at) < Date.now()) return 'This code has expired. Please ask for a new one.';
  if (a.access_code_tries >= ACCESS.maxTries) return 'Too many wrong tries. Please ask for a new code.';
  const ok = /^\d{6}$/.test(code) && crypto.timingSafeEqual(Buffer.from(accessKey(a, code)), Buffer.from(a.access_code_hash));
  if (!ok) {
    db.prepare('UPDATE enrollment_applications SET access_code_tries = access_code_tries + 1 WHERE id = ?').run(a.id);
    const left = ACCESS.maxTries - a.access_code_tries - 1;
    return left > 0 ? `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong tries. Please ask for a new code.';
  }
  db.prepare('UPDATE enrollment_applications SET access_code_hash = NULL, access_code_expires_at = NULL, access_code_tries = 0 WHERE id = ?').run(a.id);
  return null;
}

/** Whether this browser has entered a code for the application recently. */
function unlocked(req, a) {
  const token = req.cookies?.[ACCESS_COOKIE];
  if (!token) return false;
  return !!db.prepare('SELECT 1 FROM enrollment_applicant_sessions WHERE token_hash = ? AND application_id = ? AND expires_at > ?').get(sha256(token), a.id, now());
}
function unlock(res, a) {
  const token = randomToken();
  db.prepare('DELETE FROM enrollment_applicant_sessions WHERE expires_at < ?').run(now());
  db.prepare('INSERT INTO enrollment_applicant_sessions (token_hash, application_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), a.id, new Date(Date.now() + ACCESS.sessionMinutes * 6e4).toISOString(), now());
  res.cookie(ACCESS_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/p/enrollment', maxAge: ACCESS.sessionMinutes * 6e4 });
}
/** The applicant's sessions end once the page has done its job (corrections sent, student arrived). */
const lockAll = (a) => db.prepare('DELETE FROM enrollment_applicant_sessions WHERE application_id = ?').run(a.id);

/* ---------- corrections by the applicant ---------- */

const FILE_LINE = /^(.*) \((https:\/\/[^\s)]+)\)$/;
const COLUMN_OF = { 'Applicant name': 'applicant_name', Email: 'email', Phone: 'phone' };
/** A file answer (lines of "name (https://link)"), as opposed to a typed one. */
const isFileAnswer = (v) => String(v ?? '').split('\n').some((l) => FILE_LINE.test(l.trim()));
/** An answer without its links: "passport.pdf". */
const plainAnswer = (v) => (v == null ? null : String(v).split('\n').map((l) => FILE_LINE.exec(l.trim())?.[1] ?? l).join('\n'));
const answerOf = (a, field) => (COLUMN_OF[field] ? a[COLUMN_OF[field]] : (a.fields ? JSON.parse(a.fields) : {})[field]) ?? null;
const flagsOf = (a) => JSON.parse(a.verification_flags || '[]');
/** What the applicant is asked to correct: the checks that weren't fine, then the answers marked invalid. */
const toCorrect = (a) => [...JSON.parse(a.verification_checks || '[]').filter((x) => !x.ok).map((x) => x.label), ...flagsOf(a).map(flagText)];
const correctionDays = () => Math.max(1, Number(getSettings().correctionDays) || 14);
const correctionReminderDays = () => Math.max(1, Number(getSettings().correctionReminderDays) || 7);
const pendingUploads = (a) => db.prepare("SELECT * FROM enrollment_files WHERE kind = 'correction' AND application_id = ? AND active = 1 ORDER BY id").all(a.id);

/**
 * The application fails and the applicant is emailed to re-apply: chosen by a coordinator while waiting for the
 * applicant's corrections, or because the link expired (req null).
 */
async function failCorrection(a, { req = null, note = null } = {}) {
  const ts = now();
  db.prepare("UPDATE enrollment_applications SET status = 'failed_validation', correction_token = NULL, updated_at = ? WHERE id = ?").run(ts, a.id);
  db.prepare("UPDATE enrollment_files SET active = 0 WHERE kind = 'correction' AND application_id = ?").run(a.id);
  const expired = !req;
  audit(req, expired ? 'enrollment.correction_expired' : 'enrollment.correction_cancelled', {
    ...(expired && { actor: { id: null, name: 'Correction link', email: 'system' } }), targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { note } });
  const reason = expired ? `The link to correct your application expired on ${new Date(a.correction_expires_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}, before we received your corrections.` : note || a.verification_note || '';
  await emailApplicant(get(a.id), 'failed_validation', { reason, failedChecks: toCorrect(a) });
}

/** Correction links: a reminder after correctionReminderDays, and failing the application once the link expires. Returns {reminded, expired}. */
export async function runCorrections(at = Date.now()) {
  let reminded = 0;
  let expired = 0;
  for (const a of db.prepare("SELECT * FROM enrollment_applications WHERE status = 'awaiting_correction'").all()) {
    if (Date.parse(a.correction_expires_at) <= at) { await failCorrection(a); expired++; continue; }
    if (a.correction_reminded_at || at - Date.parse(a.correction_requested_at) < correctionReminderDays() * 864e5) continue;
    db.prepare('UPDATE enrollment_applications SET correction_reminded_at = ? WHERE id = ?').run(new Date(at).toISOString(), a.id);
    await emailApplicant(get(a.id), 'correction_reminder', { failedChecks: toCorrect(a) });
    reminded++;
  }
  return { reminded, expired };
}

/**
 * Saves the applicant's corrections: typed answers ({field: text}) and the files uploaded for file answers. The old
 * answers are kept in the history, and the application goes back to the coordinators with the corrections highlighted.
 */
function applyCorrection(a, typed) {
  const flags = flagsOf(a);
  const fields = a.fields ? JSON.parse(a.fields) : {};
  const links = a.form_files ? JSON.parse(a.form_files) : {};
  const uploads = pendingUploads(a);
  const cols = {};
  const corrections = [];
  const ts = now();
  for (const { field, reason } of flags) {
    const before = answerOf(a, field);
    let after;
    const file = uploads.filter((f) => f.form_field === field).pop();
    if (file) {
      // The new file replaces the old one(s) under this question; the old ones stay in the history
      const old = [...String(before ?? '').matchAll(/\((https:[^)\s]+)\)/g)].map((m) => links[m[1]]).filter(Boolean);
      if (old.length) db.prepare(`UPDATE enrollment_files SET active = 0 WHERE id IN (${old.map(() => '?').join(',')})`).run(...old);
      const url = `https://corrected.invalid/${file.id}`;
      links[url] = file.id;
      db.prepare("UPDATE enrollment_files SET kind = 'application' WHERE id = ?").run(file.id);
      after = `${file.name} (${url})`;
    } else after = typed[field];
    if (COLUMN_OF[field]) cols[COLUMN_OF[field]] = after;
    else fields[field] = after;
    corrections.push({ field, reason, before, after });
  }
  db.prepare("UPDATE enrollment_files SET active = 0 WHERE kind = 'correction' AND application_id = ?").run(a.id);
  const sets = Object.keys(cols).map((c) => `${c} = ?`);
  db.prepare(`UPDATE enrollment_applications SET ${[...sets, ''].join(', ')}fields = ?, form_files = ?, status = 'awaiting_processing', corrections = ?, corrected_at = ?,
      correction_token = NULL, verified_by = NULL, verified_at = NULL, verification_checks = NULL, verification_note = NULL, verification_flags = NULL, updated_at = ? WHERE id = ?`)
    .run(...Object.values(cols), a.fields ? JSON.stringify(fields) : null, Object.keys(links).length ? JSON.stringify(links) : null, JSON.stringify(corrections), ts, ts, a.id);
  const after = get(a.id);
  audit(null, 'enrollment.corrected', { actor: { id: null, name: a.applicant_name, email: a.email || 'applicant' }, targetType: TARGET, targetId: a.id, targetLabel: label(after),
    details: { changes: Object.fromEntries(corrections.map((c) => [c.field, { from: plainAnswer(c.before), to: plainAnswer(c.after) }])) } });
  for (const uid of usersWithPermission('enrollment.validate')) {
    notify(uid, { type: 'enrollment_corrected', title: `${after.applicant_name} corrected their application`, body: corrections.map((c) => c.field).join(', '), link: `#/app/enrollment/${a.id}` });
  }
  lockAll(a);
  // A corrected name, number or copy is checked against the copies again; the applicant is told they arrived
  setImmediate(() => checkDocuments(a.id).catch((err) => console.error('[enrollment] document check failed:', err.message)));
  // (to the address the link was sent to, and to a corrected one too)
  for (const email of new Set([a.email, after.email].filter(Boolean))) {
    setImmediate(() => emailApplicant({ ...get(a.id), email }, 'correction_received').catch((err) => console.error('[enrollment mail]', err.message)));
  }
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
  if (b.notes !== undefined) out.notes = str(b.notes, { field: 'Notes', max: 5000 });
  return out;
}

const TARGET = 'enrollment_application';
/** Applications read from the website form: what the applicant sent can't be changed (staff notes can). */
const fromForm = (a) => !!a.fields;
const FORM_FIELDS = ['applicantName', 'email', 'phone'];
/** "Surname: not a real name", or "Surname is invalid" without a reason. */
const flagText = (f) => (f.reason ? `${f.field}: ${f.reason}` : `${f.field} is invalid`);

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
    { key: 'enrollment.letters', label: 'Approve or reject approved applications for the ATII Letter (ATII Coordinator)' },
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
      name: 'ATII Coordinator',
      description: 'Approves applications after the Approver, with the duration of study and ATII reference, which generates the ATII Letter; or rejects them back to the coordinators with a reason.',
      sections: ['enrollment'],
      permissions: ['enrollment.letters', 'enrollment.visa'],
    },
  ],
  notificationTypes: {
    enrollment_waiting: 'Applications awaiting processing too long',
    enrollment_approval: 'Applications waiting for approval',
    enrollment_letter: 'Approved applications waiting for the ATII Coordinator',
    enrollment_pack_ready: 'ATII-approved applications ready for their application pack',
    enrollment_returned: 'Applications sent back to coordinators',
    enrollment_optout: 'Applicants who stop the visa reminders',
    enrollment_visa: 'Applicants who update their visa status or arrival date',
    enrollment_received: 'New applications received by email, and emails that need attention',
    enrollment_documents: 'Blurry or unreadable ID and passport copies',
    enrollment_corrected: 'Applicants who correct their application',
    enrollment_message: 'Replies from applicants',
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
    add('verification_flags', 'TEXT'); // [{field, reason}]: answers the coordinator marked as not valid
    add('decided_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('decided_at', 'TEXT');
    add('decision_comment', 'TEXT');
    // When the Approver doesn't use the app: the coordinator gives them the printed application, gets it back, and
    // records their decision on their behalf
    add('paper_printed_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('paper_printed_at', 'TEXT');
    add('paper_approver', 'TEXT');
    add('paper_sent_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('paper_sent_at', 'TEXT');
    add('paper_returned_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('paper_returned_at', 'TEXT');
    add('decided_on_behalf_of', 'TEXT');
    add('returned_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('returned_at', 'TEXT');
    add('return_reason', 'TEXT');
    add('letter_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('letter_at', 'TEXT');
    add('letter_reference', 'TEXT');
    add('study_years', 'REAL');          // duration of study (years) the Application Coordinator asks for at verification
    add('atii_years', 'REAL');           // the duration the ATII Coordinator approved (on the ATII Letter)
    add('atii_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
    add('atii_at', 'TEXT');
    add('atii_comment', 'TEXT');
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
    add('form_files', 'TEXT'); // the form's file links paired with the copies attached to the email: {link: fileId}
    db.exec(intake.MAIL_SCHEMA);
    if (!db.prepare('PRAGMA table_info(enrollment_checks)').all().some((c) => c.name === 'documents')) db.exec('ALTER TABLE enrollment_checks ADD COLUMN documents TEXT');
    const ecols = db.prepare('PRAGMA table_info(enrollment_emails)').all().map((c) => c.name);
    if (!ecols.includes('attachments')) db.exec('ALTER TABLE enrollment_emails ADD COLUMN attachments TEXT');
    if (!ecols.includes('message_id')) db.exec('ALTER TABLE enrollment_emails ADD COLUMN message_id TEXT'); // so the next email can answer it (one conversation)
    if (!cols.includes('thread_subject')) {
      db.exec('ALTER TABLE enrollment_applications ADD COLUMN thread_subject TEXT'); // the subject every email about the application keeps
      // Conversations already started in the shared-subject style keep their subject
      db.exec(`UPDATE enrollment_applications SET thread_subject = (SELECT e.subject FROM enrollment_emails e WHERE e.application_id = enrollment_applications.id
        AND e.subject LIKE 'Your application to %' AND e.message_id IS NOT NULL ORDER BY e.id LIMIT 1)`);
    }
    if (!ecols.includes('sent_by')) db.exec('ALTER TABLE enrollment_emails ADD COLUMN sent_by INTEGER REFERENCES users(id) ON DELETE SET NULL'); // a staff member's own message
    // The applicant's replies (read from the feedback mailbox) and staff notes such as phone calls
    db.exec(`CREATE TABLE IF NOT EXISTS enrollment_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER REFERENCES enrollment_applications(id) ON DELETE CASCADE,
      direction TEXT NOT NULL,             -- in (the applicant's email) | note (staff: a phone call or other contact)
      kind TEXT,                           -- notes: phone | other
      status TEXT NOT NULL DEFAULT 'filed', -- filed | unassigned (no application found yet) | dismissed
      mailbox TEXT, uid_validity TEXT, uid INTEGER,
      message_id TEXT, in_reply_to TEXT, refs TEXT,
      from_addr TEXT, from_email TEXT, subject TEXT,
      body TEXT,                           -- the new part of the email (without the quoted earlier emails)
      full_text TEXT,
      attachments TEXT,                    -- [enrollment_files id]
      matched_by TEXT,                     -- reply | reference | sender | staff
      read_at TEXT, read_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      received_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_enrollment_messages_app ON enrollment_messages(application_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_enrollment_messages_msgid ON enrollment_messages(message_id);
    CREATE INDEX IF NOT EXISTS idx_enrollment_messages_status ON enrollment_messages(status);`);
    add('docs_checked_at', 'TEXT');
    // Corrections: the applicant's private link while awaiting correction, and the answers corrected last ([{field, reason, before, after}])
    for (const c of ['correction_token', 'correction_requested_at', 'correction_expires_at', 'correction_reminded_at', 'corrected_at', 'corrections']) add(c, 'TEXT');
    // The code that opens the applicant's pages (hashed), and when codes were sent (for the hourly limit)
    for (const c of ['access_code_hash', 'access_code_expires_at', 'access_codes_sent']) add(c, 'TEXT');
    add('access_code_tries', 'INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE TABLE IF NOT EXISTS enrollment_applicant_sessions (
      token_hash TEXT PRIMARY KEY,
      application_id INTEGER NOT NULL REFERENCES enrollment_applications(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);           // when the ID / passport copies were last checked for clarity
    const fcols = db.prepare('PRAGMA table_info(enrollment_files)').all().map((c) => c.name);
    for (const [col, type] of [['doc_type', 'TEXT'], ['quality', 'TEXT'], ['source_url', 'TEXT'], ['form_field', 'TEXT']]) {
      if (!fcols.includes(col)) db.exec(`ALTER TABLE enrollment_files ADD COLUMN ${col} ${type}`); // doc_type: id | passport; quality: the clarity check (JSON)
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_enrollment_number ON enrollment_applications(application_number)');
    // The first version's placeholder statuses
    db.exec(`UPDATE enrollment_applications SET status = 'awaiting_processing' WHERE status NOT IN (${STATUS_KEYS.map((k) => `'${k}'`).join(',')})`);
    if (!db.prepare('SELECT 1 FROM enrollment_checks LIMIT 1').get()) {
      const ins = db.prepare('INSERT INTO enrollment_checks (label, description, sort, active, created_at, documents) VALUES (?, ?, ?, ?, ?, ?)');
      SAMPLE_CHECKS.forEach(([l, d, docs], i) => ins.run(l, d, i + 1, RETIRED_CHECKS.includes(l) ? 0 : 1, now(), docs));
    }
  },

  upgrades: [
    {
      // "ATII Letter Generator" is now the "ATII Coordinator" (Imraan, 26 Dec 2026), unless an administrator renamed it
      id: 'enrollment-atii-coordinator-role',
      run() {
        db.prepare("UPDATE roles SET name = 'ATII Coordinator', description = ? WHERE key = 'letter_generator' AND name = 'ATII Letter Generator'")
          .run('Approves applications after the Approver, with the duration of study and ATII reference, which generates the ATII Letter; or rejects them back to the coordinators with a reason.');
      },
    },
    {
      // What these two checks ask now shows under the name and the ID or passport number themselves (Imraan, 25 Dec 2026)
      id: 'enrollment-name-number-checks-on-fields',
      run() {
        db.prepare("UPDATE enrollment_checks SET active = 0 WHERE label IN ('Name and surname match the documents', 'ID or passport number matches')").run();
      },
    },
    {
      // The name and number are now checked on the answers themselves (the copy's reading, and Mark as not valid)
      id: 'enrollment-retire-letter-academic-checks',
      run() {
        db.prepare(`UPDATE enrollment_checks SET active = 0 WHERE label IN (${RETIRED_CHECKS.map(() => '?').join(',')})`).run(...RETIRED_CHECKS);
      },
    },
    {
      id: 'enrollment-retire-name-number-checks',
      run() {
        db.prepare(`UPDATE enrollment_checks SET active = 0 WHERE label IN (${RETIRED_CHECKS.map(() => '?').join(',')})`).run(...RETIRED_CHECKS);
      },
    },
    {
      // The current website form names report cards "Report Card 1"… and the recommendation "Parent/Guardian Character Reference Letter"
      id: 'enrollment-check-documents-form-2026-12',
      run() {
        const OLD = { 'Previous academic records verified': 'Previous Studies, Previous Institute, Previous Institues, Institute, Number of Report cards', 'Letter of recommendation verified': 'Letter of recommendation' };
        for (const [l, , docs] of SAMPLE_CHECKS) if (OLD[l]) db.prepare('UPDATE enrollment_checks SET documents = ? WHERE label = ? AND documents = ?').run(docs, l, OLD[l]);
      },
    },
    {
      // The website form lists each previous institute's details and report cards in numbered groups
      id: 'enrollment-check-documents-institutes',
      run() {
        db.prepare("UPDATE enrollment_checks SET documents = ? WHERE label = 'Previous academic records verified' AND documents = 'Previous Institute, Previous Institues, Previous Studies'")
          .run(SAMPLE_CHECKS[2][2]);
      },
    },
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
        const ins = db.prepare('INSERT INTO enrollment_checks (label, description, sort, active, created_at, documents) VALUES (?, ?, ?, ?, ?, ?)');
        SAMPLE_CHECKS.forEach(([l, d, docs], i) => ins.run(l, d, 10 + i, RETIRED_CHECKS.includes(l) ? 0 : 1, now(), docs));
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
    /* applicants' replies that couldn't be matched to an application (registered before /:id) */
    const loadMessage = (req) => {
      const m = db.prepare('SELECT m.*, u.name AS created_by_name FROM enrollment_messages m LEFT JOIN users u ON u.id = m.created_by WHERE m.id = ?').get(intParam(req.params.mid, 'message'));
      if (!m) throw httpError(404, 'Message not found.');
      return m;
    };
    r.get('/replies', requireMessaging, (_req, res) => {
      const rows = db.prepare("SELECT m.*, NULL AS created_by_name FROM enrollment_messages m WHERE m.status = 'unassigned' ORDER BY m.received_at DESC").all();
      res.json({ status: replies.repliesStatus(), messages: rows.map(messageShape) });
    });
    r.post('/replies/check', requireMessaging, async (_req, res) => {
      if (!replies.repliesConfigured()) throw httpError(400, 'The feedback mailbox is not set up yet. Add ENROLLMENT_REPLIES_IMAP_USER and ENROLLMENT_REPLIES_IMAP_PASS to the .env file and restart.');
      res.json({ result: await replies.checkReplies(), status: replies.repliesStatus() });
    });
    r.post('/replies/:mid/assign', requireMessaging, (req, res) => {
      const m = loadMessage(req);
      if (m.status !== 'unassigned') throw httpError(409, 'This message has already been filed.');
      const ref = String(req.body?.application || '').trim();
      const a = /^\d+$/.test(ref) ? get(Number(ref)) : db.prepare(`${SELECT} WHERE UPPER(a.reference) = ? OR a.application_number = ?`).get(ref.toUpperCase(), ref);
      if (!a) throw httpError(400, 'No application has that reference or number.');
      db.prepare("UPDATE enrollment_messages SET application_id = ?, status = 'filed', matched_by = 'staff' WHERE id = ?").run(a.id, m.id);
      const files = JSON.parse(m.attachments || '[]');
      if (files.length) db.prepare(`UPDATE enrollment_files SET application_id = ? WHERE id IN (${files.map(() => '?').join(',')})`).run(a.id, ...files);
      audit(req, 'enrollment.message_filed', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { subject: m.subject, from: m.from_addr } });
      res.json({ application: { id: a.id } });
    });
    r.post('/replies/:mid/dismiss', requireMessaging, (req, res) => {
      const m = loadMessage(req);
      if (m.status !== 'unassigned') throw httpError(409, 'This message has already been filed.');
      db.prepare("UPDATE enrollment_messages SET status = 'dismissed', read_at = ?, read_by = ? WHERE id = ?").run(now(), req.user.id, m.id);
      audit(req, 'enrollment.message_dismissed', { targetType: 'enrollment_message', targetId: m.id, targetLabel: m.from_addr || m.subject || 'Message', details: { subject: m.subject } });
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
      const order = ['awaiting_processing', 'awaiting_approval', 'awaiting_letter', 'awaiting_pack'].includes(req.query.status) ? 'a.created_at ASC, a.id ASC' : 'a.received_on DESC, a.id DESC';
      const rows = db.prepare(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}`).all(...args);
      const s = getSettings();
      res.json({ applications: rows.map((a) => shape(a)), statuses: STATUSES, counts: counts(), reminderAfterHours: s.reminderAfterHours,
        mail: req.can('enrollment.create') ? { configured: intake.mailConfigured(), attention: intake.mailStatus().attention } : null,
        replies: canMessage(req) ? { configured: replies.repliesConfigured(), unassigned: db.prepare("SELECT COUNT(*) AS n FROM enrollment_messages WHERE status = 'unassigned'").get().n } : null });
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
        correctionDays: b.correctionDays !== undefined ? num(b.correctionDays, 'Days to correct', 1, 365) : cur.correctionDays,
        correctionReminderDays: b.correctionReminderDays !== undefined ? num(b.correctionReminderDays, 'Correction reminder (days)', 1, 365) : cur.correctionReminderDays,
        institutionName: b.institutionName !== undefined ? str(b.institutionName, { field: 'Institution name', max: 150 }) || '' : cur.institutionName,
        academicYearStart: b.academicYearStart !== undefined ? date(b.academicYearStart, 'Next academic year starts') || '' : cur.academicYearStart,
        atiiSignatory: b.atiiSignatory !== undefined ? str(b.atiiSignatory, { field: 'ATII Letter signed by', max: 200 }) || '' : cur.atiiSignatory,
        replyTo: b.replyTo !== undefined ? (() => {
          const e = (str(b.replyTo, { field: 'Replies go to', max: 254 }) || '').toLowerCase();
          if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw httpError(400, 'Enter a valid email address for replies.');
          return e;
        })() : cur.replyTo,
        documentQuality: b.documentQuality === undefined ? cur.documentQuality : {
          minShortSide: b.documentQuality.minShortSide !== undefined ? num(b.documentQuality.minShortSide, 'Smallest photo size (pixels)', 100, 5000) : cur.documentQuality.minShortSide,
          minSharpness: b.documentQuality.minSharpness !== undefined ? num(b.documentQuality.minSharpness, 'Sharpness needed', 1, 1000) : cur.documentQuality.minSharpness,
          minReadableWords: b.documentQuality.minReadableWords !== undefined ? num(b.documentQuality.minReadableWords, 'Readable words needed', 1, 100) : cur.documentQuality.minReadableWords,
        },
        emails: Object.fromEntries(Object.keys(DEFAULT_SETTINGS.emails).map((k) => [k, {
          subject: b.emails?.[k]?.subject !== undefined ? str(b.emails[k].subject, { field: 'Subject', max: 200, required: true }) : cur.emails[k].subject,
          body: b.emails?.[k]?.body !== undefined ? str(b.emails[k].body, { field: 'Email text', max: 10000, required: true }) : cur.emails[k].body,
        }])),
      };
      const changes = {};
      for (const k of ['reminderAfterHours', 'reminderRepeatHours', 'visaFollowUpDays', 'correctionDays', 'correctionReminderDays', 'institutionName', 'replyTo', 'academicYearStart', 'atiiSignatory']) if (cur[k] !== next[k]) changes[k] = { from: cur[k], to: next[k] };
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
      res.json({ reminded: runReminders(at), visaFollowUps: await runVisaFollowUps(at), corrections: await runCorrections(at) });
    });

    /* applications */
    r.get('/:id', (req, res) => {
      const a = load(req);
      const body = shape(a, { full: true });
      // Those who answer messages have now seen the applicant's replies (they show as new this once)
      if (canMessage(req)) db.prepare("UPDATE enrollment_messages SET read_at = ?, read_by = ? WHERE application_id = ? AND direction = 'in' AND read_at IS NULL").run(now(), req.user.id, a.id);
      res.json({ visaStatuses: VISA_STATUSES, application: body, canMessage: canMessage(req),
        approvers: req.can('enrollment.validate') ? usersWithPermission('enrollment.decide').map((uid) => db.prepare('SELECT id, name FROM users WHERE id = ?').get(uid)) : [], packDocuments: packDocuments().map(fileInfo), checks: activeChecks().map(checkShape), statuses: STATUSES, correctionDays: correctionDays() });
    });

    /** One PDF of the application's details and all its attachments, to print. */
    r.get('/:id/print.pdf', async (req, res) => {
      const a = load(req);
      const files = db.prepare("SELECT * FROM enrollment_files WHERE kind = 'application' AND application_id = ? AND active = 1 ORDER BY id").all(a.id);
      const pdf = await applicationPdf(shape(a, { full: true }), files, filesDir());
      const name = `${(a.application_number || a.reference)} ${a.applicant_name}`.replace(/[\\/:*?"<>|]+/g, ' ').trim();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}.pdf`);
      res.send(pdf);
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
      const receivedOn = localDate(new Date()); // the day it is logged; not editable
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
      if (fromForm(a)) for (const k of FORM_FIELDS) if (k in v && (a[FIELDS[k].col] ?? null) !== (v[k] ?? null)) throw httpError(409, 'The applicant’s details came from the application email and can’t be changed.');
      const changes = {};
      for (const [k, val] of Object.entries(v)) {
        const col = FIELDS[k].col;
        if ((a[col] ?? null) !== (val ?? null)) changes[k] = { from: a[col] ?? null, to: val ?? null };
      }
      if (Object.keys(changes).length) {
        db.prepare(`UPDATE enrollment_applications SET ${Object.keys(changes).map((k) => `${FIELDS[k].col} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
          .run(...Object.keys(changes).map((k) => changes[k].to), now(), a.id);
        audit(req, 'enrollment.update', { targetType: TARGET, targetId: a.id, targetLabel: label(get(a.id)), details: { changes } });
        // A corrected name is compared with the ID and passport copies again.
        if (changes.applicantName) setImmediate(() => checkDocuments(a.id, { notify: false }).catch((err) => console.error('[enrollment] document check failed:', err.message)));
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** Application Coordinator: answers every check. All fine → awaiting approval (numbered); any not → failed verification. */
    r.post('/:id/verify', requirePerm('enrollment.validate'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_processing') throw httpError(409, 'This application has already been verified.');
      const answers = req.body?.checks || {};
      const checks = activeChecks();
      // (with no checks set up, the answers marked as not valid decide)
      const results = checks.map((c) => {
        const v = answers[c.id];
        if (v !== true && v !== false) throw httpError(400, `Answer every check: “${c.label}” is not answered.`);
        return { id: c.id, label: c.label, ok: v };
      });
      const note = str(req.body?.note, { field: 'Note', max: 2000 });
      // Answers marked as not valid (nonsense, a made-up number…): each one fails verification and is named in the email
      const known = new Set(['Applicant name', 'Email', 'Phone', ...Object.keys(a.fields ? JSON.parse(a.fields) : {})]);
      const rawFlags = Array.isArray(req.body?.flags) ? req.body.flags : [];
      if (rawFlags.length > 200) throw httpError(400, 'Too many answers marked as invalid.');
      const flags = [];
      for (const f of rawFlags) {
        const field = str(f?.field, { field: 'Field', max: 200 });
        if (!field || !known.has(field)) throw httpError(400, `“${field || '?'}” is not an answer on this application.`);
        if (!flags.some((x) => x.field === field)) flags.push({ field, reason: str(f?.reason, { field: 'Reason', max: 300 }) || null });
      }
      const passed = results.every((x) => x.ok) && !flags.length;
      if (!passed && !note && !flags.length) throw httpError(400, 'Add a note explaining what is missing or incorrect; it is included in the email to the applicant.');
      // Answers marked invalid are corrected by the applicant through a private link, unless the coordinator asks them to re-apply
      const reapply = req.body?.outcome === 'reapply';
      const correction = !passed && !reapply && flags.length > 0 && !!a.email;
      const status = passed ? 'awaiting_approval' : correction ? 'awaiting_correction' : 'failed_validation';
      // The duration of study is asked for when the application goes for approval
      const studyYears = passed ? yearsOf(req.body?.studyYears) : a.study_years;
      const ts = now();
      tx(() => {
        // The number is given at the coordinator's first decision: verified, or sent back for corrections (not when asked to re-apply)
        const number = passed || correction ? (a.application_number || nextApplicationNumber()) : a.application_number;
        db.prepare(`UPDATE enrollment_applications SET status = ?, application_number = ?, verified_by = ?, verified_at = ?, verification_checks = ?, verification_note = ?, verification_flags = ?, corrections = NULL, study_years = ?, updated_at = ? WHERE id = ?`)
          .run(status, number, req.user.id, ts, JSON.stringify(results), note, flags.length ? JSON.stringify(flags) : null, studyYears, ts, a.id);
        if (correction) {
          db.prepare('UPDATE enrollment_applications SET correction_token = ?, correction_requested_at = ?, correction_expires_at = ?, correction_reminded_at = NULL WHERE id = ?')
            .run(randomToken(), ts, new Date(Date.parse(ts) + correctionDays() * 864e5).toISOString(), a.id);
        }
        audit(req, passed ? 'enrollment.verified' : correction ? 'enrollment.correction_requested' : 'enrollment.verification_failed', { targetType: TARGET, targetId: a.id, targetLabel: label(get(a.id)),
          details: { applicationNumber: number, ...(passed && { studyYears }), failed: results.filter((x) => !x.ok).map((x) => x.label), ...(flags.length && { notValid: flags.map(flagText) }), note } });
      });
      const after = get(a.id);
      if (passed) {
        for (const id of usersWithPermission('enrollment.decide')) {
          notify(id, { type: 'enrollment_approval', title: `Application ${after.application_number} (${after.applicant_name}) is waiting for approval`, link: `#/app/enrollment/${a.id}` });
        }
      } else {
        await emailApplicant(after, correction ? 'correction_request' : 'failed_validation', { reason: note, failedChecks: toCorrect(after) });
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** While waiting for the applicant's corrections: fail the application now and ask them to re-apply instead. */
    r.post('/:id/correction/fail', requirePerm('enrollment.validate'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_correction') throw httpError(409, 'This application is not waiting for corrections.');
      await failCorrection(a, { req, note: str(req.body?.note, { field: 'Note', max: 2000 }) });
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** Checks the ID and passport copies again (e.g. after changing the settings). */
    r.post('/:id/documents/check', requirePerm('enrollment.validate'), async (req, res) => {
      const a = load(req);
      await checkDocuments(a.id, { notify: false });
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** The ATII Letter for this application, as it would be generated (the ATII Coordinator views it before approving). */
    const letterData = (a, { years, reference, approvedBy }) => {
      const f = a.fields ? JSON.parse(a.fields) : {};
      const find = (re) => { const k = Object.keys(f).find((x) => re.test(x)); return k ? String(f[k]).replace(/\s*\(https?:[^)]*\)/g, '').trim() : ''; };
      return {
        institution: getSettings().institutionName || config.appName, date: new Date(), applicantName: a.applicant_name,
        applicationNumber: a.application_number, reference: a.reference, atiiReference: reference, studyYears: years,
        course: find(/^course/i), nationality: find(/^nationality/i), passportNumber: find(/passport\s*(number|no)/i), idNumber: find(/^id\s*(number|no)/i), approvedBy,
        academicYearStart: getSettings().academicYearStart, signatory: getSettings().atiiSignatory,
      };
    };
    const yearsOf = (v, field = 'Duration of study (years)') => {
      const n = Number(String(v ?? '').trim().replace(',', '.'));
      if (String(v ?? '').trim() === '' ) throw httpError(400, `${field} is required.`);
      if (!Number.isFinite(n) || n <= 0 || n > 20) throw httpError(400, `${field} must be a number of years between 0 and 20.`);
      return Math.round(n * 10) / 10;
    };
    r.get('/:id/atii/preview.pdf', requirePerm('enrollment.letters'), async (req, res) => {
      const a = load(req);
      const years = req.query.years ? yearsOf(req.query.years) : a.study_years || 0;
      const pdf = await atiiLetterPdf(letterData(a, { years, reference: String(req.query.reference || '').slice(0, 100), approvedBy: req.user.name }));
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="ATII Letter (preview).pdf"');
      res.send(pdf);
    });

    /**
     * ATII Coordinator: approves (duration of study + ATII reference; the ATII Letter is generated and saved, and the
     * Application Coordinators send the pack), or rejects with a reason (back to the coordinators; nothing is emailed).
     */
    r.post('/:id/atii', requirePerm('enrollment.letters'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_letter') throw httpError(409, 'Only applications waiting for the ATII Coordinator can be approved or rejected here.');
      const action = oneOf(req.body?.action, ['approve', 'reject'], 'Action', null);
      if (!action) throw httpError(400, 'Choose approve or reject.');
      const ts = now();
      if (action === 'approve') {
        const years = yearsOf(req.body?.studyYears);
        const ref = str(req.body?.reference, { field: 'ATII reference number', max: 100, required: true });
        const comment = str(req.body?.comment, { field: 'Comment', max: 2000 });
        const pdf = await atiiLetterPdf(letterData(a, { years, reference: ref, approvedBy: req.user.name }));
        const name = `ATII Letter ${a.application_number || a.reference} ${a.applicant_name}.pdf`.replace(/[\\/:*?"<>|]+/g, ' ');
        tx(() => {
          db.prepare("UPDATE enrollment_files SET active = 0 WHERE kind = 'letter' AND application_id = ?").run(a.id);
          saveBuffer('letter', a.id, name, 'application/pdf', pdf, req.user.id);
          db.prepare("UPDATE enrollment_applications SET status = 'awaiting_pack', atii_years = ?, atii_by = ?, atii_at = ?, atii_comment = ?, letter_reference = ?, updated_at = ? WHERE id = ?")
            .run(years, req.user.id, ts, comment, ref, ts, a.id);
          audit(req, 'enrollment.atii_approved', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { studyYears: years, requested: a.study_years, reference: ref, comment } });
        });
        for (const id of usersWithPermission('enrollment.validate')) {
          notify(id, { type: 'enrollment_pack_ready', title: `Application ${a.application_number} (${a.applicant_name}) was approved by the ATII Coordinator: send the application pack`, link: `#/app/enrollment/${a.id}` });
        }
      } else {
        const reason = str(req.body?.reason, { field: 'Reason', max: 2000 });
        if (!reason) throw httpError(400, 'A reason is required when rejecting an application.');
        db.prepare(`UPDATE enrollment_applications SET status = 'awaiting_processing', returned_by = ?, returned_at = ?, return_reason = ?,
                    verified_by = NULL, verified_at = NULL, verification_checks = NULL, verification_note = NULL, verification_flags = NULL,
                    decided_by = NULL, decided_at = NULL, decision_comment = NULL, decided_on_behalf_of = NULL, paper_printed_by = NULL, paper_printed_at = NULL, paper_approver = NULL, paper_sent_by = NULL, paper_sent_at = NULL,
                    paper_returned_by = NULL, paper_returned_at = NULL, updated_at = ? WHERE id = ?`).run(req.user.id, ts, reason, ts, a.id);
        audit(req, 'enrollment.returned', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { reason, previous: { verifiedAt: a.verified_at, decidedAt: a.decided_at, approvalComment: a.decision_comment } } });
        for (const id of usersWithPermission('enrollment.validate')) {
          notify(id, { type: 'enrollment_returned', title: `Application ${a.application_number} (${a.applicant_name}) was rejected by the ATII Coordinator`, body: `Reason: ${reason}`, link: `#/app/enrollment/${a.id}` });
        }
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** Application Coordinator: emails the application pack (standard documents + the ATII Letter) to the applicant. */
    r.post('/:id/pack', requirePerm('enrollment.validate'), async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_pack') throw httpError(409, 'Only applications the ATII Coordinator approved can have their pack sent.');
      const letter = latestFile('letter', a.id);
      if (!letter) throw httpError(400, 'The ATII Letter is missing. Ask the ATII Coordinator to approve the application again.');
      if (!a.email) throw httpError(400, 'The application has no email address, so the pack can’t be emailed. Add one first.');
      const ts = now();
      db.prepare("UPDATE enrollment_applications SET status = 'pack_sent', letter_by = ?, letter_at = ?, followup_token = COALESCE(followup_token, ?), followup_token_expires_at = ?, updated_at = ? WHERE id = ?")
        .run(req.user.id, ts, randomToken(), new Date(Date.now() + linkLifetime()).toISOString(), ts, a.id);
      const docs = [...packDocuments(), letter];
      audit(req, 'enrollment.pack_sent', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { reference: a.letter_reference, documents: docs.map((d) => d.name) } });
      await emailApplicant(get(a.id), 'pack', { attachments: docs.map(attachment) });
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

    /* The Approver on paper: the coordinator prints the application and gives it to them, then gets it back */
    // A checklist: printed → given to the Approver → received back. Unticking a step also unticks the ones after it.
    const paperStep = (req) => {
      const a = load(req);
      if (a.status !== 'awaiting_approval') throw httpError(409, 'Only applications awaiting approval go to the Approver on paper.');
      return { a, done: req.body?.done !== false, ts: now() };
    };
    r.post('/:id/paper/printed', requirePerm('enrollment.validate'), (req, res) => {
      const { a, done, ts } = paperStep(req);
      if (done) db.prepare('UPDATE enrollment_applications SET paper_printed_by = ?, paper_printed_at = ?, updated_at = ? WHERE id = ?').run(req.user.id, ts, ts, a.id);
      else db.prepare('UPDATE enrollment_applications SET paper_printed_by = NULL, paper_printed_at = NULL, paper_approver = NULL, paper_sent_by = NULL, paper_sent_at = NULL, paper_returned_by = NULL, paper_returned_at = NULL, updated_at = ? WHERE id = ?').run(ts, a.id);
      audit(req, done ? 'enrollment.paper_printed' : 'enrollment.paper_printed_undone', { targetType: TARGET, targetId: a.id, targetLabel: label(a) });
      res.json({ application: shape(get(a.id), { full: true }) });
    });
    r.post('/:id/paper/sent', requirePerm('enrollment.validate'), (req, res) => {
      const { a, done, ts } = paperStep(req);
      if (done) {
        if (!a.paper_printed_at) throw httpError(409, 'Tick that the application was printed first.');
        const approver = str(req.body?.approver, { field: 'Approver', max: 150, required: true });
        db.prepare('UPDATE enrollment_applications SET paper_approver = ?, paper_sent_by = ?, paper_sent_at = ?, paper_returned_by = NULL, paper_returned_at = NULL, updated_at = ? WHERE id = ?')
          .run(approver, req.user.id, ts, ts, a.id);
        audit(req, 'enrollment.paper_sent', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { approver } });
      } else {
        db.prepare('UPDATE enrollment_applications SET paper_sent_by = NULL, paper_sent_at = NULL, paper_returned_by = NULL, paper_returned_at = NULL, updated_at = ? WHERE id = ?').run(ts, a.id);
        audit(req, 'enrollment.paper_sent_undone', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { approver: a.paper_approver } });
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });
    r.post('/:id/paper/returned', requirePerm('enrollment.validate'), (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_approval') throw httpError(409, 'Only applications awaiting approval can be received back.');
      if (!a.paper_sent_at) throw httpError(409, 'Tick that the application was given to the Approver first.');
      const back = req.body?.done !== false && req.body?.received !== false;
      const ts = now();
      db.prepare('UPDATE enrollment_applications SET paper_returned_by = ?, paper_returned_at = ?, updated_at = ? WHERE id = ?').run(back ? req.user.id : null, back ? ts : null, ts, a.id);
      audit(req, back ? 'enrollment.paper_returned' : 'enrollment.paper_returned_undone', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { approver: a.paper_approver } });
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /**
     * Approver: approve (comment optional) or reject (comment required; the applicant is emailed). A coordinator records
     * the Approver's decision on their behalf once the printed application is back from them.
     */
    r.post('/:id/decision', async (req, res) => {
      const a = load(req);
      if (a.status !== 'awaiting_approval') throw httpError(409, 'Only applications awaiting approval can be approved or rejected.');
      const onBehalf = !req.can('enrollment.decide') || req.body?.onBehalf === true;
      if (onBehalf) {
        if (!req.can('enrollment.validate')) throw httpError(403, 'You can’t approve or reject applications.');
        if (!a.paper_returned_at) throw httpError(409, 'Tick that you received the application back from the Approver first.');
      }
      const decision = oneOf(req.body?.decision, ['approve', 'reject'], 'Decision', null);
      if (!decision) throw httpError(400, 'Choose approve or reject.');
      const comment = str(req.body?.comment, { field: 'Comment', max: 2000 });
      if (decision === 'reject' && !comment) throw httpError(400, 'A reason is required when rejecting an application.');
      const ts = now();
      db.prepare('UPDATE enrollment_applications SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, decided_on_behalf_of = ?, updated_at = ? WHERE id = ?')
        .run(decision === 'approve' ? 'awaiting_letter' : 'rejected', req.user.id, ts, comment, onBehalf ? a.paper_approver : null, ts, a.id);
      audit(req, decision === 'approve' ? 'enrollment.approved' : 'enrollment.rejected', { targetType: TARGET, targetId: a.id, targetLabel: label(a),
        details: { comment, ...(onBehalf && { onBehalfOf: a.paper_approver }) } });
      if (decision === 'reject') await emailApplicant(get(a.id), 'rejected', { reason: comment });
      else {
        for (const id of usersWithPermission('enrollment.letters')) {
          notify(id, { type: 'enrollment_letter', title: `Application ${a.application_number} (${a.applicant_name}) was approved and is waiting for the ATII Coordinator`, link: `#/app/enrollment/${a.id}` });
        }
      }
      res.json({ application: shape(get(a.id), { full: true }) });
    });

    /** A staff member writes to the applicant: emailed from the app, in the application's conversation. */
    r.post('/:id/messages', requireMessaging, async (req, res) => {
      const a = load(req);
      if (!a.email) throw httpError(400, 'This application has no email address. Log a phone call instead.');
      const text = str(req.body?.body, { field: 'Message', max: 10000, required: true });
      const s = getSettings();
      const institution = s.institutionName || config.appName;
      const replyLine = s.replyTo ? `If you have any questions, reply to this email or write to ${s.replyTo}.` : '';
      const body = `Dear ${a.applicant_name},\n\n${text}\n\n${replyLine}\n\nKind regards,\n${req.user.name}\n${institution}`.replace(/\n{3,}/g, '\n\n');
      await deliver(a, 'message', threadSubject(a), body, { sentBy: req.user.id });
      audit(req, 'enrollment.message_out', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { text: text.slice(0, 500) } });
      res.status(201).json({ application: shape(get(a.id), { full: true }) });
    });
    /** A note of contact outside email, e.g. a phone call. */
    r.post('/:id/notes', requireMessaging, (req, res) => {
      const a = load(req);
      const text = str(req.body?.body, { field: 'Note', max: 5000, required: true });
      const kind = req.body?.kind === 'other' ? 'other' : 'phone';
      db.prepare("INSERT INTO enrollment_messages (application_id, direction, kind, status, body, created_by, created_at) VALUES (?, 'note', ?, 'filed', ?, ?, ?)").run(a.id, kind, text, req.user.id, now());
      audit(req, 'enrollment.contact_note', { targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { kind, note: text.slice(0, 500) } });
      res.status(201).json({ application: shape(get(a.id), { full: true }) });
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
    const page = (title, body, script = 'visa-upload.js') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${esc(title)}</title><link rel="stylesheet" href="/css/app.css"><meta name="robots" content="noindex"></head>
      <body class="min-h-dvh bg-slate-50"><main class="mx-auto max-w-lg px-4 py-12"><div class="card p-6">
      <p class="mb-4 text-sm font-semibold text-slate-500">${esc(getSettings().institutionName || config.appName)}</p>${body}</div></main>
      <script type="module" src="/js/public/${script}"></script></body></html>`;
    const contactLower = () => (getSettings().replyTo ? `write to ${getSettings().replyTo}` : 'just reply to one of our emails');
    const contact = () => (getSettings().replyTo ? `Please write to ${getSettings().replyTo}` : 'Please reply to our latest email');
    r.use(cookies);
    const codePage = (res, a, { error = null, info = null, status = 200 } = {}) => {
      const pending = a.access_code_hash && Date.parse(a.access_code_expires_at) > Date.now();
      res.status(status).send(page('Confirm it’s you', `
        <h1 class="text-xl font-semibold text-slate-900">Confirm it’s you</h1>
        <p class="mt-2 text-sm text-slate-600">To keep your application safe, this page opens only with a code we email to ${esc(maskEmail(a.email))}, the address on your application.</p>
        ${info ? `<div class="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">${esc(info)}</div>` : ''}
        ${error ? `<div class="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">${esc(error)}</div>` : ''}
        ${pending ? `<form method="post" class="mt-5 space-y-3"><input type="hidden" name="_access" value="verify">
          <label class="block"><span class="label">The 6-digit code from the email</span><input name="code" class="input mt-1 font-mono tracking-widest" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required autofocus></label>
          <button class="btn btn-primary">Continue</button></form>` : ''}
        <form method="post" class="${pending ? 'mt-4 border-t border-slate-200 pt-4' : 'mt-5'}"><input type="hidden" name="_access" value="send">
          <button class="${pending ? 'text-sm text-slate-600 underline' : 'btn btn-primary'}">${pending ? 'Send a new code' : 'Email me a code'}</button></form>
        <p class="mt-4 text-xs text-slate-500">The code works for ${ACCESS.codeMinutes} minutes. Once it’s entered, this browser stays signed in to the page for ${ACCESS.sessionMinutes} minutes.</p>`));
    };
    /**
     * true when this browser may see the applicant's page; otherwise answers with the "Confirm it's you" page,
     * sending or checking a code when that was asked for.
     */
    const gate = async (req, res, a, kind) => {
      if (unlocked(req, a)) return true;
      res.setHeader('Cache-Control', 'no-store');
      const act = req.method === 'POST' ? String(req.body?._access || '') : '';
      if (act === 'send') {
        const err = await sendAccessCode(a);
        codePage(res, get(a.id), err ? { error: err, status: 429 } : { info: `We’ve emailed a code to ${maskEmail(a.email)}. It can take a minute to arrive; check your spam folder too.` });
      } else if (act === 'verify') {
        const err = checkAccessCode(a, String(req.body?.code || '').replace(/\s/g, ''));
        if (err) codePage(res, get(a.id), { error: err, status: 400 });
        else {
          unlock(res, a);
          audit(null, 'enrollment.applicant_opened', { actor: { id: null, name: a.applicant_name, email: a.email || 'applicant' }, targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { page: kind } });
          res.redirect(303, req.originalUrl);
        }
      } else codePage(res, a, { status: req.method === 'POST' ? 403 : 200 });
      return false;
    };
    const locked = { error: 'Please open the page from the link in our email again.' };
    const done = (h, p) => page(h, `<h1 class="text-xl font-semibold text-slate-900">${esc(h)}</h1><p class="mt-2 text-sm text-slate-600">${esc(p)}</p>`);
    const gone = () => done('This link is no longer valid', `Links in our emails work for a limited time. ${contact()} or wait for our next email with a new link.`);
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

    const show = async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const a = find(req.params.token);
      if (!a) return res.status(404).send(gone());
      if (!(await gate(req, res, a, 'visa'))) return;
      if (a.applicant_stopped_at) return res.send(done('You won’t receive these reminders any more', `If you change your mind, ${contactLower()}.`));
      const doc = latestFile('visa', a.id);
      if (a.visa_status === 'refused') return res.send(done('Jazakallah Khayran for letting us know', 'We’re sorry to hear your visa was refused.'));
      if (a.visa_status === 'granted') {
        if (a.arrival_date && doc) return res.send(done('Jazakallah Khayran, we have everything we need', `We look forward to welcoming you on ${fmt(a.arrival_date)}.`));
        return res.send(page('Your arrival', `
          <h1 class="text-xl font-semibold text-slate-900">Congratulations on your visa!</h1>
          <p class="mt-2 text-sm text-slate-600">Application ${esc(a.application_number)}, ${esc(a.applicant_name)}. Please tell us when you expect to arrive and upload a copy of your visa.</p>
          <section class="mt-5 rounded-lg border border-slate-200 p-4">
            <h2 class="text-sm font-semibold text-slate-900">1. Copy of your visa</h2>
            ${doc ? `<p class="mt-1 text-sm text-emerald-700">Received: ${esc(doc.name)}. Jazakallah Khayran.</p>` : ''}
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
      if (!a) return res.status(404).send(gone());
      if (!(await gate(req, res, a, 'visa'))) return;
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
        return res.send(done('Done: you won’t receive these emails any more', `Jazakallah Khayran for letting us know. If you change your mind, ${contactLower()}.`));
      }
      if (!VISA_STATUSES.some((x) => x.key === answer) || (a.visa_status === 'granted' && answer !== 'granted')) return show(req, res);
      const arrival = answer === 'granted' && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.arrivalDate || '')) ? req.body.arrivalDate : a.arrival_date;
      await applyVisaUpdate(a, { visa: answer, note: note ?? a.visa_note, arrivalDate: answer === 'granted' ? arrival : null }, { applicant: true });
      if (answer === 'granted') return res.redirect(303, req.originalUrl.replace('/stop/', '/visa/'));
      res.send(done('Jazakallah Khayran for letting us know', answer === 'refused' ? 'We’re sorry to hear your visa was refused.' : 'We will check in with you again in a few weeks.'));
    };
    r.post('/visa/:token', (req, res, next) => save(req, res).catch(next));
    r.post('/stop/:token', (req, res, next) => save(req, res).catch(next));

    // The applicant uploads a copy of their visa (raw body, name in ?name=), from the page above
    r.post('/visa/:token/document', express.raw({ type: () => true, limit: '15mb' }), (req, res) => {
      const a = find(req.params.token);
      if (!a || a.visa_status !== 'granted' || a.applicant_stopped_at) return res.status(404).json({ error: 'This link is no longer valid.' });
      if (!unlocked(req, a)) return res.status(403).json(locked);
      let f;
      try { f = saveUpload(req, 'visa', a.id); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
      audit(null, 'enrollment.visa_document', { actor: { id: null, name: a.applicant_name, email: a.email || 'applicant' }, targetType: TARGET, targetId: a.id, targetLabel: label(a), details: { file: f.name, byApplicant: true } });
      if (a.arrival_date && !a.followups_stopped_at) db.prepare('UPDATE enrollment_applications SET followups_stopped_at = ? WHERE id = ?').run(now(), a.id);
      for (const id of usersWithPermission('enrollment.visa')) {
        notify(id, { type: 'enrollment_visa', title: `${a.applicant_name} (${a.application_number}) uploaded their visa`, link: `#/app/enrollment/${a.id}` });
      }
      res.status(201).json({ ok: true, name: f.name });
    });

    /* Correcting the answers a coordinator marked invalid (link in the correction email) */
    const findCorrection = (token) => {
      if (typeof token !== 'string' || token.length < 20) return null;
      const a = db.prepare("SELECT * FROM enrollment_applications WHERE correction_token = ? AND status = 'awaiting_correction'").get(token);
      return a && Date.parse(a.correction_expires_at) > Date.now() ? a : null;
    };
    const goneCorrection = () => done('This link is no longer valid', `The link may have expired, or your corrections were already received. ${contact()} if you need help.`);
    const showCorrection = (req, res, { values = {}, error = null } = {}) => {
      res.setHeader('Cache-Control', 'no-store');
      const a = findCorrection(req.params.token);
      if (!a) return res.status(404).send(goneCorrection());
      const uploads = pendingUploads(a);
      const checks = JSON.parse(a.verification_checks || '[]').filter((x) => !x.ok);
      const items = flagsOf(a).map(({ field, reason }, i) => {
        const before = answerOf(a, field);
        const head = `<h2 class="text-sm font-semibold text-slate-900">${esc(field)}</h2>${reason ? `<p class="mt-1 text-sm text-rose-700">${esc(reason)}</p>` : ''}`;
        if (isFileAnswer(before)) {
          const got = uploads.filter((f) => f.form_field === field).pop();
          return `<section class="rounded-lg border border-slate-200 p-4">${head}
            <p class="mt-1 text-xs text-slate-500">You sent: ${esc(plainAnswer(before))}</p>
            <p class="mt-2 text-sm text-emerald-700 ${got ? '' : 'hidden'}" data-upload-done>${got ? `Received: ${esc(got.name)}. Jazakallah Khayran.` : ''}</p>
            <label class="btn btn-secondary mt-2 cursor-pointer"><span data-upload-label>${got ? 'Upload a different file' : 'Choose a new file to upload'}</span><input type="file" class="sr-only" data-correction-upload="/p/enrollment/correct/${esc(req.params.token)}/file/${i}" accept=".pdf,image/*"></label>
            <p class="mt-2 hidden text-sm" data-upload-status></p></section>`;
        }
        const v = values[`f${i}`] ?? '';
        const shown = /\b(id|identity|passport)\b.*\b(number|no)\b/i.test(field) && before ? String(before).replace(/^(.{2})(.+)(.{2})$/, (_, x, m, y) => x + '•'.repeat(m.length) + y) : before;
        const wrote = before ? `<p class="mt-1 text-xs text-slate-500">You wrote: ${esc(shown)}</p>` : '';
        const input = field === 'Email' ? `<input type="email" name="f${i}" class="input mt-2" maxlength="254" value="${esc(v)}" required>`
          : String(before ?? '').length > 60 || String(before ?? '').includes('\n') ? `<textarea name="f${i}" rows="4" maxlength="5000" class="input mt-2" required>${esc(v)}</textarea>`
            : `<input name="f${i}" class="input mt-2" maxlength="500" value="${esc(v)}" required>`;
        return `<section class="rounded-lg border border-slate-200 p-4">${head}${wrote}${input}</section>`;
      });
      const expires = new Date(a.correction_expires_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      res.status(error ? 400 : 200).send(page('Correct your application', `
        <h1 class="text-xl font-semibold text-slate-900">Correct your application</h1>
        <p class="mt-2 text-sm text-slate-600">${esc(a.applicant_name)}, please correct the answers below and send them by ${esc(expires)}. Everything else you sent stays as it is.</p>
        ${checks.length || a.verification_note ? `<div class="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">${checks.length ? `<ul class="list-disc pl-5">${checks.map((c) => `<li>${esc(c.label)}</li>`).join('')}</ul>` : ''}${a.verification_note ? `<p class="${checks.length ? 'mt-2 ' : ''}whitespace-pre-line">${esc(a.verification_note)}</p>` : ''}</div>` : ''}
        ${error ? `<div class="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">${esc(error)}</div>` : ''}
        <form method="post" class="mt-5 space-y-3">
          ${items.join('')}
          <button class="btn btn-primary">Send my corrections</button>
        </form>`, 'correction.js'));
    };
    r.get('/correct/:token', async (req, res) => {
      const a = findCorrection(req.params.token);
      if (!a) return res.status(404).send(goneCorrection());
      if (await gate(req, res, a, 'correction')) showCorrection(req, res);
    });
    r.post('/correct/:token', async (req, res) => {
      const a = findCorrection(req.params.token);
      if (!a) return res.status(404).send(goneCorrection());
      if (!(await gate(req, res, a, 'correction'))) return;
      const uploads = pendingUploads(a);
      const typed = {};
      const values = {};
      const missing = [];
      for (const [i, { field }] of flagsOf(a).entries()) {
        if (isFileAnswer(answerOf(a, field))) { if (!uploads.some((f) => f.form_field === field)) missing.push(field); continue; }
        const v = String(req.body?.[`f${i}`] ?? '').replace(/\r\n/g, '\n').trim().slice(0, 5000);
        values[`f${i}`] = v;
        if (!v) { missing.push(field); continue; }
        if (field === 'Email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return showCorrection(req, res, { values, error: 'Please enter a valid email address.' });
        typed[field] = field === 'Email' ? v.toLowerCase() : field === 'Applicant name' ? v.slice(0, 150) : v;
      }
      if (missing.length) return showCorrection(req, res, { values, error: `Please answer: ${missing.join(', ')}.` });
      tx(() => applyCorrection(a, typed));
      res.setHeader('Cache-Control', 'no-store');
      res.send(done('Jazakallah Khayran, we have received your corrections', 'We will check your application again and let you know.'));
    });
    // A new file for a file answer (raw body, name in ?name=), from the page above
    r.post('/correct/:token/file/:i', express.raw({ type: () => true, limit: '15mb' }), (req, res) => {
      const a = findCorrection(req.params.token);
      const flag = a && flagsOf(a)[Number(req.params.i)];
      if (!flag || !isFileAnswer(answerOf(a, flag.field))) return res.status(404).json({ error: 'This link is no longer valid.' });
      if (!unlocked(req, a)) return res.status(403).json(locked);
      if (!/\.(pdf|jpe?g|png|heic|heif|webp)$/i.test(String(req.query.name || ''))) return res.status(400).json({ error: 'Please upload a PDF or a photo (JPG, PNG or HEIC).' });
      let f;
      try { f = saveUpload(req, 'correction', a.id); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
      db.prepare("UPDATE enrollment_files SET active = 0 WHERE kind = 'correction' AND application_id = ? AND form_field = ?").run(a.id, flag.field);
      db.prepare('UPDATE enrollment_files SET form_field = ?, active = 1 WHERE id = ?').run(flag.field, f.id);
      res.status(201).json({ ok: true, name: f.name });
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
      key: 'enrollment.replies',
      name: 'Applicants’ replies mailbox check',
      description: 'Reads applicants’ replies from the feedback mailbox and files them under their application (or lists them for staff to file).',
      everyMinutes: Math.max(1, Math.round(replies.repliesConfig().intervalSeconds / 60)),
      ready: () => replies.repliesConfigured() || 'Not set up: add ENROLLMENT_REPLIES_IMAP_USER and ENROLLMENT_REPLIES_IMAP_PASS to the .env file and restart.',
      run: () => replies.checkReplies(),
      summarize: (s) => (s.ok === false ? s.error : s.fetched ? `${s.filed} filed, ${s.unassigned} to file by hand` : 'No new replies'),
    });
    registerJob({
      key: 'enrollment.reminders',
      name: 'Enrollment reminders',
      description: 'Reminds Application Coordinators about applications awaiting processing too long, sends visa follow-up emails, and reminds applicants to correct their application (failing it once the link expires).',
      everyMinutes: 30,
      run: async () => ({ reminded: runReminders(), visaFollowUps: await runVisaFollowUps(), corrections: await runCorrections() }),
      summarize: (s) => `${s.reminded} coordinator(s) reminded, ${s.visaFollowUps} visa follow-up email(s), ${s.corrections.reminded} correction reminder(s), ${s.corrections.expired} correction link(s) expired`,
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
