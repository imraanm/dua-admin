/**
 * Enrollment mail intake: reading an application form out of an email, and the full mailbox round trip against a
 * local test IMAP server (hoodiecrow). WEBFORM is a copy of a real "Student Enrollment on Website" mail with made-up
 * applicant details.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import hoodiecrow from 'hoodiecrow-imap';
import { ImapFlow } from 'imapflow';

const UNIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dua-mail-unit-'));
process.env.DATA_DIR = UNIT_DIR;
const mail = await import('../server/apps/enrollment-mail.js');

const FORM = [
  'From: Website <wordpress@institution.example>',
  'Reply-To: Hamza Ally <hamza@example.com>',
  'To: applications@institution.example',
  'Subject: New application: Hamza Ally',
  'Message-ID: <form-1@institution.example>',
  'Date: Mon, 7 Dec 2026 10:00:00 +0200',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<table><tr><td><b>First name:</b></td><td>Hamza</td></tr><tr><td><b>Surname:</b></td><td>Ally</td></tr>',
  '<tr><td><b>Email:</b></td><td>Hamza@Example.com</td></tr><tr><td><b>Cell number:</b></td><td>+27 82 555 0123</td></tr>',
  '<tr><td><b>Country:</b></td><td>Malawi</td></tr><tr><td><b>Course:</b></td><td>&#39;Alimiyyah</td></tr>',
  '<tr><td><b>Previous studies:</b></td><td><p>Hifz completed.</p><p>Two years of Arabic.</p></td></tr></table>',
  '--b1',
  'Content-Type: application/pdf; name="passport.pdf"',
  'Content-Disposition: attachment; filename="passport.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF passport').toString('base64'),
  '--b1--',
  '',
].join('\r\n');
const WEBFORM = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'webform-application.eml'), 'utf8');
const FULL = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'webform-application-full.eml'), 'utf8');
const PLAIN = 'From: Someone <someone@example.com>\r\nSubject: Question about fees\r\nMessage-ID: <q-1@example.com>\r\nDate: Mon, 7 Dec 2026 11:00:00 +0200\r\n\r\nHi, how much are the fees?\r\n';

test('reads the applicant and keeps the other form fields as written', async () => {
  const { simpleParser } = await import('mailparser');
  const p = await simpleParser(FORM);
  const r = mail.applicationFromMail({ html: p.html, text: p.text, replyTo: p.replyTo.value[0].address });
  assert.equal(r.problem, undefined);
  assert.deepEqual(r.application, {
    name: 'Hamza Ally', email: 'hamza@example.com', phone: '+27 82 555 0123',
    fields: { Country: 'Malawi', Course: '\'Alimiyyah', 'Previous studies': 'Hifz completed.\nTwo years of Arabic.' },
  });
});

test('reads the website enrollment form (Drupal Webform)', async () => {
  const { simpleParser } = await import('mailparser');
  const p = await simpleParser(WEBFORM);
  const r = mail.applicationFromMail({ html: p.html, text: p.text });
  assert.equal(r.problem, undefined);
  assert.equal(r.application.name, 'Yusuf Testman');
  assert.equal(r.application.email, 'yusuf.testman@example.com');
  assert.equal(r.application.phone, '0825550111');
  const f = r.application.fields;
  assert.equal(f.Nationality, 'South Africa');
  assert.equal(f['Course Selection'], 'Ifta');
  assert.equal(f['Are you a Hafiz?'], 'No');
  assert.match(f['ID Copy'], /^logo_blue-e1624096371194\.png \(https:\/\/dua\.org\.za\/sites\/default\/files\/webform\/applications\/logo_blue-e1624096371194\.png\)$/);
  assert.equal(f['Substance or Other Addiction Details'], 'None to note (test data).');
  assert.equal(f['Contact Number of Parent/Guardian'], undefined); // left empty on the form
  assert.ok(!('Email Address' in f) && !('First Name' in f));
});

test('reads the full website form: numbered groups, lists, addresses and files', async () => {
  const { simpleParser } = await import('mailparser');
  const p = await simpleParser(FULL);
  const r = mail.applicationFromMail({ html: p.html, text: p.text });
  assert.equal(r.problem, undefined);
  assert.equal(r.application.name, 'Musa Testman');
  assert.equal(r.application.email, 'applicant@example.com');
  assert.equal(r.application.phone, '654654');
  const f = r.application.fields;
  assert.equal(f['Course Selection'], 'Hifz\nAalim');
  assert.equal(f['Arabic Proficiency'], 'Understand\nSpeak\nRead\nWrite');
  assert.equal(f['Current Residential Physical Address'].split('\n').at(-1), 'South Africa');
  assert.equal(f['Institute Name (1)'], 'hrhtr');
  assert.equal(f['Institute Name (2)'], 'gjytj');
  assert.match(f['Previous Institute Report cards/Academic records (1)'], /Risaalah%20Musawwada_0\.pdf\)$/);
  assert.match(f['Previous Institute Report cards/Academic records (2)'], /Risaalah%20Musawwada_2\.pdf\)$/);
  assert.match(f['ID Copy (Front)'], /^ID SCAN FRONT\.pdf \(https:/);
  assert.equal(f["Medical Practitioner's Report"], undefined); // no file uploaded
  assert.equal(f['Full Name of Person Liable for Payment of Fees'], 'dwdwqdwq');
});

test('reads the current website form, whose answers have no ids', () => {
  const answer = (label, value) => `<div>\n  <label>${label} </label>\n ${value}\n</div>\n`;
  const group = (n, title, body) => `<fieldset>\n<legend><span>${n} - ${title}</span></legend>\n<div>\n${body}</div>\n</fieldset>\n`;
  const html = `<html><body id="mimemail-body"><div id="center"><div id="main"><div>Assalamualaikum</div>
Submitted on Wednesday, 23 December, 2026 - 09:42

Submitted values are:

${answer('First Name', '<span></span> Amina <span></span>')}${answer('Surname', '<span></span> Testwoman <span></span>')}${answer('Passport Number', '<span></span> X1234567 <span></span>')}
${answer('Passport Copy', '<a href="https://dua.org.za/sites/default/files/webform/applications/passport%20scan.pdf">passport scan.pdf</a>')}
${answer('Contact Number', '<span></span> 0215550199 <span></span>')}${answer('Email Address', 'amina@example.com')}
${answer('Medication Details', 'Medication Details * Vitamin D')}
${answer('Course Selection', '<div><ul>\n<li>*\tQiraat</li>\n<li>*\tIfta</li>\n</ul></div>')}
${answer('Confirmation of Quraan-e-Majeed Recitation Letter', ' ')}
${group(1, 'Previous Institute Details', answer('Institute Name', '<span></span> Darul Test <span></span>'))}${group(2, 'Previous Institute Details', answer('Institute Name', '<span></span>   <span></span>'))}
${group(1, 'Report Card', answer('Report Card 1', '<a href="https://dua.org.za/sites/default/files/webform/report.pdf">report.pdf</a>'))}
${answer('Parent/Guardian Email Address', 'parent@example.com')}
</div></div></body></html>`;
  const r = mail.applicationFromMail({ html });
  assert.equal(r.problem, undefined);
  assert.equal(r.application.name, 'Amina Testwoman');
  assert.equal(r.application.email, 'amina@example.com');
  assert.equal(r.application.phone, '0215550199');
  const f = r.application.fields;
  assert.equal(f['Passport Number'], 'X1234567');
  assert.equal(f['Passport Copy'], 'passport scan.pdf (https://dua.org.za/sites/default/files/webform/applications/passport%20scan.pdf)');
  assert.equal(f['Medication Details'], 'Vitamin D'); // the label repeated in the answer is left out
  assert.equal(f['Course Selection'], 'Qiraat\nIfta');
  assert.equal(f['Institute Name (1)'], 'Darul Test');
  assert.equal(f['Institute Name (2)'], undefined); // left empty
  assert.match(f['Report Card 1'], /^report\.pdf \(https:/); // already numbered: no "(1)" added
  assert.equal(f['Parent/Guardian Email Address'], 'parent@example.com');
  assert.equal(f['Confirmation of Quraan-e-Majeed Recitation Letter'], undefined);
});

test('one-line "Label: value" text works too; a mistyped email falls back to Reply-To', () => {
  const r = mail.applicationFromMail({ text: 'Full name: Sara Moosa\nEmail: sara at example\nMessage: I would like to apply.', replyTo: 'sara@example.com' });
  assert.equal(r.application.name, 'Sara Moosa');
  assert.equal(r.application.email, 'sara@example.com');
  assert.equal(r.application.fields['Email (as typed)'], 'sara at example');
  assert.equal(r.application.fields.Message, 'I would like to apply.');
});

test('an ordinary email is not an application', () => {
  assert.match(mail.applicationFromMail({ text: 'Hi, how much are the fees?' }).problem, /does not look like an application/);
});

/* ---------- the mailbox round trip ---------- */

const IMAP_PORT = 15300 + Math.floor(Math.random() * 500);
const PORT = 4600 + Math.floor(Math.random() * 300);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dua-mail-'));
let imap;
let server;

before(async () => {
  imap = hoodiecrow({
    plugins: ['ID', 'IDLE', 'ENABLE', 'UNSELECT', 'SPECIAL-USE', 'MOVE', 'UIDPLUS', 'LITERALPLUS', 'SASL-IR', 'AUTH-PLAIN'],
    storage: { INBOX: { messages: [
      { raw: FORM, internaldate: '07-Dec-2026 10:00:00 +0200' },
      { raw: FORM, internaldate: '07-Dec-2026 10:01:00 +0200' }, // the same mail twice
      { raw: PLAIN, internaldate: '07-Dec-2026 11:00:00 +0200' },
      { raw: WEBFORM, internaldate: '08-Dec-2026 22:03:14 +0200' },
      { raw: FULL, internaldate: '18-Dec-2026 22:05:13 +0200' },
    ] } },
  });
  await new Promise((r) => imap.listen(IMAP_PORT, r));
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    env: {
      ...process.env, PORT: String(PORT), DATA_DIR, APP_URL: BASE, SMTP_HOST: '', JOBS_DISABLED: 'true',
      ENROLLMENT_IMAP_HOST: '127.0.0.1', ENROLLMENT_IMAP_PORT: String(IMAP_PORT), ENROLLMENT_IMAP_SECURE: 'false',
      ENROLLMENT_IMAP_USER: 'testuser', ENROLLMENT_IMAP_PASS: 'testpass',
      // Applicants' replies: the same test server, another folder
      ENROLLMENT_REPLIES_IMAP_USER: 'testuser', ENROLLMENT_REPLIES_IMAP_PASS: 'testpass', ENROLLMENT_REPLIES_IMAP_MAILBOX: 'Feedback', ENROLLMENT_REPLIES_IMAP_PROCESSED: 'FeedbackDone',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => { server?.kill(); imap?.close?.(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); fs.rmSync(UNIT_DIR, { recursive: true, force: true }); });

let cookie = '';
const call = async (method, p, body) => {
  const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
};

test('the mailbox check logs applications, skips duplicates and lists the rest as needing attention', async () => {
  assert.equal((await call('POST', '/auth/login', { email: 'coordinator@institution.local', password: 'Password123' })).status, 200);
  const r = await call('POST', '/apps/enrollment/inbox/check');
  assert.equal(r.result.ok, true, r.result.error);
  assert.deepEqual({ a: r.result.applications, n: r.result.attention, d: r.result.duplicates }, { a: 3, n: 1, d: 1 });

  const list = await call('GET', '/apps/enrollment?q=Hamza');
  assert.equal(list.applications.length, 1);
  assert.equal(list.mail.attention, 1);
  const a = (await call('GET', `/apps/enrollment/${list.applications[0].id}`)).application;
  assert.equal(a.status, 'awaiting_processing');
  assert.equal(a.source, 'email');
  assert.equal(a.email, 'hamza@example.com');
  assert.equal(a.receivedOn, '2026-12-07');
  assert.equal(a.formFields.Country, 'Malawi');
  assert.equal(a.applicationFiles[0].name, 'passport.pdf');
  const file = await fetch(`${BASE}/api/apps/enrollment/files/${a.applicationFiles[0].id}`, { headers: { Cookie: cookie } });
  assert.equal(await file.text(), '%PDF passport');
  assert.ok((await call('GET', '/notifications')).notifications.some((x) => x.type === 'enrollment_received'));
  const w = await call('GET', '/apps/enrollment?q=yusuf.testman');
  const wd = await call('GET', `/apps/enrollment/${w.applications[0].id}`);
  const wa = wd.application;
  // Each check lists the form answers and documents to show under it
  assert.deepEqual(wd.checks, []); // the answers themselves are verified (Mark as not valid), not separate checks
  assert.equal(wa.receivedOn, '2026-12-08');
  assert.equal(wa.formFields['Course Selection'], 'Ifta');
  assert.deepEqual(wa.applicationFiles.map((x) => x.name), ['id-copy.png', 'report-card.pdf']);

  // Two report cards with the same file name each open their own copy
  const full = (await call('GET', `/apps/enrollment/${(await call('GET', '/apps/enrollment?q=Musa')).applications[0].id}`)).application;
  assert.equal(full.applicationFiles.length, 6);
  const link = (label) => full.formFileLinks[/\((https:[^)]+)\)$/.exec(full.formFields[label])[1]];
  const body = async (id) => (await fetch(`${BASE}/api/apps/enrollment/files/${id}`, { headers: { Cookie: cookie } })).text();
  assert.equal(await body(link('Previous Institute Report cards/Academic records (1)')), '%PDF report one');
  assert.equal(await body(link('Previous Institute Report cards/Academic records (2)')), '%PDF report two');
  assert.equal(await body(link('Letter of recommendation')), '%PDF ad01');

  // Everything read was moved to Processed
  const c = new ImapFlow({ host: '127.0.0.1', port: IMAP_PORT, secure: false, auth: { user: 'testuser', pass: 'testpass' }, logger: false });
  await c.connect();
  assert.equal((await c.status('INBOX', { messages: true })).messages, 0);
  assert.equal((await c.status('Processed', { messages: true })).messages, 5);
  await c.logout();
});

test('a coordinator logs an unreadable email by hand, or dismisses it', async () => {
  const { mails } = await call('GET', '/apps/enrollment/inbox');
  assert.equal(mails.length, 1);
  const m = (await call('GET', `/apps/enrollment/inbox/${mails[0].id}`)).mail;
  assert.match(m.body, /how much are the fees/);
  assert.equal(m.fromEmail, 'someone@example.com');
  assert.equal((await call('POST', `/apps/enrollment/inbox/${m.id}/create`, {})).status, 400); // name required
  const a = (await call('POST', `/apps/enrollment/inbox/${m.id}/create`, { applicantName: 'Some One', email: 'someone@example.com' })).application;
  assert.equal(a.source, 'email');
  assert.equal(a.createdBy.name, 'Fatima Hendricks');
  assert.equal((await call('POST', `/apps/enrollment/inbox/${m.id}/dismiss`, {})).status, 409);
  assert.equal((await call('GET', '/apps/enrollment/inbox')).mails.length, 0);
});

test('an email the app couldn’t read before becomes an application once it can', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(path.join(DATA_DIR, 'dua-admin.db'));
  // As an older version of the app left it: parked under Needs attention, with the email kept
  const raw = FORM.replace('<form-1@institution.example>', '<form-old@institution.example>').replace(/Hamza/gi, 'Rashid').replace(/Ally/g, 'Older');
  d.prepare(`INSERT INTO enrollment_inbound_mails (mailbox, uid_validity, uid, message_id, received_at, subject, status, problem, raw, created_at)
    VALUES ('INBOX', 'old', 1, '<form-old@institution.example>', '2026-12-20T08:00:00.000Z', 'Application Submission', 'attention', 'The applicant’s name and email address could not be found in the mail.', ?, '2026-12-20T08:00:00.000Z')`).run(raw);
  d.close();
  assert.equal((await call('GET', '/apps/enrollment/inbox')).mails.length, 1);
  const r = await call('POST', '/apps/enrollment/inbox/check');
  assert.equal(r.result.applications, 1);
  assert.equal((await call('GET', '/apps/enrollment/inbox')).mails.length, 0);
  const a = (await call('GET', `/apps/enrollment/${(await call('GET', '/apps/enrollment?q=rashid@example.com')).applications[0].id}`)).application;
  assert.equal(a.email, 'rashid@example.com');
  assert.equal(a.formFields.Country, 'Malawi');
  assert.equal(a.applicationFiles[0].name, 'passport.pdf');
});

test('details from the application email can’t be changed; staff notes can', async () => {
  const { applications: [w] } = await call('GET', '/apps/enrollment?q=yusuf.testman');
  const a = (await call('GET', `/apps/enrollment/${w.id}`)).application;
  assert.equal(a.locked, true);
  assert.equal((await call('PATCH', `/apps/enrollment/${w.id}`, { applicantName: 'Someone Else' })).status, 409);
  assert.equal((await call('PATCH', `/apps/enrollment/${w.id}`, { phone: '000' })).status, 409);
  const saved = (await call('PATCH', `/apps/enrollment/${w.id}`, { notes: 'Called the applicant.', applicantName: a.applicantName })).application;
  assert.equal(saved.notes, 'Called the applicant.');
  assert.equal(saved.applicantName, 'Yusuf Testman');
});

test('one PDF holds the application’s details and every attachment, ready to print', async () => {
  const { applications: [w] } = await call('GET', '/apps/enrollment?q=yusuf.testman');
  const res = await fetch(`${BASE}/api/apps/enrollment/${w.id}/print.pdf`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.load(buf);
  // the details, then one page for each of the two attachments (test files that aren't real PDFs get a note page)
  assert.ok(doc.getPageCount() >= 3, `pages: ${doc.getPageCount()}`);
  assert.equal((await fetch(`${BASE}/api/apps/enrollment/${w.id}/print.pdf`)).status, 401);
});

let applicant = ''; // the cookie of an applicant who entered their code
const page = (p, form) => fetch(BASE + p, { redirect: 'manual', ...(form && { method: 'POST', body: new URLSearchParams(form) }), headers: { ...(form && { 'Content-Type': 'application/x-www-form-urlencoded' }), ...(applicant && { Cookie: applicant }) } });
const outbox = (addr) => fs.readdirSync(path.join(DATA_DIR, 'outbox')).filter((f) => f.includes(addr)).sort().map((f) => fs.readFileSync(path.join(DATA_DIR, 'outbox', f), 'utf8'));
async function enterCode(link, addr) {
  applicant = '';
  await page(link, { _access: 'send' });
  const code = outbox(addr).filter((m) => /^Subject: Your code: /m.test(m)).pop().match(/Your code: (\d{6})/)[1];
  const r = await page(link, { _access: 'verify', code });
  assert.equal(r.status, 303);
  applicant = r.headers.get('set-cookie').split(';')[0];
}

test('answers marked invalid: the applicant corrects them through a private link, and the application comes back', async () => {
  const { applications: [w] } = await call('GET', '/apps/enrollment?q=yusuf.testman');
  const { checks, application: before } = await call('GET', `/apps/enrollment/${w.id}`);
  const all = Object.fromEntries(checks.map((c) => [c.id, true]));
  assert.equal(checks.length, 0);
  const fileField = Object.entries(before.formFields).find(([, v]) => /\(https:\/\//.test(v))?.[0];
  assert.ok(fileField, 'the form has a file answer');
  assert.equal((await call('POST', `/apps/enrollment/${w.id}/verify`, { checks: all, flags: [{ field: 'Made-up field' }] })).status, 400);
  const r = await call('POST', `/apps/enrollment/${w.id}/verify`, { checks: all, flags: [{ field: 'Nationality', reason: 'Not a country' }, { field: 'Applicant name' }, { field: fileField, reason: 'Unreadable' }] });
  assert.equal(r.application.status, 'awaiting_correction');
  assert.equal(r.application.verification.passed, false);
  assert.match(r.application.applicationNumber, /^\d{4}-\d{4}$/); // numbered when sent back for corrections
  assert.equal(r.application.emails[0].subject.endsWith(r.application.applicationNumber), true);
  assert.ok(r.application.correction.expiresAt > new Date(Date.now() + 13 * 864e5).toISOString());
  const mailBody = r.application.emails.find((m) => m.kind === 'correction_request').body;
  assert.match(mailBody, /- Nationality: Not a country\n- Applicant name is invalid/);
  const link = mailBody.match(/\/p\/enrollment\/correct\/[A-Za-z0-9_-]+/)[0];

  // The page asks for the marked answers only
  applicant = '';
  assert.match(await (await page(link)).text(), /Confirm it’s you/);
  await enterCode(link, r.application.email);
  const html = await (await page(link)).text();
  assert.match(html, /Correct your application/);
  assert.match(html, /Not a country/);
  assert.doesNotMatch(html, /Email Address/);
  // Every answer is needed, including a new file for the file answer
  const missing = await page(link, { f0: 'South Africa', f1: 'Yusuf Testman' });
  assert.equal(missing.status, 400);
  assert.match(await missing.text(), new RegExp(`Please answer: ${fileField.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  assert.equal((await fetch(`${BASE}${link}/file/2?name=virus.exe`, { method: 'POST', body: 'x', headers: { Cookie: applicant } })).status, 400);
  assert.equal((await fetch(`${BASE}${link}/file/0?name=a.pdf`, { method: 'POST', body: 'x', headers: { Cookie: applicant } })).status, 404); // not a file answer
  const up = await fetch(`${BASE}${link}/file/2?name=new-copy.pdf`, { method: 'POST', headers: { 'Content-Type': 'application/pdf', Cookie: applicant }, body: '%PDF new copy' });
  assert.equal(up.status, 201);
  const ok = await page(link, { f0: 'South Africa', f1: 'Yusuf Testman' });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /received your corrections/);
  assert.equal((await page(link)).status, 404); // the link is used up
  await new Promise((res) => setTimeout(res, 200));
  assert.ok(outbox(r.application.email).some((m) => /received the corrections/.test(m))); // the applicant is told

  const a = (await call('GET', `/apps/enrollment/${w.id}`)).application;
  assert.equal(a.status, 'awaiting_processing');
  assert.equal(a.verification, null);
  assert.equal(a.formFields.Nationality, 'South Africa');
  assert.match(a.formFields[fileField], /^new-copy\.pdf \(https:/);
  assert.deepEqual(a.corrections.fields.map((f) => f.field), ['Nationality', 'Applicant name', fileField]);
  assert.equal(a.corrections.fields[0].before, before.formFields.Nationality);
  const newFile = a.applicationFiles.find((f) => f.name === 'new-copy.pdf');
  assert.ok(newFile);
  const oldCopies = [...before.formFields[fileField].matchAll(/\((https:[^)\s]+)\)/g)].filter((m) => before.formFileLinks[m[1]]).length;
  assert.equal(a.applicationFiles.length, before.applicationFiles.length - oldCopies + 1); // the new file replaces the old copy (if the email had one)
  assert.equal(await (await fetch(`${BASE}/api/apps/enrollment/files/${newFile.id}`, { headers: { Cookie: cookie } })).text(), '%PDF new copy');
  const { entries } = await call('GET', `/apps/enrollment/${w.id}/history`);
  const corrected = entries.find((e) => e.action === 'enrollment.corrected');
  assert.deepEqual(corrected.details.changes.Nationality, { from: before.formFields.Nationality, to: 'South Africa' });

  // Verified again: this time the coordinator asks to re-apply instead (no link)
  const f = await call('POST', `/apps/enrollment/${w.id}/verify`, { checks: all, flags: [{ field: 'Nationality' }], outcome: 'reapply' });
  assert.equal(f.application.status, 'failed_validation');
  assert.equal(f.application.corrections, null);
  assert.match(f.application.emails[0].body, /submit a new application/);
});

test('the applicant is reminded to correct after 7 days; after 14 the link expires and the application fails', async () => {
  const { applications: [h] } = await call('GET', '/apps/enrollment?q=Hamza');
  const r = await call('POST', `/apps/enrollment/${h.id}/verify`, { checks: {}, flags: [{ field: 'Phone', reason: 'Too short' }] });
  assert.equal(r.application.status, 'awaiting_correction');
  const link = r.application.emails[0].body.match(/\/p\/enrollment\/correct\/[A-Za-z0-9_-]+/)[0];
  const coordinator = cookie;
  assert.equal((await call('POST', '/auth/login', { email: 'admin@institution.local', password: 'ChangeMe!2026' })).status, 200);
  assert.equal((await call('POST', '/auth/change-password', { currentPassword: 'ChangeMe!2026', newPassword: 'AdminPass123' })).status, 200);
  const run = (days) => call('POST', '/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + days * 864e5).toISOString() });
  const r6 = await run(6);
  assert.deepEqual(r6.corrections, { reminded: 0, expired: 0 }, JSON.stringify(r6));
  assert.deepEqual((await run(8)).corrections, { reminded: 1, expired: 0 });
  assert.deepEqual((await run(9)).corrections, { reminded: 0, expired: 0 }); // one reminder
  assert.equal((await page(link)).status, 200);
  assert.deepEqual((await run(15)).corrections, { reminded: 0, expired: 1 });
  cookie = coordinator;
  const a = (await call('GET', `/apps/enrollment/${h.id}`)).application;
  assert.equal(a.status, 'failed_validation');
  assert.deepEqual(a.emails.map((m) => m.kind), ['failed_validation', 'correction_reminder', 'correction_request']);
  assert.match(a.emails[0].body, /expired/);
  assert.equal((await page(link)).status, 404);
});

test('with nothing marked as not valid, verifying passes without any checks', async () => {
  const { applications: [m] } = await call('GET', '/apps/enrollment?q=Musa');
  const r = await call('POST', `/apps/enrollment/${m.id}/verify`, { checks: {}, studyYears: 2 });
  assert.equal(r.application.status, 'awaiting_approval');
  assert.match(r.application.applicationNumber, /^\d{4}-\d{4}$/);
});

/* ---------- the conversation with the applicant ---------- */

const header = (mail, name) => new RegExp(`^${name}: (.+)$`, 'mi').exec(mail)?.[1].trim();
const lastMail = (addr) => outbox(addr).filter((m) => !/^Subject: Your code: /m.test(m)).pop();

test('applicants’ replies are filed under their application; staff answer, log calls and file the rest by hand', async () => {
  const { applications: [h] } = await call('GET', '/apps/enrollment?q=Hamza');
  const { applications: [y] } = await call('GET', '/apps/enrollment?q=yusuf.testman');
  const { applications: [mu] } = await call('GET', '/apps/enrollment?q=Musa');

  // A staff member writes: emailed in the application's conversation, signed with their name
  const before = header(lastMail('hamza@example.com'), 'Message-ID');
  const sent = await call('POST', `/apps/enrollment/${h.id}/messages`, { body: 'Please send a clearer copy of your passport.' });
  assert.equal(sent.status, 201);
  const out = sent.application.emails.find((e) => e.kind === 'message');
  assert.equal(out.by.name, 'Fatima Hendricks');
  assert.match(out.body, /^Dear Hamza Ally,\n\nPlease send a clearer copy of your passport\.\n[\s\S]*Kind regards,\nFatima Hendricks\n/);
  assert.equal((await call('POST', `/apps/enrollment/${h.id}/messages`, { body: ' ' })).status, 400);
  await new Promise((res) => setTimeout(res, 100));
  const staffMail = lastMail('hamza@example.com');
  assert.match(staffMail, /^Subject: Your application to .+: \d{4}-\d{4}$/m);
  assert.equal(header(staffMail, 'In-Reply-To'), before);
  const staffId = header(staffMail, 'Message-ID');

  // The applicant (and others) reply to the feedback mailbox
  const reply = [
    'From: Hamza Ally <Hamza@Example.com>', 'To: feedback@institution.example', `Subject: Re: ${header(staffMail, 'Subject')}`,
    'Message-ID: <reply-1@example.com>', `In-Reply-To: ${staffId}`, `References: ${before} ${staffId}`, 'Date: Fri, 25 Dec 2026 09:00:00 +0200',
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b2"', '',
    '--b2', 'Content-Type: text/plain; charset=utf-8', '', 'Here is a better copy.', '', 'On Thu, 24 Dec 2026, Institution wrote:', '> Please send a clearer copy', '',
    '--b2', 'Content-Type: application/pdf; name="passport2.pdf"', 'Content-Disposition: attachment; filename="passport2.pdf"', 'Content-Transfer-Encoding: base64', '',
    Buffer.from('%PDF passport two').toString('base64'), '--b2--', '',
  ].join('\r\n');
  const byRef = `From: Parent <parent@example.com>\r\nSubject: Re: my son's application ${y.reference}\r\nMessage-ID: <reply-2@example.com>\r\nDate: Fri, 25 Dec 2026 09:05:00 +0200\r\n\r\nWhen will we hear back?\r\n`;
  const stranger = 'From: Someone <stranger@example.com>\r\nSubject: Question\r\nMessage-ID: <reply-3@example.com>\r\nDate: Fri, 25 Dec 2026 09:10:00 +0200\r\n\r\nI applied last week, did you get it?\r\n';
  const c = new ImapFlow({ host: '127.0.0.1', port: IMAP_PORT, secure: false, auth: { user: 'testuser', pass: 'testpass' }, logger: false });
  await c.connect();
  await c.mailboxCreate('Feedback');
  for (const m of [reply, byRef, stranger, reply]) await c.append('Feedback', m); // the first one twice
  const r = await call('POST', '/apps/enrollment/replies/check');
  assert.equal(r.result.ok, true, r.result.error);
  assert.deepEqual({ f: r.result.filed, u: r.result.unassigned, d: r.result.duplicates }, { f: 2, u: 1, d: 1 });
  assert.equal((await c.status('Feedback', { messages: true })).messages, 0);
  assert.equal((await c.status('FeedbackDone', { messages: true })).messages, 4);
  await c.logout();

  // Filed by the email it answers: the new part shows, the quoted email is kept, the attachment opens; new until seen
  const list = await call('GET', '/apps/enrollment?q=Hamza');
  assert.equal(list.applications[0].unreadMessages, 1);
  assert.equal(list.replies.unassigned, 1);
  assert.ok((await call('GET', '/notifications')).notifications.some((x) => x.type === 'enrollment_message'));
  let a = (await call('GET', `/apps/enrollment/${h.id}`)).application;
  const got = a.messages.find((m) => m.direction === 'in');
  assert.equal(got.body, 'Here is a better copy.');
  assert.match(got.fullText, /> Please send a clearer copy/);
  assert.equal(got.unread, true);
  assert.equal(got.matchedBy, 'reply');
  assert.equal(await (await fetch(`${BASE}/api/apps/enrollment/files/${got.attachments[0].id}`, { headers: { Cookie: cookie } })).text(), '%PDF passport two');
  a = (await call('GET', `/apps/enrollment/${h.id}`)).application;
  assert.equal(a.messages.find((m) => m.direction === 'in').unread, false);
  assert.equal((await call('GET', `/apps/enrollment/${y.id}`)).application.messages[0].matchedBy, 'reference');

  // The next staff email answers the applicant's reply
  await call('POST', `/apps/enrollment/${h.id}/messages`, { body: 'Received, Jazakallah Khayran.' });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(header(lastMail('hamza@example.com'), 'In-Reply-To'), '<reply-1@example.com>');

  // A phone call is logged as a note
  const n = await call('POST', `/apps/enrollment/${h.id}/notes`, { kind: 'phone', body: 'Called about the visa appointment.' });
  assert.equal(n.status, 201);
  const note = n.application.messages.find((m) => m.direction === 'note');
  assert.deepEqual([note.kind, note.body, note.by.name], ['phone', 'Called about the visa appointment.', 'Fatima Hendricks']);
  const { entries } = await call('GET', `/apps/enrollment/${h.id}/history`);
  assert.ok(['enrollment.message_out', 'enrollment.message_in', 'enrollment.contact_note'].every((x) => entries.some((e) => e.action === x)));

  // The reply nobody could match is filed by hand
  const { messages } = await call('GET', '/apps/enrollment/replies');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].fromEmail, 'stranger@example.com');
  assert.equal((await call('POST', `/apps/enrollment/replies/${messages[0].id}/assign`, { application: 'ENR-1999-9999' })).status, 400);
  const musa = (await call('GET', `/apps/enrollment/${mu.id}`)).application;
  assert.equal((await call('POST', `/apps/enrollment/replies/${messages[0].id}/assign`, { application: musa.applicationNumber })).application.id, mu.id);
  assert.equal((await call('GET', `/apps/enrollment/${mu.id}`)).application.messages[0].matchedBy, 'staff');
  assert.equal((await call('POST', `/apps/enrollment/replies/${messages[0].id}/dismiss`, {})).status, 409);
  assert.equal((await call('GET', '/apps/enrollment/replies')).messages.length, 0);
});

test('failing an application and asking to re-apply gives it no number', async () => {
  const { applications: [s1] } = await call('GET', '/apps/enrollment?q=someone@example.com');
  const f = await call('POST', `/apps/enrollment/${s1.id}/verify`, { checks: {}, flags: [{ field: 'Phone' }], outcome: 'reapply' });
  assert.equal(f.application.status, 'failed_validation');
  assert.equal(f.application.applicationNumber, null);
  assert.match(f.application.emails[0].subject, /: ENR-\d{4}-\d{4}$/);
});

test('when the Approver uses paper, the coordinator records each step and the decision on their behalf', async () => {
  const { applications: [mu] } = await call('GET', '/apps/enrollment?q=Musa');
  const d = await call('GET', `/apps/enrollment/${mu.id}`);
  assert.equal(d.application.status, 'awaiting_approval');
  assert.ok(d.approvers.some((u) => u.name)); // offered as names to choose from
  assert.equal((await call('POST', `/apps/enrollment/${mu.id}/decision`, { decision: 'approve', onBehalf: true })).status, 409); // not back yet
  assert.equal((await call('POST', `/apps/enrollment/${mu.id}/paper/returned`, {})).status, 409); // not given yet
  assert.equal((await call('POST', `/apps/enrollment/${mu.id}/paper/sent`, { approver: 'Moulana Yusuf' })).status, 409); // not printed yet
  const printed = await call('POST', `/apps/enrollment/${mu.id}/paper/printed`, {});
  assert.equal(printed.application.paper.printedBy.name, 'Fatima Hendricks');
  assert.equal((await call('POST', `/apps/enrollment/${mu.id}/paper/sent`, {})).status, 400); // approver needed
  const sent = await call('POST', `/apps/enrollment/${mu.id}/paper/sent`, { approver: 'Moulana Yusuf' });
  assert.equal(sent.application.paper.approver, 'Moulana Yusuf');
  assert.equal(sent.application.paper.sentBy.name, 'Fatima Hendricks');
  assert.equal((await call('GET', '/apps/enrollment?q=Musa')).applications[0].paperWith.back, false);
  const back = await call('POST', `/apps/enrollment/${mu.id}/paper/returned`, {});
  assert.ok(back.application.paper.returnedAt);
  // Unticking "Printed" unticks every step after it; ticked again, in order
  const undone = await call('POST', `/apps/enrollment/${mu.id}/paper/printed`, { done: false });
  assert.equal(undone.application.paper, null);
  await call('POST', `/apps/enrollment/${mu.id}/paper/printed`, {});
  await call('POST', `/apps/enrollment/${mu.id}/paper/sent`, { approver: 'Moulana Yusuf' });
  await call('POST', `/apps/enrollment/${mu.id}/paper/returned`, {});
  assert.equal((await call('POST', `/apps/enrollment/${mu.id}/decision`, { decision: 'reject', onBehalf: true })).status, 400); // reason needed
  const ok = await call('POST', `/apps/enrollment/${mu.id}/decision`, { decision: 'approve', comment: 'Approved on paper', onBehalf: true });
  assert.equal(ok.application.status, 'awaiting_letter');
  assert.deepEqual([ok.application.decision.by.name, ok.application.decision.onBehalfOf], ['Fatima Hendricks', 'Moulana Yusuf']);
  const { entries } = await call('GET', `/apps/enrollment/${mu.id}/history`);
  assert.ok(['enrollment.paper_printed', 'enrollment.paper_sent', 'enrollment.paper_returned', 'enrollment.paper_printed_undone'].every((x) => entries.some((e) => e.action === x)));
  assert.equal(entries.find((e) => e.action === 'enrollment.approved').details.onBehalfOf, 'Moulana Yusuf');
});
