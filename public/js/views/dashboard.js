import { html, mount } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { relTime, emptyState } from '../lib/ui.js';
import { clientApps } from '../apps/index.js';
import { describeAction } from '../apps/admin.js';

function stat(label, value, iconName, href, tone = 'text-brand-600 bg-brand-50') {
  return html`
    <a href="${href}" class="card group flex items-center gap-4 p-5 transition-all hover:border-brand-300 hover:shadow-md">
      <span class="flex size-11 items-center justify-center rounded-xl ${tone}">${icon(iconName)}</span>
      <div>
        <div class="font-display text-2xl font-semibold tracking-tight text-slate-900">${value}</div>
        <div class="text-sm text-slate-500">${label}</div>
      </div>
    </a>`;
}

export async function dashboardView(el, ctx) {
  const { widgets } = await api.get('/me/dashboard');
  const w = Object.assign({}, ...widgets);
  const apps = ctx.me.sections.filter((s) => s.key !== 'dashboard');

  const stats = [];
  if (w.enrollment) {
    const e = w.enrollment;
    const mine = { coordinator: ['awaiting_processing'], approver: ['awaiting_approval'], letters: ['awaiting_letter'] }[e.role] || ['awaiting_processing', 'awaiting_approval', 'awaiting_letter'];
    for (const key of mine) {
      const st = e.statuses.find((x) => x.key === key);
      const n = e.counts[key] ?? 0;
      stats.push(stat(st.label, n, 'enrollment', `#/app/enrollment?status=${key}`, n ? 'text-amber-600 bg-amber-50' : 'text-slate-500 bg-slate-100'));
    }
  }
  if (w.users) stats.push(stat('Active users', `${w.users.active} / ${w.users.total}`, 'directory', '#/app/admin/users', 'text-violet-600 bg-violet-50'));

  mount(el, html`
    <div class="mb-8">
      <p class="text-sm font-medium text-brand-700">${new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date())}</p>
      <h1 class="mt-1 text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">Dashboard</h1>
    </div>

    ${stats.length ? html`<div class="mb-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">${stats}</div>` : ''}

    <section class="mb-8">
      <h2 class="mb-3 text-lg font-semibold text-slate-900">Your apps</h2>
      ${apps.length ? html`
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          ${apps.map((s) => html`
            <a href="#/app/${s.key}" class="card group flex items-start gap-4 p-5 transition-all hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-md">
              <span class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white transition group-hover:bg-brand-600">${icon(clientApps[s.key]?.icon || 'apps')}</span>
              <div class="min-w-0">
                <div class="font-medium text-slate-900">${s.name}</div>
                <p class="mt-0.5 text-sm text-slate-500">${s.description}</p>
              </div>
            </a>`)}
        </div>` : html`<div class="card">${emptyState('lock', 'No apps yet', 'You have not been given access to any sections. Contact your Institution Administrator.')}</div>`}
    </section>

    <div class="grid grid-cols-1 gap-6 lg:grid-cols-2">
      ${w.latestNotices ? html`
        <section class="card">
          <div class="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <h2 class="text-lg font-semibold text-slate-900">Latest notices</h2>
            <a href="#/app/notices" class="text-sm font-medium text-brand-700 hover:text-brand-800">Notice board</a>
          </div>
          ${w.latestNotices.length ? html`<ul class="divide-y divide-slate-200">
            ${w.latestNotices.map((n) => html`
              <li class="px-5 py-3">
                <div class="flex items-center gap-2">
                  ${n.pinned ? html`<span class="text-amber-500">${icon('pin', 'size-4')}</span>` : ''}
                  <span class="truncate text-sm font-medium">${n.title}</span>
                  <span class="ml-auto shrink-0 text-xs text-slate-400">${relTime(n.createdAt)}</span>
                </div>
                <p class="mt-1 line-clamp-2 text-sm text-slate-500">${n.body}</p>
              </li>`)}
          </ul>` : emptyState('notices', 'No notices yet')}
        </section>` : ''}

      ${w.recentActivity ? html`
        <section class="card lg:col-span-2">
          <div class="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <h2 class="text-lg font-semibold text-slate-900">Recent activity</h2>
            <a href="#/app/admin/audit" class="text-sm font-medium text-brand-700 hover:text-brand-800">Audit log</a>
          </div>
          <ul class="divide-y divide-slate-200">
            ${w.recentActivity.map((a) => html`
              <li class="flex items-center gap-3 px-5 py-3 text-sm">
                <span class="text-slate-400">${icon('activity', 'size-4')}</span>
                <span class="min-w-0 flex-1 truncate"><span class="font-medium">${describeAction(a.action)}</span>${a.target ? html` · <span class="text-slate-500">${a.target}</span>` : ''}</span>
                <span class="shrink-0 text-xs text-slate-400">${relTime(a.at)}</span>
              </li>`)}
          </ul>
        </section>` : ''}
    </div>`);
}
