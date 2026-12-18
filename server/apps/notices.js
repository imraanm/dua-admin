import { Router } from 'express';
import { db, now } from '../db.js';
import { httpError, requirePerm, str, intParam } from '../middleware.js';

const SELECT = 'SELECT n.*, u.name AS author_name FROM notices n LEFT JOIN users u ON u.id = n.created_by';
const shape = (n) => ({
  id: n.id, title: n.title, body: n.body, pinned: !!n.pinned,
  author: n.created_by ? { id: n.created_by, name: n.author_name } : null,
  createdAt: n.created_at, updatedAt: n.updated_at,
});

export default {
  key: 'notices',
  name: 'Notice Board',
  description: 'Institution announcements and news.',
  order: 30,
  permissions: [
    { key: 'notices.post', label: 'Post notices' },
    { key: 'notices.manage', label: 'Pin, edit and delete any notice' },
  ],
  schema: `
    CREATE TABLE IF NOT EXISTS notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`,

  router() {
    const r = Router();
    r.get('/', (_req, res) => res.json({ notices: db.prepare(`${SELECT} ORDER BY n.pinned DESC, n.id DESC`).all().map(shape) }));

    r.post('/', requirePerm('notices.post', 'notices.manage'), (req, res) => {
      const b = req.body || {};
      const title = str(b.title, { field: 'Title', max: 150, required: true });
      const body = str(b.body, { field: 'Message', max: 5000, required: true });
      const pinned = b.pinned && req.can('notices.manage') ? 1 : 0;
      const ts = now();
      const { lastInsertRowid } = db.prepare('INSERT INTO notices (title, body, pinned, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(title, body, pinned, req.user.id, ts, ts);
      res.status(201).json({ notice: shape(db.prepare(`${SELECT} WHERE n.id = ?`).get(Number(lastInsertRowid))) });
    });

    r.patch('/:id', (req, res) => {
      const n = db.prepare('SELECT * FROM notices WHERE id = ?').get(intParam(req.params.id));
      if (!n) throw httpError(404, 'Notice not found.');
      const manage = req.can('notices.manage');
      if (!manage && !(n.created_by === req.user.id && req.can('notices.post'))) throw httpError(403, 'You can only edit your own notices.');
      const b = req.body || {};
      const title = b.title !== undefined ? str(b.title, { field: 'Title', max: 150, required: true }) : n.title;
      const body = b.body !== undefined ? str(b.body, { field: 'Message', max: 5000, required: true }) : n.body;
      if (b.pinned !== undefined && !manage) throw httpError(403, 'You do not have permission to pin notices.');
      const pinned = b.pinned !== undefined ? (b.pinned ? 1 : 0) : n.pinned;
      db.prepare('UPDATE notices SET title = ?, body = ?, pinned = ?, updated_at = ? WHERE id = ?').run(title, body, pinned, now(), n.id);
      res.json({ notice: shape(db.prepare(`${SELECT} WHERE n.id = ?`).get(n.id)) });
    });

    r.delete('/:id', (req, res) => {
      const n = db.prepare('SELECT * FROM notices WHERE id = ?').get(intParam(req.params.id));
      if (!n) throw httpError(404, 'Notice not found.');
      if (!req.can('notices.manage') && n.created_by !== req.user.id) throw httpError(403, 'You can only delete your own notices.');
      db.prepare('DELETE FROM notices WHERE id = ?').run(n.id);
      res.json({ ok: true });
    });
    return r;
  },

  summary() {
    return { latestNotices: db.prepare(`${SELECT} ORDER BY n.pinned DESC, n.id DESC LIMIT 3`).all().map(shape) };
  },

  seed({ users }) {
    const ins = db.prepare('INSERT INTO notices (title, body, pinned, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    const t = (h) => new Date(Date.now() - h * 36e5).toISOString();
    ins.run('Welcome to DUA Admin', 'This is the new home for the institution\'s administration apps. Install it on your phone or desktop from your browser menu.', 1, users.admin, t(48), t(48));
  },
};
