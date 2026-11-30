import { html, mount, $ } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { pageHeader, avatar, emptyState } from '../lib/ui.js';

export default {
  icon: 'directory',
  async render(el, ctx) {
    const { people } = await api.get('/apps/directory');

    mount(el, html`
      ${pageHeader('Staff Directory', `${people.length} people`,
        ctx.can('directory.export') ? html`<a href="/api/apps/directory/export.csv" download class="btn btn-secondary">${icon('download', 'size-4')} Export CSV</a>` : '')}
      <div class="relative mb-5 max-w-md">
        <span class="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-400">${icon('search', 'size-4')}</span>
        <input id="dir-q" type="search" class="input pl-9" placeholder="Search by name, title or email">
      </div>
      <div id="dir-list" class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3"></div>`);

    const list = $('#dir-list', el);
    const draw = (q = '') => {
      const s = q.trim().toLowerCase();
      const found = people.filter((p) => !s || [p.name, p.title, p.email].some((v) => v?.toLowerCase().includes(s)));
      mount(list, found.length ? found.map((p) => html`
        <div class="card flex gap-4 p-5">
          ${avatar(p.name, 'size-12 text-base')}
          <div class="min-w-0 flex-1">
            <div class="truncate font-medium text-slate-900">${p.name}</div>
            <div class="truncate text-sm text-slate-500">${p.title || '—'}</div>
            <div class="mt-3 space-y-1 text-sm">
              <a href="mailto:${p.email}" class="flex items-center gap-2 truncate text-slate-600 hover:text-brand-700">${icon('mail', 'size-4 text-slate-400')} ${p.email}</a>
              ${p.phone ? html`<a href="tel:${p.phone.replace(/\s/g, '')}" class="flex items-center gap-2 text-slate-600 hover:text-brand-700">${icon('phone', 'size-4 text-slate-400')} ${p.phone}</a>` : ''}
            </div>
          </div>
        </div>`) : html`<div class="card sm:col-span-2 xl:col-span-3">${emptyState('search', 'No matches', 'Try another search.')}</div>`);
    };
    draw();
    $('#dir-q', el).addEventListener('input', (e) => draw(e.target.value));
  },
};
