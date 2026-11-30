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
    env: { ...process.env, PORT: String(PORT), DATA_DIR, APP_URL: BASE, SMTP_HOST: '', JOBS_DISABLED: 'true' },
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
  assert.deepEqual(roles.map((r) => r.key).sort(), ['enrollment_admin', 'enrollment_officer', 'institution_admin']);
  assert.equal(roles.find((r) => r.isSystem).name, 'Institution Administrator');
  const me = await admin.get('/me');
  assert.deepEqual(me.access.sections, ['dashboard', 'enrollment', 'notices', 'directory', 'admin']);
});

test('admin creates a user; creation is logged', async () => {
  const roles = (await admin.get('/admin/roles')).roles;
  const officer = roles.find((r) => r.key === 'enrollment_officer');
  const r = await admin.post('/admin/users', { name: 'Test Person', email: 'test@institution.local', password: 'TempPass123', roleIds: [officer.id] });
  assert.equal(r.status, 201);
  staffId = r.user.id;
  assert.equal(r.user.mustChangePassword, true);
  assert.deepEqual(r.user.access.sections, ['dashboard', 'enrollment']);
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}`);
  assert.ok(log.entries.some((e) => e.action === 'user.create'));
  assert.ok(log.entries.some((e) => e.action === 'user.role_add' && e.details.role === 'Enrollment Officer'));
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
  const ea = (await admin.get('/admin/roles')).roles.find((r) => r.key === 'enrollment_admin');
  const a = (await staff.post('/apps/enrollment', { applicantName: 'To delete', receivedOn: '2026-11-03' })).application;
  await admin.post(`/admin/users/${staffId}/roles`, { roleId: ea.id });
  assert.equal((await staff.del(`/apps/enrollment/${a.id}`)).status, 200);
  await admin.del(`/admin/users/${staffId}/roles/${ea.id}`);
  const b = (await staff.post('/apps/enrollment', { applicantName: 'Keep', receivedOn: '2026-11-03' })).application;
  assert.equal((await staff.del(`/apps/enrollment/${b.id}`)).status, 403);
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}`);
  assert.ok(log.entries.some((e) => e.action === 'user.role_remove' && e.details.role === 'Enrollment Administrator'));
});

test('editing a user is logged with before/after values', async () => {
  const r = await admin.patch(`/admin/users/${staffId}`, { name: 'Test Person Renamed', phone: '123' });
  assert.equal(r.user.name, 'Test Person Renamed');
  const log = await admin.get(`/admin/audit?targetType=user&targetId=${staffId}&action=user.update`);
  assert.deepEqual(log.entries[0].details.changes.name, { from: 'Test Person', to: 'Test Person Renamed' });
});

test('role permission changes are logged', async () => {
  const officer = (await admin.get('/admin/roles')).roles.find((r) => r.key === 'enrollment_officer');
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

const eAdmin = client();
const eOfficer = client();

test('demo enrollment users and applications are seeded', async () => {
  assert.equal((await eAdmin.login('enrollmentadmin@institution.local', 'Password123')).status, 200);
  assert.equal((await eOfficer.login('enrollmentofficer@institution.local', 'Password123')).status, 200);
  const r = await eAdmin.get('/apps/enrollment');
  assert.ok(r.applications.length >= 3);
  assert.deepEqual(r.statuses.map((s) => s.key), ['new', 'in_progress', 'closed']);
  assert.equal((await eOfficer.get('/apps/notices')).status, 200); // individual grant
  assert.equal((await eOfficer.get('/admin/users')).code, 'NO_SECTION_ACCESS');
});

test('logging an application gives it a yearly reference; validation applies', async () => {
  const a = (await eOfficer.post('/apps/enrollment', { applicantName: 'Zainab Ismail', email: 'Zainab@Example.com', receivedOn: '2025-03-04' })).application;
  assert.equal(a.reference, 'ENR-2025-0001');
  assert.equal(a.email, 'zainab@example.com');
  assert.equal(a.status, 'new');
  const b = (await eOfficer.post('/apps/enrollment', { applicantName: 'Second', receivedOn: '2025-05-01' })).application;
  assert.equal(b.reference, 'ENR-2025-0002');
  assert.equal((await eOfficer.post('/apps/enrollment', {})).status, 400);
  assert.equal((await eOfficer.post('/apps/enrollment', { applicantName: 'X', email: 'not-an-email' })).status, 400);
  assert.equal((await eOfficer.post('/apps/enrollment', { applicantName: 'X', status: 'bogus' })).status, 400);
});

test('editing an application is logged field by field and shown in its history', async () => {
  const a = (await eOfficer.get('/apps/enrollment?q=Zainab')).applications[0];
  const r = await eOfficer.patch(`/apps/enrollment/${a.id}`, { status: 'in_progress', notes: 'Called the parent.' });
  assert.equal(r.application.status, 'in_progress');
  const h = (await eOfficer.get(`/apps/enrollment/${a.id}/history`)).entries;
  assert.equal(h[0].action, 'enrollment.update');
  assert.deepEqual(h[0].details.changes.status, { from: 'new', to: 'in_progress' });
  assert.equal(h[0].actor, 'Ebrahim Davids');
  assert.equal(h.at(-1).action, 'enrollment.create');
  const filtered = (await eOfficer.get('/apps/enrollment?status=in_progress')).applications;
  assert.ok(filtered.every((x) => x.status === 'in_progress') && filtered.some((x) => x.id === a.id));
});

test('only Enrollment Administrators delete applications; deletion is audited', async () => {
  const a = (await eOfficer.get('/apps/enrollment?q=Second')).applications[0];
  assert.equal((await eOfficer.del(`/apps/enrollment/${a.id}`)).status, 403);
  assert.equal((await eAdmin.del(`/apps/enrollment/${a.id}`)).status, 200);
  assert.equal((await eAdmin.get(`/apps/enrollment/${a.id}`)).status, 404);
  const log = await admin.get('/admin/audit?action=enrollment.delete');
  assert.equal(log.entries[0].details.reference, 'ENR-2025-0002');
});

test('the dashboard shows enrollment counts to people with the section', async () => {
  const w = Object.assign({}, ...(await eOfficer.get('/me/dashboard')).widgets);
  assert.ok(w.enrollment.counts.new >= 1);
});

/* ---------- notifications ---------- */

test('test notification, unread count, mark as read and preferences', async () => {
  await eOfficer.post('/notifications/test');
  let u = await eOfficer.get('/notifications/unread');
  assert.ok(u.unread >= 1);
  await eOfficer.post(`/notifications/${u.latest.id}/read`);
  assert.equal((await eOfficer.get('/notifications/unread')).unread, u.unread - 1);
  await eOfficer.post('/notifications/read-all');
  assert.equal((await eOfficer.get('/notifications/unread')).unread, 0);
  const p = await eOfficer.get('/notifications/prefs');
  assert.equal(p.prefs.system.inapp, true);
  p.prefs.system.inapp = false;
  assert.equal((await eOfficer.put('/notifications/prefs', { prefs: p.prefs })).prefs.system.inapp, false);
});

test('push subscriptions can be registered and removed per device', async () => {
  const { publicKey } = await eOfficer.get('/notifications/push/key');
  assert.ok(publicKey && publicKey.length > 60);
  const sub = { endpoint: 'https://push.example.invalid/abc123', keys: { p256dh: 'BOr7mE5Q3AzvJ1lU0sSgG2T1x2q7m9fKk0Q7Gk7h1tqyXc9Y2l3QwQq5Gm8Kc1Hk9Q0y6V2fZx1nY3vP4qL5mE', auth: 'aGVsbG8td29ybGQtMTIz' } };
  assert.equal((await eOfficer.post('/notifications/push/subscribe', { subscription: sub })).pushDevices, 1);
  assert.equal((await eOfficer.post('/notifications/push/subscribe', { subscription: { endpoint: 'x' } })).status, 400);
  assert.equal((await eOfficer.post('/notifications/push/unsubscribe', { endpoint: sub.endpoint })).pushDevices, 0);
});

test('successful sign-ins and sign-outs are not logged (failed ones still are)', async () => {
  const c = client();
  await c.login('enrollmentofficer@institution.local', 'Password123');
  await c.post('/auth/logout');
  assert.equal((await admin.get('/admin/audit?action=auth.login')).entries.length, 0);
  assert.equal((await admin.get('/admin/audit?action=auth.logout')).entries.length, 0);
  assert.ok((await admin.get('/admin/audit?action=auth.login_failed')).entries.length > 0);
});
