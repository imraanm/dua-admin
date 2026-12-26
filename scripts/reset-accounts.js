/**
 * Resets the sign-in accounts to the ones in the README, keeping all other data (applications, settings, history).
 *
 *   node --disable-warning=ExperimentalWarning scripts/reset-accounts.js
 *
 * - admin@institution.local (or ADMIN_EMAIL): password ChangeMe!2026 (or ADMIN_PASSWORD), to be changed at sign-in,
 *   with the Institution Administrator role.
 * - coordinator@, approver@ and letters@institution.local: password Password123, with their workflow role.
 * Each is made active, its sessions and reset links are cleared, and the change is in the audit log.
 * Run it with the app stopped, then start the app again (that also clears any sign-in blocks).
 */
// Same import order as server/index.js (the modules import each other)
import { config } from '../server/config.js';
import { db, now, tx, migrate } from '../server/db.js';
import { seed } from '../server/seed.js';
import { apps } from '../server/apps/index.js';
import { JOBS_SCHEMA } from '../server/jobs.js';
import { SCHEMA as NOTIFY_SCHEMA } from '../server/notify.js';
import { hashPassword } from '../server/security.js';
import { audit } from '../server/audit.js';
import { ADMIN_ROLE } from '../server/catalog.js';

// Bring the database up to date first, as the app does when it starts (creates the workflow roles if missing)
migrate(apps);
db.exec(JOBS_SCHEMA);
db.exec(NOTIFY_SCHEMA);
await seed(apps);

const ACCOUNTS = [
  { email: config.adminEmail, name: 'Institution Administrator', title: 'Institution Administrator', role: ADMIN_ROLE, password: config.adminPassword, mustChange: !process.env.ADMIN_PASSWORD },
  { email: 'coordinator@institution.local', name: 'Fatima Hendricks', title: 'Admissions Coordinator', role: 'application_coordinator', password: 'Password123' },
  { email: 'approver@institution.local', name: 'Ebrahim Davids', title: 'Head of Admissions', role: 'approver', password: 'Password123' },
  { email: 'letters@institution.local', name: 'Nadia Isaacs', title: 'Admissions Administrator', role: 'letter_generator', password: 'Password123' },
];

const actor = { id: null, name: 'Account reset script', email: 'system' };
for (const acc of ACCOUNTS) {
  const hash = await hashPassword(acc.password);
  const role = db.prepare('SELECT id FROM roles WHERE key = ?').get(acc.role);
  if (!role) { console.log(`! Role "${acc.role}" is missing; ${acc.email} was not reset.`); continue; }
  const ts = now();
  tx(() => {
    let u = db.prepare('SELECT * FROM users WHERE email = ?').get(acc.email);
    if (u) {
      db.prepare('UPDATE users SET password_hash = ?, is_active = 1, must_change_password = ?, updated_at = ? WHERE id = ?').run(hash, acc.mustChange ? 1 : 0, ts, u.id);
    } else {
      const id = Number(db.prepare(`INSERT INTO users (email, name, title, password_hash, is_active, must_change_password, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?)`).run(acc.email, acc.name, acc.title, hash, acc.mustChange ? 1 : 0, ts, ts).lastInsertRowid);
      u = { id };
      if (acc.role !== ADMIN_ROLE) {
        for (const section of ['notices', 'directory']) db.prepare("INSERT OR IGNORE INTO user_section_access (user_id, section, mode, set_by, set_at) VALUES (?, ?, 'grant', NULL, ?)").run(id, section, ts);
      }
    }
    db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)').run(u.id, role.id, ts);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(u.id);
    audit(null, 'user.password_reset', { actor, targetType: 'user', targetId: u.id, targetLabel: acc.email, details: { by: 'reset-accounts script' } });
  });
  console.log(`✓ ${acc.email}  ${acc.password}${acc.mustChange ? '  (change it at first sign-in)' : ''}`);
}
console.log('\nDone. Start the app again and sign in.');
