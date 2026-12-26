import { Router } from 'express';
import { db, now, tx } from '../db.js';
import { audit, userLabel } from '../audit.js';
import { ADMIN_ROLE, SECTIONS, GRANTABLE_SECTIONS, PERMISSION_SECTION } from '../catalog.js';
import { computeAccess, userRoles, userOverrides } from '../access.js';
import { hashPassword, passwordProblem } from '../security.js';
import { requireAuth, requireSection, requirePerm, httpError, str, email as emailField, intParam, destroyUserSessions } from '../middleware.js';
import { publicUser } from './me.js';
import { issueResetLink } from './auth.js';

const router = Router();
router.use(requireAuth, requireSection('admin'));

/* ---------- helpers ---------- */

const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const getRole = (id) => db.prepare('SELECT * FROM roles WHERE id = ?').get(id);
const adminRoleId = () => db.prepare('SELECT id FROM roles WHERE key = ?').get(ADMIN_ROLE)?.id;
const isAdminUser = (userId) => !!db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ?').get(userId, adminRoleId());
const activeAdminCount = () => db.prepare(`
  SELECT COUNT(*) AS n FROM users u JOIN user_roles ur ON ur.user_id = u.id
  WHERE ur.role_id = ? AND u.is_active = 1`).get(adminRoleId()).n;

function loadTarget(req) {
  const target = getUser(intParam(req.params.id));
  if (!target) throw httpError(404, 'User not found.');
  // Prevent privilege escalation: only Institution Administrators may manage Institution Administrators.
  if (isAdminUser(target.id) && !req.access.isAdmin) throw httpError(403, 'Only an Institution Administrator can manage Institution Administrator accounts.');
  return target;
}

function userDetail(u) {
  return {
    ...publicUser(u),
    roles: userRoles(u.id),
    overrides: userOverrides(u.id),
    access: (({ isAdmin, sections, permissions, sources }) => ({ isAdmin, sections, permissions, sources }))(computeAccess(u.id)),
  };
}

/* ---------- catalog ---------- */

router.get('/catalog', (_req, res) => {
  res.json({
    sections: SECTIONS.map(({ key, name, description, core, permissions }) => ({ key, name, description, core, permissions })),
    adminRoleKey: ADMIN_ROLE,
  });
});

/* ---------- users ---------- */

router.get('/users', requirePerm('users.view'), (req, res) => {
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || '');
  const roleId = req.query.role ? Number(req.query.role) : null;
  const where = [];
  const params = [];
  if (q) { where.push('(u.name LIKE ? OR u.email LIKE ? OR u.title LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (status === 'active') where.push('u.is_active = 1');
  if (status === 'inactive') where.push('u.is_active = 0');
  if (roleId) { where.push('EXISTS (SELECT 1 FROM user_roles x WHERE x.user_id = u.id AND x.role_id = ?)'); params.push(roleId); }
  const users = db.prepare(`SELECT * FROM users u ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY u.name COLLATE NOCASE`).all(...params);
  const roleRows = db.prepare('SELECT ur.user_id, r.id, r.key, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id').all();
  const byUser = {};
  for (const r of roleRows) (byUser[r.user_id] ||= []).push({ id: r.id, key: r.key, name: r.name });
  res.json({ users: users.map((u) => ({ ...publicUser(u), roles: byUser[u.id] || [] })) });
});

router.get('/users/:id', requirePerm('users.view'), (req, res) => {
  const u = getUser(intParam(req.params.id));
  if (!u) throw httpError(404, 'User not found.');
  res.json({ user: userDetail(u) });
});

router.post('/users', requirePerm('users.create'), async (req, res) => {
  const b = req.body || {};
  const data = {
    email: emailField(b.email),
    name: str(b.name, { field: 'Name', max: 120, required: true }),
    title: str(b.title, { field: 'Job title', max: 120 }),
    phone: str(b.phone, { field: 'Phone', max: 40 }),
    isActive: b.isActive !== false,
  };
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(data.email)) throw httpError(409, 'A user with that email already exists.');

  const roleIds = [...new Set((Array.isArray(b.roleIds) ? b.roleIds : []).map(Number))];
  const roles = roleIds.map((id) => getRole(id) || (() => { throw httpError(400, 'Unknown role.'); })());
  if (roles.length && !req.can('roles.assign')) throw httpError(403, 'You do not have permission to assign roles.');
  if (roles.some((r) => r.key === ADMIN_ROLE) && !req.access.isAdmin) throw httpError(403, 'Only an Institution Administrator can assign the Institution Administrator role.');

  let hash = null;
  const invite = !b.password;
  if (!invite) {
    const problem = passwordProblem(b.password);
    if (problem) throw httpError(400, problem);
    hash = await hashPassword(b.password);
  }

  const id = tx(() => {
    const ts = now();
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO users (email, name, title, phone, password_hash, is_active, must_change_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(data.email, data.name, data.title, data.phone, hash, data.isActive ? 1 : 0, invite ? 0 : (b.mustChangePassword === false ? 0 : 1), ts, ts);
    const newId = Number(lastInsertRowid);
    const label = `${data.name} <${data.email}>`;
    audit(req, 'user.create', { targetType: 'user', targetId: newId, targetLabel: label, details: { ...data, roles: roles.map((r) => r.name), setup: invite ? 'invite link' : 'temporary password' } });
    for (const r of roles) {
      db.prepare('INSERT INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)').run(newId, r.id, ts);
      audit(req, 'user.role_add', { targetType: 'user', targetId: newId, targetLabel: label, details: { role: r.name } });
    }
    return newId;
  });

  const user = getUser(id);
  let mail = null;
  if (invite && user.is_active) { await issueResetLink(user, 'invite'); mail = 'invite'; }
  res.status(201).json({ user: userDetail(user), mail });
});

router.patch('/users/:id', requirePerm('users.edit'), (req, res) => {
  const target = loadTarget(req);
  const b = req.body || {};
  const next = {
    email: b.email !== undefined ? emailField(b.email) : target.email,
    name: b.name !== undefined ? str(b.name, { field: 'Name', max: 120, required: true }) : target.name,
    title: b.title !== undefined ? str(b.title, { field: 'Job title', max: 120 }) : target.title,
    phone: b.phone !== undefined ? str(b.phone, { field: 'Phone', max: 40 }) : target.phone,
  };
  if (next.email !== target.email && db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(next.email, target.id)) {
    throw httpError(409, 'A user with that email already exists.');
  }
  const changes = {};
  for (const k of Object.keys(next)) if ((target[k] ?? null) !== (next[k] ?? null)) changes[k] = { from: target[k] ?? null, to: next[k] ?? null };
  if (Object.keys(changes).length) {
    tx(() => {
      db.prepare('UPDATE users SET email = ?, name = ?, title = ?, phone = ?, updated_at = ? WHERE id = ?').run(next.email, next.name, next.title, next.phone, now(), target.id);
      audit(req, 'user.update', { targetType: 'user', targetId: target.id, targetLabel: `${next.name} <${next.email}>`, details: { changes } });
    });
  }
  res.json({ user: userDetail(getUser(target.id)) });
});

router.post('/users/:id/status', requirePerm('users.activate'), (req, res) => {
  const target = loadTarget(req);
  const active = req.body?.active === true;
  if (!!target.is_active === active) return res.json({ user: userDetail(target) });
  if (!active) {
    if (target.id === req.user.id) throw httpError(400, 'You cannot deactivate your own account.');
    if (isAdminUser(target.id) && activeAdminCount() <= 1) throw httpError(400, 'You cannot deactivate the last active Institution Administrator.');
  }
  tx(() => {
    db.prepare('UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, now(), target.id);
    // No need to delete sessions here: every request re-checks is_active, so the user is
    // locked out on their very next request and told their account was deactivated.
    audit(req, active ? 'user.activate' : 'user.deactivate', { targetType: 'user', targetId: target.id, targetLabel: userLabel(target) });
  });
  res.json({ user: userDetail(getUser(target.id)) });
});

router.delete('/users/:id', requirePerm('users.delete'), (req, res) => {
  const target = loadTarget(req);
  if (target.id === req.user.id) throw httpError(400, 'You cannot delete your own account.');
  if (isAdminUser(target.id) && target.is_active && activeAdminCount() <= 1) throw httpError(400, 'You cannot delete the last active Institution Administrator.');
  const roles = userRoles(target.id).map((r) => r.name);
  tx(() => {
    db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
    audit(req, 'user.delete', { targetType: 'user', targetId: target.id, targetLabel: userLabel(target), details: { email: target.email, name: target.name, roles, wasActive: !!target.is_active } });
  });
  res.json({ ok: true });
});

router.post('/users/:id/roles', requirePerm('roles.assign'), (req, res) => {
  const target = loadTarget(req);
  const role = getRole(Number(req.body?.roleId));
  if (!role) throw httpError(400, 'Unknown role.');
  if (role.key === ADMIN_ROLE && !req.access.isAdmin) throw httpError(403, 'Only an Institution Administrator can assign the Institution Administrator role.');
  const exists = db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ?').get(target.id, role.id);
  if (!exists) {
    tx(() => {
      db.prepare('INSERT INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)').run(target.id, role.id, now());
      audit(req, 'user.role_add', { targetType: 'user', targetId: target.id, targetLabel: userLabel(target), details: { role: role.name } });
    });
  }
  res.json({ user: userDetail(getUser(target.id)) });
});

router.delete('/users/:id/roles/:roleId', requirePerm('roles.assign'), (req, res) => {
  const target = loadTarget(req);
  const role = getRole(intParam(req.params.roleId, 'role'));
  if (!role) throw httpError(404, 'Role not found.');
  if (role.key === ADMIN_ROLE && target.is_active && activeAdminCount() <= 1) throw httpError(400, 'You cannot remove the last active Institution Administrator.');
  const { changes } = db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?').run(target.id, role.id);
  if (changes) audit(req, 'user.role_remove', { targetType: 'user', targetId: target.id, targetLabel: userLabel(target), details: { role: role.name } });
  res.json({ user: userDetail(getUser(target.id)) });
});

/** Grant / revoke / reset per-user access to a section. mode: grant | revoke | inherit */
router.put('/users/:id/sections/:section', requirePerm('access.manage'), (req, res) => {
  const target = loadTarget(req);
  const section = req.params.section;
  if (!GRANTABLE_SECTIONS.includes(section)) throw httpError(400, 'Unknown section.');
  if (isAdminUser(target.id)) throw httpError(400, 'Institution Administrators always have access to every section.');
  if (section === 'admin' && !req.access.isAdmin) throw httpError(403, 'Only an Institution Administrator can grant or revoke Administration access.');
  const mode = req.body?.mode;
  if (!['grant', 'revoke', 'inherit'].includes(mode)) throw httpError(400, 'Mode must be grant, revoke or inherit.');
  const sectionName = SECTIONS.find((s) => s.key === section).name;
  const previous = db.prepare('SELECT mode FROM user_section_access WHERE user_id = ? AND section = ?').get(target.id, section)?.mode || 'inherit';
  if (previous !== mode) {
    tx(() => {
      if (mode === 'inherit') db.prepare('DELETE FROM user_section_access WHERE user_id = ? AND section = ?').run(target.id, section);
      else db.prepare(`INSERT INTO user_section_access (user_id, section, mode, set_by, set_at) VALUES (?, ?, ?, ?, ?)
                       ON CONFLICT (user_id, section) DO UPDATE SET mode = excluded.mode, set_by = excluded.set_by, set_at = excluded.set_at`)
        .run(target.id, section, mode, req.user.id, now());
      const action = { grant: 'user.section_grant', revoke: 'user.section_revoke', inherit: 'user.section_reset' }[mode];
      audit(req, action, { targetType: 'user', targetId: target.id, targetLabel: userLabel(target), details: { section: sectionName, previous, now: mode } });
    });
  }
  res.json({ user: userDetail(getUser(target.id)) });
});

router.post('/users/:id/password', requirePerm('users.reset_password'), async (req, res) => {
  const target = loadTarget(req);
  if (!target.is_active) throw httpError(400, 'Activate this user before resetting their password.');
  const mode = req.body?.mode;
  if (mode === 'temporary') {
    const problem = passwordProblem(req.body.password);
    if (problem) throw httpError(400, problem);
    const hash = await hashPassword(req.body.password);
    tx(() => {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?').run(hash, now(), target.id);
      destroyUserSessions(target.id);
      audit(req, 'user.password_reset', { targetType: 'user', targetId: target.id, targetLabel: userLabel(target), details: { method: 'temporary password' } });
    });
  } else if (mode === 'link') {
    await issueResetLink(target, target.password_hash ? 'reset' : 'invite');
    audit(req, 'user.password_reset', { targetType: 'user', targetId: target.id, targetLabel: userLabel(target), details: { method: 'emailed link' } });
  } else throw httpError(400, 'Mode must be "temporary" or "link".');
  res.json({ ok: true });
});

/* ---------- roles ---------- */

function roleDetail(r) {
  return {
    id: r.id, key: r.key, name: r.name, description: r.description, isSystem: !!r.is_system,
    permissions: db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission').all(r.id).map((x) => x.permission),
    sections: db.prepare('SELECT section FROM role_sections WHERE role_id = ?').all(r.id).map((x) => x.section),
    userCount: db.prepare('SELECT COUNT(*) AS n FROM user_roles WHERE role_id = ?').get(r.id).n,
  };
}

router.get('/roles', requirePerm('users.view', 'roles.assign', 'roles.manage'), (_req, res) => {
  res.json({ roles: db.prepare('SELECT * FROM roles ORDER BY is_system DESC, name COLLATE NOCASE').all().map(roleDetail) });
});

function parseRoleBody(b) {
  const permissions = [...new Set(Array.isArray(b.permissions) ? b.permissions : [])];
  const sections = [...new Set(Array.isArray(b.sections) ? b.sections : [])];
  for (const p of permissions) if (!PERMISSION_SECTION[p]) throw httpError(400, `Unknown permission: ${p}`);
  for (const s of sections) if (!GRANTABLE_SECTIONS.includes(s)) throw httpError(400, `Unknown section: ${s}`);
  return { permissions, sections };
}

function writeRoleAccess(roleId, { permissions, sections }) {
  db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
  db.prepare('DELETE FROM role_sections WHERE role_id = ?').run(roleId);
  for (const p of permissions) db.prepare('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)').run(roleId, p);
  for (const s of sections) db.prepare('INSERT INTO role_sections (role_id, section) VALUES (?, ?)').run(roleId, s);
}

const diff = (before, after) => ({ added: after.filter((x) => !before.includes(x)), removed: before.filter((x) => !after.includes(x)) });

router.post('/roles', requirePerm('roles.manage'), (req, res) => {
  const b = req.body || {};
  const name = str(b.name, { field: 'Role name', max: 60, required: true });
  const description = str(b.description, { field: 'Description', max: 300 });
  if (db.prepare('SELECT 1 FROM roles WHERE name = ?').get(name)) throw httpError(409, 'A role with that name already exists.');
  const access = parseRoleBody(b);
  if (access.sections.includes('admin') && !req.access.isAdmin) throw httpError(403, 'Only an Institution Administrator can create roles with Administration access.');
  let key = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'role';
  while (db.prepare('SELECT 1 FROM roles WHERE key = ?').get(key)) key += '_';
  const id = tx(() => {
    const { lastInsertRowid } = db.prepare('INSERT INTO roles (key, name, description, is_system, created_at) VALUES (?, ?, ?, 0, ?)').run(key, name, description, now());
    writeRoleAccess(Number(lastInsertRowid), access);
    audit(req, 'role.create', { targetType: 'role', targetId: Number(lastInsertRowid), targetLabel: name, details: { description, ...access } });
    return Number(lastInsertRowid);
  });
  res.status(201).json({ role: roleDetail(getRole(id)) });
});

router.patch('/roles/:id', requirePerm('roles.manage'), (req, res) => {
  const role = getRole(intParam(req.params.id));
  if (!role) throw httpError(404, 'Role not found.');
  if (role.is_system) throw httpError(400, 'The Institution Administrator role always has full access and cannot be changed.');
  const before = roleDetail(role);
  const b = req.body || {};
  const name = b.name !== undefined ? str(b.name, { field: 'Role name', max: 60, required: true }) : role.name;
  const description = b.description !== undefined ? str(b.description, { field: 'Description', max: 300 }) : role.description;
  if (name !== role.name && db.prepare('SELECT 1 FROM roles WHERE name = ? AND id <> ?').get(name, role.id)) throw httpError(409, 'A role with that name already exists.');
  const access = parseRoleBody({ permissions: b.permissions ?? before.permissions, sections: b.sections ?? before.sections });
  const touchesAdmin = access.sections.includes('admin') !== before.sections.includes('admin') ||
    diff(before.permissions, access.permissions).added.concat(diff(before.permissions, access.permissions).removed).some((p) => PERMISSION_SECTION[p] === 'admin');
  if (touchesAdmin && !req.access.isAdmin) throw httpError(403, 'Only an Institution Administrator can change Administration access on a role.');

  const details = {};
  if (name !== role.name) details.name = { from: role.name, to: name };
  if ((description ?? null) !== (role.description ?? null)) details.description = { from: role.description, to: description };
  const p = diff(before.permissions, access.permissions);
  const s = diff(before.sections, access.sections);
  if (p.added.length) details.permissionsGranted = p.added;
  if (p.removed.length) details.permissionsRevoked = p.removed;
  if (s.added.length) details.sectionsGranted = s.added;
  if (s.removed.length) details.sectionsRevoked = s.removed;

  if (Object.keys(details).length) {
    tx(() => {
      db.prepare('UPDATE roles SET name = ?, description = ? WHERE id = ?').run(name, description, role.id);
      writeRoleAccess(role.id, access);
      audit(req, 'role.update', { targetType: 'role', targetId: role.id, targetLabel: name, details });
    });
  }
  res.json({ role: roleDetail(getRole(role.id)) });
});

router.delete('/roles/:id', requirePerm('roles.manage'), (req, res) => {
  const role = getRole(intParam(req.params.id));
  if (!role) throw httpError(404, 'Role not found.');
  if (role.is_system) throw httpError(400, 'The Institution Administrator role cannot be deleted.');
  const d = roleDetail(role);
  if (d.sections.includes('admin') && !req.access.isAdmin) throw httpError(403, 'Only an Institution Administrator can delete a role with Administration access.');
  tx(() => {
    db.prepare('DELETE FROM roles WHERE id = ?').run(role.id);
    audit(req, 'role.delete', { targetType: 'role', targetId: role.id, targetLabel: role.name, details: { usersAffected: d.userCount, permissions: d.permissions, sections: d.sections } });
  });
  res.json({ ok: true });
});

/* ---------- audit log ---------- */

function auditQuery(q) {
  const where = [];
  const params = [];
  if (q.q) { where.push('(actor_label LIKE ? OR target_label LIKE ? OR details LIKE ?)'); params.push(`%${q.q}%`, `%${q.q}%`, `%${q.q}%`); }
  if (q.action) {
    if (String(q.action).endsWith('.')) { where.push('action LIKE ?'); params.push(`${q.action}%`); }
    else { where.push('action = ?'); params.push(String(q.action)); }
  }
  if (q.targetType && q.targetId) { where.push('target_type = ? AND target_id = ?'); params.push(String(q.targetType), String(q.targetId)); }
  if (q.from) { where.push('at >= ?'); params.push(`${q.from}T00:00:00`); }
  if (q.to) { where.push('at <= ?'); params.push(`${q.to}T23:59:59.999Z`); }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

router.get('/audit', requirePerm('audit.view'), (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(200, Math.max(10, Number(req.query.pageSize) || 50));
  const { sql, params } = auditQuery(req.query);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM audit_log ${sql}`).get(...params).n;
  const rows = db.prepare(`SELECT * FROM audit_log ${sql} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
  const actions = db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action').all().map((r) => r.action);
  res.json({
    total, page, pageSize, actions,
    entries: rows.map((r) => ({ id: r.id, at: r.at, actorId: r.actor_id, actor: r.actor_label, action: r.action, targetType: r.target_type, targetId: r.target_id, target: r.target_label, details: r.details ? JSON.parse(r.details) : null, ip: r.ip })),
  });
});

router.get('/audit/export.csv', requirePerm('audit.view'), (req, res) => {
  const { sql, params } = auditQuery(req.query);
  const rows = db.prepare(`SELECT * FROM audit_log ${sql} ORDER BY id DESC`).all(...params);
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['id,timestamp,actor,action,target_type,target,details,ip'];
  for (const r of rows) lines.push([r.id, r.at, r.actor_label, r.action, r.target_type, r.target_label, r.details, r.ip].map(cell).join(','));
  audit(req, 'audit.export', { details: { rows: rows.length, filters: req.query } });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + lines.join('\r\n'));
});

export default router;
