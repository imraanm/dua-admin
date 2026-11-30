import { html, mount, $ } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { spinner, readForm } from '../lib/ui.js';

function authLayout(content) {
  return html`
    <div class="grid min-h-dvh lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <section class="relative hidden overflow-hidden bg-slate-900 lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div class="pointer-events-none absolute -top-32 -left-24 size-[28rem] rounded-full bg-brand-600/25 blur-3xl"></div>
        <div class="pointer-events-none absolute -right-24 -bottom-40 size-[30rem] rounded-full bg-sky-500/10 blur-3xl"></div>
        <div class="relative flex items-center gap-3">
          <img src="/icons/icon.svg" alt="" class="size-10">
          <span class="font-display text-lg font-semibold text-white">DUA Admin</span>
        </div>
        <div class="relative max-w-md">
          <h2 class="text-3xl leading-tight font-semibold tracking-tight text-white">Everything your institution runs on, in one place.</h2>
          <p class="mt-4 text-base leading-7 text-slate-300">Enrollment, notices and people, with access tailored to each role.</p>
          <ul class="mt-8 space-y-3 text-sm text-slate-300">
            ${[['enrollment', 'Track enrollment applications'], ['apps', 'Every admin app behind one sign-in'], ['admin', 'Role-based access and a full audit trail']].map(([i, t]) =>
              html`<li class="flex items-center gap-3"><span class="flex size-8 items-center justify-center rounded-lg bg-white/10 text-brand-300">${icon(i, 'size-4')}</span>${t}</li>`)}
          </ul>
        </div>
        <p class="relative text-xs text-slate-500">Installable on desktop and mobile.</p>
      </section>
      <section class="flex items-center justify-center px-4 py-12 sm:px-8">
        <div class="w-full max-w-sm">
          <div class="mb-8 flex items-center gap-3 lg:hidden">
            <img src="/icons/icon.svg" alt="" class="size-9">
            <span class="font-display text-lg font-semibold">DUA Admin</span>
          </div>
          ${content}
        </div>
      </section>
    </div>`;
}

const alertBox = (type, text) => {
  const c = { error: 'bg-rose-50 text-rose-700 border-rose-200', info: 'bg-sky-50 text-sky-800 border-sky-200', success: 'bg-emerald-50 text-emerald-800 border-emerald-200' }[type];
  return html`<div class="mb-5 rounded-lg px-3.5 py-3 text-sm border ${c}" role="alert">${text}</div>`;
};

/** Wires a form: disables the button and shows errors in [data-msg]. */
function handleForm(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', form);
    const label = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = String(spinner('size-4 text-white'));
    const msg = $('[data-msg]', form.parentElement);
    msg.innerHTML = '';
    try { await fn(readForm(form)); }
    catch (err) { msg.innerHTML = String(alertBox('error', err.message)); }
    finally { btn.disabled = false; btn.innerHTML = label; }
  });
}

const passwordHint = 'At least 8 characters, including a letter and a number.';

export function loginView(root, { query, flash, onSignedIn }) {
  document.title = 'Sign in · DUA Admin';
  mount(root, authLayout(html`
    <h1 class="text-2xl font-semibold tracking-tight">Sign in</h1>
    <p class="mt-1 mb-8 text-sm text-slate-500">Welcome back. Enter your details to continue.</p>
    <div data-msg>${flash ? alertBox(flash.type === 'error' ? 'error' : 'info', flash.text) : ''}</div>
    <form class="space-y-5" novalidate>
      <label class="block"><span class="label">Email</span>
        <input name="email" type="email" autocomplete="username" required autofocus class="input" placeholder="you@company.com"></label>
      <label class="block">
        <span class="mb-1.5 flex items-center justify-between"><span class="text-sm font-medium text-slate-700">Password</span>
          <a href="#/forgot" class="text-sm font-medium text-brand-700 hover:text-brand-800">Forgot password?</a></span>
        <input name="password" type="password" autocomplete="current-password" required class="input"></label>
      <button type="submit" class="btn btn-primary w-full py-2.5">Sign in</button>
    </form>`));
  $('[autofocus]', root)?.focus();
  handleForm($('form', root), async (v) => {
    await api.post('/auth/login', { email: v.email, password: v.password });
    await onSignedIn(query.next);
  });
}

export function forgotView(root) {
  document.title = 'Reset password · DUA Admin';
  mount(root, authLayout(html`
    <a href="#/login" class="mb-6 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">${icon('chevronLeft', 'size-4')} Back to sign in</a>
    <h1 class="text-2xl font-semibold tracking-tight">Forgot your password?</h1>
    <p class="mt-1 mb-8 text-sm text-slate-500">Enter your email and we will send you a link to choose a new one.</p>
    <div data-msg></div>
    <form class="space-y-5" novalidate>
      <label class="block"><span class="label">Email</span>
        <input name="email" type="email" autocomplete="email" required autofocus class="input" placeholder="you@company.com"></label>
      <button type="submit" class="btn btn-primary w-full py-2.5">Send reset link</button>
    </form>`));
  $('[autofocus]', root)?.focus();
  handleForm($('form', root), async (v) => {
    const r = await api.post('/auth/forgot', { email: v.email });
    mount($('form', root).parentElement, html`
      <div class="flex flex-col items-center text-center">
        <div class="mb-4 flex size-12 items-center justify-center rounded-full bg-brand-50 text-brand-600">${icon('mail', 'size-6')}</div>
        <h1 class="text-xl font-semibold">Check your email</h1>
        <p class="mt-2 text-sm text-slate-500">${r.message}</p>
        <a href="#/login" class="btn btn-secondary mt-6">Back to sign in</a>
      </div>`);
  });
}

export async function resetView(root, { query, navigate }) {
  document.title = 'Choose a new password · DUA Admin';
  let info;
  try { info = await api.get(`/auth/reset/${encodeURIComponent(query.token || '')}`); }
  catch (err) {
    return mount(root, authLayout(html`
      <h1 class="text-2xl font-semibold tracking-tight">Link expired</h1>
      <div class="mt-6">${alertBox('error', err.message)}</div>
      <a href="#/forgot" class="btn btn-primary w-full">Request a new link</a>`));
  }
  const invite = info.purpose === 'invite';
  mount(root, authLayout(html`
    <h1 class="text-2xl font-semibold tracking-tight">${invite ? 'Set up your account' : 'Choose a new password'}</h1>
    <p class="mt-1 mb-8 text-sm text-slate-500">${invite ? `Welcome, ${info.name}. ` : ''}Setting a password for <span class="font-medium text-slate-700">${info.email}</span>.</p>
    <div data-msg></div>
    <form class="space-y-5" novalidate>
      <label class="block"><span class="label">New password</span>
        <input name="password" type="password" autocomplete="new-password" required autofocus class="input">
        <span class="mt-1 block text-xs text-slate-500">${passwordHint}</span></label>
      <label class="block"><span class="label">Confirm password</span>
        <input name="confirm" type="password" autocomplete="new-password" required class="input"></label>
      <button type="submit" class="btn btn-primary w-full py-2.5">${invite ? 'Create password' : 'Update password'}</button>
    </form>`));
  $('[autofocus]', root)?.focus();
  handleForm($('form', root), async (v) => {
    if (v.password !== v.confirm) throw new Error('The passwords do not match.');
    await api.post('/auth/reset', { token: query.token, password: v.password });
    mount($('form', root).parentElement, html`
      <div class="flex flex-col items-center text-center">
        <div class="mb-4 flex size-12 items-center justify-center rounded-full bg-emerald-50 text-emerald-600">${icon('check', 'size-6')}</div>
        <h1 class="text-xl font-semibold">Password saved</h1>
        <p class="mt-2 text-sm text-slate-500">You can now sign in with your new password.</p>
        <button data-go class="btn btn-primary mt-6">Continue to sign in</button>
      </div>`);
    $('[data-go]', root).addEventListener('click', () => navigate('/login', { replace: true }));
  });
}

/** Forced password change (first sign-in or after an admin reset). */
export function changePasswordView(root, { me, onDone }) {
  document.title = 'Change password · DUA Admin';
  mount(root, authLayout(html`
    <div class="mb-6 flex size-11 items-center justify-center rounded-full bg-amber-50 text-amber-600">${icon('key', 'size-5')}</div>
    <h1 class="text-2xl font-semibold tracking-tight">Change your password</h1>
    <p class="mt-1 mb-8 text-sm text-slate-500">Hi ${me.user.name.split(' ')[0]}, you need to choose a new password before continuing.</p>
    <div data-msg></div>
    <form class="space-y-5" novalidate>
      <label class="block"><span class="label">Current (temporary) password</span>
        <input name="currentPassword" type="password" autocomplete="current-password" required autofocus class="input"></label>
      <label class="block"><span class="label">New password</span>
        <input name="newPassword" type="password" autocomplete="new-password" required class="input">
        <span class="mt-1 block text-xs text-slate-500">${passwordHint}</span></label>
      <label class="block"><span class="label">Confirm new password</span>
        <input name="confirm" type="password" autocomplete="new-password" required class="input"></label>
      <button type="submit" class="btn btn-primary w-full py-2.5">Save and continue</button>
      <button type="button" data-signout class="btn btn-ghost w-full">Sign out</button>
    </form>`));
  $('[autofocus]', root)?.focus();
  $('[data-signout]', root).addEventListener('click', async () => {
    const { signOut } = await import('../main.js');
    signOut();
  });
  handleForm($('form', root), async (v) => {
    if (v.newPassword !== v.confirm) throw new Error('The new passwords do not match.');
    await api.post('/auth/change-password', { currentPassword: v.currentPassword, newPassword: v.newPassword });
    await onDone();
  });
}

export { passwordHint };
