import { html, mount, $ } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { pageHeader, avatar, badge, toast, readForm, fmtDateTime } from '../lib/ui.js';
import { passwordHint } from './auth.js';
import { pushState, enablePush, disablePush, refreshBell } from '../lib/notifications.js';

export async function profileView(el, ctx) {
  const { user, access, sections } = ctx.me;

  mount(el, html`
    ${pageHeader('My profile', 'Your details, roles and access.')}
    <div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div class="space-y-6 lg:col-span-2">
        <section class="card">
          <div class="border-b border-slate-200 px-5 py-4"><h2 class="text-lg font-semibold text-slate-900">Personal details</h2></div>
          <form id="profile-form" class="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2" novalidate>
            <label class="block sm:col-span-2"><span class="label">Full name <span class="req">*</span></span><input name="name" class="input" value="${user.name}" required maxlength="120"></label>
            <label class="block"><span class="label">Job title <span class="opt">(optional)</span></span><input name="title" class="input" value="${user.title || ''}" maxlength="120"></label>
            <label class="block"><span class="label">Phone <span class="opt">(optional)</span></span><input name="phone" class="input" value="${user.phone || ''}" maxlength="40"></label>
            <label class="block sm:col-span-2"><span class="label">Email</span><input class="input" value="${user.email}" disabled>
              <span class="mt-1 block text-xs text-slate-500">Only an Institution Administrator can change your email address.</span></label>
            <div class="sm:col-span-2 flex justify-end"><button class="btn btn-primary" type="submit">Save changes</button></div>
          </form>
        </section>

        <section class="card">
          <div class="border-b border-slate-200 px-5 py-4"><h2 class="text-lg font-semibold text-slate-900">Change password</h2></div>
          <form id="password-form" class="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2" novalidate>
            <label class="block sm:col-span-2"><span class="label">Current password <span class="req">*</span></span><input type="password" name="currentPassword" autocomplete="current-password" class="input" required></label>
            <label class="block"><span class="label">New password <span class="req">*</span></span><input type="password" name="newPassword" autocomplete="new-password" class="input" required></label>
            <label class="block"><span class="label">Confirm new password <span class="req">*</span></span><input type="password" name="confirm" autocomplete="new-password" class="input" required></label>
            <p class="text-xs text-slate-500 sm:col-span-2">${passwordHint} Other devices will be signed out.</p>
            <div class="sm:col-span-2 flex justify-end"><button class="btn btn-secondary" type="submit">${icon('key', 'size-4')} Update password</button></div>
          </form>
        </section>

        <section class="card scroll-mt-24" id="notifications"></section>
      </div>

      <aside class="space-y-6">
        <section class="card p-5">
          <div class="flex items-center gap-4">
            ${avatar(user.name, 'size-14 text-lg')}
            <div class="min-w-0">
              <div class="truncate font-semibold">${user.name}</div>
              <div class="truncate text-sm text-slate-500">${user.title || 'No job title'}</div>
            </div>
          </div>
          <dl class="mt-5 space-y-2 text-sm">
            <div class="flex justify-between gap-4"><dt class="text-slate-500">Last sign-in</dt><dd>${fmtDateTime(user.lastLoginAt)}</dd></div>
            <div class="flex justify-between gap-4"><dt class="text-slate-500">Member since</dt><dd>${fmtDateTime(user.createdAt)}</dd></div>
          </dl>
        </section>
        <section class="card p-5">
          <h2 class="mb-3 text-base font-semibold text-slate-900">Roles</h2>
          <div class="flex flex-wrap gap-2">${access.roles.length ? access.roles.map((r) => badge(r.name, r.key === 'institution_admin' ? 'brand' : 'gray')) : html`<span class="text-sm text-slate-500">No roles assigned</span>`}</div>
          <h2 class="mt-5 mb-3 text-base font-semibold text-slate-900">Sections you can access</h2>
          <ul class="space-y-2 text-sm">${sections.map((s) => html`<li class="flex items-center gap-2 text-slate-700"><span class="text-emerald-600">${icon('check', 'size-4')}</span>${s.name}</li>`)}</ul>
        </section>
      </aside>
    </div>`);

  $('#profile-form', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const v = readForm(e.target);
      await api.patch('/me', { name: v.name, title: v.title, phone: v.phone });
      await ctx.refreshMe();
      toast('Profile updated.');
      ctx.navigate('/profile');
    } catch (err) { toast(err.message, 'error'); }
  });

  $('#password-form', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = readForm(e.target);
    try {
      if (v.newPassword !== v.confirm) throw new Error('The new passwords do not match.');
      await api.post('/auth/change-password', { currentPassword: v.currentPassword, newPassword: v.newPassword });
      e.target.reset();
      toast('Password updated.');
    } catch (err) { toast(err.message, 'error'); }
  });

  mountNotificationSettings($('#notifications', el));
  if (ctx.query.section === 'notifications') setTimeout(() => $('#notifications', el)?.scrollIntoView({ behavior: 'smooth' }), 100);
}

/** Which notifications this person gets, on which channels, and push on this device. */
async function mountNotificationSettings(box) {
  let data = await api.get('/notifications/prefs');
  let push = await pushState().catch(() => 'unsupported');
  const CH = { inapp: 'In the app', email: 'Email', push: 'Push' };

  const pushLine = () => ({
    on: html`<span class="text-emerald-700">${icon('check', 'size-4 inline -mt-0.5')} Push notifications are on for this device.</span>
             <button type="button" data-push="off" class="btn btn-secondary btn-sm">Turn off on this device</button>`,
    off: html`<span class="text-slate-600">Push notifications are off on this device.</span>
              <button type="button" data-push="on" class="btn btn-primary btn-sm">${icon('bell', 'size-3.5')} Turn on for this device</button>`,
    blocked: html`<span class="text-amber-700">Notifications are blocked for this site in your browser. Allow them in the browser's site settings, then reload.</span>`,
    unsupported: html`<span class="text-slate-500">${window.isSecureContext ? 'This browser does not support push notifications.' : 'Push notifications need a secure (https) address, such as your Tailscale address.'}
      On iPhone, add DUA Admin to your home screen first, then turn them on from there.</span>`,
  }[push]);

  const draw = () => mount(box, html`
    <div class="border-b border-slate-200 px-5 py-4">
      <h2 class="text-lg font-semibold text-slate-900">Notifications</h2>
      <p class="mt-0.5 text-sm text-slate-500">Choose how the app tells you about things that need your attention.</p>
    </div>
    <form class="p-5" id="notify-form">
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead><tr class="text-left text-xs font-semibold tracking-wide text-slate-500 uppercase">
            <th class="py-2 pr-4">Notify me when…</th>
            ${Object.entries(CH).map(([c, l]) => html`<th class="w-24 px-2 py-2 text-center">${l}</th>`)}
          </tr></thead>
          <tbody class="divide-y divide-slate-200">
            ${Object.entries(data.types).map(([t, label]) => html`
              <tr>
                <td class="py-3 pr-4 text-slate-800">${label}</td>
                ${Object.keys(CH).map((c) => html`<td class="px-2 py-3 text-center">
                  <input type="checkbox" class="checkbox" data-pref="${t}.${c}" ${c === 'email' && !data.emailAvailable ? 'disabled' : data.prefs[t][c] ? 'checked' : ''} aria-label="${label}: ${CH[c]}">
                </td>`)}
              </tr>`)}
          </tbody>
        </table>
      </div>
      ${data.emailAvailable ? '' : html`<p class="mt-3 text-xs text-slate-500">Email notifications are not available yet: the administrator hasn't set up an email server (SMTP).</p>`}
      <div class="mt-4 flex flex-col gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
        ${pushLine()}
      </div>
      ${data.pushDevices ? html`<p class="mt-2 text-xs text-slate-500">Push is on for ${data.pushDevices} device${data.pushDevices === 1 ? '' : 's'} in total.</p>` : ''}
      <div class="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" data-action="test-notify" class="btn btn-secondary">${icon('bell', 'size-4')} Send me a test</button>
        <button type="submit" class="btn btn-primary">Save preferences</button>
      </div>
    </form>`);

  draw();
  box.addEventListener('submit', async (e) => {
    e.preventDefault();
    const prefs = structuredClone(data.prefs);
    box.querySelectorAll('[data-pref]').forEach((c) => {
      const [t, ch] = c.dataset.pref.split('.');
      if (!c.disabled) prefs[t][ch] = c.checked;
    });
    try { data = await api.put('/notifications/prefs', { prefs }); draw(); toast('Notification preferences saved.'); }
    catch (err) { toast(err.message, 'error'); }
  });
  // Plain listeners on the section (draw() replaces its contents, not the section itself)
  const onClick = (sel, fn) => box.addEventListener('click', (e) => { const b = e.target.closest(sel); if (b && box.contains(b)) fn(e, b); });
  onClick('[data-push]', async (_e, b) => {
    b.disabled = true;
    try {
      if (b.dataset.push === 'on') { await enablePush(); toast('Push notifications turned on for this device.'); }
      else { await disablePush(); toast('Push notifications turned off for this device.'); }
    } catch (err) { toast(err.message, 'error'); }
    push = await pushState().catch(() => 'unsupported');
    data = await api.get('/notifications/prefs');
    draw();
  });
  onClick('[data-action=test-notify]', async () => {
    try { await api.post('/notifications/test'); toast('Test sent. Check the bell, and your email or device if those are on.'); setTimeout(refreshBell, 300); }
    catch (err) { toast(err.message, 'error'); }
  });
}
