/**
 * ID and passport copies: the clarity check (blur, size, readable text) on sample photos, and the round trip: an
 * application email with a blurry ID copy → flagged and the applicant emailed → the applicant uploads a clearer photo
 * through their private link.
 * The sample photos are made by test/fixtures/documents/make.mjs (fictional specimen details).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import hoodiecrow from 'hoodiecrow-imap';

const q = await import('../server/apps/enrollment-docquality.js');
const DOCS = path.join(import.meta.dirname, 'fixtures', 'documents');
const sample = (name) => fs.readFileSync(path.join(DOCS, name));

/* ---------- the check itself ---------- */

test('a sharp passport photo is clear, and its code lines are found', async () => {
  const r = await q.checkDocument(sample('passport-sharp.jpg'), { type: 'passport' });
  assert.equal(r.verdict, 'good', r.problems.join(' '));
  assert.equal(r.mrz.found, true);
  assert.ok(r.sharpness > 100);
});

test('a sharp ID photo is clear, and the ID number on the form is found on it', async () => {
  const r = await q.checkDocument(sample('id-sharp.jpg'), { type: 'id', formNumber: '800101 5009 087' });
  assert.equal(r.verdict, 'good', r.problems.join(' '));
  assert.equal(r.idNumber, '8001015009087');
  assert.equal(r.numberOnCopy, true);
});

test('blurry photos are unclear: blurry and unreadable', async () => {
  for (const [name, type] of [['passport-blurry.jpg', 'passport'], ['id-blurry.jpg', 'id']]) {
    const r = await q.checkDocument(sample(name), { type });
    assert.equal(r.verdict, 'poor', name);
    assert.ok(r.problems.some((p) => /blurry/.test(p)), name);
    assert.ok(r.problems.some((p) => /can’t be read/.test(p)), name);
  }
});

test('a photo that is too small, or shows nothing readable, is unclear', async () => {
  const small = await q.checkDocument(sample('passport-small.jpg'), { type: 'passport' });
  assert.equal(small.verdict, 'poor');
  assert.match(small.problems.join(' '), /too small \(640 × 480 pixels\)/);
  const blank = await q.checkDocument(sample('id-blank.jpg'), { type: 'id' });
  assert.equal(blank.verdict, 'poor');
  assert.match(blank.problems.join(' '), /writing on the ID can’t be read/);
});

test('files that are not pictures or PDFs can’t be checked; over 10 MB is too big', async () => {
  assert.equal((await q.checkDocument(Buffer.from('PK\x03\x04 word document'), { name: 'id.docx' })).verdict, 'unchecked');
  assert.equal((await q.checkDocument(Buffer.from('%PDF broken'), { name: 'id.pdf' })).verdict, 'unchecked');
  assert.equal((await q.checkDocument(Buffer.alloc(11 * 1024 * 1024, 0xff), { name: 'big.jpg' })).verdict, 'poor');
});

test('a scanned PDF is checked by its first page', async () => {
  // A one-page PDF holding the sharp ID photo as a JPEG image
  const jpg = sample('id-sharp.jpg');
  const w = 2400;
  const h = 1800;
  const content = `q 595 0 0 446 0 0 cm /Im1 Do Q`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 446] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = Buffer.from('%PDF-1.4\n');
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf = Buffer.concat([pdf, Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`)]); });
  offsets.push(pdf.length);
  pdf = Buffer.concat([pdf, Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`), jpg, Buffer.from('\nendstream\nendobj\n')]);
  const xref = pdf.length;
  pdf = Buffer.concat([pdf, Buffer.from(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)]);
  const r = await q.checkDocument(pdf, { type: 'id', name: 'id.pdf' });
  assert.equal(r.verdict, 'good', r.problems.join(' '));
  assert.equal(r.width, 2400); // the photo inside the PDF, not the page
});

test('which files are ID or passport copies', () => {
  assert.equal(q.documentType('ID Copy'), 'id');
  assert.equal(q.documentType('id-copy'), 'id');
  assert.equal(q.documentType('Passport'), 'passport');
  assert.equal(q.documentType('Copy of passport_page'), 'passport');
  assert.equal(q.documentType('ID Number'), null);
  assert.equal(q.documentType('report-card'), null);
  assert.equal(q.documentType('Previous Institute Report Cards'), null);
});

test('reads a passport code line, allowing for OCR mistakes', () => {
  const good = q.findMrz('P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<\nL898902C36UTO7408122F1204159ZE184226B<<<<<10');
  assert.deepEqual([good.found, good.valid, good.number], [true, true, 'L898902C3']);
  const misread = q.findMrz('P<UTOERIKSSON<<ANNA<MARIA<<<<<<<LSsssss\n| 898902C36UT07408122F1204159ZE184226B<<<<<10');
  assert.deepEqual([misread.found, misread.valid], [true, false]);
  assert.equal(q.findMrz('PASSPORT\nERIKSSON').found, false);
});

/* ---------- the round trip ---------- */

const IMAP_PORT = 16300 + Math.floor(Math.random() * 500);
const PORT = 4950 + Math.floor(Math.random() * 40);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dua-docs-'));
let imap;
let server;

const attach = (name, type, content) => [`--b1`, `Content-Type: ${type}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '', content.toString('base64').replace(/.{76}/g, '$&\r\n')];
const MAIL = [
  'From: Website <noreply@institution.example>',
  'To: applications@institution.example',
  'Subject: Student Enrollment on Website',
  'Message-ID: <docs-1@institution.example>',
  'Date: Wed, 16 Dec 2026 10:00:00 +0200',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<table><tr><td>First Name:</td><td>Yusuf</td></tr><tr><td>Surname:</td><td>Testman</td></tr>',
  '<tr><td>Email Address:</td><td>yusuf.testman@example.com</td></tr><tr><td>ID Number:</td><td>8001015009087</td></tr>',
  '<tr><td>ID Copy:</td><td>id-copy.jpg (https://unlisted.example/files/id-copy.jpg)</td></tr></table>',
  ...attach('id-copy.jpg', 'image/jpeg', sample('id-blurry.jpg')),
  ...attach('passport.jpg', 'image/jpeg', sample('passport-sharp.jpg')),
  ...attach('report-card.pdf', 'application/pdf', Buffer.from('%PDF report card')),
  '--b1--',
  '',
].join('\r\n');

before(async () => {
  imap = hoodiecrow({
    plugins: ['ID', 'IDLE', 'ENABLE', 'UNSELECT', 'SPECIAL-USE', 'MOVE', 'UIDPLUS', 'LITERALPLUS', 'SASL-IR', 'AUTH-PLAIN'],
    storage: { INBOX: { messages: [{ raw: MAIL, internaldate: '16-Dec-2026 10:00:00 +0200' }] } },
  });
  await new Promise((r) => imap.listen(IMAP_PORT, r));
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    env: {
      ...process.env, PORT: String(PORT), DATA_DIR, APP_URL: BASE, SMTP_HOST: '', JOBS_DISABLED: 'true', ENROLLMENT_DOCUMENT_HOSTS: '',
      ENROLLMENT_IMAP_HOST: '127.0.0.1', ENROLLMENT_IMAP_PORT: String(IMAP_PORT), ENROLLMENT_IMAP_SECURE: 'false',
      ENROLLMENT_IMAP_USER: 'testuser', ENROLLMENT_IMAP_PASS: 'testpass',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(async () => { server?.kill(); imap?.close?.(); await q.closeOcr(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });

let cookie = '';
const call = async (method, p, body) => {
  const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
};
/** The application once its documents have been checked. */
async function checked(id) {
  for (let i = 0; i < 150; i++) {
    const { application } = await call('GET', `/apps/enrollment/${id}`);
    if (application.documentCheck.checkedAt && !application.documentCheck.running) return application;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the documents were not checked');
}

test('a blurry ID copy is flagged and the applicant is asked for a clearer one, which they upload', async () => {
  assert.equal((await call('POST', '/auth/login', { email: 'coordinator@institution.local', password: 'Password123' })).status, 200);
  assert.equal((await call('POST', '/apps/enrollment/inbox/check')).result.applications, 1);
  const id = (await call('GET', '/apps/enrollment?q=Testman')).applications[0].id;
  let a = await checked(id);

  // Only the ID and passport copies are checked; the report card is left alone
  const dc = a.documentCheck;
  assert.deepEqual(dc.documents.map((f) => [f.name, f.docType, f.quality.verdict]), [['id-copy.jpg', 'id', 'poor'], ['passport.jpg', 'passport', 'good']]);
  assert.equal(dc.unclear, 1);
  assert.ok(dc.retakeRequestedAt);
  assert.equal(a.applicationFiles.find((f) => f.name === 'report-card.pdf').docType, undefined);

  // The applicant was emailed once, with what is wrong and a private link
  const mails = a.emails.filter((m) => m.kind === 'document_retake');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'yusuf.testman@example.com');
  assert.match(mails[0].subject, /clearer copy of your ID/);
  assert.match(mails[0].body, /ID copy \(id-copy\.jpg\): The picture is blurry/);
  const link = /(http\S+\/p\/enrollment\/documents\/\S+)/.exec(mails[0].body)[1];
  assert.ok(link.startsWith(BASE));

  // Checking again doesn't email again
  a = (await call('POST', `/apps/enrollment/${id}/documents/check`, {})).application;
  assert.equal(a.emails.filter((m) => m.kind === 'document_retake').length, 1);

  // The applicant's page explains what to fix and how to photograph the document
  let page = await (await fetch(link)).text();
  assert.match(page, /dark, flat surface/);
  assert.match(page, /all four corners/);
  assert.match(page, /The picture is blurry/);
  assert.match(page, /JPG, PNG, HEIC or PDF/);

  const upload = (file, type = 'id') => fetch(`${link}/upload?type=${type}&name=${encodeURIComponent(file)}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: sample(file) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  // Another blurry one is kept but the applicant is warned again
  const again = await upload('id-blurry.jpg');
  assert.equal(again.status, 201);
  assert.equal(again.verdict, 'poor');
  page = await (await fetch(link)).text();
  assert.match(page, /still isn’t clear enough/);
  // Not a picture: refused
  const bad = await fetch(`${link}/upload?type=id&name=id.docx`, { method: 'POST', body: 'PK\x03\x04 word' });
  assert.equal(bad.status, 400);
  // A sharp one replaces it
  const good = await upload('id-sharp.jpg');
  assert.equal(good.verdict, 'good');
  page = await (await fetch(link)).text();
  assert.match(page, /This copy is clear, thank you/);

  a = (await call('GET', `/apps/enrollment/${id}`)).application;
  const now = a.documentCheck.documents.find((f) => f.docType === 'id');
  assert.equal(now.name, 'id-sharp.jpg');
  assert.equal(now.byApplicant, true);
  assert.equal(now.quality.numberOnCopy, true);
  assert.equal(a.documentCheck.unclear, 0);
  assert.equal(a.documentCheck.replaced.length, 2);
  assert.ok((await call('GET', '/notifications')).notifications.some((x) => x.type === 'enrollment_documents'));
  const history = (await call('GET', `/apps/enrollment/${id}/history`)).entries.map((e) => e.action);
  for (const action of ['enrollment.document_unclear', 'enrollment.document_retake', 'enrollment.document_uploaded']) assert.ok(history.includes(action), action);

  // The coordinator can ask again; the link stops working once the application is no longer being processed
  a = (await call('POST', `/apps/enrollment/${id}/documents/retake`, {})).application;
  assert.equal(a.emails.filter((m) => m.kind === 'document_retake').length, 2);
  const checks = (await call('GET', `/apps/enrollment/${id}`)).checks;
  await call('POST', `/apps/enrollment/${id}/verify`, { checks: Object.fromEntries(checks.map((c) => [c.id, false])), note: 'Testing.' });
  assert.equal((await fetch(link)).status, 404);
});

test('the clarity settings can be changed, and the automatic email switched off', async () => {
  cookie = '';
  assert.equal((await call('POST', '/auth/login', { email: 'admin@institution.local', password: 'ChangeMe!2026' })).status, 200);
  await call('POST', '/auth/change-password', { currentPassword: 'ChangeMe!2026', newPassword: 'A-much-longer-Passw0rd!' });
  const r = await call('PUT', '/apps/enrollment/settings', { documentQuality: { minSharpness: 40, emailApplicant: false } });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual(r.settings.documentQuality, { minShortSide: 600, minSharpness: 40, minReadableWords: 6, emailApplicant: false });
  assert.equal((await call('PUT', '/apps/enrollment/settings', { documentQuality: { minSharpness: 0 } })).status, 400);
  assert.match(r.settings.emails.document_retake.body, /\{\{retakeLink\}\}/);
});
