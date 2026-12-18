import { html, mount, $, on } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { expand, expandNew, toggleOnClick, collapseExpanded } from '../lib/ui.js';
import { pageHeader, badge, statusBadge, avatar, fmtDateTime, relTime, emptyState, confirmDialog, toast, options, errorBox } from '../lib/ui.js';
import { passwordHint } from '../views/auth.js';

/* ---------- audit vocabulary (also used by the dashboard) ---------- */

const ACTIONS = {
  'user.create': 'User created',
  'user.update': 'User edited',
  'user.delete': 'User deleted',
  'user.activate': 'User activated',
  'user.deactivate': 'User deactivated',
  'user.role_add': 'Role assigned',
  'user.role_remove': 'Role removed',
  'user.section_grant': 'Section access granted',
  'user.section_revoke': 'Section access revoked',
  'user.section_reset': 'Section access reset to role default',
  'user.password_reset': 'Password reset by admin',
  'role.create': 'Role created',
  'role.update': 'Role permissions changed',
  'role.delete': 'Role deleted',
  'auth.login_failed': 'Failed sign-in',
  'auth.login_blocked': 'Sign-in blocked (inactive)',
  'auth.password_reset_requested': 'Password reset requested',
  'auth.password_reset': 'Password reset via link',
  'auth.invite_accepted': 'Invitation accepted',
  'auth.password_changed': 'Password changed',
  'audit.export': 'Audit log exported',
  'audit.purge': 'Log entries removed',
  'enrollment.create': 'Enrollment application logged',
  'enrollment.update': 'Enrollment application edited',
  'enrollment.delete': 'Enrollment application deleted',
  'enrollment.verified': 'Application verified and sent for approval',
  'enrollment.verification_failed': 'Application failed verification',
  'enrollment.approved': 'Application approved',
  'enrollment.rejected': 'Application rejected',
  'enrollment.letter_upload': 'ATII letter uploaded',
  'enrollment.pack_sent': 'Application pack sent',
  'enrollment.returned': 'Application sent back to coordinators',
  'enrollment.visa': 'Visa status or arrival date updated',
  'enrollment.visa_document': 'Visa document added',
  'enrollment.applicant_stopped': 'Applicant stopped the follow-up emails',
  'enrollment.arrived': 'Student marked as arrived',
  'enrollment.document_unclear': 'ID or passport copy is unclear',
  'enrollment.document_mismatch': 'ID or passport copy may not match the form',
  'enrollment.mail_attention': 'Application email needs attention',
  'enrollment.mail_dismissed': 'Application email dismissed',
  'enrollment.settings': 'Enrollment settings changed',
  'enrollment.check_add': 'Verification check added',
  'enrollment.check_update': 'Verification check changed',
  'enrollment.pack_document_add': 'Pack document added',
  'enrollment.pack_document_remove': 'Pack document removed',
};
export const describeAction = (a) => ACTIONS[a] || a;

const actionTone = (a) =>
  /delete|revoke|deactivate|failed|blocked|remove/.test(a) ? 'red'
    : /create|grant|activate|role_add/.test(a) ? 'green'
      : a.startsWith('auth.') ? 'gray' : 'blue';

/** "Name <email>" -> name on one line, email below */
const who = (label) => {
  const m = /^(.*) <(.*)>$/.exec(label || '');
  return m ? html`<div class="truncate">${m[1]}</div><div class="truncate text-xs text-slate-400">${m[2]}</div>` : html`<div class="truncate">${label || '—'}</div>`;
};

const v = (x) => (x == null || x === '' ? '—' : Array.isArray(x) ? x.join(', ') || '—' : typeof x === 'object' ? JSON.stringify(x) : String(x));

function describeDetails(e) {
  const d = e.details;
  if (!d) return '';
  const parts = [];
  if (d.changes) parts.push(...Object.entries(d.changes).map(([k, c]) => (k === 'members'
    ? [c.added?.length ? `Members added: ${c.added.join(', ')}` : '', c.removed?.length ? `Members removed: ${c.removed.join(', ')}` : ''].filter(Boolean).join(' · ')
    : `${k}: ${v(c.from)} → ${v(c.to)}`)));
  if (e.action === 'enrollment.create' || e.action === 'enrollment.delete') parts.push(`${d.applicationNumber || d.reference} · ${d.applicantName} · Received ${d.receivedOn}${d.status ? ` · Status ${d.status}` : ''}`);
  if (/^enrollment\.(verified|verification_failed|approved|rejected|returned|pack_sent)$/.test(e.action)) parts.push([d.applicationNumber && `Number ${d.applicationNumber}`, d.failed?.length && `Not fine: ${d.failed.join(', ')}`, d.reference && `ATII reference ${d.reference}`, (d.note || d.comment || d.reason) && `“${d.note || d.comment || d.reason}”`].filter(Boolean).join(' · '));
  if (e.action === 'audit.purge') parts.push(`${d.removed} ${d.what?.toLowerCase()} removed`);
  if (d.self) parts.push('(own profile)');
  if (d.role && typeof d.role === 'string' && e.action !== 'user.create') parts.push(`Role: ${d.role}`);
  if (d.section) parts.push(`${d.section}: ${d.previous} → ${d.now}`);
  if (d.permissionsGranted) parts.push(`Permissions granted: ${d.permissionsGranted.join(', ')}`);
  if (d.permissionsRevoked) parts.push(`Permissions revoked: ${d.permissionsRevoked.join(', ')}`);
  if (d.sectionsGranted) parts.push(`Sections granted: ${d.sectionsGranted.join(', ')}`);
  if (d.sectionsRevoked) parts.push(`Sections revoked: ${d.sectionsRevoked.join(', ')}`);
  if (d.name && typeof d.name === 'object') parts.push(`Name: ${d.name.from} → ${d.name.to}`);
  if (e.action === 'user.create') parts.push(d.seeded ? `Seeded with role ${d.role}` : `Roles: ${v(d.roles)} · ${d.setup}${d.isActive === false ? ' · inactive' : ''}`);
  if (e.action === 'user.delete') parts.push(`Roles at deletion: ${v(d.roles)}`);
  if (e.action === 'role.create' || e.action === 'role.delete') parts.push(`Sections: ${v(d.sections)} · Permissions: ${v(d.permissions)}${d.usersAffected != null ? ` · Users affected: ${d.usersAffected}` : ''}`);
  if (d.upgrade) parts.push(d.upgrade);
  if (d.method) parts.push(`Method: ${d.method}`);
  if (d.reason) parts.push(`Reason: ${String(d.reason).replace('_', ' ')}`);
  if (d.rows != null) parts.push(`${d.rows} rows`);
  return parts.join(' · ');
}

/* ---------- module ---------- */

let catalogCache = null;
const loadCatalog = async () => (catalogCache ||= await api.get('/admin/catalog'));

export default {
  icon: 'admin',
  async render(el, ctx) {
    const tabs = [
      { key: 'users', label: 'Users', icon: 'directory', allowed: ctx.can('users.view') },
      { key: 'roles', label: 'Roles & permissions', icon: 'shieldUser', allowed: ['users.view', 'roles.assign', 'roles.manage'].some(ctx.can) },
      { key: 'audit', label: 'Audit log', icon: 'list', allowed: ctx.can('audit.view') },
    ].filter((t) => t.allowed);

    const [tab, id] = ctx.path;
    if (!tab) {
      if (tabs.length) return ctx.navigate(`/app/admin/${tabs[0].key}`, { replace: true });
      return mount(el, emptyState('lock', 'Nothing to manage', 'Your role does not include any administration permissions.'));
    }
    const current = tabs.find((t) => t.key === tab);
    if (!current) return mount(el, emptyState('lock', 'No permission', 'You do not have permission to view this page.'));

    await loadCatalog();
    if (tab === 'users' && id) return userDetail(el, ctx, Number(id), tabs);
    const body = await { users: usersList, roles: rolesView, audit: auditView }[tab](ctx);
    mount(el, html`
      ${pageHeader('Administration', 'Users, roles, access and the audit trail.', body.actions)}
      <nav class="mb-6 flex gap-6 overflow-x-auto border-b border-slate-200" aria-label="Administration">
        ${tabs.map((t) => html`<a href="#/app/admin/${t.key}" class="tab" ${t.key === tab ? html`aria-current="page"` : ''}>${icon(t.icon, 'size-4')} ${t.label}</a>`)}
      </nav>
      <div id="admin-body">${body.html}</div>`);
    body.bind?.(el);
  },
};

/* ---------- users list ---------- */

async function usersList(ctx) {
  const [{ users }, { roles }] = await Promise.all([api.get('/admin/users'), api.get('/admin/roles')]);
  const q = ctx.query;

  const draw = (root) => {
    const s = ($('#u-q', root)?.value || '').trim().toLowerCase();
    const status = $('#u-status', root)?.value || '';
    const role = $('#u-role', root)?.value || '';
    const list = users.filter((u) =>
      (!s || [u.name, u.email, u.title].some((x) => x?.toLowerCase().includes(s))) &&
      (!status || (status === 'active') === u.isActive) &&
      (!role || u.roles.some((r) => String(r.id) === role)));
    mount($('#u-rows', root), list.length ? list.map((u) => html`
      <tr class="cursor-pointer hover:bg-slate-50" data-open="${u.id}">
        <td><div class="flex items-center gap-3">${avatar(u.name)}<div class="min-w-0"><div class="truncate font-medium text-slate-900">${u.name}</div><div class="truncate text-xs text-slate-500">${u.email}</div></div></div></td>
        <td class="hidden md:table-cell"><div class="flex flex-wrap gap-1">${u.roles.length ? u.roles.map((r) => badge(r.name, r.key === 'institution_admin' ? 'brand' : 'gray')) : html`<span class="text-xs text-slate-400">No role</span>`}</div></td>
        <td>${u.isActive ? statusBadge('Active', 'green') : statusBadge('Inactive', 'red')}</td>
        <td class="hidden text-slate-500 lg:table-cell">${relTime(u.lastLoginAt)}</td>
        <td class="w-8 text-slate-400">${icon('chevronRight', 'size-4')}</td>
      </tr>`) : html`<tr><td colspan="5">${emptyState('search', 'No users match these filters')}</td></tr>`);
    $('#u-count', root).textContent = `${list.length} of ${users.length} users`;
  };

  return {
    actions: ctx.can('users.create') ? html`<button data-action="add-user" class="btn btn-primary">${icon('userPlus', 'size-4')} Add user</button>` : '',
    html: html`
      <div class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
        <div class="relative flex-1 sm:max-w-xs">
          <span class="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-400">${icon('search', 'size-4')}</span>
          <input id="u-q" type="search" class="input pl-9" placeholder="Search users" value="${q.q || ''}">
        </div>
        <select id="u-status" class="input sm:w-40">${options([['', 'All statuses'], ['active', 'Active'], ['inactive', 'Inactive']], q.status)}</select>
        <select id="u-role" class="input sm:w-48">${options([['', 'All roles'], ...roles.map((r) => [r.id, r.name])], q.role)}</select>
        <span id="u-count" class="text-sm text-slate-500 sm:ml-auto"></span>
      </div>
      <div id="new-slot"></div>
      <div class="card overflow-x-auto">
        <table class="table-base">
          <thead class="bg-slate-50/80"><tr><th>User</th><th class="hidden md:table-cell">Roles</th><th>Status</th><th class="hidden lg:table-cell">Last sign-in</th><th></th></tr></thead>
          <tbody id="u-rows" class="divide-y divide-slate-200"></tbody>
        </table>
      </div>`,
    bind(root) {
      draw(root);
      ['#u-q', '#u-status', '#u-role'].forEach((sel) => $(sel, root).addEventListener('input', () => draw(root)));
      on(root, 'click', '[data-open]', (_e, tr) => ctx.navigate(`/app/admin/users/${tr.dataset.open}`));
      on(root, 'click', '[data-action=add-user]', () => addUser(ctx, roles, $('#new-slot', root)));
    },
  };
}

function roleCheckboxes(ctx, roles, selected = []) {
  const assignable = roles.filter((r) => r.key !== 'institution_admin' || ctx.me.access.isAdmin);
  return html`
    <fieldset>
      <legend class="label">Roles</legend>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        ${assignable.map((r) => html`
          <label class="flex cursor-pointer items-start gap-3 rounded-lg p-3 border border-slate-200 hover:bg-slate-50 has-[:checked]:bg-brand-50/60 has-[:checked]:border-brand-300">
            <input type="checkbox" class="checkbox mt-0.5" name="roleIds" value="${r.id}" data-multi ${selected.includes(r.id) ? 'checked' : ''}>
            <span><span class="block text-sm font-medium">${r.name}</span><span class="block text-xs text-slate-500">${r.description || ''}</span></span>
          </label>`)}
      </div>
    </fieldset>`;
}

async function addUser(ctx, roles, slot) {
  const staff = null; // no role pre-selected
  const result = await expandNew(slot, {
    title: 'Add user',
    submitLabel: 'Create user',
    body: html`
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label class="block sm:col-span-2"><span class="label">Full name <span class="req">*</span></span><input name="name" class="input" required autofocus maxlength="120"></label>
        <label class="block sm:col-span-2"><span class="label">Email <span class="req">*</span></span><input name="email" type="email" class="input" required maxlength="254"></label>
        <label class="block"><span class="label">Job title <span class="opt">(optional)</span></span><input name="title" class="input" maxlength="120"></label>
        <label class="block"><span class="label">Phone <span class="opt">(optional)</span></span><input name="phone" class="input" maxlength="40"></label>
      </div>
      ${ctx.can('roles.assign') ? roleCheckboxes(ctx, roles, staff ? [staff.id] : []) : ''}
      <fieldset>
        <legend class="label">How will they sign in?</legend>
        <div class="space-y-2">
          <label class="flex items-start gap-3 text-sm"><input type="radio" name="setup" value="invite" class="mt-0.5 accent-brand-600" checked>
            <span><span class="font-medium">Email an invitation link</span><span class="block text-xs text-slate-500">They choose their own password.</span></span></label>
          <label class="flex items-start gap-3 text-sm"><input type="radio" name="setup" value="password" class="mt-0.5 accent-brand-600">
            <span><span class="font-medium">Set a temporary password</span><span class="block text-xs text-slate-500">They must change it when they first sign in.</span></span></label>
          <input name="password" type="text" class="input" placeholder="Temporary password" autocomplete="off" hidden>
        </div>
      </fieldset>
      <label class="flex items-center gap-2 text-sm"><input type="checkbox" name="isActive" class="checkbox" checked> Account is active</label>`,
    onMount(form) {
      const pw = form.elements.password;
      form.addEventListener('change', () => { pw.hidden = form.elements.setup.value !== 'password'; });
    },
    onSubmit: (f) => api.post('/admin/users', {
      name: f.name, email: f.email, title: f.title, phone: f.phone, isActive: f.isActive,
      roleIds: (f.roleIds || []).map(Number),
      password: f.setup === 'password' ? f.password : undefined,
    }),
  });
  if (result?.user) {
    toast(result.mail === 'invite' ? `User created. An invitation was sent to ${result.user.email}.` : 'User created.');
    ctx.navigate(`/app/admin/users/${result.user.id}`);
  }
}

/* ---------- user detail ---------- */

async function userDetail(el, ctx, id, tabs) {
  let user, roles, activity = null;
  try {
    [{ user }, { roles }] = await Promise.all([api.get(`/admin/users/${id}`), api.get('/admin/roles')]);
    if (ctx.can('audit.view')) activity = (await api.get(`/admin/audit?targetType=user&targetId=${id}&pageSize=15`)).entries;
  } catch (err) {
    return mount(el, html`<a href="#/app/admin/users" class="mb-4 inline-flex items-center gap-1 text-sm text-slate-500">${icon('chevronLeft', 'size-4')} Users</a>${errorBox(err.message)}`);
  }
  const catalog = catalogCache;
  const self = user.id === ctx.me.user.id;
  const targetIsAdmin = user.access.isAdmin;
  const locked = targetIsAdmin && !ctx.me.access.isAdmin; // non-admins can't manage admins
  const may = (perm) => ctx.can(perm) && !locked;
  const grantable = catalog.sections.filter((s) => !s.core);
  const reload = () => userDetail(el, ctx, id, tabs);
  const assignable = roles.filter((r) => !user.roles.some((ur) => ur.id === r.id) && (r.key !== 'institution_admin' || ctx.me.access.isAdmin));

  const accessState = (key) => {
    const src = user.access.sources[key];
    if (targetIsAdmin) return ['Full access', 'brand'];
    if (src === 'grant') return ['Granted', 'brand'];
    if (src === 'revoked') return ['Revoked', 'red'];
    if (src === 'role') return ['Via role', 'green'];
    return ['No access', 'gray'];
  };
  const overrideMode = (key) => user.overrides.find((o) => o.section === key)?.mode || 'inherit';

  mount(el, html`
    <a href="#/app/admin/users" class="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">${icon('chevronLeft', 'size-4')} All users</a>

    <section id="user-head" class="card mb-6 p-5 sm:p-6 data-expanded:shadow-md">
      <div class="flex flex-col gap-5 md:flex-row md:items-center">
        <div class="flex min-w-0 flex-1 items-center gap-4">
          ${avatar(user.name, 'size-14 text-lg')}
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <h1 class="truncate text-xl font-semibold">${user.name}</h1>
              ${user.isActive ? statusBadge('Active', 'green') : statusBadge('Inactive', 'red')}
              ${user.mustChangePassword ? badge('Must change password', 'amber') : ''}
              ${!user.hasPassword ? badge('Invitation pending', 'amber') : ''}
              ${self ? badge('You', 'blue') : ''}
            </div>
            <p class="truncate text-sm text-slate-500">${user.email}${user.title ? ` · ${user.title}` : ''}</p>
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          ${may('users.edit') ? html`<button data-action="edit" class="btn btn-secondary">${icon('pencil', 'size-4')} Edit</button>` : ''}
          ${may('users.reset_password') && user.isActive ? html`<button data-action="reset" class="btn btn-secondary">${icon('key', 'size-4')} Reset password</button>` : ''}
          ${may('users.activate') && !self ? (user.isActive
            ? html`<button data-action="deactivate" class="btn btn-danger-soft">${icon('ban', 'size-4')} Deactivate</button>`
            : html`<button data-action="activate" class="btn btn-secondary">${icon('power', 'size-4')} Activate</button>`) : ''}
          ${may('users.delete') && !self ? html`<button data-action="delete" class="btn btn-danger-soft">${icon('trash', 'size-4')} Delete</button>` : ''}
        </div>
      </div>
      ${locked ? html`<p class="mt-4 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">${icon('lock', 'size-4 inline -mt-0.5')} This is an Institution Administrator account. Only another Institution Administrator can change it.</p>` : ''}
      ${!user.isActive ? html`<p class="mt-4 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">This account is deactivated. The user cannot sign in or use any part of the app.</p>` : ''}
    </section>

    <div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div class="space-y-6 lg:col-span-2">
        <section class="card">
          <div class="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <h2 class="text-lg font-semibold text-slate-900">Roles</h2>
          </div>
          <div class="p-5">
            ${user.roles.length ? html`<ul class="divide-y divide-slate-200 rounded-lg border border-slate-200">
              ${user.roles.map((r) => html`
                <li class="flex items-center gap-3 px-4 py-3">
                  <span class="text-slate-400">${icon('shieldUser', 'size-5')}</span>
                  <span class="flex-1 text-sm font-medium">${r.name}</span>
                  ${may('roles.assign') ? html`<button data-remove-role="${r.id}" class="btn btn-ghost btn-sm hover:text-rose-600">${icon('x', 'size-3.5')} Remove</button>` : ''}
                </li>`)}
            </ul>` : html`<p class="text-sm text-slate-500">No roles assigned. The user can only see the dashboard and any sections granted below.</p>`}
            ${may('roles.assign') && assignable.length ? html`
              <form id="add-role" class="mt-4 flex gap-2">
                <select name="roleId" class="input" required>${options([['', 'Choose a role…'], ...assignable.map((r) => [r.id, r.name])], '')}</select>
                <button class="btn btn-secondary" type="submit">${icon('plus', 'size-4')} Assign role</button>
              </form>` : ''}
          </div>
        </section>

        <section class="card">
          <div class="border-b border-slate-200 px-5 py-4">
            <h2 class="text-lg font-semibold text-slate-900">Section access</h2>
            <p class="mt-0.5 text-xs text-slate-500">Access comes from roles. Use Grant or Revoke to override it for this user only.</p>
          </div>
          <ul class="divide-y divide-slate-200">
            ${grantable.map((s) => {
              const [label, tone] = accessState(s.key);
              const mode = overrideMode(s.key);
              const effective = s.permissions.filter((p) => user.access.permissions.includes(p.key));
              const editable = may('access.manage') && !targetIsAdmin && (s.key !== 'admin' || ctx.me.access.isAdmin);
              return html`
              <li class="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center">
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2"><span class="text-sm font-medium">${s.name}</span>${badge(label, tone)}</div>
                  ${user.access.sections.includes(s.key) && effective.length ? html`<p class="mt-1 text-xs text-slate-500">Can: ${effective.map((p) => p.label.toLowerCase()).join(', ')}</p>` : ''}
                </div>
                ${editable ? html`
                  <div class="seg shrink-0" role="group" aria-label="${s.name} access">
                    ${[['inherit', 'Role default'], ['grant', 'Grant'], ['revoke', 'Revoke']].map(([m, l]) =>
                      html`<button type="button" data-section="${s.key}" data-mode="${m}" aria-pressed="${mode === m}">${l}</button>`)}
                  </div>` : ''}
              </li>`;
            })}
          </ul>
        </section>
      </div>

      <div class="space-y-6">
        <section class="card p-5">
          <h2 class="mb-4 text-lg font-semibold text-slate-900">Details</h2>
          <dl class="space-y-3 text-sm">
            ${[['Email', user.email], ['Job title', user.title || '—'], ['Phone', user.phone || '—'], ['Created', fmtDateTime(user.createdAt)], ['Last updated', fmtDateTime(user.updatedAt)], ['Last sign-in', fmtDateTime(user.lastLoginAt)]]
              .map(([k, val]) => html`<div><dt class="text-xs text-slate-500">${k}</dt><dd class="mt-0.5 break-words text-slate-900">${val}</dd></div>`)}
          </dl>
        </section>
        ${activity ? html`
          <section class="card">
            <div class="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h2 class="text-lg font-semibold text-slate-900">Activity</h2>
            </div>
            ${activity.length ? html`<ol class="space-y-4 p-5">
              ${activity.map((a) => html`
                <li class="text-sm">
                  <div class="flex items-center gap-2"><span class="size-1.5 rounded-full ${{ red: 'bg-rose-500', green: 'bg-emerald-500', gray: 'bg-slate-300', blue: 'bg-sky-500' }[actionTone(a.action)]}"></span><span class="font-medium">${describeAction(a.action)}</span></div>
                  <div class="ml-3.5 text-xs text-slate-500">${relTime(a.at)} · ${a.actor}</div>
                  ${describeDetails(a) ? html`<div class="mt-0.5 ml-3.5 text-xs text-slate-600">${describeDetails(a)}</div>` : ''}
                </li>`)}
            </ol>` : html`<p class="p-5 text-sm text-slate-500">No activity yet.</p>`}
          </section>` : ''}
      </div>
    </div>`);

  const run = async (fn, msg) => {
    try { await fn(); if (msg) toast(msg); await ctx.refreshMe(); reload(); }
    catch (err) { toast(err.message, 'error'); }
  };

  // Edit details and reset password open inside the user's card (clicking the same button again closes it)
  const head = $('#user-head', el);
  let headOpen = null;
  const openHead = async (action, opts) => {
    if (head.dataset.expanded !== undefined && headOpen === action) { collapseExpanded(); return null; }
    headOpen = action;
    const result = await expand(head, opts);
    if (headOpen === action) headOpen = null;
    return result;
  };
  const sub = (t) => html`<h3 class="text-base font-semibold text-slate-900">${t}</h3>`;

  on(el, 'click', '[data-action=edit]', async () => {
    const ok = await openHead('edit', {
      heading: sub('Edit details'),
      submitLabel: 'Save changes',
      body: html`
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label class="block"><span class="label">Full name <span class="req">*</span></span><input name="name" class="input" value="${user.name}" required autofocus maxlength="120"></label>
        <label class="block"><span class="label">Email <span class="req">*</span></span><input name="email" type="email" class="input" value="${user.email}" required maxlength="254"></label>
          <label class="block"><span class="label">Job title <span class="opt">(optional)</span></span><input name="title" class="input" value="${user.title || ''}" maxlength="120"></label>
          <label class="block"><span class="label">Phone <span class="opt">(optional)</span></span><input name="phone" class="input" value="${user.phone || ''}" maxlength="40"></label>
        </div>`,
      onSubmit: (f) => api.patch(`/admin/users/${id}`, f),
    });
    if (ok) { toast('User updated.'); reload(); }
  });

  on(el, 'click', '[data-action=reset]', async () => {
    const ok = await openHead('reset', {
      heading: sub(`Reset password for ${user.name}`),
      submitLabel: 'Reset password',
      body: html`
        <div class="space-y-3">
          <label class="flex items-start gap-3 text-sm"><input type="radio" name="mode" value="link" class="mt-0.5 accent-brand-600" checked>
            <span><span class="font-medium">Email a reset link</span><span class="block text-xs text-slate-500">Sent to ${user.email}. Their current password keeps working until they use it.</span></span></label>
          <label class="flex items-start gap-3 text-sm"><input type="radio" name="mode" value="temporary" class="mt-0.5 accent-brand-600">
            <span><span class="font-medium">Set a temporary password</span><span class="block text-xs text-slate-500">Signs them out everywhere; they must change it at next sign-in.</span></span></label>
          <input name="password" type="text" class="input" placeholder="Temporary password" autocomplete="off" hidden>
          <p data-hint hidden class="text-xs text-slate-500">${passwordHint}</p>
        </div>`,
      onMount(form) {
        form.addEventListener('change', () => {
          const t = form.elements.mode.value === 'temporary';
          form.elements.password.hidden = !t;
          $('[data-hint]', form).hidden = !t;
        });
      },
      onSubmit: (f) => api.post(`/admin/users/${id}/password`, f),
    });
    if (ok) { toast('Password reset.'); reload(); }
  });

  on(el, 'click', '[data-action=deactivate]', async () => {
    if (await confirmDialog({ title: `Deactivate ${user.name}?`, message: 'They will be signed out immediately and will not be able to access any part of the app until reactivated.', confirmLabel: 'Deactivate' })) {
      run(() => api.post(`/admin/users/${id}/status`, { active: false }), 'User deactivated.');
    }
  });
  on(el, 'click', '[data-action=activate]', () => run(() => api.post(`/admin/users/${id}/status`, { active: true }), 'User activated.'));
  on(el, 'click', '[data-action=delete]', async () => {
    if (await confirmDialog({ title: `Delete ${user.name}?`, message: 'This permanently removes the account. Their tasks and notices are kept without an owner. The audit log keeps a record of the deletion. Consider deactivating instead.', confirmLabel: 'Delete user' })) {
      try { await api.del(`/admin/users/${id}`); toast('User deleted.'); ctx.navigate('/app/admin/users'); }
      catch (err) { toast(err.message, 'error'); }
    }
  });
  on(el, 'click', '[data-remove-role]', async (_e, b) => {
    const role = user.roles.find((r) => r.id === Number(b.dataset.removeRole));
    if (await confirmDialog({ title: 'Remove role?', message: `Remove the ${role.name} role from ${user.name}? Access granted by this role will be withdrawn.`, confirmLabel: 'Remove role' })) {
      run(() => api.del(`/admin/users/${id}/roles/${role.id}`), 'Role removed.');
    }
  });
  $('#add-role', el)?.addEventListener('submit', (e) => {
    e.preventDefault();
    const roleId = Number(e.target.elements.roleId.value);
    if (!roleId) return toast('Choose a role to assign.', 'info');
    run(() => api.post(`/admin/users/${id}/roles`, { roleId }), 'Role assigned.');
  });
  on(el, 'click', '[data-section]', (_e, b) => {
    if (b.getAttribute('aria-pressed') === 'true') return;
    const msg = { grant: 'Access granted.', revoke: 'Access revoked.', inherit: 'Access reset to role default.' }[b.dataset.mode];
    run(() => api.put(`/admin/users/${id}/sections/${b.dataset.section}`, { mode: b.dataset.mode }), msg);
  });
}

/* ---------- roles ---------- */

async function rolesView(ctx) {
  const { roles } = await api.get('/admin/roles');
  const catalog = catalogCache;
  const grantable = catalog.sections.filter((s) => !s.core);
  const sectionName = (k) => catalog.sections.find((s) => s.key === k)?.name || k;
  const manage = ctx.can('roles.manage');

  const editor = (r = { permissions: [], sections: [] }) => html`
    <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <label class="block"><span class="label">Role name <span class="req">*</span></span><input name="name" class="input" value="${r.name || ''}" required autofocus maxlength="60"></label>
      <label class="block"><span class="label">Description <span class="opt">(optional)</span></span><input name="description" class="input" value="${r.description || ''}" maxlength="300"></label>
    </div>
    <div>
      <p class="label">Sections and permissions</p>
      <p class="mb-3 text-xs text-slate-500">Section access decides which apps appear for this role. Permissions decide what they can do inside each app.</p>
      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        ${grantable.map((s) => {
          const lockAdmin = s.key === 'admin' && !ctx.me.access.isAdmin;
          return html`
          <fieldset class="rounded-xl p-4 border border-slate-200 has-[[data-sec]:checked]:ring-brand-300 has-[[data-sec]:checked]:bg-brand-50/30" ${lockAdmin ? 'disabled' : ''}>
            <label class="flex items-center gap-2 text-sm font-semibold"><input type="checkbox" class="checkbox" data-sec name="sections" data-multi value="${s.key}" ${r.sections.includes(s.key) ? 'checked' : ''}> ${s.name}</label>
            ${s.permissions.length ? html`<div class="mt-3 space-y-2 border-t border-slate-200 pt-3">
              ${s.permissions.map((p) => html`<label class="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" class="checkbox" name="permissions" data-multi value="${p.key}" ${r.permissions.includes(p.key) ? 'checked' : ''}> ${p.label}</label>`)}
            </div>` : html`<p class="mt-2 text-xs text-slate-500">View only.</p>`}
            ${lockAdmin ? html`<p class="mt-2 text-xs text-slate-500">Only an Institution Administrator can change Administration access.</p>` : ''}
          </fieldset>`;
        })}
      </div>
    </div>`;

  // Disabled fieldsets drop their values from the form; keep existing admin-section values for non-admins.
  const keepLocked = (f, r) => {
    if (ctx.me.access.isAdmin || !r) return f;
    const adminPerms = (catalog.sections.find((s) => s.key === 'admin')?.permissions || []).map((p) => p.key);
    return {
      ...f,
      sections: [...(f.sections || []), ...r.sections.filter((s) => s === 'admin')],
      permissions: [...(f.permissions || []), ...r.permissions.filter((p) => adminPerms.includes(p))],
    };
  };

  return {
    actions: manage ? html`<button data-action="new-role" class="btn btn-primary">${icon('plus', 'size-4')} New role</button>` : '',
    html: html`
      <div id="new-slot"></div>
      <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
        ${roles.map((r) => html`
          <article data-item="${r.id}" class="card flex cursor-pointer flex-col p-5 transition-shadow hover:shadow-md data-expanded:cursor-default data-expanded:shadow-md md:data-expanded:col-span-2">
            <div class="flex items-start justify-between gap-3">
              <div>
                <h3 class="flex items-center gap-2 font-semibold">${r.name} ${r.isSystem ? badge('System', 'brand') : ''}</h3>
                <p class="mt-1 text-sm text-slate-500">${r.description || 'No description.'}</p>
              </div>
              <span class="shrink-0 text-sm text-slate-500">${r.userCount} ${r.userCount === 1 ? 'user' : 'users'}</span>
            </div>
            <div class="mt-4 flex flex-wrap gap-1.5">${r.sections.length ? r.sections.map((k) => badge(sectionName(k), 'gray')) : html`<span class="text-xs text-slate-400">No sections</span>`}</div>
            <p class="mt-3 text-xs text-slate-500">${r.isSystem ? 'All permissions, always.' : `${r.permissions.length} permission${r.permissions.length === 1 ? '' : 's'}`}</p>
            ${manage && !r.isSystem ? html`
              <div class="mt-4 flex justify-end gap-1 border-t border-slate-200 pt-3">
                <button data-edit-role="${r.id}" class="btn btn-ghost btn-sm">${icon('pencil', 'size-3.5')} Edit</button>
                <button data-del-role="${r.id}" class="btn btn-ghost btn-sm hover:text-rose-600">${icon('trash', 'size-3.5')} Delete</button>
              </div>` : ''}
          </article>`)}
      </div>`,
    bind(root) {
      const refresh = () => ctx.navigate('/app/admin/roles');
      // Read-only view: which sections and permissions the role grants
      const summary = (r) => html`
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          ${grantable.map((sec) => {
            const has = r.isSystem || r.sections.includes(sec.key);
            const perms = sec.permissions.filter((p) => r.isSystem || r.permissions.includes(p.key));
            return html`
              <div class="rounded-xl border p-4 ${has ? 'border-brand-200 bg-brand-50/30' : 'border-slate-200'}">
                <p class="flex items-center gap-2 text-sm font-semibold ${has ? '' : 'text-slate-400'}">${icon(has ? 'check' : 'x', 'size-4')} ${sec.name}</p>
                ${has ? html`<p class="mt-1.5 text-xs text-slate-600">${perms.length ? perms.map((p) => p.label).join(' · ') : 'View only'}</p>` : ''}
              </div>`;
          })}
        </div>`;
      const openRole = async (card) => {
        const r = roles.find((x) => x.id === Number(card.dataset.item));
        if (!manage || r.isSystem) return expand(card, { readOnly: true, body: summary(r) });
        const ok = await expand(card, { body: editor(r), submitLabel: 'Save changes', onSubmit: (f) => api.patch(`/admin/roles/${r.id}`, keepLocked({ ...f, sections: f.sections || [], permissions: f.permissions || [] }, r)) });
        if (ok) { toast('Role updated.'); await ctx.refreshMe(); refresh(); }
      };
      on(root, 'click', '[data-action=new-role]', async () => {
        if (await expandNew($('#new-slot', root), { title: 'New role', body: editor(), submitLabel: 'Create role', onSubmit: (f) => api.post('/admin/roles', { ...f, sections: f.sections || [], permissions: f.permissions || [] }) })) {
          toast('Role created.'); refresh();
        }
      });
      on(root, 'click', '[data-item]', (e, card) => toggleOnClick(e, card, openRole));
      on(root, 'click', '[data-edit-role]', (_e, b) => {
        const card = b.closest('[data-item]');
        if (card.dataset.expanded !== undefined) collapseExpanded(); else openRole(card);
      });
      on(root, 'click', '[data-del-role]', async (_e, b) => {
        const r = roles.find((x) => x.id === Number(b.dataset.delRole));
        if (!(await confirmDialog({ title: `Delete ${r.name}?`, message: `${r.userCount} user(s) will lose this role and the access it grants.`, confirmLabel: 'Delete role' }))) return;
        try { await api.del(`/admin/roles/${r.id}`); toast('Role deleted.'); refresh(); } catch (err) { toast(err.message, 'error'); }
      });
    },
  };
}

/* ---------- audit log ---------- */

async function auditView(ctx) {
  const q = { page: 1, pageSize: 50, ...ctx.query };
  const params = new URLSearchParams(Object.entries(q).filter(([, val]) => val !== '' && val != null));
  const data = await api.get(`/admin/audit?${params}`);
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const exportParams = new URLSearchParams(params);
  exportParams.delete('page'); exportParams.delete('pageSize');
  const go = (patch) => `#/app/admin/audit?${new URLSearchParams(Object.entries({ ...q, ...patch }).filter(([, val]) => val !== '' && val != null))}`;

  const categories = [
    ['', 'All activity'], ['user.', 'User management (all)'], ['role.', 'Role changes (all)'], ['auth.', 'Sign-in & passwords (all)'], ['task.', 'Tasks (all)'], ['project.', 'Projects (all)'], ['deliverable.', 'Deliverables (all)'],
    ...data.actions.map((a) => [a, describeAction(a)]),
  ];

  return {
    actions: html`<a href="/api/admin/audit/export.csv?${exportParams}" download class="btn btn-secondary">${icon('download', 'size-4')} Export CSV</a>`,
    html: html`
      <form id="audit-filter" class="card mb-4 grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 lg:grid-cols-[2fr_2fr_1fr_1fr_auto] lg:items-end">
        <label class="block"><span class="label">Search</span><input name="q" type="search" class="input" value="${q.q || ''}" placeholder="Name, email or detail"></label>
        <label class="block"><span class="label">Activity</span><select name="action" class="input">${options(categories, q.action)}</select></label>
        <label class="block"><span class="label">From</span><input name="from" type="date" class="input" value="${q.from || ''}"></label>
        <label class="block"><span class="label">To</span><input name="to" type="date" class="input" value="${q.to || ''}"></label>
        <div class="flex gap-2"><button class="btn btn-primary" type="submit">${icon('filter', 'size-4')} Filter</button><a href="#/app/admin/audit" class="btn btn-ghost">Clear</a></div>
      </form>
      <div class="card overflow-x-auto">
        <table class="table-base">
          <thead class="bg-slate-50/80"><tr><th>When</th><th>Activity</th><th>Target</th><th class="hidden md:table-cell">By</th><th class="hidden xl:table-cell">Details</th></tr></thead>
          <tbody class="divide-y divide-slate-200">
            ${data.entries.length ? data.entries.map((e) => html`
              <tr class="align-top">
                <td class="whitespace-nowrap text-slate-500"><span title="${e.at}">${fmtDateTime(e.at)}</span></td>
                <td>${badge(describeAction(e.action), actionTone(e.action))}<div class="mt-1 text-xs text-slate-500 xl:hidden">${describeDetails(e)}</div></td>
                <td class="max-w-56">${who(e.target)}</td>
                <td class="hidden max-w-56 text-slate-600 md:table-cell">${who(e.actor)}${e.ip ? html`<div class="text-xs text-slate-400">IP ${e.ip}</div>` : ''}</td>
                <td class="hidden max-w-md text-xs text-slate-600 xl:table-cell">${describeDetails(e) || '—'}</td>
              </tr>`) : html`<tr><td colspan="5">${emptyState('list', 'No audit entries match')}</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="mt-4 flex items-center justify-between text-sm text-slate-500">
        <span>${data.total} entr${data.total === 1 ? 'y' : 'ies'} · page ${data.page} of ${pages}</span>
        <div class="flex gap-2">
          ${data.page > 1 ? html`<a href="${go({ page: data.page - 1 })}" class="btn btn-secondary btn-sm">${icon('chevronLeft', 'size-3.5')} Newer</a>` : ''}
          ${data.page < pages ? html`<a href="${go({ page: data.page + 1 })}" class="btn btn-secondary btn-sm">Older ${icon('chevronRight', 'size-3.5')}</a>` : ''}
        </div>
      </div>`,
    bind(root) {
      $('#audit-filter', root).addEventListener('submit', (e) => {
        e.preventDefault();
        const f = Object.fromEntries(new FormData(e.target));
        location.hash = go({ ...f, page: 1 });
      });
    },
  };
}
