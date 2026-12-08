import { html, mount, on, $ } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { pageHeader, avatar, relTime, emptyState, confirmDialog, toast, expand, expandNew, toggleOnClick, collapseExpanded } from '../lib/ui.js';

export default {
  icon: 'notices',
  async render(el, ctx) {
    const { notices } = await api.get('/apps/notices');
    const me = ctx.me.user.id;
    const manage = ctx.can('notices.manage');
    const canPost = ctx.can('notices.post') || manage;
    const canEdit = (n) => manage || (n.author?.id === me && ctx.can('notices.post'));
    const canDelete = (n) => manage || n.author?.id === me;

    mount(el, html`
      ${pageHeader('Notice Board', 'Announcements for everyone at the institution.',
        canPost ? html`<button data-action="new" class="btn btn-primary">${icon('plus', 'size-4')} Post notice</button>` : '')}
      <div class="mx-auto max-w-3xl"><div id="new-slot"></div></div>
      <div class="mx-auto max-w-3xl space-y-4">
        ${notices.length ? notices.map((n) => html`
          <article ${canEdit(n) ? html`data-item="${n.id}"` : html`data-anim="notice-${n.id}"`} class="card p-5 ${canEdit(n) ? 'cursor-pointer transition-shadow hover:shadow-md data-expanded:cursor-default data-expanded:shadow-md' : ''} ${n.pinned ? 'border-amber-300 bg-amber-50/40' : ''}">
            <header class="flex items-start gap-3">
              ${avatar(n.author?.name || '?')}
              <div class="min-w-0 flex-1">
                <h3 class="flex items-center gap-2 font-semibold text-slate-900">${n.pinned ? html`<span class="text-amber-500" title="Pinned">${icon('pin', 'size-4')}</span>` : ''}${n.title}</h3>
                <p class="text-xs text-slate-500">${n.author?.name || 'Former user'} · ${relTime(n.createdAt)}</p>
              </div>
              <div class="flex gap-1">
                ${manage ? html`<button data-pin="${n.id}" class="btn btn-ghost p-1.5 ${n.pinned ? 'text-amber-500' : ''}" title="${n.pinned ? 'Unpin' : 'Pin'}" aria-label="${n.pinned ? 'Unpin' : 'Pin'}">${icon('pin', 'size-4')}</button>` : ''}
                ${canEdit(n) ? html`<button data-edit="${n.id}" class="btn btn-ghost p-1.5" aria-label="Edit">${icon('pencil', 'size-4')}</button>` : ''}
                ${canDelete(n) ? html`<button data-del="${n.id}" class="btn btn-ghost p-1.5 hover:text-rose-600" aria-label="Delete">${icon('trash', 'size-4')}</button>` : ''}
              </div>
            </header>
            <p class="mt-3 text-sm leading-6 whitespace-pre-line text-slate-700">${n.body}</p>
          </article>`) : html`<div class="card">${emptyState('notices', 'No notices yet', canPost ? 'Post the first announcement.' : '')}</div>`}
      </div>`);

    const reload = () => this.render(el, ctx);
    const form = (n = {}) => html`
      <label class="block"><span class="label">Title <span class="req">*</span></span><input name="title" class="input" value="${n.title || ''}" required autofocus maxlength="150"></label>
      <label class="block"><span class="label">Message <span class="req">*</span></span><textarea name="body" class="input" rows="6" required>${n.body || ''}</textarea></label>
      ${manage && !n.id ? html`<label class="flex items-center gap-2 text-sm"><input type="checkbox" name="pinned" class="checkbox"> Pin to the top of the board</label>` : ''}`;

    const openNotice = async (card) => {
      const n = notices.find((x) => x.id === Number(card.dataset.item));
      const ok = await expand(card, { body: form(n), submitLabel: 'Save changes', onSubmit: (v) => api.patch(`/apps/notices/${n.id}`, { title: v.title, body: v.body }) });
      if (ok) { toast('Notice updated.'); reload(); }
    };

    on(el, 'click', '[data-action=new]', async () => {
      if (await expandNew($('#new-slot', el), { title: 'Post a notice', body: form(), submitLabel: 'Post notice', onSubmit: (v) => api.post('/apps/notices', v) })) { toast('Notice posted.'); reload(); }
    });
    on(el, 'click', '[data-item]', (e, card) => toggleOnClick(e, card, openNotice));
    on(el, 'click', '[data-edit]', (_e, b) => {
      const card = b.closest('[data-item]');
      if (card.dataset.expanded !== undefined) collapseExpanded(); else openNotice(card);
    });
    on(el, 'click', '[data-pin]', async (_e, b) => {
      const n = notices.find((x) => x.id === Number(b.dataset.pin));
      try { await api.patch(`/apps/notices/${n.id}`, { pinned: !n.pinned }); reload(); } catch (err) { toast(err.message, 'error'); }
    });
    on(el, 'click', '[data-del]', async (_e, b) => {
      const n = notices.find((x) => x.id === Number(b.dataset.del));
      if (!(await confirmDialog({ title: 'Delete notice?', message: `"${n.title}" will be removed from the board.`, confirmLabel: 'Delete' }))) return;
      try { await api.del(`/apps/notices/${n.id}`); toast('Notice deleted.'); reload(); } catch (err) { toast(err.message, 'error'); }
    });
  },
};
