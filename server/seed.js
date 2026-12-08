import { db, now, tx } from './db.js';
import { config } from './config.js';
import { ROLE_SEEDS, ADMIN_ROLE, ADMIN_ROLE_NAME, GRANTABLE_SECTIONS, ALL_PERMISSIONS } from './catalog.js';
import { hashPassword } from './security.js';
import { audit } from './audit.js';

/** Ensure the system role always exists and always carries the full catalog. */
function syncSystemRole() {
  let role = db.prepare('SELECT * FROM roles WHERE key = ?').get(ADMIN_ROLE);
  if (!role) {
    const s = ROLE_SEEDS.find((r) => r.key === ADMIN_ROLE);
    db.prepare('INSERT INTO roles (key, name, description, is_system, created_at) VALUES (?, ?, ?, 1, ?)').run(s.key, s.name, s.description, now());
    role = db.prepare('SELECT * FROM roles WHERE key = ?').get(ADMIN_ROLE);
  }
  db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(role.id);
  db.prepare('DELETE FROM role_sections WHERE role_id = ?').run(role.id);
  for (const p of ALL_PERMISSIONS) db.prepare('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)').run(role.id, p);
  for (const s of GRANTABLE_SECTIONS) db.prepare('INSERT INTO role_sections (role_id, section) VALUES (?, ?)').run(role.id, s);
}

db.exec('CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)');
const isMarked = (k) => !!db.prepare('SELECT 1 FROM app_meta WHERE key = ?').get(k);
const mark = (k) => db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(k, now());

function createRoleFromSeed(seedRole) {
  db.prepare('INSERT INTO roles (key, name, description, is_system, created_at) VALUES (?, ?, ?, 0, ?)').run(seedRole.key, seedRole.name, seedRole.description, now());
  const id = db.prepare('SELECT id FROM roles WHERE key = ?').get(seedRole.key).id;
  for (const p of seedRole.permissions) db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission) VALUES (?, ?)').run(id, p);
  for (const sec of seedRole.sections) db.prepare('INSERT OR IGNORE INTO role_sections (role_id, section) VALUES (?, ?)').run(id, sec);
  return id;
}

/**
 * Starter roles of sub-apps added after the first run are created once, on the next start.
 * Each is created only once: if an administrator later deletes it, it stays deleted.
 */
function seedNewAppRoles(fresh) {
  for (const r of ROLE_SEEDS.filter((x) => x.key !== ADMIN_ROLE)) {
    const k = `role-seeded:${r.key}`;
    if (isMarked(k)) continue;
    if (!fresh && !db.prepare('SELECT 1 FROM roles WHERE key = ? OR name = ?').get(r.key, r.name)) {
      const id = createRoleFromSeed(r);
      audit(null, 'role.create', { targetType: 'role', targetId: id, targetLabel: r.name, details: { description: r.description, sections: r.sections, permissions: r.permissions, upgrade: 'Starter role of a new section' } });
      console.log(`Added starter role: ${r.name}`);
    }
    mark(k);
  }
}

/*
 * One-time upgrades for existing databases: add { id, run() } entries here when a change needs to
 * adjust existing data (see Ifta Admin's seed.js for examples). Each runs once and is recorded in app_meta.
 */
const UPGRADES = [];

function runUpgrades(fresh, apps) {
  tx(() => seedNewAppRoles(fresh));
  for (const u of [...UPGRADES, ...apps.flatMap((a) => a.upgrades || [])]) {
    if (isMarked(`upgrade:${u.id}`)) continue;
    tx(() => { if (!fresh) u.run(); mark(`upgrade:${u.id}`); });
    if (!fresh) console.log(`Upgrade applied: ${u.id}`);
  }
}

export async function seed(apps) {
  tx(syncSystemRole);
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) return runUpgrades(false, apps);

  const adminHash = await hashPassword(config.adminPassword);
  const demoHash = config.seedDemo ? await hashPassword('Password123') : null;

  tx(() => {
    const ts = now();
    const roleId = {};
    for (const r of ROLE_SEEDS) {
      if (r.key !== ADMIN_ROLE) createRoleFromSeed(r);
      roleId[r.key] = db.prepare('SELECT id FROM roles WHERE key = ?').get(r.key).id;
    }

    const addUser = (email, name, title, phone, hash, mustChange, roleKey) => {
      const { lastInsertRowid } = db.prepare(`INSERT INTO users (email, name, title, phone, password_hash, is_active, must_change_password, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(email, name, title, phone, hash, mustChange ? 1 : 0, ts, ts);
      const id = Number(lastInsertRowid);
      db.prepare('INSERT INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)').run(id, roleId[roleKey], ts);
      audit(null, 'user.create', { targetType: 'user', targetId: id, targetLabel: `${name} <${email}>`, details: { seeded: true, role: ROLE_SEEDS.find((r) => r.key === roleKey).name } });
      return id;
    };

    const users = { admin: addUser(config.adminEmail, ADMIN_ROLE_NAME, ADMIN_ROLE_NAME, null, adminHash, !process.env.ADMIN_PASSWORD, ADMIN_ROLE) };

    if (config.seedDemo) {
      users.coordinator = addUser('coordinator@institution.local', 'Fatima Hendricks', 'Admissions Coordinator', '+27 21 555 0101', demoHash, false, 'application_coordinator');
      users.approver = addUser('approver@institution.local', 'Ebrahim Davids', 'Head of Admissions', '+27 21 555 0102', demoHash, false, 'approver');
      users.letters = addUser('letters@institution.local', 'Nadia Isaacs', 'Admissions Administrator', '+27 21 555 0103', demoHash, false, 'letter_generator');
      // They also get the Notice Board and Staff Directory, as individual grants (no role includes them)
      for (const uid of [users.coordinator, users.approver, users.letters]) {
        for (const section of ['notices', 'directory']) db.prepare("INSERT INTO user_section_access (user_id, section, mode, set_by, set_at) VALUES (?, ?, 'grant', NULL, ?)").run(uid, section, ts);
      }
      for (const app of [...apps].sort((a, b) => (a.seedOrder ?? a.order) - (b.seedOrder ?? b.order))) app.seed?.({ users });
    }
  });

  runUpgrades(true, apps);
  console.log(`\nFirst run: created ${ADMIN_ROLE_NAME} ${config.adminEmail}` +
    (process.env.ADMIN_PASSWORD ? '' : ` with password "${config.adminPassword}" (must be changed at first sign-in)`) +
    (config.seedDemo ? '\nDemo users (password "Password123"): coordinator@institution.local, approver@institution.local, letters@institution.local' : '') + '\n');
}
