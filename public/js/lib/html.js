/** Safe HTML templating: every interpolated value is escaped unless wrapped in raw(). */
class Raw {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}

export const raw = (s) => new Raw(String(s ?? ''));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const fmt = (v) => {
  if (v == null || v === false) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(fmt).join('');
  return esc(v);
};

export function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += fmt(values[i]) + strings[i + 1];
  return new Raw(out);
}

// Listeners registered with on() live until the element is next mounted,
// so re-rendering a view never stacks duplicate handlers.
const controllers = new WeakMap();
const signalFor = (el) => {
  if (!controllers.has(el)) controllers.set(el, new AbortController());
  return controllers.get(el).signal;
};

let mountHook = null;
/** Called after every mount (used by motion.js to animate redrawn lists). */
export const setMountHook = (fn) => { mountHook = fn; };

export function mount(el, tpl) {
  controllers.get(el)?.abort();
  controllers.delete(el);
  el.innerHTML = Array.isArray(tpl) ? tpl.join('') : String(tpl);
  try { mountHook?.(el); } catch { /* never break rendering */ }
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Delegated event helper: on(root, 'click', '[data-action=x]', (e, el) => ...) */
export function on(root, type, selector, handler) {
  root.addEventListener(type, (e) => {
    const el = e.target.closest(selector);
    if (el && root.contains(el)) handler(e, el);
  }, { signal: signalFor(root) });
}
