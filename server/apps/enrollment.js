/**
 * Enrollment Applications (placeholder).
 *
 * Tracks enrollment applications sent to the institution. This first version only records the
 * applicant, the date the application was received, a simple status and notes, with a full history.
 * The real workflow (stages, who does what, documents, notifications) is still to be specified;
 * STATUSES below is a placeholder to be replaced when it is.
 */
import { Router } from 'express';
import { db, now, tx } from '../db.js';
import { audit } from '../audit.js';
import { httpError, requirePerm, str, intParam, date, oneOf } from '../middleware.js';
import { localDate } from '../time.js';

/** Placeholder statuses until the enrollment workflow is defined. */
export const STATUSES = [
  { key: 'new', label: 'New' },
  { key: 'in_progress', label: 'In progress' },
  { key: 'closed', label: 'Closed' },
];
const STATUS_KEYS = STATUSES.map((s) => s.key);

const FIELDS = {
  applicantName: { col: 'applicant_name', label: 'Applicant' },
  email: { col: 'email', label: 'Email' },
  phone: { col: 'phone', label: 'Phone' },
  receivedOn: { col: 'received_on', label: 'Received on' },
  status: { col: 'status', label: 'Status' },
  notes: { col: 'notes', label: 'Notes' },
};

const SELECT = `SELECT a.*, u.name AS created_by_name FROM enrollment_applications a
                LEFT JOIN users u ON u.id = a.created_by`;

const shape = (a) => ({
  id: a.id, reference: a.reference,
  applicantName: a.applicant_name, email: a.email, phone: a.phone,
  receivedOn: a.received_on, status: a.status, notes: a.notes,
  createdBy: a.created_by ? { id: a.created_by, name: a.created_by_name } : null,
  createdAt: a.created_at, updatedAt: a.updated_at,
});

const get = (id) => db.prepare(`${SELECT} WHERE a.id = ?`).get(id);
const label = (a) => `${a.reference} · ${a.applicant_name}`;

/** Next reference for the year the application was received, e.g. ENR-2026-0001. */
function nextReference(receivedOn) {
  const year = receivedOn.slice(0, 4);
  const last = db.prepare("SELECT reference FROM enrollment_applications WHERE reference LIKE ? ORDER BY reference DESC LIMIT 1").get(`ENR-${year}-%`);
  const n = last ? Number(last.reference.split('-')[2]) + 1 : 1;
  return `ENR-${year}-${String(n).padStart(4, '0')}`;
}

function readInput(b, current = {}) {
  const out = {};
  if (b.applicantName !== undefined || !current.id) out.applicantName = str(b.applicantName, { field: 'Applicant name', max: 150, required: true });
  if (b.email !== undefined) {
    const e = str(b.email, { field: 'Email', max: 254 });
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw httpError(400, 'Enter a valid email address.');
    out.email = e ? e.toLowerCase() : null;
  }
  if (b.phone !== undefined) out.phone = str(b.phone, { field: 'Phone', max: 40 });
  if (b.receivedOn !== undefined) out.receivedOn = date(b.receivedOn, 'Received on');
  if (b.status !== undefined) out.status = oneOf(b.status, STATUS_KEYS, 'Status', 'new');
  if (b.notes !== undefined) out.notes = str(b.notes, { field: 'Notes', max: 5000 });
  return out;
}

export default {
  key: 'enrollment',
  name: 'Enrollment Applications',
  description: 'Track enrollment applications sent to the institution.',
  order: 10,
  permissions: [
    { key: 'enrollment.create', label: 'Log new applications' },
    { key: 'enrollment.edit', label: 'Edit applications and change their status' },
    { key: 'enrollment.delete', label: 'Delete applications' },
  ],
  roles: [
    {
      key: 'enrollment_admin',
      name: 'Enrollment Administrator',
      description: 'Logs, edits and deletes enrollment applications and changes their status.',
      sections: ['enrollment'],
      permissions: ['enrollment.create', 'enrollment.edit', 'enrollment.delete'],
    },
    {
      key: 'enrollment_officer',
      name: 'Enrollment Officer',
      description: 'Logs new enrollment applications and updates them.',
      sections: ['enrollment'],
      permissions: ['enrollment.create', 'enrollment.edit'],
    },
  ],
  schema: `
    CREATE TABLE IF NOT EXISTS enrollment_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reference TEXT NOT NULL UNIQUE,
      applicant_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      received_on TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_enrollment_status ON enrollment_applications(status);`,

  router() {
    const r = Router();

    r.get('/', (req, res) => {
      const where = [];
      const args = [];
      if (req.query.status && STATUS_KEYS.includes(req.query.status)) { where.push('a.status = ?'); args.push(req.query.status); }
      const q = String(req.query.q || '').trim();
      if (q) {
        where.push('(a.applicant_name LIKE ? OR a.email LIKE ? OR a.reference LIKE ? OR a.phone LIKE ?)');
        args.push(...Array(4).fill(`%${q}%`));
      }
      const rows = db.prepare(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.received_on DESC, a.id DESC`).all(...args);
      const counts = Object.fromEntries(STATUSES.map((s) => [s.key, 0]));
      for (const c of db.prepare('SELECT status, COUNT(*) AS n FROM enrollment_applications GROUP BY status').all()) counts[c.status] = c.n;
      res.json({ applications: rows.map(shape), statuses: STATUSES, counts });
    });

    r.get('/:id', (req, res) => {
      const a = get(intParam(req.params.id));
      if (!a) throw httpError(404, 'Application not found.');
      res.json({ application: shape(a) });
    });

    r.get('/:id/history', (req, res) => {
      const id = intParam(req.params.id);
      const entries = db.prepare(`SELECT id, at, actor_label, action, details FROM audit_log
                                  WHERE target_type = 'enrollment_application' AND target_id = ? ORDER BY id DESC`).all(String(id));
      res.json({
        entries: entries.map((e) => ({
          id: e.id, at: e.at, action: e.action,
          actor: (/^(.*) <.*>$/.exec(e.actor_label || '')?.[1]) || e.actor_label,
          details: e.details ? JSON.parse(e.details) : null,
        })),
      });
    });

    r.post('/', requirePerm('enrollment.create'), (req, res) => {
      const v = readInput(req.body || {});
      const receivedOn = v.receivedOn || localDate(new Date());
      const ts = now();
      const id = tx(() => {
        const reference = nextReference(receivedOn);
        const { lastInsertRowid } = db.prepare(`INSERT INTO enrollment_applications
          (reference, applicant_name, email, phone, received_on, status, notes, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(reference, v.applicantName, v.email ?? null, v.phone ?? null, receivedOn, v.status || 'new', v.notes ?? null, req.user.id, ts, ts);
        const a = get(Number(lastInsertRowid));
        audit(req, 'enrollment.create', { targetType: 'enrollment_application', targetId: a.id, targetLabel: label(a),
          details: { reference, applicantName: a.applicant_name, receivedOn, status: a.status } });
        return a.id;
      });
      res.status(201).json({ application: shape(get(id)) });
    });

    r.patch('/:id', requirePerm('enrollment.edit'), (req, res) => {
      const a = get(intParam(req.params.id));
      if (!a) throw httpError(404, 'Application not found.');
      const v = readInput(req.body || {}, a);
      if ('receivedOn' in v && !v.receivedOn) throw httpError(400, 'Received on is required.');
      const changes = {};
      for (const [k, val] of Object.entries(v)) {
        const col = FIELDS[k].col;
        if ((a[col] ?? null) !== (val ?? null)) changes[k] = { from: a[col] ?? null, to: val ?? null };
      }
      if (Object.keys(changes).length) {
        const sets = Object.keys(changes).map((k) => `${FIELDS[k].col} = ?`);
        db.prepare(`UPDATE enrollment_applications SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`)
          .run(...Object.keys(changes).map((k) => changes[k].to), now(), a.id);
        audit(req, 'enrollment.update', { targetType: 'enrollment_application', targetId: a.id, targetLabel: label(get(a.id)), details: { changes } });
      }
      res.json({ application: shape(get(a.id)) });
    });

    r.delete('/:id', requirePerm('enrollment.delete'), (req, res) => {
      const a = get(intParam(req.params.id));
      if (!a) throw httpError(404, 'Application not found.');
      db.prepare('DELETE FROM enrollment_applications WHERE id = ?').run(a.id);
      audit(req, 'enrollment.delete', { targetType: 'enrollment_application', targetId: a.id, targetLabel: label(a),
        details: { reference: a.reference, applicantName: a.applicant_name, receivedOn: a.received_on, status: a.status } });
      res.json({ ok: true });
    });

    return r;
  },

  summary() {
    const counts = Object.fromEntries(STATUSES.map((s) => [s.key, 0]));
    for (const c of db.prepare('SELECT status, COUNT(*) AS n FROM enrollment_applications GROUP BY status').all()) counts[c.status] = c.n;
    return { enrollment: { counts, statuses: STATUSES } };
  },

  seed({ users }) {
    const ins = db.prepare(`INSERT INTO enrollment_applications
      (reference, applicant_name, email, phone, received_on, status, notes, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const day = (n) => localDate(Date.now() - n * 864e5);
    const ts = now();
    const demo = [
      ['Aisha Patel', 'aisha.patel@example.com', '+27 82 555 0141', day(9), 'in_progress', 'Sample application (demo data).'],
      ['Yusuf Khan', 'yusuf.khan@example.com', '+27 83 555 0177', day(4), 'new', null],
      ['Maryam Adams', 'maryam.adams@example.com', null, day(1), 'new', null],
    ];
    for (const [name, email, phone, received, status, notes] of demo) {
      const reference = nextReference(received);
      const { lastInsertRowid } = ins.run(reference, name, email, phone, received, status, notes, users.enrollmentAdmin ?? users.admin, ts, ts);
      audit(null, 'enrollment.create', { targetType: 'enrollment_application', targetId: Number(lastInsertRowid), targetLabel: `${reference} · ${name}`,
        details: { reference, applicantName: name, receivedOn: received, status, seeded: true } });
    }
  },
};
