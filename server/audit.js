import { db, now } from './db.js';

const insert = () => db.prepare(`
  INSERT INTO audit_log (at, actor_id, actor_label, action, target_type, target_id, target_label, details, ip)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

/**
 * Write an audit entry.
 * @param req     Express request (actor + ip are taken from it), or null for system events
 * @param action  dotted action name, e.g. "user.create"
 */
export function audit(req, action, { targetType = null, targetId = null, targetLabel = null, details = null, actor = null } = {}) {
  const who = actor || req?.user || null;
  insert().run(
    now(),
    who?.id ?? null,
    who ? `${who.name} <${who.email}>` : 'System',
    action,
    targetType,
    targetId == null ? null : String(targetId),
    targetLabel,
    details == null ? null : JSON.stringify(details),
    req?.ip ?? null,
  );
}

export const userLabel = (u) => (u ? `${u.name} <${u.email}>` : null);
