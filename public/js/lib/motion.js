/*
 * Smooth animations for adding, editing and deleting, applied app-wide:
 *  - delete: the item fades and shrinks away, and the gap closes smoothly
 *  - add:    new items slide in with a brief highlight
 *  - edit:   the saved item flashes briefly
 *  - other items glide to their new positions instead of jumping (FLIP)
 *
 * Works without changes to each screen: the API client tells us when a save or
 * delete succeeds, and mount() tells us when a list is redrawn. Items are
 * matched across redraws by their data-item or data-anim attribute.
 * Respects the "reduce motion" accessibility setting.
 */
import { setMountHook } from './html.js';
import { setMutationHook } from './api.js';

const KEYED = '[data-item], [data-anim]';
const keyOf = (el) => (el.dataset.item !== undefined ? `i:${el.dataset.item}` : `a:${el.dataset.anim}`);
const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const EASE = 'cubic-bezier(.2,.7,.2,1)';

/* ---------- what the person just interacted with ---------- */

let last = null;
const remember = (e) => { if (!e.target.closest?.('dialog')) last = { el: e.target, at: Date.now() }; };
document.addEventListener('click', remember, true);
document.addEventListener('submit', remember, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Enter') remember(e); }, true);

/** The item (card, row, note…) the last click or submit happened in, if still on screen. */
function targetItem() {
  if (!last || Date.now() - last.at > 20000 || !last.el.isConnected) return null;
  return last.el.closest(KEYED);
}

/* ---------- snapshot before a redraw, animate after it ---------- */

let pending = null; // { rects: Map(key → {x, y}), changed: key | null, expires }

function snapshot(changed) {
  const rects = new Map();
  for (const el of document.querySelectorAll(KEYED)) {
    const r = el.getBoundingClientRect();
    if (r.width || r.height) rects.set(keyOf(el), { x: r.left + scrollX, y: r.top + scrollY });
  }
  pending = { rects, changed, expires: Date.now() + 2500 };
}

/** Deleted item: fade and shrink, then collapse its space (lists) or let neighbours glide in (grids). */
async function leave(el) {
  const row = el.tagName === 'TR';
  const parent = getComputedStyle(el.parentElement).display;
  const collapse = !row && !parent.includes('grid') && !parent.includes('flex');
  await el.animate(
    [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: row ? 'translateX(24px)' : 'scale(.96)' }],
    { duration: 200, easing: 'ease-in', fill: 'forwards' },
  ).finished;
  if (!collapse) return;
  const cs = getComputedStyle(el);
  el.style.overflow = 'hidden';
  await el.animate([
    { height: `${el.offsetHeight}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop, marginBottom: cs.marginBottom, borderTopWidth: cs.borderTopWidth, borderBottomWidth: cs.borderBottomWidth },
    { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' },
  ], { duration: 220, easing: EASE, fill: 'forwards' }).finished;
}

const flash = (el, delay = 0) => el.animate(
  [{ boxShadow: '0 0 0 3px rgb(59 130 246 / .45)', backgroundColor: '#eff6ff' }, { boxShadow: '0 0 0 3px rgb(59 130 246 / 0)' }],
  { duration: 1400, delay, easing: 'ease-out' },
);

setMutationHook(async (method) => {
  if (reduced()) return;
  try {
    const target = targetItem();
    if (method === 'DELETE' && target) await leave(target);
    snapshot(method !== 'DELETE' && target ? keyOf(target) : null);
  } catch { /* animation is never allowed to break a save */ }
});

let scheduled = false;
setMountHook((root) => {
  if (!pending || scheduled) return;
  if (Date.now() > pending.expires) { pending = null; return; }
  if (!root.querySelector(KEYED)) return; // e.g. a loading spinner; wait for the real content
  // Screens sometimes redraw twice in a row, so animate what is on screen just before the next paint
  scheduled = true;
  requestAnimationFrame(() => { scheduled = false; play(); });
});

function play() {
  if (!pending) return;
  const { rects, changed } = pending;
  pending = null;
  const items = [...document.querySelectorAll(KEYED)];
  const known = items.filter((el) => rects.has(keyOf(el)));
  const added = items.filter((el) => !rects.has(keyOf(el)));
  // A different screen altogether (nothing in common): don't animate everything in
  if (!known.length && added.length > 1) return;

  for (const el of known) {
    if (el.parentElement.closest(KEYED)) continue; // its parent card moves it
    const was = rects.get(keyOf(el));
    const r = el.getBoundingClientRect();
    const dx = was.x - (r.left + scrollX);
    const dy = was.y - (r.top + scrollY);
    if ((Math.abs(dx) > 1 || Math.abs(dy) > 1) && Math.abs(dy) < innerHeight) {
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 320, easing: EASE });
    }
  }
  for (const el of known) if (keyOf(el) === changed) flash(el, 120);
  added.forEach((el, i) => {
    el.animate(
      [{ opacity: 0, transform: el.tagName === 'TR' ? 'translateX(-16px)' : 'translateY(-10px) scale(.98)' }, { opacity: 1, transform: 'none' }],
      { duration: 320, delay: Math.min(i, 5) * 40, easing: EASE, fill: 'backwards' },
    );
    if (added.length === 1) flash(el, 200);
  });
}
