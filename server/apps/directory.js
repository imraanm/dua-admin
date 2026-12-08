import { Router } from 'express';
import { db } from '../db.js';
import { requirePerm } from '../middleware.js';

const list = () => {
  const people = db.prepare('SELECT id, name, email, title, phone FROM users WHERE is_active = 1 ORDER BY name COLLATE NOCASE').all();
  const roles = db.prepare('SELECT ur.user_id, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id').all();
  const byUser = {};
  for (const r of roles) (byUser[r.user_id] ||= []).push(r.name);
  return people.map((p) => ({ ...p, roles: byUser[p.id] || [] }));
};

export default {
  key: 'directory',
  name: 'Staff Directory',
  description: 'Contact details for everyone at the institution.',
  order: 40,
  permissions: [
    { key: 'directory.export', label: 'Export the directory (CSV)' },
  ],

  router() {
    const r = Router();
    r.get('/', (_req, res) => res.json({ people: list() }));
    r.get('/export.csv', requirePerm('directory.export'), (_req, res) => {
      const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = ['name,title,email,phone,roles', ...list().map((p) => [p.name, p.title, p.email, p.phone, p.roles.join('; ')].map(cell).join(','))];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="staff-directory.csv"');
      res.send('﻿' + lines.join('\r\n'));
    });
    return r;
  },
};
