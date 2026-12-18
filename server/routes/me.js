import { Router } from 'express';
import { db, now } from '../db.js';
import { audit, userLabel } from '../audit.js';
import { SECTIONS } from '../catalog.js';
import { apps } from '../apps/index.js';
import { requireAuth, str } from '../middleware.js';

const router = Router();
router.use(requireAuth);

export const publicUser = (u) => ({
  id: u.id, email: u.email, name: u.name, title: u.title, phone: u.phone,
  isActive: !!u.is_active, mustChangePassword: !!u.must_change_password,
  hasPassword: !!u.password_hash,
  createdAt: u.created_at, updatedAt: u.updated_at, lastLoginAt: u.last_login_at,
});

router.get('/', (req, res) => {
  const { isAdmin, roles, sections, permissions } = req.access;
  res.json({
    user: publicUser(req.user),
    access: { isAdmin, roles: roles.map((r) => ({ id: r.id, key: r.key, name: r.name })), sections, permissions },
    sections: SECTIONS.filter((s) => sections.includes(s.key)).map(({ key, name, description }) => ({ key, name, description })),
  });
});

/** Users may edit their own name, title and phone. Logged like any user edit. */
router.patch('/', (req, res) => {
  const b = req.body || {};
  const next = {
    name: b.name !== undefined ? str(b.name, { field: 'Name', max: 120, required: true }) : req.user.name,
    title: b.title !== undefined ? str(b.title, { field: 'Job title', max: 120 }) : req.user.title,
    phone: b.phone !== undefined ? str(b.phone, { field: 'Phone', max: 40 }) : req.user.phone,
  };
  const changes = {};
  for (const k of Object.keys(next)) if ((req.user[k] ?? null) !== (next[k] ?? null)) changes[k] = { from: req.user[k] ?? null, to: next[k] ?? null };
  if (Object.keys(changes).length) {
    db.prepare('UPDATE users SET name = ?, title = ?, phone = ?, updated_at = ? WHERE id = ?').run(next.name, next.title, next.phone, now(), req.user.id);
    audit(req, 'user.update', { targetType: 'user', targetId: req.user.id, targetLabel: userLabel(req.user), details: { changes, self: true } });
  }
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) });
});

/** Dashboard: each accessible sub-app contributes a summary. */
router.get('/dashboard', (req, res) => {
  const widgets = [];
  for (const app of apps) {
    if (!app.summary || !req.access.sections.includes(app.key)) continue;
    try { widgets.push({ section: app.key, ...app.summary(req) }); } catch (e) { console.error(e); }
  }
  if (req.can('audit.view')) {
    widgets.push({
      section: 'admin',
      recentActivity: db.prepare('SELECT id, at, actor_label AS actor, action, target_label AS target FROM audit_log ORDER BY id DESC LIMIT 6').all(),
    });
  }
  if (req.can('users.view')) {
    const c = db.prepare('SELECT COUNT(*) AS total, SUM(is_active) AS active FROM users').get();
    widgets.push({ section: 'admin', users: { total: c.total, active: c.active ?? 0 } });
  }
  res.json({ widgets });
});

export default router;
