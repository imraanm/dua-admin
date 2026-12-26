/**
 * Notifications in the app: the bell in the top bar (with unread count and list),
 * polling for new ones, and turning push notifications on/off for this device.
 */
import { html, mount, $ } from './html.js';
import { api } from './api.js';
import { icon } from './icons.js';
import { toast, relTime, emptyState, spinner } from './ui.js';

const TYPE_ICON = { assigned: ['userPlus', 'text-brand-600 bg-brand-50'], due_soon: ['clock', 'text-amber-600 bg-amber-50'], due_today: ['calendar', 'text-amber-700 bg-amber-100'], overdue: ['alert', 'text-rose-600 bg-rose-50'] };

export const bellHtml = () => html`
  <div class="relative" id="bell-wrap">
    <button id="bell" class="relative rounded-full p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900" aria-haspopup="dialog" aria-expanded="false" aria-label="Notifications">
      ${icon('bell')}
      <span id="bell-count" hidden class="absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-bold text-white ring-2 ring-white"></span>
    </button>
    <div id="bell-panel" hidden class="absolute right-0 z-50 mt-2 w-[min(24rem,calc(100vw-2rem))] origin-top-right overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg"></div>
  </div>`;

let lastUnread = null;
let lastLatestId = null;
let timer = null;
let navigateFn = null;

function setBadge(n) {
  const el = $('#bell-count');
  if (!el) return;
  el.hidden = !n;
  el.textContent = n > 99 ? '99+' : String(n);
  $('#bell')?.setAttribute('aria-label', n ? `Notifications (${n} unread)` : 'Notifications');
}

/** Polls the unread count; shows a toast when something new arrives while the app is open. */
export async function refreshBell() {
  if (!$('#bell')) return;
  try {
    const { unread, latest } = await api.get('/notifications/unread');
    if (lastLatestId !== null && latest && latest.id > lastLatestId) toast(latest.title, 'info');
    lastUnread = unread;
    lastLatestId = latest ? Math.max(latest.id, lastLatestId ?? 0) : lastLatestId ?? 0;
    setBadge(unread);
  } catch { /* offline or signed out */ }
}

async function openPanel() {
  const panel = $('#bell-panel');
  mount(panel, html`<div class="flex justify-center p-8">${spinner()}</div>`);
  const { notifications, unread } = await api.get('/notifications');
  setBadge(unread);
  mount(panel, html`
    <div class="flex items-center justify-between border-b border-slate-200 px-4 py-3">
      <h2 class="text-sm font-semibold text-slate-900">Notifications</h2>
      ${unread ? html`<button type="button" data-n="read-all" class="text-xs font-medium text-brand-700 hover:text-brand-800">Mark all as read</button>` : ''}
    </div>
    <div class="max-h-[60vh] overflow-y-auto">
      ${notifications.length ? html`<ul class="divide-y divide-slate-100">
        ${notifications.map((n) => {
          const [ic, tone] = TYPE_ICON[n.type] || ['bell', 'text-slate-500 bg-slate-100'];
          return html`
          <li>
            <button type="button" data-n-open="${n.id}" data-link="${n.link || ''}" class="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-slate-50 ${n.read ? '' : 'bg-brand-50/40'}">
              <span class="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full ${tone}">${icon(ic, 'size-4')}</span>
              <span class="min-w-0 flex-1">
                <span class="block text-sm ${n.read ? 'text-slate-700' : 'font-medium text-slate-900'}">${n.title}</span>
                ${n.body ? html`<span class="mt-0.5 block text-xs text-slate-500">${n.body}</span>` : ''}
                <span class="mt-1 block text-xs text-slate-400">${relTime(n.createdAt)}</span>
              </span>
              ${n.read ? '' : html`<span class="mt-2 size-2 shrink-0 rounded-full bg-brand-600" aria-label="Unread"></span>`}
            </button>
          </li>`;
        })}
      </ul>` : emptyState('bell', 'No notifications yet', 'You will be told here when you are assigned to something or a due date is near.')}
    </div>
    <div class="border-t border-slate-200 px-4 py-2.5 text-right">
      <a href="#/profile?section=notifications" data-n="settings" class="text-xs font-medium text-brand-700 hover:text-brand-800">Notification settings</a>
    </div>`);
}

function closePanel() {
  const panel = $('#bell-panel');
  if (panel) panel.hidden = true;
  $('#bell')?.setAttribute('aria-expanded', 'false');
}

/** Wires the bell (call after the shell is mounted). */
export function initBell(navigate) {
  navigateFn = navigate;
  const bell = $('#bell');
  const panel = $('#bell-panel');
  bell.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!panel.hidden) return closePanel();
    panel.hidden = false;
    bell.setAttribute('aria-expanded', 'true');
    try { await openPanel(); } catch (err) { toast(err.message, 'error'); }
  });
  panel.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', closePanel);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePanel(); });
  // Plain delegation: openPanel() redraws the panel's contents, which would drop listeners added with on()
  panel.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-n], [data-n-open]');
    if (!b || !panel.contains(b)) return;
    if (b.dataset.n === 'read-all') { const r = await api.post('/notifications/read-all'); setBadge(r.unread); openPanel(); return; }
    if (b.dataset.n === 'settings') { closePanel(); return; }
    if (b.dataset.nOpen) {
      closePanel();
      try { const r = await api.post(`/notifications/${b.dataset.nOpen}/read`); setBadge(r.unread); } catch { /* ignore */ }
      const link = b.dataset.link;
      if (link?.startsWith('#/')) { if (location.hash === link) navigateFn(link.slice(1)); else location.hash = link; }
    }
  });
  clearInterval(timer);
  lastLatestId = null;
  refreshBell();
  timer = setInterval(refreshBell, 60e3);
}

export function stopBell() { clearInterval(timer); timer = null; lastLatestId = null; }

/* ---------- push on this device ---------- */

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;

function keyToBytes(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

/** 'on' | 'off' | 'blocked' | 'unsupported' */
export async function pushState() {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const reg = await navigator.serviceWorker.ready;
  return (await reg.pushManager.getSubscription()) ? 'on' : 'off';
}

export async function enablePush() {
  if (!pushSupported()) throw new Error('This browser or address does not support push notifications.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notifications were not allowed. You can allow them in your browser\'s site settings.');
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await api.get('/notifications/push/key');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(publicKey) });
  return api.post('/notifications/push/subscribe', { subscription: sub.toJSON() });
}

export async function disablePush() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return null;
  const endpoint = sub.endpoint;
  await sub.unsubscribe();
  return api.post('/notifications/push/unsubscribe', { endpoint });
}
