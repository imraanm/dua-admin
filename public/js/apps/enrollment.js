/**
 * Enrollment Applications (placeholder): a list of applications with status filter and search,
 * logging new ones, editing in place, and a history of every change.
 * The enrollment workflow is still to be specified; statuses come from the server.
 */
import { html, mount, on, $ } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { pageHeader, statusBadge, fmtDate, fmtDateTime, relTime, emptyState, confirmDialog, toast, options, expand, expandNew, toggleOnClick, collapseExpanded } from '../lib/ui.js';

const TONE = { new: 'amber', in_progress: 'blue', closed: 'gray' };
const FIELD = { applicantName: 'Applicant', email: 'Email', phone: 'Phone', receivedOn: 'Received on', status: 'Status', notes: 'Notes' };

function historyHtml(entries, statusLabel) {
  if (!entries.length) return html`<p class="text-sm text-slate-500">Nothing has been logged yet.</p>`;
  const val = (k, v) => (v == null || v === '' ? html`<span class="text-slate-400">none</span>` : k === 'status' ? statusLabel(v) : k === 'receivedOn' ? fmtDate(v) : v);
  return html`<ol class="space-y-3">${entries.map((e) => html`
    <li class="flex gap-3">
      <span class="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-slate-100 text-slate-500">${icon(e.action === 'enrollment.create' ? 'plus' : 'pencil', 'size-3.5')}</span>
      <div class="min-w-0 flex-1 text-sm text-slate-700">
        <p><span class="font-medium text-slate-900">${e.actor}</span> ${e.action === 'enrollment.create' ? 'logged the application' : 'edited the application'}
          <time class="ml-1 text-xs whitespace-nowrap text-slate-400" datetime="${e.at}" title="${fmtDateTime(e.at)}">${relTime(e.at)}</time></p>
        ${e.details?.changes ? html`<ul class="mt-1 space-y-0.5 text-xs text-slate-600">${Object.entries(e.details.changes).map(([k, c]) => html`
          <li><span class="text-slate-500">${FIELD[k] || k}:</span> ${val(k, c.from)} <span class="text-slate-400">→</span> <span class="font-medium text-slate-800">${val(k, c.to)}</span></li>`)}</ul>` : ''}
      </div>
    </li>`)}</ol>`;
}

export default {
  icon: 'enrollment',
  async render(el, ctx) {
    const status = ctx.query.status || '';
    const q = ctx.query.q || '';
    const params = new URLSearchParams({ ...(status && { status }), ...(q && { q }) });
    const { applications, statuses, counts } = await api.get(`/apps/enrollment${params.size ? `?${params}` : ''}`);
    const statusLabel = (k) => statuses.find((s) => s.key === k)?.label || k;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const canCreate = ctx.can('enrollment.create');
    const canEdit = ctx.can('enrollment.edit');
    const canDelete = ctx.can('enrollment.delete');
    const go = (next) => {
      const p = new URLSearchParams({ ...(next.status ?? status ? { status: next.status ?? status } : {}), ...(next.q ?? q ? { q: next.q ?? q } : {}) });
      ctx.navigate(`/app/enrollment${p.size ? `?${p}` : ''}`, { replace: true });
    };

    mount(el, html`
      ${pageHeader('Enrollment Applications', 'Applications sent to the institution.',
        canCreate ? html`<button data-action="new" class="btn btn-primary">${icon('plus', 'size-4')} Log application</button>` : '')}
      <div class="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center">
        <div class="flex flex-wrap gap-1.5" role="tablist">
          ${[{ key: '', label: 'All', n: total }, ...statuses.map((s) => ({ ...s, n: counts[s.key] ?? 0 }))].map((s) => html`
            <button type="button" data-status="${s.key}" class="btn btn-sm ${s.key === status ? 'btn-primary' : 'btn-secondary'}" aria-pressed="${s.key === status}">${s.label} <span class="opacity-70">${s.n}</span></button>`)}
        </div>
        <form id="e-search" class="relative lg:ml-auto lg:w-72">
          <span class="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-400">${icon('search', 'size-4')}</span>
          <input name="q" type="search" class="input pl-9" placeholder="Search name, email or reference" value="${q}">
        </form>
      </div>
      <div class="rounded-lg border border-dashed border-amber-300 bg-amber-50/60 px-4 py-3 text-sm text-amber-800 mb-4">
        ${icon('alert', 'size-4 inline -mt-0.5')} This is a first version. The enrollment workflow (stages, documents, who does what) will be added once it has been described.
      </div>
      <div id="new-slot"></div>
      <div class="space-y-3">
        ${applications.length ? applications.map((a) => html`
          <article data-item="${a.id}" class="card cursor-pointer p-4 transition-shadow hover:shadow-md data-expanded:cursor-default data-expanded:shadow-md">
            <header class="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span class="font-mono text-xs text-slate-500">${a.reference}</span>
              <h3 class="min-w-0 flex-1 truncate font-semibold text-slate-900">${a.applicantName}</h3>
              ${statusBadge(statusLabel(a.status), TONE[a.status])}
              <span class="text-xs text-slate-500">Received ${fmtDate(a.receivedOn)}</span>
              ${canDelete ? html`<button data-del="${a.id}" class="btn btn-ghost p-1.5 hover:text-rose-600" aria-label="Delete">${icon('trash', 'size-4')}</button>` : ''}
            </header>
            ${a.email || a.phone ? html`<p class="mt-1 text-sm text-slate-500">${[a.email, a.phone].filter(Boolean).join(' · ')}</p>` : ''}
          </article>`) : html`<div class="card">${emptyState('enrollment', q || status ? 'No matching applications' : 'No applications yet', canCreate && !q && !status ? 'Log the first application.' : '')}</div>`}
      </div>`);

    const reload = () => this.render(el, ctx);
    const form = (a = {}) => html`
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label class="block sm:col-span-2"><span class="label">Applicant name <span class="req">*</span></span><input name="applicantName" class="input" value="${a.applicantName || ''}" required maxlength="150" ${a.id ? '' : 'autofocus'} ${a.id && !canEdit ? 'disabled' : ''}></label>
        <label class="block"><span class="label">Email <span class="opt">(optional)</span></span><input name="email" type="email" class="input" value="${a.email || ''}" maxlength="254" ${a.id && !canEdit ? 'disabled' : ''}></label>
        <label class="block"><span class="label">Phone <span class="opt">(optional)</span></span><input name="phone" class="input" value="${a.phone || ''}" maxlength="40" ${a.id && !canEdit ? 'disabled' : ''}></label>
        <label class="block"><span class="label">Received on <span class="req">*</span></span><input name="receivedOn" type="date" class="input" value="${a.receivedOn || new Date().toLocaleDateString('en-CA')}" required ${a.id && !canEdit ? 'disabled' : ''}></label>
        <label class="block"><span class="label">Status</span><select name="status" class="input" ${a.id && !canEdit ? 'disabled' : ''}>${options(statuses.map((s) => [s.key, s.label]), a.status || 'new')}</select></label>
        <label class="block sm:col-span-2"><span class="label">Notes <span class="opt">(optional)</span></span><textarea name="notes" class="input" rows="3" maxlength="5000" ${a.id && !canEdit ? 'disabled' : ''}>${a.notes || ''}</textarea></label>
      </div>`;

    const openApp = async (card) => {
      const a = applications.find((x) => x.id === Number(card.dataset.item));
      const ok = await expand(card, {
        body: form(a),
        readOnly: !canEdit,
        submitLabel: 'Save changes',
        after: html`<section class="mt-4 border-t border-slate-200 pt-4"><h4 class="mb-3 text-sm font-semibold text-slate-900">History</h4><div data-history><p class="text-sm text-slate-500">Loading history…</p></div></section>`,
        onMount: async (_f, wrap) => {
          try { const { entries } = await api.get(`/apps/enrollment/${a.id}/history`); mount($('[data-history]', wrap), historyHtml(entries, statusLabel)); }
          catch (err) { mount($('[data-history]', wrap), html`<p class="text-sm text-rose-600">${err.message}</p>`); }
        },
        onSubmit: (v) => api.patch(`/apps/enrollment/${a.id}`, v),
      });
      if (ok && canEdit) { toast('Application updated.'); reload(); }
    };

    on(el, 'click', '[data-action=new]', async () => {
      if (await expandNew($('#new-slot', el), { title: 'Log an application', body: form(), submitLabel: 'Log application', onSubmit: (v) => api.post('/apps/enrollment', v) })) {
        toast('Application logged.'); reload();
      }
    });
    on(el, 'click', '[data-status]', (_e, b) => go({ status: b.dataset.status }));
    $('#e-search', el).addEventListener('submit', (e) => { e.preventDefault(); go({ q: e.target.q.value.trim() }); });
    on(el, 'click', '[data-item]', (e, card) => toggleOnClick(e, card, openApp));
    on(el, 'click', '[data-del]', async (_e, b) => {
      const a = applications.find((x) => x.id === Number(b.dataset.del));
      collapseExpanded();
      if (!(await confirmDialog({ title: 'Delete application?', message: `${a.reference} (${a.applicantName}) will be deleted. The audit log keeps a record of it.`, confirmLabel: 'Delete' }))) return;
      try { await api.del(`/apps/enrollment/${a.id}`); toast('Application deleted.'); reload(); } catch (err) { toast(err.message, 'error'); }
    });
  },
};
