import { Router } from 'express';
import { db, now, tx } from '../db.js';
import { config } from '../config.js';
import { audit, userLabel } from '../audit.js';
import { sendMail } from '../mailer.js';
import { hashPassword, verifyPassword, burnPasswordCheck, passwordProblem, randomToken, sha256, createLimiter } from '../security.js';
import { createSession, destroySession, destroyUserSessions, requireAuth, httpError, email as emailField } from '../middleware.js';

const router = Router();
const loginLimiter = createLimiter({ max: 8, windowMs: 15 * 60e3 });
const forgotLimiter = createLimiter({ max: 5, windowMs: 60 * 60e3 });

router.post('/login', async (req, res) => {
  const { password } = req.body || {};
  let address;
  try { address = emailField(req.body?.email); } catch { throw httpError(400, 'Enter your email and password.'); }
  if (typeof password !== 'string' || !password) throw httpError(400, 'Enter your email and password.');

  const key = `${req.ip}|${address}`;
  if (loginLimiter.blocked(key)) throw httpError(429, 'Too many failed attempts. Please wait 15 minutes and try again.');

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(address);
  const ok = user ? await verifyPassword(password, user.password_hash) : await burnPasswordCheck(password);

  if (!ok) {
    loginLimiter.hit(key);
    audit(req, 'auth.login_failed', { targetType: 'user', targetId: user?.id, targetLabel: address, details: { reason: user ? 'bad_password' : 'unknown_email' } });
    throw httpError(401, 'Incorrect email or password.');
  }
  if (!user.is_active) {
    audit(req, 'auth.login_blocked', { targetType: 'user', targetId: user.id, targetLabel: userLabel(user), details: { reason: 'inactive' } });
    throw httpError(403, 'Your account has been deactivated. Please contact your Institution Administrator.', 'ACCOUNT_INACTIVE');
  }

  loginLimiter.reset(key);
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), user.id);
  createSession(res, req, user.id);
  res.json({ ok: true, mustChangePassword: !!user.must_change_password });
});

router.post('/logout', (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

/** Create a reset/invite token and email the link. Returns the link (for internal use only). */
export async function issueResetLink(user, purpose = 'reset') {
  const token = randomToken();
  const minutes = purpose === 'invite' ? config.inviteTokenHours * 60 : config.resetTokenMinutes;
  tx(() => {
    db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL').run(user.id);
    db.prepare('INSERT INTO password_resets (token_hash, user_id, purpose, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(token), user.id, purpose, now(), new Date(Date.now() + minutes * 60e3).toISOString());
  });
  const link = `${config.appUrl}/#/reset?token=${token}`;
  const text = purpose === 'invite'
    ? `Hello ${user.name},\n\nAn account has been created for you in ${config.appName}.\nSet your password using the link below (valid for ${config.inviteTokenHours} hours):\n\n${link}\n`
    : `Hello ${user.name},\n\nWe received a request to reset your ${config.appName} password.\nUse the link below to choose a new password (valid for ${config.resetTokenMinutes} minutes):\n\n${link}\n\nIf you did not request this, you can ignore this email.`;
  await sendMail({ to: user.email, subject: purpose === 'invite' ? `Welcome to ${config.appName}` : `${config.appName} password reset`, text });
  return link;
}

router.post('/forgot', async (req, res) => {
  let address;
  try { address = emailField(req.body?.email); } catch { throw httpError(400, 'Enter a valid email address.'); }
  if (forgotLimiter.blocked(req.ip)) throw httpError(429, 'Too many requests. Please try again later.');
  forgotLimiter.hit(req.ip);

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(address);
  // Inactive users may not reset their password; the response is the same either way.
  if (user && user.is_active) {
    await issueResetLink(user, 'reset');
    audit(req, 'auth.password_reset_requested', { actor: user, targetType: 'user', targetId: user.id, targetLabel: userLabel(user) });
  }
  res.json({ ok: true, message: 'If an active account exists for that email, a reset link has been sent.' });
});

router.get('/reset/:token', (req, res) => {
  const row = db.prepare(`SELECT pr.*, u.name, u.email, u.is_active FROM password_resets pr JOIN users u ON u.id = pr.user_id WHERE token_hash = ?`)
    .get(sha256(req.params.token));
  if (!row || row.used_at || new Date(row.expires_at) < new Date() || !row.is_active) throw httpError(400, 'This link is invalid or has expired.');
  res.json({ ok: true, email: row.email, name: row.name, purpose: row.purpose });
});

router.post('/reset', async (req, res) => {
  const { token, password } = req.body || {};
  if (typeof token !== 'string') throw httpError(400, 'This link is invalid or has expired.');
  const problem = passwordProblem(password);
  if (problem) throw httpError(400, problem);

  const row = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(sha256(token));
  const user = row && db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!row || row.used_at || new Date(row.expires_at) < new Date() || !user || !user.is_active) {
    throw httpError(400, 'This link is invalid or has expired.');
  }
  const hash = await hashPassword(password);
  tx(() => {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?').run(hash, now(), user.id);
    db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(now(), row.token_hash);
    destroyUserSessions(user.id);
  });
  audit(req, row.purpose === 'invite' ? 'auth.invite_accepted' : 'auth.password_reset', { actor: user, targetType: 'user', targetId: user.id, targetLabel: userLabel(user) });
  res.json({ ok: true });
});

router.post('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!(await verifyPassword(String(currentPassword || ''), req.user.password_hash))) throw httpError(400, 'Your current password is incorrect.');
  const problem = passwordProblem(newPassword);
  if (problem) throw httpError(400, problem);
  if (newPassword === currentPassword) throw httpError(400, 'Choose a password different from your current one.');
  const hash = await hashPassword(newPassword);
  tx(() => {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?').run(hash, now(), req.user.id);
    destroyUserSessions(req.user.id, req.sessionHash); // sign out other devices
  });
  audit(req, 'auth.password_changed', { targetType: 'user', targetId: req.user.id, targetLabel: userLabel(req.user) });
  res.json({ ok: true });
});

export default router;
