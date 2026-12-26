/**
 * ID and passport copies: the clarity check (blur, size, readable text) on sample photos, and the round trip: an
 * application email with a blurry ID copy → flagged on the application and the coordinators notified in the app, with
 * no email to the applicant.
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

test('the name and number read from the copy are compared with the form', async () => {
  const id = await q.checkDocument(sample('id-sharp.jpg'), { type: 'id', formNumber: '8001015009087', formName: 'Yusuf Testman' });
  assert.equal(id.nameMatch.verdict, 'match');
  assert.deepEqual(id.nameMatch.found, ['YUSUF', 'TESTMAN']);
  assert.equal(id.numberMatch.verdict, 'match');
  const wrong = await q.checkDocument(sample('id-sharp.jpg'), { type: 'id', formNumber: '9001015009086', formName: 'Yusuf Adams' });
  assert.equal(wrong.nameMatch.verdict, 'partial');
  assert.deepEqual(wrong.nameMatch.missing, ['ADAMS']);
  assert.deepEqual(wrong.numberMatch, { verdict: 'mismatch', form: '9001015009086', read: '8001015009087' });
  const passport = await q.checkDocument(sample('passport-sharp.jpg'), { type: 'passport', formNumber: 'L898902C3', formName: 'Anna Maria Eriksson' });
  assert.equal(passport.nameMatch.verdict, 'match');
  assert.equal(passport.numberMatch.verdict, 'match');
  const other = await q.checkDocument(sample('passport-sharp.jpg'), { type: 'passport', formName: 'Omar Hendricks' });
  assert.equal(other.nameMatch.verdict, 'mismatch');
  assert.equal(other.numberMatch.verdict, 'no_form_number');
});

test('names match despite a misread letter; short names must match exactly', () => {
  assert.equal(q.matchName('Ebrahim Davids', 'SURNAME DAVIDS NAMES EBRAHlM').verdict, 'match');
  assert.equal(q.matchName('Ali Khan', 'SURNAME KHAN NAMES ALl').verdict, 'partial');
  assert.equal(q.matchName('Anna Eriksson', '', 'P<UTOERIKSSON<<ANNA<<<<').verdict, 'match');
  assert.equal(q.matchName('Anna Eriksson', '').verdict, 'unread');
});

test('blurry photos are unclear: blurry and unreadable', async () => {
  for (const [name, type] of [['passport-blurry.jpg', 'passport'], ['id-blurry.jpg', 'id']]) {
    const r = await q.checkDocument(sample(name), { type });
    assert.equal(r.verdict, 'poor', name);
    assert.ok(r.problems.includes('The picture is blurry.'), name);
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

/** A one-page PDF holding a JPEG image that fills a page of pageW × pageH points. */
function pdfWithJpeg(jpg, w, h, pageW, pageH) {
  const content = `q ${pageW} 0 0 ${pageH} 0 0 cm /Im1 Do Q`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = Buffer.from('%PDF-1.4\n');
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf = Buffer.concat([pdf, Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`)]); });
  offsets.push(pdf.length);
  pdf = Buffer.concat([pdf, Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`), jpg, Buffer.from('\nendstream\nendobj\n')]);
  const xref = pdf.length;
  return Buffer.concat([pdf, Buffer.from(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)]);
}

test('an ID card scanned on a full A4 page (600 dpi) is cropped out and read', async () => {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const page = createCanvas(4961, 7016); // A4 at 600 dpi, the card in the top corner as a flatbed scanner leaves it
  const x = page.getContext('2d');
  x.fillStyle = '#fbfbfa'; x.fillRect(0, 0, page.width, page.height);
  const card = await loadImage(sample('id-sharp.jpg'));
  x.drawImage(card, 150, 150, 900, Math.round(900 * card.height / card.width));
  const jpg = await page.encode('jpeg', 85);
  const r = await q.checkDocument(pdfWithJpeg(jpg, page.width, page.height, 595, 842), { type: 'id', name: 'ID SCAN FRONT.pdf', formNumber: '8001015009087', formName: 'Yusuf Testman' });
  assert.equal(r.verdict, 'good', r.problems.join(' '));
  assert.equal(r.idNumber, '8001015009087');
  assert.equal(r.nameMatch.verdict, 'match');
  assert.equal(r.numberMatch.verdict, 'match');
});

test('a sideways or upside-down copy is turned the right way up and read', async () => {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const turned = async (file, deg) => {
    const img = await loadImage(sample(file));
    const c = createCanvas(img.width, img.height);
    c.getContext('2d').drawImage(img, 0, 0);
    return q.rotate(c, deg).encode('jpeg', 90);
  };
  const passport = await q.checkDocument(await turned('passport-sharp.jpg', 90), { type: 'passport', formNumber: 'L898902C3', formName: 'Anna Maria Eriksson' });
  assert.equal(passport.verdict, 'good', passport.problems.join(' '));
  assert.equal(passport.rotation, 270);
  assert.equal(passport.nameMatch.verdict, 'match');
  assert.equal(passport.numberMatch.verdict, 'match');
  const id = await q.checkDocument(await turned('id-sharp.jpg', 180), { type: 'id', formNumber: '8001015009087', formName: 'Yusuf Testman' });
  assert.equal(id.idNumber, '8001015009087');
  assert.equal(id.nameMatch.verdict, 'match');
});

test('words printed on every card don’t count as the applicant’s name', () => {
  const card = 'REPUBLIC OF SOUTH AFRICA NATIONAL IDENTITY CARD SURNAME DAVIDS NAMES EBRAHIM';
  assert.equal(q.matchName('Testsa South', card).verdict, 'mismatch');
  assert.equal(q.matchName('Ebrahim South Davids', card).verdict, 'match');
});

test('a copy that can’t be read reports the name as unread, not as someone else’s', async () => {
  const r = await q.checkDocument(sample('id-blank.jpg'), { type: 'id', formName: 'Yusuf Testman', formNumber: '8001015009087' });
  assert.equal(r.verdict, 'poor');
  assert.equal(r.nameMatch.verdict, 'unread');
  assert.equal(r.numberMatch.verdict, 'not_found');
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
  // Line 2 without <<< (the optional data field is full), and with one character of the number read twice
  const L1 = 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
  assert.equal(q.findMrz(`${L1}\nL898902C36UTO7408122F1204159ZE1842260000010`).number, 'L898902C3');
  assert.equal(q.findMrz(`${L1}\nL8988902C36UTO7408122F1204159ZE1842260000010`).number, 'L898902C3');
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

test('a blurry ID copy is flagged for the coordinator in the app, and the applicant is not emailed', async () => {
  assert.equal((await call('POST', '/auth/login', { email: 'coordinator@institution.local', password: 'Password123' })).status, 200);
  assert.equal((await call('POST', '/apps/enrollment/inbox/check')).result.applications, 1);
  const id = (await call('GET', '/apps/enrollment?q=Testman')).applications[0].id;
  let a = await checked(id);

  // Only the ID and passport copies are checked; the report card is left alone
  const dc = a.documentCheck;
  assert.deepEqual(dc.documents.map((f) => [f.name, f.docType, f.quality.verdict]), [['id-copy.jpg', 'id', 'poor'], ['passport.jpg', 'passport', 'good']]);
  assert.equal(dc.unclear, 1);
  assert.deepEqual(dc.documents[0].quality.problems.slice(0, 1), ['The picture is blurry.']);
  assert.equal(a.applicationFiles.find((f) => f.name === 'report-card.pdf').docType, undefined);

  // The applicant is never emailed about it, and there is no upload page
  assert.equal(a.emails.length, 0);
  assert.equal(fs.existsSync(path.join(DATA_DIR, 'outbox')) ? fs.readdirSync(path.join(DATA_DIR, 'outbox')).length : 0, 0);
  assert.equal((await call('POST', `/apps/enrollment/${id}/documents/retake`, {})).status, 404);

  // The coordinators are told in the app, once; checking again doesn't notify again
  const notes = () => call('GET', '/notifications').then((r) => r.notifications.filter((x) => x.type === 'enrollment_documents' && /blurry/.test(x.title)));
  // The passport in this sample belongs to someone else, so that is flagged too
  const differ = (await call('GET', '/notifications')).notifications.filter((x) => x.type === 'enrollment_documents' && /may not match/.test(x.title));
  assert.equal(differ.length, 1);
  assert.match(differ[0].body, /Not found on the copy: YUSUF TESTMAN/);
  assert.equal(a.documentCheck.mismatches, 1);
  const first = await notes();
  assert.equal(first.length, 1);
  assert.match(first[0].title, /Yusuf Testman: the ID copy is blurry or hard to read/);
  a = (await call('POST', `/apps/enrollment/${id}/documents/check`, {})).application;
  assert.equal(a.documentCheck.unclear, 1);
  assert.equal((await notes()).length, 1);
  assert.equal(a.emails.length, 0);
  assert.ok((await call('GET', `/apps/enrollment/${id}/history`)).entries.some((e) => e.action === 'enrollment.document_unclear'));
});

test('the clarity settings can be changed', async () => {
  cookie = '';
  assert.equal((await call('POST', '/auth/login', { email: 'admin@institution.local', password: 'ChangeMe!2026' })).status, 200);
  await call('POST', '/auth/change-password', { currentPassword: 'ChangeMe!2026', newPassword: 'A-much-longer-Passw0rd!' });
  const r = await call('PUT', '/apps/enrollment/settings', { documentQuality: { minSharpness: 40 } });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual(r.settings.documentQuality, { minShortSide: 600, minSharpness: 40, minReadableWords: 6 });
  assert.equal((await call('PUT', '/apps/enrollment/settings', { documentQuality: { minSharpness: 0 } })).status, 400);
  assert.equal(r.settings.emails.document_retake, undefined);
});
