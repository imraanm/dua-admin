import { html, raw, esc, $, $$ } from './html.js';
import { icon } from './icons.js';

/* ---------- formatting ---------- */

const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export const fmtDate = (d) => (d ? dateFmt.format(new Date(d.length === 10 ? `${d}T00:00:00` : d)) : '—');
export const fmtDateTime = (d) => (d ? dateTimeFmt.format(new Date(d)) : '—');

export function relTime(d) {
  if (!d) return 'never';
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return fmtDate(d);
}

export const initials = (name = '') => name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || '?';

const AVATAR_COLORS = ['bg-blue-100 text-blue-800', 'bg-sky-100 text-sky-800', 'bg-amber-100 text-amber-800', 'bg-violet-100 text-violet-800', 'bg-rose-100 text-rose-800', 'bg-lime-100 text-lime-800', 'bg-indigo-100 text-indigo-800'];
export function avatar(name, size = 'size-9 text-sm') {
  let h = 0;
  for (const c of name || '') h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return html`<span class="${size} ${AVATAR_COLORS[h % AVATAR_COLORS.length]} inline-flex shrink-0 items-center justify-center rounded-full font-semibold">${initials(name)}</span>`;
}

// Soft pills. Status pills add a fine outline and a coloured dot.
const BADGE = {
  gray: ['bg-slate-100 text-slate-700', 'border-slate-200', 'bg-slate-400'],
  green: ['bg-emerald-50 text-emerald-700', 'border-emerald-200', 'bg-emerald-500'],
  red: ['bg-rose-50 text-rose-700', 'border-rose-200', 'bg-rose-500'],
  amber: ['bg-amber-50 text-amber-800', 'border-amber-200', 'bg-amber-500'],
  blue: ['bg-blue-50 text-blue-700', 'border-blue-200', 'bg-blue-500'],
  brand: ['bg-brand-50 text-brand-700', 'border-brand-200', 'bg-brand-500'],
  violet: ['bg-indigo-50 text-indigo-700', 'border-indigo-200', 'bg-indigo-500'],
};
export const badge = (text, color = 'gray') => html`<span class="badge ${(BADGE[color] || BADGE.gray)[0]}">${text}</span>`;
export const statusBadge = (text, color = 'gray') => {
  const [fill, line, dot] = BADGE[color] || BADGE.gray;
  return html`<span class="badge border ${fill} ${line}"><span class="size-1.5 rounded-full ${dot}"></span>${text}</span>`;
};
/** Page title with an optional muted count, e.g. "Tasks (4)" */
export const titleCount = (title, n) => html`${title} <span class="font-normal text-slate-400" data-count>(${n})</span>`;

/* ---------- page building blocks ---------- */

export function pageHeader(title, subtitle = '', actions = '') {
  return html`
    <div class="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-slate-900">${title}</h1>
        ${subtitle ? html`<p class="mt-1 text-sm text-slate-500">${subtitle}</p>` : ''}
      </div>
      ${actions ? html`<div class="flex flex-wrap items-center gap-2">${actions}</div>` : ''}
    </div>`;
}

export function emptyState(iconName, title, text = '', action = '') {
  return html`
    <div class="flex flex-col items-center justify-center px-6 py-14 text-center">
      <div class="mb-3 flex size-12 items-center justify-center rounded-full bg-slate-100 text-slate-400">${icon(iconName, 'size-6')}</div>
      <p class="font-medium text-slate-900">${title}</p>
      ${text ? html`<p class="mt-1 max-w-sm text-sm text-slate-500">${text}</p>` : ''}
      ${action ? html`<div class="mt-4">${action}</div>` : ''}
    </div>`;
}

export const spinner = (cls = 'size-5') =>
  raw(`<svg class="${cls} animate-spin text-brand-600" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity=".2" stroke-width="3"/><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`);

export const loading = () => html`<div class="flex items-center justify-center py-24">${spinner('size-7')}</div>`;

export function errorBox(message) {
  return html`<div class="rounded-xl bg-rose-50 p-4 text-sm text-rose-700 border border-rose-200">${message}</div>`;
}

export function field(label, control, hint = '') {
  return html`<label class="block"><span class="label">${label}</span>${control}${hint ? html`<span class="mt-1 block text-xs text-slate-500">${hint}</span>` : ''}</label>`;
}

export const options = (items, selected) =>
  items.map(([value, label]) => html`<option value="${value}" ${String(value) === String(selected ?? '') ? 'selected' : ''}>${label}</option>`);

/* ---------- toasts ---------- */

export function toast(message, type = 'success') {
  let host = $('#toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    host.className = 'pointer-events-none fixed inset-x-0 bottom-0 z-[100] flex flex-col items-center gap-2 p-4 sm:items-end';
    host.setAttribute('aria-live', 'polite');
    document.body.append(host);
  }
  const colors = { success: 'text-emerald-600', error: 'text-rose-600', info: 'text-sky-600' };
  const names = { success: 'check', error: 'alert', info: 'activity' };
  const el = document.createElement('div');
  el.className = 'toast pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl bg-white p-3.5 text-sm text-slate-800 shadow-lg border border-slate-200';
  el.innerHTML = String(html`<span class="${colors[type]}">${icon(names[type])}</span><span class="flex-1 pt-0.5">${message}</span>`);
  host.append(el);
  setTimeout(() => { el.classList.add('opacity-0', 'translate-y-2'); setTimeout(() => el.remove(), 300); }, type === 'error' ? 6000 : 3500);
}

/* ---------- forms ---------- */

/** Collects a form into an object. Checkboxes with data-multi become arrays; other checkboxes booleans. */
export function readForm(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === 'checkbox') {
      if (el.dataset.multi !== undefined) { (out[el.name] ||= []); if (el.checked) out[el.name].push(el.value); }
      else out[el.name] = el.checked;
    } else if (el.type === 'radio') {
      if (el.checked) out[el.name] = el.value;
    } else out[el.name] = el.value;
  }
  return out;
}

/* ---------- modal dialogs ---------- */

const SIZES = { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' };

/**
 * Opens a modal form. onSubmit(values, form) may throw to show an error; its
 * return value resolves the promise. Resolves null if cancelled.
 */
export function modal({ title, body, size = 'md', submitLabel = 'Save', danger = false, onSubmit, onMount, hideSubmit = false, cancelLabel = 'Cancel' }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = `m-auto w-[calc(100%-2rem)] ${SIZES[size]} overflow-visible rounded-2xl bg-transparent p-0 backdrop:bg-slate-900/40 backdrop:backdrop-blur-[2px]`;
    dlg.innerHTML = String(html`
      <form class="flex max-h-[88dvh] flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" novalidate>
        <div class="flex items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
          <h2 class="text-lg font-semibold text-slate-900">${title}</h2>
          <button type="button" data-close class="btn btn-ghost -mr-2 p-1.5" aria-label="Close">${icon('x')}</button>
        </div>
        <div class="space-y-4 overflow-y-auto px-5 py-5" data-body>${body}</div>
        <div data-error class="mx-5 mb-3 hidden rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 border border-rose-200"></div>
        <div class="flex justify-end gap-2 border-t border-slate-200 bg-slate-50/70 px-5 py-3">
          <button type="button" data-close class="btn btn-secondary">${cancelLabel}</button>
          ${hideSubmit ? '' : html`<button type="submit" class="btn ${danger ? 'btn-danger' : 'btn-primary'}">${submitLabel}</button>`}
        </div>
      </form>`);
    document.body.append(dlg);
    const form = $('form', dlg);
    const errBox = $('[data-error]', dlg);
    let closing = false;
    const close = (value) => {
      if (closing) return;
      closing = true;
      dlg.dataset.closing = '';
      // Let the closing animation play, then remove (the caller continues straight away)
      setTimeout(() => { dlg.close(); dlg.remove(); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 140);
      resolve(value);
    };
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(null); });
    $$('[data-close]', dlg).forEach((b) => b.addEventListener('click', () => close(null)));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('button[type=submit]', form);
      errBox.classList.add('hidden');
      if (!onSubmit) return close(true);
      // Spinner on the button, and nothing else clickable, until the step has finished (sending a mail can take a while)
      const label = btn.innerHTML;
      const others = $$('button, [data-close]', dlg).filter((b) => b !== btn && !b.disabled);
      btn.disabled = true;
      btn.style.opacity = '1';
      btn.innerHTML = '<svg class="size-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity=".3" stroke-width="3"/><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg><span>Working…</span>';
      others.forEach((b) => { b.disabled = true; });
      dlg.setAttribute('aria-busy', 'true');
      let busy = true;
      const block = (ev) => { if (busy) ev.preventDefault(); };
      dlg.addEventListener('cancel', block);
      try {
        const result = await onSubmit(readForm(form), form);
        busy = false;
        close(result === undefined ? true : result);
      } catch (err) {
        errBox.textContent = err.message || 'Something went wrong.';
        errBox.classList.remove('hidden');
      } finally {
        busy = false;
        dlg.removeEventListener('cancel', block);
        dlg.removeAttribute('aria-busy');
        btn.innerHTML = label;
        btn.style.opacity = '';
        btn.disabled = false;
        others.forEach((b) => { b.disabled = false; });
      }
    });
    dlg.showModal();
    onMount?.(form, dlg);
    $('[autofocus]', dlg)?.focus();
  });
}

/* ---------- expanding cards (used instead of popups for item details) ---------- */

let openExpander = null;
/** Collapses whichever card is currently expanded. */
export const collapseExpanded = () => openExpander?.(null);

/**
 * Expands a form, or read-only details, inside a card (host) instead of a popup.
 * Only one card is open at a time; Escape or Cancel collapses it.
 * onSubmit(values, form) may throw to show an error; its return value resolves
 * the promise. Resolves null when collapsed without saving.
 * `after` is extra content shown below the form (outside it), e.g. a notes thread.
 * While open, host carries a data-expanded attribute (style with data-expanded: variants).
 */
export function expand(host, { body, heading = '', submitLabel = 'Save', onSubmit, onMount, readOnly = false, inset = '', after = '' }) {
  collapseExpanded();
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'expander grid grid-rows-[0fr] transition-[grid-template-rows] duration-200 ease-out';
    wrap.innerHTML = String(html`
      <div class="min-h-0 overflow-hidden">
        <form class="mt-4 space-y-4 border-t border-slate-200 pt-4 ${inset}" novalidate>
          ${heading}
          ${body}
          <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
          <div class="flex justify-end gap-2">
            <button type="button" data-collapse class="btn btn-secondary">${readOnly ? 'Close' : 'Cancel'}</button>
            ${readOnly ? '' : html`<button type="submit" class="btn btn-primary">${submitLabel}</button>`}
          </div>
        </form>
        ${after ? html`<div class="${inset}" data-after>${after}</div>` : ''}
      </div>`);
    host.append(wrap);
    host.dataset.expanded = '';
    const form = $('form', wrap);
    const errBox = $('[data-error]', wrap);
    let closed = false;
    const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) close(null); };
    function close(value) {
      if (closed) return;
      closed = true;
      if (openExpander === close) openExpander = null;
      document.removeEventListener('keydown', onKey);
      delete host.dataset.expanded;
      wrap.classList.replace('grid-rows-[1fr]', 'grid-rows-[0fr]');
      setTimeout(() => wrap.remove(), 200);
      resolve(value);
    }
    openExpander = close;
    document.addEventListener('keydown', onKey);
    $('[data-collapse]', wrap).addEventListener('click', () => close(null));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('button[type=submit]', form);
      if (!btn || !onSubmit) return close(true);
      errBox.classList.add('hidden');
      btn.disabled = true;
      try {
        const result = await onSubmit(readForm(form), form);
        close(result === undefined ? true : result);
      } catch (err) {
        errBox.textContent = err.message || 'Something went wrong.';
        errBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
    // Animate open on the next frame, then bring the card into view
    requestAnimationFrame(() => requestAnimationFrame(() => wrap.classList.replace('grid-rows-[0fr]', 'grid-rows-[1fr]')));
    onMount?.(form, wrap);
    $('[autofocus]', wrap)?.focus({ preventScroll: true });
    setTimeout(() => host.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 220);
  });
}

/**
 * Click handler for expandable cards: clicking the card (but not its buttons,
 * links, inputs or open form) toggles it. open(card) should call expand().
 */
export function toggleOnClick(e, card, open) {
  if (e.target.closest('button, a, input, select, textarea, label, .expander')) return;
  if (card.dataset.expanded !== undefined) return collapseExpanded();
  open(card);
}

/**
 * Inserts a blank card at the top of `slot` and expands it with a form, for
 * creating a new item in place. The card is removed when collapsed.
 */
export async function expandNew(slot, { title, cardClass = '', ...opts }) {
  if (slot.querySelector('[data-expanded]')) { slot.querySelector('[autofocus]')?.focus(); return null; }
  const card = document.createElement('div');
  card.className = `card border-t-4 border-t-brand-500 p-5 mb-4 ${cardClass}`;
  card.innerHTML = String(html`<h2 class="text-lg font-semibold text-slate-900">${title}</h2>`);
  slot.prepend(card);
  const result = await expand(card, opts);
  setTimeout(() => card.remove(), 200);
  return result;
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = true }) {
  return modal({
    title,
    size: 'sm',
    submitLabel: confirmLabel,
    danger,
    body: html`<p class="text-sm leading-6 text-slate-600">${message}</p>`,
  }).then((v) => v === true);
}

export { esc };
