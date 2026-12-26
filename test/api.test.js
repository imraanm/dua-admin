/**
 * End-to-end API tests. Starts the real server on a throwaway database.
 * Run with: npm test
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dua-test-'));
let server;

before(async () => {
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR, APP_URL: BASE, SMTP_HOST: '', JOBS_DISABLED: 'true', ENROLLMENT_REPLY_TO: 'feedback@institution.example' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => { server?.kill(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });

/** Minimal cookie-keeping client. */
function client() {
  let cookie = '';
  const call = async (method, p, body) => {
    const res = await fetch(BASE + '/api' + p, {
      method,
      headers: { 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ...data };
  };
  return {
    get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b), patch: (p, b = {}) => call('PATCH', p, b),
    put: (p, b = {}) => call('PUT', p, b), del: (p) => call('DELETE', p),
    login: (email, password) => call('POST', '/auth/login', { email, password }),
    cookie: () => cookie,
  };
}

const admin = client();
let staffId;

test('admin must change the default password before using the app', async () => {
  const r = await admin.login('admin@institution.local', 'ChangeMe!2026');
  assert.equal(r.status, 200);
  assert.equal(r.mustChangePassword, true);
  assert.equal((await admin.get('/admin/users')).code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await admin.post('/auth/change-password', { currentPassword: 'ChangeMe!2026', newPassword: 'short' })).status, 400);
  assert.equal((await admin.post('/auth/change-password', { currentPassword: 'ChangeMe!2026', newPassword: 'AdminPass123' })).status, 200);
  assert.equal((await admin.get('/admin/users')).status, 200);
});

test('wrong password and unknown users are rejected and logged', async () => {
  const c = client();
  assert.equal((await c.login('admin@institution.local', 'nope12345')).status, 401);
  assert.equal((await c.login('ghost@institution.local', 'nope12345')).status, 401);
  const log = await admin.get('/admin/audit?action=auth.login_failed');
  assert.ok(log.total >= 2);
});

test('state-changing requests need the CSRF header', async () => {
  const res = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 403);
});

test('starter roles: Institution Administrator plus the Enrollment roles', async () => {
  const roles = (await admin.get('/admin/roles')).roles;
  assert.deepEqual(roles.map((r) => r.key).sort(), ['application_coordinator', 'approver', 'institution_admin', 'letter_generator']);
  assert.equal(roles.find((r) => r.isSystem).name, 'Institution Administrator');
  const me = await admin.get('/me');
  assert.deepEqual(me.access.sections, ['dashboard', 'enrollment', 'notices', 'directory', 'admin']);
});

test('admin creates a user; creation is logged', async () => {
  const roles = (await admin.get('/admin/roles')).roles;
  const officer = roles.find((r) => r.key === 'application_coordinator');
  const r = await admin.post('/admin/users', { name: 'Test Person', email: 'test@institution.local', password: 'TempPass123', roleIds: [officer.id] });
  assert.equal(r.status, 201);
  staffId = r.user.id;
  assert.equal(r.user.mustChangePassword, true);
  assert.deepEqual(r.user.access.sections, ['dashboard', 'enrollment']);
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}`);
  assert.ok(log.entries.some((e) => e.action === 'user.create'));
  assert.ok(log.entries.some((e) => e.action === 'user.role_add' && e.details.role === 'Application Coordinator'));
  assert.equal((await admin.post('/admin/users', { name: 'Dup', email: 'TEST@institution.local', password: 'TempPass123' })).status, 409);
});

const staff = client();

test('roles limit sections and functionality', async () => {
  await staff.login('test@institution.local', 'TempPass123');
  await staff.post('/auth/change-password', { currentPassword: 'TempPass123', newPassword: 'StaffPass123' });
  assert.equal((await staff.get('/apps/enrollment')).status, 200);
  assert.equal((await staff.get('/admin/users')).code, 'NO_SECTION_ACCESS');
  assert.equal((await staff.get('/apps/notices')).code, 'NO_SECTION_ACCESS');
  const a = (await staff.post('/apps/enrollment', { applicantName: 'Officer Test', receivedOn: '2026-11-02' })).application;
  assert.ok(a);
  assert.equal((await staff.del(`/apps/enrollment/${a.id}`)).status, 403); // officers can't delete
});

test('admin grants and revokes section access per user; both logged', async () => {
  assert.equal((await admin.put(`/admin/users/${staffId}/sections/notices`, { mode: 'grant' })).status, 200);
  assert.equal((await staff.get('/apps/notices')).status, 200);
  assert.equal((await staff.post('/apps/notices', { title: 'Nope', body: 'x' })).status, 403); // section yes, permission no
  assert.equal((await admin.put(`/admin/users/${staffId}/sections/enrollment`, { mode: 'revoke' })).status, 200);
  assert.equal((await staff.get('/apps/enrollment')).code, 'NO_SECTION_ACCESS');
  const me = await staff.get('/me');
  assert.ok(!me.access.sections.includes('enrollment'));
  assert.ok(!me.access.permissions.includes('enrollment.create')); // permission dropped with the section
  await admin.put(`/admin/users/${staffId}/sections/enrollment`, { mode: 'inherit' });
  assert.equal((await staff.get('/apps/enrollment')).status, 200);
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}`);
  for (const a of ['user.section_grant', 'user.section_revoke', 'user.section_reset']) assert.ok(log.entries.some((e) => e.action === a), a);
});

test('admin assigns and removes roles; both logged', async () => {
  const ap = (await admin.get('/admin/roles')).roles.find((r) => r.key === 'approver');
  await admin.post(`/admin/users/${staffId}/roles`, { roleId: ap.id });
  assert.ok((await staff.get('/me')).access.permissions.includes('enrollment.decide'));
  await admin.del(`/admin/users/${staffId}/roles/${ap.id}`);
  assert.ok(!(await staff.get('/me')).access.permissions.includes('enrollment.decide'));
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}`);
  assert.ok(log.entries.some((e) => e.action === 'user.role_remove' && e.details.role === 'Approver'));
});

test('editing a user is logged with before/after values', async () => {
  const r = await admin.patch(`/admin/users/${staffId}`, { name: 'Test Person Renamed', phone: '123' });
  assert.equal(r.user.name, 'Test Person Renamed');
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}&action=user.update`);
  assert.deepEqual(log.entries[0].details.changes.name, { from: 'Test Person', to: 'Test Person Renamed' });
});

test('role permission changes are logged', async () => {
  const officer = (await admin.get('/admin/roles')).roles.find((r) => r.key === 'application_coordinator');
  await admin.patch(`/admin/roles/${officer.id}`, { permissions: [...officer.permissions, 'directory.export'] });
  const log = await admin.get('/admin/audit?action=role.update');
  assert.deepEqual(log.entries[0].details.permissionsGranted, ['directory.export']);
  const sys = (await admin.get('/admin/roles')).roles.find((r) => r.isSystem);
  assert.equal((await admin.patch(`/admin/roles/${sys.id}`, { permissions: [] })).status, 400);
});

test('a deactivated user loses access to the entire app immediately', async () => {
  assert.equal((await admin.post(`/admin/users/${staffId}/status`, { active: false })).status, 200);
  const r = await staff.get('/me');
  assert.equal(r.status, 401);
  assert.equal(r.code, 'ACCOUNT_INACTIVE');
  assert.equal((await staff.get('/apps/enrollment')).status, 401);
  const again = await client().login('test@institution.local', 'StaffPass123');
  assert.equal(again.code, 'ACCOUNT_INACTIVE');
  assert.equal((await client().post('/auth/forgot', { email: 'test@institution.local' })).status, 200);
  await admin.post(`/admin/users/${staffId}/status`, { active: true });
  assert.equal((await staff.login('test@institution.local', 'StaffPass123')).status, 200);
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}`);
  assert.ok(log.entries.some((e) => e.action === 'user.deactivate'));
  assert.ok(log.entries.some((e) => e.action === 'user.activate'));
});

test('forgot password emails a working one-time link', async () => {
  const c = client();
  assert.equal((await c.post('/auth/forgot', { email: 'test@institution.local' })).status, 200);
  const outbox = path.join(DATA_DIR, 'outbox');
  const file = fs.readdirSync(outbox).filter((f) => f.includes('test@institution.local')).sort().pop();
  const token = fs.readFileSync(path.join(outbox, file), 'utf8').match(/token=([\w-]+)/)[1];
  assert.equal((await c.get(`/auth/reset/${token}`)).email, 'test@institution.local');
  assert.equal((await c.post('/auth/reset', { token, password: 'NewStaff456' })).status, 200);
  assert.equal((await c.post('/auth/reset', { token, password: 'Again789xyz' })).status, 400); // single use
  assert.equal((await staff.get('/me')).status, 401); // old sessions ended
  assert.equal((await c.login('test@institution.local', 'NewStaff456')).status, 200);
});

test('non-admins cannot escalate to Institution Administrator', async () => {
  const helpdesk = await admin.post('/admin/roles', { name: 'Helpdesk', sections: ['admin'], permissions: ['users.view', 'roles.assign', 'users.edit'] });
  const hd = await admin.post('/admin/users', { name: 'Help Desk', email: 'hd@institution.local', password: 'HelpDesk123', roleIds: [helpdesk.role.id], mustChangePassword: false });
  const c = client();
  await c.login('hd@institution.local', 'HelpDesk123');
  const adminRole = (await c.get('/admin/roles')).roles.find((r) => r.key === 'institution_admin');
  assert.equal((await c.post(`/admin/users/${hd.user.id}/roles`, { roleId: adminRole.id })).status, 403);
  const adminUser = (await c.get('/admin/users')).users.find((u) => u.email === 'admin@institution.local');
  assert.equal((await c.patch(`/admin/users/${adminUser.id}`, { name: 'Hacked' })).status, 403);
});

test('the last Institution Administrator cannot be removed, and you cannot delete yourself', async () => {
  const me = await admin.get('/me');
  assert.equal((await admin.del(`/admin/users/${me.user.id}`)).status, 400);
  assert.equal((await admin.post(`/admin/users/${me.user.id}/status`, { active: false })).status, 400);
  const adminRole = (await admin.get('/admin/roles')).roles.find((r) => r.key === 'institution_admin');
  assert.equal((await admin.del(`/admin/users/${me.user.id}/roles/${adminRole.id}`)).status, 400);
});

test('deleting a user is logged and keeps a snapshot', async () => {
  assert.equal((await admin.del(`/admin/users/${staffId}`)).status, 200);
  assert.equal((await admin.get(`/admin/users/${staffId}`)).status, 404);
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}&action=user.delete`);
  assert.equal(log.entries[0].details.email, 'test@institution.local');
  assert.equal(log.entries[0].target, 'Test Person Renamed <test@institution.local>');
});

/* ---------- Enrollment Applications ---------- */

const coord = client();
const appr = client();
const lettersUser = client();
const upload = async (c, p, name, text) => {
  const res = await fetch(`${BASE}/api${p}?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/pdf', Cookie: c.cookie() }, body: Buffer.from(text) });
  return { status: res.status, ...(await res.json()) };
};
const mailsTo = (addr) => fs.readdirSync(path.join(DATA_DIR, 'outbox')).filter((f) => f.includes(addr)).sort().map((f) => fs.readFileSync(path.join(DATA_DIR, 'outbox', f), 'utf8'));
const isCode = (m) => /^Subject: Your code: /m.test(m);
/** The emails to an address, leaving out the codes that open the applicant's pages. */
const outboxFor = (addr) => mailsTo(addr).filter((m) => !isCode(m));
const codeFor = (addr) => mailsTo(addr).filter(isCode).pop()?.match(/Your code: (\d{6})/)[1];
let appId;

test('demo workflow users are seeded and see their own work first', async () => {
  assert.equal((await coord.login('coordinator@institution.local', 'Password123')).status, 200);
  assert.equal((await appr.login('approver@institution.local', 'Password123')).status, 200);
  assert.equal((await lettersUser.login('letters@institution.local', 'Password123')).status, 200);
  const r = await coord.get('/apps/enrollment');
  assert.ok(r.applications.length >= 4);
  assert.deepEqual(r.statuses.map((s) => s.key), ['awaiting_processing', 'awaiting_correction', 'awaiting_approval', 'awaiting_letter', 'awaiting_pack', 'pack_sent', 'arrived', 'rejected', 'failed_validation']);
  assert.equal(r.counts.awaiting_approval, 1);
  assert.equal((await coord.get('/apps/notices')).status, 200); // individual grant
  assert.equal((await coord.get('/apps/enrollment/settings')).status, 403); // settings are for administrators
});

test('the coordinator logs an application; it awaits processing with an intake reference', async () => {
  const a = (await coord.post('/apps/enrollment', { applicantName: 'Zainab Ismail', email: 'Zainab@Example.com', receivedOn: '2025-03-04' })).application;
  appId = a.id;
  const today = new Date().toLocaleDateString('en-CA'); // received on is set automatically and can't be chosen
  assert.equal(a.receivedOn, today);
  assert.match(a.reference, new RegExp(`^ENR-${today.slice(0, 4)}-\\d{4}$`));
  const patched = (await coord.patch(`/apps/enrollment/${a.id}`, { receivedOn: '2020-01-01', notes: 'n' })).application;
  assert.equal(patched.receivedOn, today);
  assert.equal(a.email, 'zainab@example.com');
  assert.equal(a.status, 'awaiting_processing');
  assert.equal(a.applicationNumber, null);
  assert.equal((await coord.post('/apps/enrollment', {})).status, 400);
  assert.equal((await coord.post('/apps/enrollment', { applicantName: 'X', email: 'not-an-email' })).status, 400);
  assert.equal((await appr.post('/apps/enrollment', { applicantName: 'X' })).status, 403); // approvers don't log applications
});

test('verification: every check must be answered; all fine → numbered and awaiting approval', async () => {
  // The built-in checks are switched off (the answers are verified one by one); an administrator can add checks
  assert.equal((await coord.get(`/apps/enrollment/${appId}`)).checks.length, 0);
  for (const label of ['Documents are in order', 'Entry requirements are met']) assert.equal((await admin.post('/apps/enrollment/settings/checks', { label })).status, 201);
  const { checks } = await coord.get(`/apps/enrollment/${appId}`);
  assert.equal(checks.length, 2);
  assert.equal((await appr.post(`/apps/enrollment/${appId}/verify`, { checks: {} })).status, 403);
  assert.equal((await coord.post(`/apps/enrollment/${appId}/verify`, { checks: { [checks[0].id]: true } })).status, 400);
  const all = Object.fromEntries(checks.map((c) => [c.id, true]));
  assert.equal((await coord.post(`/apps/enrollment/${appId}/verify`, { checks: all })).status, 400); // duration of study needed
  assert.equal((await coord.post(`/apps/enrollment/${appId}/verify`, { checks: all, studyYears: 'three' })).status, 400); // a number
  const a = (await coord.post(`/apps/enrollment/${appId}/verify`, { checks: all, studyYears: '3' })).application;
  assert.equal(a.studyYears, 3);
  assert.equal(a.status, 'awaiting_approval');
  assert.match(a.applicationNumber, new RegExp(`^${new Date().getFullYear()}-\\d{4}$`));
  assert.equal(a.verification.passed, true);
  assert.equal((await coord.patch(`/apps/enrollment/${appId}`, { notes: 'x' })).status, 409); // no edits after verification
  const n = await appr.get('/notifications');
  assert.ok(n.notifications.some((x) => x.type === 'enrollment_approval' && x.title.includes(a.applicationNumber)));
});

test('verification failure needs a note and emails the applicant to re-apply', async () => {
  const b = (await coord.post('/apps/enrollment', { applicantName: 'Bilal Fail', email: 'bilal@example.com' })).application;
  const { checks } = await coord.get(`/apps/enrollment/${b.id}`);
  const answers = Object.fromEntries(checks.map((c, i) => [c.id, i !== 1]));
  assert.equal((await coord.post(`/apps/enrollment/${b.id}/verify`, { checks: answers })).status, 400); // note required
  const r = (await coord.post(`/apps/enrollment/${b.id}/verify`, { checks: answers, note: 'The ID copy is missing.' })).application;
  assert.equal(r.status, 'failed_validation');
  assert.equal(r.applicationNumber, null);
  assert.equal(r.emails[0].kind, 'failed_validation');
  assert.equal(r.emails[0].status, 'saved'); // no SMTP in tests
  const mail = outboxFor('bilal@example.com').pop();
  assert.match(mail, new RegExp(checks[1].label));
  assert.match(mail, /The ID copy is missing\./);
  assert.match(mail, /submit a new application/);
});

test('the approver must give a reason to reject; the applicant is emailed with it', async () => {
  const c = (await coord.post('/apps/enrollment', { applicantName: 'Rashid Reject', email: 'rashid@example.com' })).application;
  const { checks } = await coord.get(`/apps/enrollment/${c.id}`);
  await coord.post(`/apps/enrollment/${c.id}/verify`, { checks: Object.fromEntries(checks.map((x) => [x.id, true])), studyYears: 2 });
  assert.equal((await coord.post(`/apps/enrollment/${c.id}/decision`, { decision: 'reject', comment: 'x' })).status, 409); // a coordinator only records a paper decision, once it is back
  assert.equal((await appr.post(`/apps/enrollment/${c.id}/decision`, { decision: 'reject' })).status, 400);
  const r = (await appr.post(`/apps/enrollment/${c.id}/decision`, { decision: 'reject', comment: 'Places are full for this intake.' })).application;
  assert.equal(r.status, 'rejected');
  assert.equal(r.decision.comment, 'Places are full for this intake.');
  const mail = outboxFor('rashid@example.com').pop();
  assert.match(mail, /declined/);
  assert.match(mail, /Places are full for this intake\./);
});

test('approval sends the application to the ATII Coordinator', async () => {
  const a = (await appr.post(`/apps/enrollment/${appId}/decision`, { decision: 'approve' })).application;
  assert.equal(a.status, 'awaiting_letter');
  const n = await lettersUser.get('/notifications');
  assert.ok(n.notifications.some((x) => x.type === 'enrollment_letter'));
  assert.equal((await appr.post(`/apps/enrollment/${appId}/decision`, { decision: 'approve' })).status, 409);
});

test('the ATII Coordinator can reject with a reason; it goes back to the coordinators to verify again', async () => {
  const sentBefore = outboxFor('zainab@example.com').length;
  assert.equal((await lettersUser.post(`/apps/enrollment/${appId}/atii`, { action: 'reject' })).status, 400);
  const a = (await lettersUser.post(`/apps/enrollment/${appId}/atii`, { action: 'reject', reason: 'Passport number does not match.' })).application;
  assert.equal(outboxFor('zainab@example.com').length, sentBefore); // nothing emailed to the applicant
  assert.equal(a.status, 'awaiting_processing');
  assert.equal(a.returned.reason, 'Passport number does not match.');
  assert.equal(a.verification, null);
  const number = a.applicationNumber;
  assert.ok(number); // keeps its number
  assert.ok((await coord.get('/notifications')).notifications.some((x) => x.type === 'enrollment_returned'));
  // Verified and approved again: same number
  const { checks } = await coord.get(`/apps/enrollment/${appId}`);
  const again = (await coord.post(`/apps/enrollment/${appId}/verify`, { checks: Object.fromEntries(checks.map((x) => [x.id, true])), studyYears: 3 })).application;
  assert.equal(again.applicationNumber, number);
  assert.equal((await appr.post(`/apps/enrollment/${appId}/decision`, { decision: 'approve', comment: 'Fine now.' })).application.status, 'awaiting_letter');
});

test('the ATII Coordinator approves with a duration and reference, which generates the ATII Letter; the coordinator sends the pack', async () => {
  assert.equal((await upload(admin, '/apps/enrollment/settings/pack-documents', 'Welcome guide.pdf', '%PDF guide')).status, 201);
  assert.equal((await coord.post(`/apps/enrollment/${appId}/atii`, { action: 'approve', studyYears: 4, reference: 'ATII-77' })).status, 403); // the ATII Coordinator's step
  assert.equal((await lettersUser.post(`/apps/enrollment/${appId}/atii`, { action: 'approve', reference: 'ATII-77' })).status, 400); // no duration
  assert.equal((await lettersUser.post(`/apps/enrollment/${appId}/atii`, { action: 'approve', studyYears: 4 })).status, 400); // no reference
  const preview = await fetch(`${BASE}/api/apps/enrollment/${appId}/atii/preview.pdf?years=4&reference=ATII-77`, { headers: { Cookie: lettersUser.cookie() } });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'application/pdf');
  assert.equal((await coord.post(`/apps/enrollment/${appId}/pack`, {})).status, 409); // not approved by the ATII Coordinator yet
  const t = (await lettersUser.post(`/apps/enrollment/${appId}/atii`, { action: 'approve', studyYears: '4', reference: 'ATII-77' })).application;
  assert.equal(t.status, 'awaiting_pack');
  assert.deepEqual([t.atii.years, t.atii.reference, t.studyYears], [4, 'ATII-77', 3]); // the ATII Coordinator's duration can differ
  assert.match(t.letterFile.name, /^ATII Letter .+\.pdf$/);
  assert.ok((await coord.get('/notifications')).notifications.some((x) => x.type === 'enrollment_pack_ready'));
  // The Application Coordinator sees the letter and sends the pack
  assert.equal((await lettersUser.post(`/apps/enrollment/${appId}/pack`, {})).status, 403);
  const a = (await coord.post(`/apps/enrollment/${appId}/pack`, {})).application;
  assert.equal(a.status, 'pack_sent');
  assert.equal(a.letter.reference, 'ATII-77');
  assert.equal(a.letter.by.name, 'Fatima Hendricks');
  assert.deepEqual(a.emails[0].attachments, ['Welcome guide.pdf', t.letterFile.name]);
  const mail = outboxFor('zainab@example.com').pop();
  assert.match(mail, /ATII-77/);
  assert.match(mail, /4 years/);
  assert.match(mail, /^Reply-To: feedback@institution\.example$/m); // applicants reply to the feedback address
  assert.match(mail, /reply to this email or write to feedback@institution\.example/);
  const file = await fetch(`${BASE}/api/apps/enrollment/files/${a.letterFile.id}`, { headers: { Cookie: coord.cookie() } });
  assert.match(await file.text(), /^%PDF/);
});

const day = 864e5;
const linkIn = (mail) => mail.match(/\/p\/enrollment\/visa\/([A-Za-z0-9_-]+)/)?.[0];
let applicant = ''; // the cookie of an applicant who entered their code
const pub = (p, form) => fetch(BASE + p, { redirect: 'manual', ...(form && { method: 'POST', body: new URLSearchParams(form) }), headers: { ...(form && { 'Content-Type': 'application/x-www-form-urlencoded' }), ...(applicant && { Cookie: applicant }) } });
/** The applicant asks for the emailed code and enters it, which opens their pages in this "browser". */
async function enterCode(link, addr) {
  applicant = '';
  assert.match(await (await pub(link, { _access: 'send' })).text(), /We’ve emailed a code/);
  const r = await pub(link, { _access: 'verify', code: codeFor(addr) });
  assert.equal(r.status, 303);
  applicant = r.headers.get('set-cookie').split(';')[0];
}

test('visa follow-up emails go out every 14 days with the applicant’s private link', async () => {
  const r1 = await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 13 * day).toISOString() });
  assert.equal(r1.visaFollowUps, 0);
  const r2 = await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 15 * day).toISOString() });
  assert.equal(r2.visaFollowUps, 1);
  assert.equal((await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 16 * day).toISOString() })).visaFollowUps, 0);
  assert.equal((await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 30 * day).toISOString() })).visaFollowUps, 1);
  const mail = outboxFor('zainab@example.com').pop();
  assert.match(mail, /status of your visa application/);
  // One conversation: the same subject, and each email answers the one before
  const [pack, follow] = outboxFor('zainab@example.com').slice(-2);
  const header = (m, h) => m.match(new RegExp(`^${h}: (.*)$`, 'm'))?.[1];
  assert.equal(header(follow, 'Subject'), header(pack, 'Subject'));
  assert.match(header(pack, 'Subject'), /^Your application to .+: \d{4}-\d{4}$/);
  assert.equal(header(follow, 'In-Reply-To'), header(pack, 'Message-ID'));
  assert.match(header(follow, 'References'), new RegExp(header(pack, 'Message-ID').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(linkIn(mail));
  assert.equal((await appr.post(`/apps/enrollment/${appId}/visa`, { status: 'applied' })).status, 403);
  const a = (await coord.post(`/apps/enrollment/${appId}/visa`, { status: 'applied', note: 'Applied on 3 Jan.' })).application;
  assert.equal(a.visa.status, 'applied');
  assert.equal(a.visa.stoppedAt, null);
  assert.equal((await coord.post(`/apps/enrollment/${appId}/visa`, { status: 'applied', arrivalDate: '2026-02-01' })).status, 400); // arrival date only once granted
});

test('the private page opens only with a code emailed to the applicant', async () => {
  const link = linkIn(outboxFor('zainab@example.com').pop());
  applicant = '';
  let page = await (await pub(link)).text();
  assert.match(page, /Confirm it’s you/);
  assert.match(page, /za•••@example\.com/);
  assert.doesNotMatch(page, /Where are you with your visa/);
  assert.equal((await pub(link, { answer: 'applied' })).status, 403); // can't answer without the code
  assert.equal((await fetch(`${BASE}${link}/document?name=v.pdf`, { method: 'POST', body: 'x' })).status, 404); // (only once granted)
  page = await (await pub(link, { _access: 'send' })).text();
  assert.match(page, /We’ve emailed a code/);
  assert.equal((await pub(link, { _access: 'send' })).status, 429); // not again straight away
  const code = codeFor('zainab@example.com');
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 4; i >= 1; i--) assert.match(await (await pub(link, { _access: 'verify', code: wrong })).text(), new RegExp(`${i} tr`));
  assert.match(await (await pub(link, { _access: 'verify', code: wrong })).text(), /Too many wrong tries/);
  assert.equal((await pub(link, { _access: 'verify', code })).status, 400); // locked after 5 wrong tries
  // Staff see that a code was sent, but not the code
  const a = (await coord.get(`/apps/enrollment/${appId}`)).application;
  const codeMail = a.emails.find((m) => m.kind === 'access_code');
  assert.ok(codeMail);
  assert.doesNotMatch(codeMail.body + codeMail.subject, new RegExp(code));
});

test('the applicant answers on the private page; a granted visa asks for the arrival date and visa copy', async () => {
  const link = linkIn(outboxFor('zainab@example.com').pop());
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(path.join(DATA_DIR, 'dua-admin.db'));
  d.prepare("UPDATE enrollment_applications SET access_codes_sent = NULL WHERE id = ?").run(appId); // (the test above asked for one a moment ago)
  d.close();
  await enterCode(link, 'zainab@example.com');
  assert.ok((await coord.get(`/apps/enrollment/${appId}/history`)).entries.some((e) => e.action === 'enrollment.applicant_opened'));
  let page = await (await pub(link)).text();
  assert.match(page, /Where are you with your visa application/);
  assert.equal((await pub('/p/enrollment/visa/not-a-real-token-123456789')).status, 404);
  page = await (await pub(link, { answer: 'applied', note: 'Waiting on the embassy' })).text();
  assert.match(page, /Jazakallah Khayran/);
  assert.equal((await coord.get(`/apps/enrollment/${appId}`)).application.visa.note, 'Waiting on the embassy');
  const res = await pub(link, { answer: 'granted' });
  assert.equal(res.status, 303);
  assert.match(outboxFor('zainab@example.com').pop(), /when will you arrive/);
  page = await (await pub(link)).text();
  assert.match(page, /data-visa-upload/);
  assert.ok((await coord.get('/notifications')).notifications.some((x) => x.type === 'enrollment_visa'));
  // Still waiting on the arrival date and the visa, so the emails continue (now asking for those)
  assert.equal((await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 60 * day).toISOString() })).visaFollowUps, 1);
  assert.match(outboxFor('zainab@example.com').pop(), /when will you arrive/);
  await pub(link, { answer: 'granted', arrivalDate: '2027-01-15' });
  let a = (await coord.get(`/apps/enrollment/${appId}`)).application;
  assert.equal(a.visa.arrivalDate, '2027-01-15');
  assert.equal(a.visa.stoppedAt, null);
  assert.equal((await fetch(`${BASE}${link}/document?name=visa.pdf`, { method: 'POST', body: 'x' })).status, 403); // needs the code too
  const up = await fetch(`${BASE}${link}/document?name=visa.pdf`, { method: 'POST', headers: { 'Content-Type': 'application/pdf', Cookie: applicant }, body: Buffer.from('%PDF visa') });
  assert.equal(up.status, 201);
  a = (await coord.get(`/apps/enrollment/${appId}`)).application;
  assert.equal(a.visaDocument.name, 'visa.pdf');
  assert.ok(a.visa.stoppedAt); // arrival date and visa are in: no more emails
  assert.equal((await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 90 * day).toISOString() })).visaFollowUps, 0);
  const h = (await coord.get(`/apps/enrollment/${appId}/history`)).entries;
  assert.ok(h.some((e) => e.action === 'enrollment.visa_document' && e.actor.includes('Zainab')));
});

test('staff mark the student as arrived, which closes the private link', async () => {
  const link = linkIn(outboxFor('zainab@example.com').pop());
  assert.equal((await appr.post(`/apps/enrollment/${appId}/arrived`, {})).status, 403);
  const a = (await coord.post(`/apps/enrollment/${appId}/arrived`, { date: '2027-01-16' })).application;
  assert.equal(a.status, 'arrived');
  assert.equal(a.arrived.at, '2027-01-16');
  assert.equal((await coord.post(`/apps/enrollment/${appId}/arrived`, {})).status, 409);
  assert.equal((await pub(link)).status, 404);
});

/** Takes a new application all the way to a sent pack, and returns it with the applicant's link. */
async function packSent(name, email) {
  const x = (await coord.post('/apps/enrollment', { applicantName: name, email })).application;
  const { checks } = await coord.get(`/apps/enrollment/${x.id}`);
  await coord.post(`/apps/enrollment/${x.id}/verify`, { checks: Object.fromEntries(checks.map((c) => [c.id, true])), studyYears: 3 });
  await appr.post(`/apps/enrollment/${x.id}/decision`, { decision: 'approve' });
  await lettersUser.post(`/apps/enrollment/${x.id}/atii`, { action: 'approve', studyYears: 3, reference: `ATII-${x.id}` });
  await coord.post(`/apps/enrollment/${x.id}/pack`, {});
  await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 15 * day).toISOString() });
  return { id: x.id, link: linkIn(outboxFor(email).pop()) };
}

test('the applicant can opt out of the follow-up emails; staff are told and cannot restart them', async () => {
  const { id, link } = await packSent('Omar Optout', 'omar@example.com');
  assert.ok(link);
  await enterCode(link, 'omar@example.com');
  const page = await (await pub(link, { answer: 'stop', note: 'Going elsewhere' })).text();
  assert.match(page, /won’t receive these emails/);
  const a = (await coord.get(`/apps/enrollment/${id}`)).application;
  assert.ok(a.visa.stoppedAt);
  assert.match(a.visa.stoppedByApplicant.reason, /Going elsewhere/);
  assert.ok((await coord.get('/notifications')).notifications.some((x) => x.type === 'enrollment_optout'));
  assert.equal((await coord.post(`/apps/enrollment/${id}/visa`, { followUps: true })).status, 400);
  const before = outboxFor('omar@example.com').length;
  await admin.post('/apps/enrollment/settings/run-reminders', { at: new Date(Date.now() + 120 * day).toISOString() });
  assert.equal(outboxFor('omar@example.com').length, before);
  assert.match(await (await pub(link)).text(), /won’t receive these reminders/);
});

test('the private link expires', async () => {
  const { id, link } = await packSent('Esa Expired', 'esa@example.com');
  assert.equal((await pub(link)).status, 200);
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(path.join(DATA_DIR, 'dua-admin.db'));
  d.prepare('UPDATE enrollment_applications SET followup_token_expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
  d.close();
  assert.equal((await pub(link)).status, 404);
});

test('coordinators are reminded about applications awaiting processing too long', async () => {
  const at = new Date(Date.now() + 3 * 864e5).toISOString();
  const r = await admin.post('/apps/enrollment/settings/run-reminders', { at });
  assert.ok(r.reminded >= 1);
  const n = (await coord.get('/notifications')).notifications.find((x) => x.type === 'enrollment_waiting');
  assert.match(n.title, /awaiting processing for more than 2 days/);
  assert.equal((await admin.post('/apps/enrollment/settings/run-reminders', { at })).reminded, 0); // once per period
});

test('settings: checks and emails can be changed and are audited', async () => {
  const s = await admin.get('/apps/enrollment/settings');
  assert.equal(s.settings.visaFollowUpDays, 14);
  assert.equal((await admin.post('/apps/enrollment/settings/checks', { label: 'Proof of address attached' })).status, 201);
  assert.ok((await admin.get('/apps/enrollment/settings')).checks.some((c) => c.label === 'Proof of address attached'));
  const added = (await admin.get('/apps/enrollment/settings')).checks.find((c) => c.label === 'Proof of address attached');
  await admin.patch(`/apps/enrollment/settings/checks/${added.id}`, { documents: 'Proof of address,  Address ' });
  assert.deepEqual((await admin.get('/apps/enrollment/settings')).checks.find((c) => c.id === added.id).documents, ['Proof of address', 'Address']);
  const r = await admin.put('/apps/enrollment/settings', { emails: { rejected: { subject: 'About {{applicationNumber}}', body: 'Sorry {{applicantName}}.' } } });
  assert.equal(r.settings.emails.rejected.subject, 'About {{applicationNumber}}');
  assert.equal((await admin.put('/apps/enrollment/settings', { visaFollowUpDays: 0 })).status, 400);
  assert.ok((await admin.get('/admin/audit?action=enrollment.settings')).entries.length >= 1);
});

test('only administrators delete applications; deletion is audited', async () => {
  const a = (await coord.post('/apps/enrollment', { applicantName: 'Delete Me' })).application;
  assert.equal((await coord.del(`/apps/enrollment/${a.id}`)).status, 403);
  assert.equal((await admin.del(`/apps/enrollment/${a.id}`)).status, 200);
  assert.equal((await admin.get(`/apps/enrollment/${a.id}`)).status, 404);
  assert.equal((await admin.get('/admin/audit?action=enrollment.delete')).entries[0].details.applicantName, 'Delete Me');
});

test('history shows every step of an application', async () => {
  const h = (await coord.get(`/apps/enrollment/${appId}/history`)).entries.map((e) => e.action).reverse();
  for (const a of ['enrollment.create', 'enrollment.verified', 'enrollment.approved', 'enrollment.returned', 'enrollment.atii_approved', 'enrollment.pack_sent', 'enrollment.visa', 'enrollment.visa_document', 'enrollment.arrived']) assert.ok(h.includes(a), a);
});

test('the dashboard shows each person their own enrollment queue', async () => {
  const w = Object.assign({}, ...(await coord.get('/me/dashboard')).widgets);
  assert.equal(w.enrollment.role, 'coordinator');
  assert.ok(w.enrollment.counts.awaiting_processing >= 1);
});

/* ---------- notifications ---------- */

test('test notification, unread count, mark as read and preferences', async () => {
  await coord.post('/notifications/test');
  let u = await coord.get('/notifications/unread');
  assert.ok(u.unread >= 1);
  await coord.post(`/notifications/${u.latest.id}/read`);
  assert.equal((await coord.get('/notifications/unread')).unread, u.unread - 1);
  await coord.post('/notifications/read-all');
  assert.equal((await coord.get('/notifications/unread')).unread, 0);
  const p = await coord.get('/notifications/prefs');
  assert.equal(p.prefs.system.inapp, true);
  p.prefs.system.inapp = false;
  assert.equal((await coord.put('/notifications/prefs', { prefs: p.prefs })).prefs.system.inapp, false);
});

test('push subscriptions can be registered and removed per device', async () => {
  const { publicKey } = await coord.get('/notifications/push/key');
  assert.ok(publicKey && publicKey.length > 60);
  const sub = { endpoint: 'https://push.example.invalid/abc123', keys: { p256dh: 'BOr7mE5Q3AzvJ1lU0sSgG2T1x2q7m9fKk0Q7Gk7h1tqyXc9Y2l3QwQq5Gm8Kc1Hk9Q0y6V2fZx1nY3vP4qL5mE', auth: 'aGVsbG8td29ybGQtMTIz' } };
  assert.equal((await coord.post('/notifications/push/subscribe', { subscription: sub })).pushDevices, 1);
  assert.equal((await coord.post('/notifications/push/subscribe', { subscription: { endpoint: 'x' } })).status, 400);
  assert.equal((await coord.post('/notifications/push/unsubscribe', { endpoint: sub.endpoint })).pushDevices, 0);
});

test('successful sign-ins and sign-outs are not logged (failed ones still are)', async () => {
  const c = client();
  await c.login('coordinator@institution.local', 'Password123');
  await c.post('/auth/logout');
  assert.equal((await admin.get('/admin/audit?action=auth.login')).entries.length, 0);
  assert.equal((await admin.get('/admin/audit?action=auth.logout')).entries.length, 0);
  assert.ok((await admin.get('/admin/audit?action=auth.login_failed')).entries.length > 0);
});
