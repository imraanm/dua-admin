import './lib/motion.js';
import { html, mount, $, on } from './lib/html.js';
import { api, onAuthLost } from './lib/api.js';
import { icon } from './lib/icons.js';
import { toast, loading, errorBox, avatar, emptyState } from './lib/ui.js';
import { clientApps } from './apps/index.js';
import { loginView, forgotView, resetView, changePasswordView } from './views/auth.js';
import { dashboardView } from './views/dashboard.js';
import { profileView } from './views/profile.js';
import { bellHtml, initBell, refreshBell, stopBell } from './lib/notifications.js';

const root = document.getElementById('app');
const state = { me: null, shellMounted: false, flash: null };

/* ---------- routing ---------- */

export function navigate(path, { replace = false } = {}) {
  const hash = `#${path}`;
  if (location.hash === hash) return route();
  if (replace) { history.replaceState(null, '', hash); route(); }
  else location.hash = hash;
}

function parseHash() {
  const h = location.hash.slice(1) || '/';
  const [path, qs = ''] = h.split('?');
  return { path: path || '/', query: Object.fromEntries(new URLSearchParams(qs)) };
}

async function loadMe() {
  try { state.me = await api.get('/me'); }
  catch (err) { if (err.status === 401 || err.status === 403) state.me = null; else throw err; }
  return state.me;
}

const can = (perm) => !!state.me?.access.permissions.includes(perm);
const hasSection = (key) => !!state.me?.access.sections.includes(key);

let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  const { path, query } = parseHash();
  closeMobileNav();

  const publicViews = { '/login': loginView, '/forgot': forgotView, '/reset': resetView };
  if (publicViews[path]) {
    if (path === '/login' && state.me) return navigate('/', { replace: true });
    state.shellMounted = false;
    const flash = state.flash; state.flash = null;
    return publicViews[path](root, { query, navigate, flash, onSignedIn: afterSignIn });
  }

  // Refresh identity + access on every navigation so revoked access and
  // deactivated accounts take effect immediately.
  try { await loadMe(); }
  catch (err) { if (!state.me) return mount(root, html`<div class="p-8">${errorBox(err.message)}</div>`); }
  if (seq !== routeSeq) return;
  if (!state.me) return navigate(`/login${path !== '/' ? `?next=${encodeURIComponent(path)}` : ''}`, { replace: true });

  if (state.me.user.mustChangePassword) {
    state.shellMounted = false;
    return changePasswordView(root, { forced: true, me: state.me, navigate, onDone: async () => { await loadMe(); navigate('/', { replace: true }); } });
  }

  mountShell();
  const main = $('#main');
  const segments = path.split('/').filter(Boolean);
  let sectionKey = 'dashboard';
  const ctx = {
    me: state.me, can, hasSection, query, navigate, refreshMe: loadMe,
    setTitle: (t) => { document.title = t ? `${t} · DUA Admin` : 'DUA Admin'; },
  };

  mount(main, loading());
  try {
    if (segments.length === 0) {
      ctx.setTitle('Dashboard');
      await dashboardView(main, ctx);
    } else if (segments[0] === 'profile') {
      sectionKey = null;
      ctx.setTitle('My profile');
      await profileView(main, ctx);
    } else if (segments[0] === 'app' && segments[1]) {
      sectionKey = segments[1];
      const mod = clientApps[sectionKey];
      const meta = state.me.sections.find((s) => s.key === sectionKey);
      if (!mod) mount(main, emptyState('apps', 'Page not found', 'That section does not exist.'));
      else if (!meta) mount(main, emptyState('lock', 'No access', 'You do not have access to this section. Ask your Institution Administrator if you need it.', html`<a href="#/" class="btn btn-secondary">Back to dashboard</a>`));
      else {
        ctx.setTitle(meta.name);
        await mod.render(main, { ...ctx, section: meta, path: segments.slice(2) });
      }
    } else {
      mount(main, emptyState('apps', 'Page not found', 'The page you were looking for does not exist.', html`<a href="#/" class="btn btn-secondary">Back to dashboard</a>`));
    }
  } catch (err) {
    if (err.status !== 401) mount(main, errorBox(err.message));
  }
  setActiveNav(sectionKey);
  refreshBell();
  main.focus({ preventScroll: true });
}

async function afterSignIn(next) {
  await loadMe();
  navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true });
}

export async function signOut() {
  stopBell();
  try { await api.post('/auth/logout'); } catch { /* ignore */ }
  state.me = null;
  state.flash = { type: 'info', text: 'You have been signed out.' };
  navigate('/login', { replace: true });
}

onAuthLost((err) => {
  if (err.code === 'PASSWORD_CHANGE_REQUIRED') return route();
  stopBell();
  const wasSignedIn = !!state.me;
  state.me = null;
  state.flash = err.code === 'ACCOUNT_INACTIVE'
    ? { type: 'error', text: 'Your account has been deactivated. Please contact your Institution Administrator.' }
    : wasSignedIn ? { type: 'info', text: 'Your session has ended. Please sign in again.' } : null;
  navigate('/login', { replace: true });
});

/* ---------- shell ---------- */

function navItems() {
  return state.me.sections.map((s) => html`
    <a href="${s.key === 'dashboard' ? '#/' : `#/app/${s.key}`}" class="nav-link" data-nav="${s.key}">
      ${icon(clientApps[s.key]?.icon || (s.key === 'dashboard' ? 'home' : 'apps'), 'size-5 text-slate-400')}
      <span class="truncate">${s.name}</span>
    </a>`);
}

function mountShell() {
  const { user, access } = state.me;
  if (state.shellMounted && $('#main')) {
    // Re-render the parts that depend on access (sections may have been granted/revoked)
    mount($('#nav'), navItems());
    mount($('#user-chip'), userChip());
    return;
  }
  state.shellMounted = true;
  mount(root, html`
    <div class="min-h-dvh lg:flex">
      <div id="nav-backdrop" class="fixed inset-0 z-40 hidden bg-slate-900/50 lg:hidden"></div>
      <aside id="sidebar" class="fixed inset-y-0 left-0 z-50 flex w-72 -translate-x-full flex-col bg-slate-900 transition-transform duration-200 lg:sticky lg:top-0 lg:h-dvh lg:w-64 lg:translate-x-0">
        <div class="flex h-16 shrink-0 items-center gap-3 px-5">
          <img src="/icons/icon.svg" alt="" class="size-8">
          <div class="leading-tight">
            <div class="font-display text-sm font-semibold text-white">DUA Admin</div>
            <div class="text-xs text-slate-400">Workspace</div>
          </div>
          <button id="nav-close" class="btn btn-ghost ml-auto p-1.5 text-slate-400 hover:bg-white/10 hover:text-white lg:hidden" aria-label="Close menu">${icon('x')}</button>
        </div>
        <nav id="nav" class="flex-1 space-y-1 overflow-y-auto px-3 py-4" aria-label="Sections">${navItems()}</nav>
        <div id="user-chip" class="border-t border-white/10 p-3">${userChip()}</div>
      </aside>

      <div class="flex min-w-0 flex-1 flex-col">
        <header class="sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-slate-200 bg-white/80 px-4 backdrop-blur sm:px-6 lg:px-8">
          <button id="nav-open" class="btn btn-ghost -ml-2 p-2 lg:hidden" aria-label="Open menu">${icon('menu')}</button>
          <div id="offline" hidden class="badge bg-amber-100 text-amber-800">${icon('wifiOff', 'size-3.5')} Offline</div>
          <div class="ml-auto flex items-center gap-2">
            <button id="install" hidden class="btn btn-secondary btn-sm">${icon('installApp', 'size-4')} Install app</button>
            ${bellHtml()}
            <div class="relative">
              <button id="menu-btn" class="flex items-center gap-2 rounded-full p-1 pr-2 hover:bg-slate-100" aria-haspopup="menu" aria-expanded="false">
                ${avatar(user.name, 'size-8 text-xs')}
                <span class="hidden text-sm font-medium text-slate-700 sm:block">${user.name.split(' ')[0]}</span>
                ${icon('chevronDown', 'size-4 text-slate-400')}
              </button>
              <div id="menu" hidden role="menu" class="absolute right-0 mt-2 w-60 origin-top-right rounded-xl bg-white p-1.5 shadow-lg border border-slate-200">
                <div class="px-3 py-2">
                  <div class="truncate text-sm font-medium text-slate-900">${user.name}</div>
                  <div class="truncate text-xs text-slate-500">${user.email}</div>
                </div>
                <div class="my-1 h-px bg-slate-100"></div>
                <a href="#/profile" role="menuitem" class="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-slate-700 hover:bg-slate-50">${icon('user', 'size-4 text-slate-400')} My profile</a>
                <button data-action="signout" role="menuitem" class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-slate-700 hover:bg-slate-50">${icon('logout', 'size-4 text-slate-400')} Sign out</button>
              </div>
            </div>
          </div>
        </header>
        <main id="main" tabindex="-1" class="mx-auto w-full max-w-7xl flex-1 px-4 py-6 outline-none sm:px-6 lg:px-8 lg:py-8"></main>
      </div>
    </div>`);

  $('#nav-open').addEventListener('click', openMobileNav);
  $('#nav-close').addEventListener('click', closeMobileNav);
  $('#nav-backdrop').addEventListener('click', closeMobileNav);
  const menuBtn = $('#menu-btn');
  const menu = $('#menu');
  menuBtn.addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; menuBtn.setAttribute('aria-expanded', String(!menu.hidden)); });
  document.addEventListener('click', () => { if (menu) menu.hidden = true; });
  on(root, 'click', '[data-action=signout]', () => signOut());
  updateOnline();
  updateInstallButton();
  initBell(navigate);
  void access;
}

function userChip() {
  const { user, access } = state.me;
  const roleNames = access.roles.map((r) => r.name).join(', ') || 'No role';
  return html`
    <a href="#/profile" class="flex items-center gap-3 rounded-lg p-2 hover:bg-white/5">
      ${avatar(user.name, 'size-9 text-sm')}
      <div class="min-w-0 leading-tight">
        <div class="truncate text-sm font-medium text-white">${user.name}</div>
        <div class="truncate text-xs text-slate-400">${roleNames}</div>
      </div>
    </a>`;
}

function setActiveNav(key) {
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.dataset.nav === key) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

function openMobileNav() {
  $('#sidebar')?.classList.remove('-translate-x-full');
  $('#nav-backdrop')?.classList.remove('hidden');
}
function closeMobileNav() {
  $('#sidebar')?.classList.add('-translate-x-full');
  $('#nav-backdrop')?.classList.add('hidden');
}

/* ---------- PWA: offline indicator, install prompt, service worker ---------- */

function updateOnline() {
  const el = $('#offline');
  if (el) el.hidden = navigator.onLine;
}
window.addEventListener('online', () => { updateOnline(); toast('Back online.', 'info'); });
window.addEventListener('offline', updateOnline);

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; updateInstallButton(); });
window.addEventListener('appinstalled', () => { installPrompt = null; updateInstallButton(); toast('DUA Admin installed.'); });
function updateInstallButton() {
  const btn = $('#install');
  if (!btn) return;
  btn.hidden = !installPrompt;
  btn.onclick = async () => { if (!installPrompt) return; installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; updateInstallButton(); };
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

// Re-check access when the app comes back to the foreground
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.me) return;
  const before = JSON.stringify(state.me.access);
  try { await loadMe(); } catch { return; }
  if (!state.me) return;
  if (JSON.stringify(state.me.access) !== before) route();
});

window.addEventListener('hashchange', route);
route();
