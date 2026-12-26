import { db } from './db.js';
import { ADMIN_ROLE, SECTIONS, GRANTABLE_SECTIONS, ALL_PERMISSIONS, PERMISSION_SECTION } from './catalog.js';

export function userRoles(userId) {
  return db.prepare(`
    SELECT r.id, r.key, r.name FROM roles r
    JOIN user_roles ur ON ur.role_id = r.id
    WHERE ur.user_id = ? ORDER BY r.name`).all(userId);
}

export function userOverrides(userId) {
  return db.prepare('SELECT section, mode, set_at AS setAt FROM user_section_access WHERE user_id = ?').all(userId);
}

/**
 * Effective access for a user:
 *  - Institution Administrators get everything (cannot be locked out by overrides).
 *  - Others: sections from roles, plus per-user grants, minus per-user revokes.
 *  - A permission only takes effect if the user can reach its section.
 */
export function computeAccess(userId) {
  const roles = userRoles(userId);
  const isAdmin = roles.some((r) => r.key === ADMIN_ROLE);
  const core = SECTIONS.filter((s) => s.core).map((s) => s.key);

  if (isAdmin) {
    return { isAdmin, roles, sections: [...core, ...GRANTABLE_SECTIONS], permissions: [...ALL_PERMISSIONS], sources: {} };
  }

  const roleIds = roles.map((r) => r.id);
  const sections = new Set();
  const perms = new Set();
  const sources = {}; // section -> 'role' | 'grant' | 'revoked'

  if (roleIds.length) {
    const ph = roleIds.map(() => '?').join(',');
    for (const { section } of db.prepare(`SELECT DISTINCT section FROM role_sections WHERE role_id IN (${ph})`).all(...roleIds)) {
      if (GRANTABLE_SECTIONS.includes(section)) { sections.add(section); sources[section] = 'role'; }
    }
    for (const { permission } of db.prepare(`SELECT DISTINCT permission FROM role_permissions WHERE role_id IN (${ph})`).all(...roleIds)) {
      if (PERMISSION_SECTION[permission]) perms.add(permission);
    }
  }

  for (const o of userOverrides(userId)) {
    if (!GRANTABLE_SECTIONS.includes(o.section)) continue;
    if (o.mode === 'grant') { sections.add(o.section); sources[o.section] = 'grant'; }
    else { sections.delete(o.section); sources[o.section] = 'revoked'; }
  }

  const permissions = [...perms].filter((p) => sections.has(PERMISSION_SECTION[p]));
  const ordered = SECTIONS.map((s) => s.key).filter((k) => core.includes(k) || sections.has(k));
  return { isAdmin, roles, sections: ordered, permissions, sources };
}
