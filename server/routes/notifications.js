import { Router } from 'express';
import { db, now } from '../db.js';
import { requireAuth, httpError, intParam } from '../middleware.js';
import { TYPES, CHANNELS, getPrefs, setPrefs, emailAvailable, vapidKeys, saveSubscription, removeSubscription, subscriptionCount, notify } from '../notify.js';

const router = Router();
router.use(requireAuth);

const shape = (n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, link: n.link, createdAt: n.created_at, read: !!n.read_at });
const unread = (userId) => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId).n;

router.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(req.user.id);
  res.json({ notifications: rows.map(shape), unread: unread(req.user.id) });
});

/** Cheap poll for the bell badge. */
router.get('/unread', (req, res) => {
  const latest = db.prepare('SELECT * FROM notifications WHERE user_id = ? AND read_at IS NULL ORDER BY id DESC LIMIT 1').get(req.user.id);
  res.json({ unread: unread(req.user.id), latest: latest ? shape(latest) : null });
});

router.post('/read-all', (req, res) => {
  db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(now(), req.user.id);
  res.json({ unread: 0 });
});

router.post('/:id/read', (req, res) => {
  db.prepare('UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?').run(now(), intParam(req.params.id), req.user.id);
  res.json({ unread: unread(req.user.id) });
});

router.delete('/', (req, res) => {
  db.prepare('DELETE FROM notifications WHERE user_id = ? AND read_at IS NOT NULL').run(req.user.id);
  res.json({ ok: true });
});

/* ---------- preferences ---------- */

const prefsResponse = (userId) => ({
  prefs: getPrefs(userId),
  types: TYPES,
  channels: CHANNELS,
  emailAvailable: emailAvailable(),
  pushDevices: subscriptionCount(userId),
});

router.get('/prefs', (req, res) => res.json(prefsResponse(req.user.id)));
router.put('/prefs', (req, res) => {
  setPrefs(req.user.id, req.body?.prefs || {});
  res.json(prefsResponse(req.user.id));
});

/* ---------- push ---------- */

router.get('/push/key', (_req, res) => res.json({ publicKey: vapidKeys().publicKey }));

router.post('/push/subscribe', (req, res) => {
  try { saveSubscription(req.user.id, req.body?.subscription, req.get('user-agent')); }
  catch (err) { throw httpError(400, err.message); }
  res.json({ ok: true, pushDevices: subscriptionCount(req.user.id) });
});

router.post('/push/unsubscribe', (req, res) => {
  removeSubscription(req.user.id, req.body?.endpoint);
  res.json({ ok: true, pushDevices: subscriptionCount(req.user.id) });
});

/** Sends a test notification to yourself on your chosen channels. */
router.post('/test', (req, res) => {
  notify(req.user.id, { type: 'system', title: 'Test notification', body: 'Notifications are working on this channel.', link: '#/profile' });
  res.json({ ok: true });
});

export default router;
