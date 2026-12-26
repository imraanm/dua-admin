/**
 * Enrollment Applications.
 *   #/app/enrollment              list (status tabs, search)
 *   #/app/enrollment/<id>         one application: details, verification, approval, letter, emails, history
 *   #/app/enrollment/settings     checks, applicant emails, reminders, number prefix
 */
import { html, mount, on, $, $$ } from '../lib/html.js';
import { api } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { pageHeader, statusBadge, badge, fmtDate, fmtDateTime, relTime, emptyState, confirmDialog, toast, expandNew, errorBox } from '../lib/ui.js';

const TONE = { awaiting_processing: 'amber', awaiting_correction: 'gray', awaiting_approval: 'blue', awaiting_letter: 'violet', pack_sent: 'blue', arrived: 'green', rejected: 'red', failed_validation: 'red' };
const FIELD = { applicantName: 'Applicant', email: 'Email', phone: 'Phone', receivedOn: 'Received on', notes: 'Notes' };
const EMAIL_STATUS = { sent: ['Sent', 'green'], saved: ['Saved, not sent (email not set up)', 'amber'], failed: ['Failed', 'red'], no_address: ['Not sent: no email address', 'amber'] };
const EMAIL_KIND = { message: 'Message from staff', access_code: 'Code to open their page', correction_received: 'Corrections received', correction_request: 'Correction link', correction_reminder: 'Correction reminder', failed_validation: 'Failed verification', rejected: 'Rejected', pack: 'Application pack', visa_followup: 'Visa follow-up', arrival: 'Arrival date and visa' };
// A form answer; a file answer reads "name (https://link)" and becomes a link to the file on the website
// Opens the copy saved from the email when there is one, otherwise the file on the website.
const formValue = (v, a) => html`${String(v).split('\n').map((line) => {
  const m = /^(.*) \((https:\/\/[^\s)]+)\)$/.exec(line);
  if (!m) return html`<span class="block">${line}</span>`;
  const savedId = a.formFileLinks?.[m[2]] ?? (a.applicationFiles || []).find((f) => f.name.toLowerCase() === m[1].trim().toLowerCase())?.id;
  return html`<span class="block">${icon('paperclip', 'size-3.5 inline text-slate-400')} <a href="${savedId ? `/api/apps/enrollment/files/${savedId}` : m[2]}" ${savedId ? '' : 'target="_blank" rel="noopener noreferrer"'} class="text-brand-700 hover:underline">${m[1]}</a></span>`;
})}`;
/** The form answers a check is about (its `documents` match the start of a form label), shown under the check. */
/** A short line under a form answer when the app read something different on the ID or passport copy. */
function fieldCheck(a, kind, docType) {
  const docs = (a.documentCheck?.documents || []).filter((d) => d.quality && d.quality.verdict !== 'unchecked' && (!docType || d.docType === docType));
  const label = (d) => (d.docType === 'passport' ? 'passport copy' : 'ID copy');
  const lines = docs.map((d) => {
    if (kind === 'name') {
      const m = d.quality.nameMatch;
      if (!m) return null;
      if (m.verdict === 'match') return ['ok', `Matches the name on the ${label(d)}.`];
      if (m.verdict === 'unread') return ['warn', `The name on the ${label(d)} couldn't be read. Check it by eye.`];
      return ['bad', `Doesn't match the name on the ${label(d)}${m.found.length ? ` (found only: ${m.found.join(' ')})` : ''}.`];
    }
    const m = d.quality.numberMatch;
    if (!m || m.verdict === 'no_form_number') return null;
    if (m.verdict === 'match') return ['ok', `Matches the number on the ${label(d)}.`];
    if (m.verdict === 'not_found') return ['warn', `This number couldn't be found on the ${label(d)}. Check it by eye.`];
    return ['bad', `Doesn't match the ${label(d)}, which shows ${m.read}.`];
  }).filter(Boolean);
  if (!lines.length) return '';
  const TONE = { ok: 'text-emerald-700', warn: 'text-amber-700', bad: 'text-rose-700' };
  return html`${lines.map(([t, text]) => html`<p class="mt-1 text-xs ${TONE[t]}">${icon(t === 'ok' ? 'check' : 'alert', 'size-3.5 inline -mt-0.5')} ${text}</p>`)}`;
}
/** Which copy a form answer's number belongs to: "ID Number" → id, "Passport Number" → passport. */
// What the coordinator checks on the name and the ID or passport number (shown under those answers while verifying)
const VERIFY_GUIDE = {
  name: 'The name and surname on the form match those on the uploaded ID or passport copy and the other documents.',
  number: 'The ID number or passport number on the form matches the uploaded ID or passport copy.',
};
const numberDocType = (label) => (!/number|\bno\b/i.test(label) ? null : /passport/i.test(label) ? 'passport' : /\b(id|identity)\b/i.test(label) ? 'id' : null);
const fileLink = (f) => html`<a href="/api/apps/enrollment/files/${f.id}" class="text-brand-700 hover:underline">${f.name}</a> <span class="text-xs text-slate-400">${Math.max(1, Math.round(f.size / 1024))} KB</span>`;

/* ---------- ID and passport copies: clear enough to read? ---------- */

const DOC_LABEL = { id: 'ID copy', passport: 'Passport copy' };
const VERDICT = { good: ['Clear', 'green'], poor: ['Unclear', 'red'], unchecked: ['Couldn’t check', 'amber'] };
const qualityBadge = (q) => (q ? badge(...VERDICT[q.verdict]) : badge('Not checked yet', 'gray'));
/** What the app found on one ID or passport copy: clear or not, what it read, and Check again. */
function copyQuality(f, ctx, { link = true } = {}) {
  const q = f.quality;
  return html`
    <div class="mt-1.5 text-xs">
      <div class="flex flex-wrap items-center gap-2"><span class="text-slate-500">Copy check:</span>${qualityBadge(q)}
        ${ctx.can('enrollment.validate') ? html`<button type="button" data-doc-action="check" class="inline-flex items-center gap-1 text-slate-500 hover:text-slate-800">${icon('refresh', 'size-3.5')} Check again</button>` : ''}</div>
      ${link ? html`<div class="mt-0.5">${icon('paperclip', 'size-3.5 inline text-slate-400')} ${fileLink(f)}</div>` : ''}
      ${q?.problems?.length ? html`<ul class="mt-1 list-disc pl-5 text-rose-700">${q.problems.map((p) => html`<li>${p}</li>`)}</ul>` : ''}
      ${q && q.verdict !== 'unchecked' ? html`<p class="mt-0.5 text-slate-500">${q.width} × ${q.height} px · sharpness ${q.sharpness} · ${q.readableWords ?? '?'} words read${q.mrz?.found ? ` · passport code line found${q.mrz.valid ? ' and valid' : ''}` : ''}${q.idNumber ? ` · ID number ${q.idNumber} read` : ''}</p>` : ''}
    </div>`;
}
/** The form question a file was uploaded under ("ID Copy", "Report Card 2"), by its own link on the form. */
function fieldOfFile(a, fileId) {
  const urls = Object.entries(a.formFileLinks || {}).filter(([, id]) => id === fileId).map(([u]) => u);
  return Object.entries(a.formFields || {}).find(([, v]) => urls.some((u) => String(v).includes(`(${u})`)))?.[0] || null;
}
/** The copies a file answer ("ID Copy", "Passport Copy") links to. */
const copiesOf = (a, value) => {
  const ids = [...String(value).matchAll(/\((https:[^)\s]+)\)/g)].map((m) => a.formFileLinks?.[m[1]]).filter(Boolean);
  return (a.documentCheck?.documents || []).filter((d) => ids.includes(d.id));
};

const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const status = (a) => statusBadge(a.statusLabel, TONE[a.status]);
const waitedHours = (since) => (Date.now() - Date.parse(since)) / 36e5;

/** Which list a person sees first: their own work. */
function defaultStatus(ctx) {
  if (ctx.can('enrollment.validate')) return 'awaiting_processing';
  if (ctx.can('enrollment.decide')) return 'awaiting_approval';
  if (ctx.can('enrollment.letters')) return 'awaiting_letter';
  return '';
}

/* ---------- list ---------- */

async function listView(el, ctx) {
  const st = ctx.query.status ?? defaultStatus(ctx);
  const q = ctx.query.q || '';
  const params = new URLSearchParams({ ...(st && { status: st }), ...(q && { q }) });
  const { applications, statuses, counts, reminderAfterHours, mail, replies } = await api.get(`/apps/enrollment${params.size ? `?${params}` : ''}`);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const canCreate = ctx.can('enrollment.create');
  const go = (next) => {
    const s = next.status ?? st;
    const qq = next.q ?? q;
    const p = new URLSearchParams({ status: s, ...(qq && { q: qq }) });
    ctx.navigate(`/app/enrollment?${p}`, { replace: true });
  };

  mount(el, html`
    ${pageHeader('Enrollment Applications', 'Applications sent to the institution.', html`
      ${ctx.can('enrollment.settings') ? html`<a href="#/app/enrollment/settings" class="btn btn-secondary">${icon('admin', 'size-4')} Settings</a>` : ''}
      ${mail ? html`<a href="#/app/enrollment/inbox" class="btn btn-secondary">${icon('mail', 'size-4')} Applications mailbox</a>` : ''}
      ${replies ? html`<a href="#/app/enrollment/replies" class="btn btn-secondary">${icon('mail', 'size-4')} Replies to file${replies.unassigned ? ` (${replies.unassigned})` : ''}</a>` : ''}
      ${canCreate ? html`<button data-action="new" class="btn btn-primary">${icon('plus', 'size-4')} Log application</button>` : ''}`)}
    ${mail?.attention ? html`<a href="#/app/enrollment/inbox" class="mb-4 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 hover:bg-amber-100">${icon('mail', 'size-4')} ${mail.attention} application email${mail.attention === 1 ? '' : 's'} could not be read automatically and need${mail.attention === 1 ? 's' : ''} your attention.</a>` : ''}
    ${replies?.unassigned ? html`<a href="#/app/enrollment/replies" class="mb-4 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 hover:bg-amber-100">${icon('mail', 'size-4')} ${replies.unassigned} applicant repl${replies.unassigned === 1 ? 'y' : 'ies'} couldn’t be matched to an application. File ${replies.unassigned === 1 ? 'it' : 'them'} by hand.</a>` : ''}
    <div class="mb-4 flex flex-col gap-3 xl:flex-row xl:items-center">
      <div class="flex flex-wrap gap-1.5">
        ${[...statuses.map((s) => ({ ...s, n: counts[s.key] ?? 0 })), { key: '', label: 'All', n: total }].map((s) => html`
          <button type="button" data-status="${s.key}" class="btn btn-sm ${s.key === st ? 'btn-primary' : 'btn-secondary'}" aria-pressed="${s.key === st}">${s.label} <span class="opacity-70">${s.n}</span></button>`)}
      </div>
      <form id="e-search" class="relative xl:ml-auto xl:w-72">
        <span class="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-400">${icon('search', 'size-4')}</span>
        <input name="q" type="search" class="input pl-9" placeholder="Search name, email or number" value="${q}">
      </form>
    </div>
    <div id="new-slot"></div>
    <div class="card overflow-x-auto">
      ${applications.length ? html`
        <table class="table-base">
          <thead class="bg-slate-50/80"><tr><th>Applicant</th><th class="hidden sm:table-cell">Number</th><th>Status</th><th class="hidden md:table-cell">Received</th></tr></thead>
          <tbody class="divide-y divide-slate-200">
            ${applications.map((a) => {
              const late = a.waitingSince && waitedHours(a.waitingSince) >= reminderAfterHours;
              return html`
              <tr data-open="${a.id}" class="cursor-pointer hover:bg-slate-50">
                <td><div class="font-medium text-slate-900">${a.applicantName}${a.unreadMessages ? html` <span class="ml-1 inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">${icon('mail', 'size-3')} ${a.unreadMessages} new</span>` : ''}</div><div class="text-xs text-slate-500">${a.email || a.phone || ''}</div>
                  ${a.returnedReason ? html`<div class="mt-1 text-xs text-rose-700">${icon('alert', 'size-3.5 inline -mt-0.5')} Sent back: ${a.returnedReason}</div>` : ''}</td>
                <td class="hidden sm:table-cell"><span class="font-mono text-xs ${a.applicationNumber ? 'text-slate-800' : 'text-slate-400'}">${a.applicationNumber || a.reference}</span></td>
                <td>${status(a)}${a.paperWith ? html`<div class="mt-1 text-xs text-slate-500">${icon('printer', 'size-3.5 inline -mt-0.5')} ${a.paperWith.back ? `Back from ${a.paperWith.approver}` : `On paper with ${a.paperWith.approver}`}</div>` : ''}${late ? html`<div class="mt-1 text-xs text-rose-600">Waiting ${relTime(a.waitingSince).replace(' ago', '')}</div>` : ''}</td>
                <td class="hidden md:table-cell text-sm text-slate-600">${fmtDate(a.receivedOn)}</td>
              </tr>`;
            })}
          </tbody>
        </table>` : emptyState('enrollment', q ? 'No matching applications' : 'Nothing here', q ? '' : 'No applications have this status.')}
    </div>`);

  on(el, 'click', '[data-open]', (_e, tr) => ctx.navigate(`/app/enrollment/${tr.dataset.open}`));
  on(el, 'click', '[data-status]', (_e, b) => go({ status: b.dataset.status }));
  $('#e-search', el).addEventListener('submit', (e) => { e.preventDefault(); go({ q: e.target.q.value.trim() }); });
  on(el, 'click', '[data-action=new]', async () => {
    const created = await expandNew($('#new-slot', el), {
      title: 'Log an application',
      body: detailsForm({}),
      submitLabel: 'Log application',
      onSubmit: (v) => api.post('/apps/enrollment', v),
    });
    if (created?.application) { toast('Application logged.'); ctx.navigate(`/app/enrollment/${created.application.id}`); }
  });
}

const detailsForm = (a, disabled = false) => html`
  <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
    <label class="block sm:col-span-2"><span class="label">Applicant name <span class="req">*</span></span><input name="applicantName" class="input" value="${a.applicantName || ''}" required maxlength="150" ${a.id ? '' : 'autofocus'} ${disabled ? 'disabled' : ''}>${fieldCheck(a, 'name')}</label>
    <label class="block"><span class="label">Email <span class="opt">(needed to email the applicant)</span></span><input name="email" type="email" class="input" value="${a.email || ''}" maxlength="254" ${disabled ? 'disabled' : ''}></label>
    <label class="block"><span class="label">Phone <span class="opt">(optional)</span></span><input name="phone" class="input" value="${a.phone || ''}" maxlength="40" ${disabled ? 'disabled' : ''}></label>
    <div><span class="label">Received on</span><p class="py-2 text-sm text-slate-900">${a.receivedOn ? fmtDate(a.receivedOn) : 'Today (set automatically)'}</p></div>
    <label class="block sm:col-span-2"><span class="label">Notes <span class="opt">(optional)</span></span><textarea name="notes" class="input" rows="3" maxlength="5000" ${disabled ? 'disabled' : ''}>${a.notes || ''}</textarea></label>
  </div>`;

/* ---------- the application's details, in cards ---------- */

/** Which card a form answer goes in (anything else is a biographic detail). */
function cardOf(label) {
  if (/^parent\s*\/?\s*guardian/i.test(label)) return 'parent';
  if (/liable for (the )?payment|payment of fees/i.test(label)) return 'fees';
  if (/course|hafi[zd]|qur'?aa?n|quraan|proficiency|previous|institut|report card|academic|madrasah|reason for selecting|aalim|aalimah|studies/i.test(label)) return 'academic';
  return 'bio';
}
const CARDS = [['bio', 'Biographic details'], ['parent', 'Parent/Guardian details'], ['academic', 'Academic details'], ['fees', 'Liability for payment of fees']];

const subCard = (title, body) => html`
  <div class="rounded-lg border border-slate-200 p-4">
    <h3 class="mb-3 text-sm font-semibold text-slate-900">${title}</h3>
    ${body}
  </div>`;
/* ---------- answers that look wrong ---------- */

// A hint only: the coordinator decides whether an answer is valid
const LETTERS = /[a-z]/i;
/** A word that doesn't look like a word: no vowel (y counts in longer words), or five consonants in a row. */
/** Typed by repeating a few keys ("rwerwerew", "645645645") or along a keyboard row ("asdf"). */
const repetitive = (s) => {
  const x = s.toLowerCase();
  if (x.length < 6) return false;
  const runs = [...x.matchAll(/(.{2,3})\1+/g)].map((m) => m[0].length);
  if (runs.length && Math.max(...runs) / x.length >= 2 / 3) return true;
  return /qwer|asdf|sdfg|dfgh|zxcv|xcvb/.test(x);
};
const oddWord = (w) => {
  const x = w.toLowerCase().replace(/[^a-z]/g, '');
  if (!x) return false;
  return (!/[aeiou]/.test(x) && (!x.includes('y') || x.length < 3)) || /[^aeiouy]{5}/.test(x) || repetitive(x);
};
const luhn13 = (d) => { let sum = 0; for (let i = 0; i < 13; i++) { let v = Number(d[12 - i]); if (i % 2) { v *= 2; if (v > 9) v -= 9; } sum += v; } return sum % 10 === 0; };
const ageFromSaId = (d) => {
  const yy = Number(d.slice(0, 2)); const mm = Number(d.slice(2, 4)); const dd = Number(d.slice(4, 6));
  const now = new Date(); const year = yy + (yy > now.getFullYear() % 100 ? 1900 : 2000);
  const born = new Date(year, mm - 1, dd);
  if (born.getMonth() !== mm - 1) return null;
  let age = now.getFullYear() - year; if (now < new Date(now.getFullYear(), mm - 1, dd)) age--;
  return age;
};
const countOf = (fields, re) => Object.keys(fields).filter((k) => re.test(k)).length;

/** Why an answer looks wrong, or null. */
function unusual(label, value, a) {
  const v = String(value ?? '').trim();
  if (!v || v === '—' || /\(https?:\/\//.test(v)) return null; // empty, or a file
  const l = label.toLowerCase();
  const fields = a.formFields || {};
  const digits = v.replace(/\D/g, '');
  if (/(^|\b)(name|surname|first name)$/.test(l) || l === 'applicant name' || /^full name/.test(l) || /guardian name$/.test(l)) {
    if (/\d/.test(v)) return 'A name with numbers in it.';
    const odd = v.split(/\s+/).filter(oddWord);
    if (odd.length) return `${odd.map((w) => `“${w}”`).join(', ')} doesn’t look like a name.`;
    if (v.replace(/[^a-z]/gi, '').length < 3) return 'Very short for a name.';
    return null;
  }
  if (/e-?mail/.test(l)) return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v) ? null : 'This doesn’t look like an email address.';
  if (/(contact number|phone|cell|mobile|telephone|whatsapp)/.test(l) && !LETTERS.test(v.replace(/ext/i, ''))) {
    if (digits.length < 9 || digits.length > 15) return `${digits.length} digits: phone numbers usually have 10 to 13.`;
    return repetitive(digits.replace(/^(\+?27|0)/, '')) ? 'The digits repeat, as if typed at random.' : null;
  }
  if (/\bid (number|no)\b/.test(l)) {
    if (digits.length !== 13 || !luhn13(digits)) return 'This isn’t a valid South African ID number (13 digits).';
    const age = ageFromSaId(digits); const typed = Number(fields.Age);
    if (age != null && typed && Math.abs(age - typed) > 1) return `By this ID number the applicant is ${age}, but the form says ${typed}.`;
    return null;
  }
  if (/passport (number|no)/.test(l)) return /^[A-Z0-9]{6,9}$/i.test(v.replace(/[\s-]/g, '')) ? null : 'Passport numbers are usually 6 to 9 letters and digits.';
  if (/expiry/.test(l)) {
    const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(v);
    if (!m) return null;
    const exp = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    const soon = new Date(); soon.setMonth(soon.getMonth() + 6);
    return exp < new Date() ? 'This date has passed: the passport has expired.' : exp < soon ? 'The passport expires within 6 months.' : null;
  }
  if (l === 'age') { const n = Number(v); return !Number.isInteger(n) || n < 10 || n > 80 ? 'An unusual age.' : null; }
  const counted = [[/^number of report cards/, /^Report Card \d+$/, 'report cards'], [/^number of previous institutes/, /^Institute Name \(\d+\)$/, 'institutes'],
    [/^number of current\/previous students/, /^Full Name of Current\/Previous Student \(\d+\)$/, 'students']].find(([re]) => re.test(l));
  if (counted) { const n = countOf(fields, counted[1]); return Number(v) !== n ? `The form says ${v}, but ${n} ${counted[2]} ${n === 1 ? 'is' : 'are'} filled in.` : null; }
  if (/address|details|reason|institute name/.test(l) || v.split(/\s+/).length >= 3) {
    const words = v.split(/\s+/).filter((w) => LETTERS.test(w));
    const odd = words.filter(oddWord);
    if (words.length && odd.length / words.length >= 0.3) return 'This looks like random letters.';
  }
  return null;
}

/**
 * One answer. While the application is being verified, each answer can be marked as not valid (with an optional
 * reason that goes into the email to the applicant), and an answer that looks wrong says why.
 */
function answer(label, value, extra = '', wide = false, { a, canVerify = false, raw = value, guide = null } = {}) {
  const flag = a?.verification?.flags?.find((f) => f.field === label);
  const fixed = a?.corrections?.fields?.find((f) => f.field === label);
  const hint = a && a.status === 'awaiting_processing' ? unusual(label, raw, a) : null;
  return html`
  <div class="py-3 ${flag ? 'rounded-md bg-rose-50 px-2 -mx-2' : fixed ? 'rounded-md bg-amber-50 px-2 -mx-2 ring-1 ring-amber-200' : ''}" data-flag-field="${canVerify ? label : ''}">
   <div class="flex items-start gap-4">
    <div class="min-w-0 flex-1">
    <dt class="text-slate-500">${label}${fixed ? html` <span class="ml-1 text-xs font-medium text-amber-800">${icon('pencil', 'size-3 inline -mt-0.5')} Corrected by the applicant</span>` : ''}</dt>${guide && a?.status === 'awaiting_processing' ? html`<p class="mb-1 text-xs text-slate-500">${guide}</p>` : ''}<dd class="text-slate-900 break-words">${value}${extra}</dd>
    ${fixed ? html`<div class="mt-1 text-xs text-slate-600"><span class="text-slate-500">Before${fixed.reason ? ` (marked invalid: ${fixed.reason})` : ''}:</span> ${fixed.before == null || fixed.before === '' ? html`<span class="text-slate-400">none</span>` : html`<span class="line-through decoration-slate-400">${formValue(fixed.before, a)}</span>`}</div>` : ''}
    ${hint ? html`<p class="mt-1 text-xs text-amber-700">${icon('alert', 'size-3.5 inline -mt-0.5')} Looks unusual: ${hint}</p>` : ''}
    ${flag ? html`<p class="mt-1 text-xs text-rose-700">${icon('x', 'size-3.5 inline -mt-0.5')} Marked as invalid${flag.reason ? `: ${flag.reason}` : ''}</p>` : ''}
    </div>
    ${canVerify ? html`<button type="button" data-flag-toggle class="btn btn-secondary btn-sm shrink-0 hover:text-rose-700">${icon('x', 'size-3.5')} <span>Mark as invalid</span></button>` : ''}
   </div>
    ${canVerify ? html`
      <div data-flag-box class="mt-2 hidden">
        <input data-flag-reason class="input py-1 text-xs" maxlength="300" placeholder="Why? (optional, included in the email to the applicant)">
      </div>` : ''}
  </div>`;
}

/** Which card a verification check belongs in: the card of the answers it looks at (Biographic when unsure). */
function checkCard(c) {
  const cards = (c.documents || []).map(cardOf);
  return cards.find((x) => x !== 'bio') || (cards.length ? 'bio' : null);
}
const FINE = 'btn btn-secondary btn-sm cursor-pointer has-[:checked]:border-emerald-400 has-[:checked]:bg-emerald-50 has-[:checked]:text-emerald-800';
const NOT_FINE = 'btn btn-secondary btn-sm cursor-pointer has-[:checked]:border-rose-400 has-[:checked]:bg-rose-50 has-[:checked]:text-rose-800';
/**
 * One verification check, where the coordinator reads the answers it is about: Fine / Not fine buttons while it is
 * being verified (they belong to the verification form at the foot of the card), or the result once it was.
 */
function checkRow(c, { canVerify, result }) {
  if (canVerify) {
    return html`
      <li class="flex flex-col gap-2 p-3 sm:flex-row sm:items-start">
        <div class="min-w-0 flex-1"><div class="text-sm font-medium text-slate-900">${c.label}</div>${c.description ? html`<div class="text-xs text-slate-500">${c.description}</div>` : ''}</div>
        <div class="flex shrink-0 gap-2" role="radiogroup" aria-label="${c.label}">
          <label class="${FINE}"><input type="radio" class="sr-only" form="verify-form" name="c${c.id}" value="yes"> ${icon('check', 'size-3.5')} Fine</label>
          <label class="${NOT_FINE}"><input type="radio" class="sr-only" form="verify-form" name="c${c.id}" value="no"> ${icon('x', 'size-3.5')} Not fine</label>
        </div>
      </li>`;
  }
  return html`<li class="flex items-center gap-2 p-3 text-sm"><span class="${result.ok ? 'text-emerald-600' : 'text-rose-600'}">${icon(result.ok ? 'check' : 'x', 'size-4')}</span>${result.label}<span class="ml-auto text-xs ${result.ok ? 'text-emerald-700' : 'text-rose-700'}">${result.ok ? 'Fine' : 'Not fine'}</span></li>`;
}
const checksBlock = (rows, canVerify) => (rows.length ? html`
  <div class="mt-4 rounded-lg ${canVerify ? 'border border-brand-200 bg-brand-50/40' : 'border border-slate-200'}">
    <p class="px-3 pt-3 text-xs font-semibold tracking-wide text-slate-500 uppercase">Verification</p>
    <ul class="divide-y divide-slate-200">${rows}</ul>
  </div>` : '');

function detailCards(a, canEdit, { checks = [], canVerify = false, ctx } = {}) {
  const groups = { bio: [], parent: [], academic: [], fees: [] };
  const shown = new Set(); // ID and passport copies shown under their answer
  for (const [k, v] of Object.entries(a.formFields || {})) {
    const copies = copiesOf(a, v);
    copies.forEach((d) => shown.add(d.id));
    const extra = html`${numberDocType(k) ? fieldCheck(a, 'number', numberDocType(k)) : ''}${copies.map((d) => copyQuality(d, ctx, { link: false }))}`;
    groups[cardOf(k)].push(answer(k, formValue(v, a), extra, String(v).length > 60, { a, canVerify: canVerify && a.locked, raw: v, guide: numberDocType(k) ? VERIFY_GUIDE.number : null }));
  }
  // The applicant's name, email and phone open the biographic details (as a form when they can still be edited)
  if (a.locked || !canEdit) {
    groups.bio.unshift(
      answer('Applicant name', a.applicantName, fieldCheck(a, 'name'), true, { a, canVerify: canVerify && a.locked, guide: VERIFY_GUIDE.name }),
      answer('Email', a.email || '—', '', false, { a, canVerify: canVerify && a.locked }), answer('Phone', a.phone || '—', '', false, { a, canVerify: canVerify && a.locked }),
    ); // (the received date is shown under the applicant's name at the top)
  }
  const dl = (rows) => html`<dl class="-my-3 divide-y divide-slate-100 text-sm">${rows}</dl>`;
  // The verification checks (being answered, or as answered) go in the card they are about
  const v = a.verification;
  const items = canVerify ? checks.map((c) => ({ c, card: checkCard(c) }))
    : v ? v.checks.map((r) => { const c = checks.find((x) => x.id === r.id); return { c: c || { id: r.id, label: r.label }, result: r, card: c ? checkCard(c) : null }; }) : [];
  const rowsFor = (key) => items.filter((x) => x.card === key).map((x) => checkRow(x.c, { canVerify, result: x.result }));
  // The ID and passport copy check sits with the biographic details
  // Copies that aren't the answer to a form question (an attachment named "passport.pdf") are listed on their own
  const others = (a.documentCheck?.documents || []).filter((d) => !shown.has(d.id));
  const copies = others.length ? html`
    <div class="mt-4 rounded-lg border border-slate-200 p-3">
      <p class="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">ID and passport copies</p>
      ${others.map((d) => html`<div class="text-sm"><span class="font-medium">${DOC_LABEL[d.docType]}</span>${copyQuality(d, ctx)}</div>`)}
    </div>` : a.documentCheck?.running ? html`<p class="mt-3 text-xs text-slate-500">Checking the ID and passport copies…</p>` : '';
  const cards = CARDS.filter(([key]) => groups[key].length || rowsFor(key).length)
    .map(([key, title]) => subCard(title, html`${groups[key].length ? dl(groups[key]) : ''}${key === 'bio' ? copies : ''}${checksBlock(rowsFor(key), canVerify)}`));
  a._otherChecks = items.filter((x) => !x.card).map((x) => checkRow(x.c, { canVerify, result: x.result }));
  cards.push(subCard(`All attachments${a.applicationFiles.length ? ` (${a.applicationFiles.length})` : ''}`, a.applicationFiles.length
    ? html`<ul class="space-y-1.5 text-sm">${a.applicationFiles.map((f) => html`<li class="sm:flex sm:gap-3"><span class="shrink-0 text-slate-500 sm:w-56">${fieldOfFile(a, f.id) || 'Attached to the email'}</span><span>${icon('paperclip', 'size-3.5 inline text-slate-400')} ${fileLink(f)}</span></li>`)}</ul>`
    : html`<p class="text-sm text-slate-500">No attachments.</p>`));
  return cards;
}

/* ---------- one application ---------- */

const section = (title, body, extra = '') => html`
  <section class="card p-5 ${extra}">
    <h2 class="mb-4 text-base font-semibold text-slate-900">${title}</h2>
    ${body}
  </section>`;

const by = (x) => html`<span class="font-medium text-slate-800">${x.by?.name || 'Someone'}</span> · <time title="${fmtDateTime(x.at)}">${fmtDateTime(x.at)}</time>`;

function historyHtml(entries) {
  if (!entries.length) return html`<p class="text-sm text-slate-500">Nothing has been logged yet.</p>`;
  const TEXT = {
    'enrollment.create': 'logged the application', 'enrollment.update': 'edited the details',
    'enrollment.verified': 'verified the application and sent it for approval', 'enrollment.verification_failed': 'marked the application as failing verification',
    'enrollment.approved': 'approved the application', 'enrollment.rejected': 'rejected the application',
    'enrollment.pack_sent': 'sent the application pack', 'enrollment.visa': 'updated the visa status', 'enrollment.letter_upload': 'uploaded the ATII letter', 'enrollment.returned': 'declined the application and sent it back to the coordinators',
    'enrollment.visa_document': 'added the visa document', 'enrollment.arrived': 'marked the student as arrived', 'enrollment.applicant_stopped': 'asked to stop the follow-up emails',
    'enrollment.document_unclear': 'found an unclear ID or passport copy',
    'enrollment.correction_requested': 'marked answers as invalid and emailed the applicant a link to correct them',
    'enrollment.corrected': 'corrected their application',
    'enrollment.paper_printed': 'printed the application for the Approver',
    'enrollment.paper_printed_undone': 'unticked “Printed” (and the steps after it)',
    'enrollment.paper_sent': 'delivered the printed application to the Approver',
    'enrollment.paper_sent_undone': 'unticked “Delivered to the Approver”',
    'enrollment.paper_returned': 'received the printed application back from the Approver',
    'enrollment.paper_returned_undone': 'undid receiving the printed application back',
    'enrollment.atii_approved': 'approved the application as ATII Coordinator; the ATII Letter was generated',
    'enrollment.message_in': 'replied by email',
    'enrollment.message_out': 'wrote to the applicant',
    'enrollment.message_filed': 'filed a reply under this application',
    'enrollment.contact_note': 'logged a phone call or contact',
    'enrollment.applicant_opened': 'entered the emailed code and opened their page',
    'enrollment.correction_expired': 'expired before the applicant corrected it: the application failed verification',
    'enrollment.correction_cancelled': 'failed the application instead of waiting for corrections, and asked the applicant to re-apply',
    'enrollment.document_mismatch': 'found that the name or number on an ID or passport copy may not match the form',
  };
  const val = (k, v) => (v == null || v === '' ? html`<span class="text-slate-400">none</span>` : k === 'receivedOn' ? fmtDate(v) : v);
  return html`<ol class="space-y-3">${entries.map((e) => {
    const d = e.details || {};
    return html`
    <li class="flex gap-3">
      <span class="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full ${/rejected|failed|returned|unclear/.test(e.action) ? 'bg-rose-50 text-rose-600' : /verified|approved|letter/.test(e.action) ? 'bg-emerald-50 text-emerald-600' : 'bg-slate-100 text-slate-500'}">${icon(e.action === 'enrollment.create' ? 'plus' : e.action === 'enrollment.update' ? 'pencil' : 'check', 'size-3.5')}</span>
      <div class="min-w-0 flex-1 text-sm text-slate-700">
        <p><span class="font-medium text-slate-900">${e.actor}</span> ${TEXT[e.action] || e.action}
          <time class="ml-1 text-xs whitespace-nowrap text-slate-400" title="${fmtDateTime(e.at)}">${relTime(e.at)}</time></p>
        ${d.changes ? html`<ul class="mt-1 space-y-0.5 text-xs text-slate-600">${Object.entries(d.changes).map(([k, c]) => html`
          <li><span class="text-slate-500">${FIELD[k] || k}:</span> ${val(k, c.from)} <span class="text-slate-400">→</span> <span class="font-medium text-slate-800">${val(k, c.to)}</span></li>`)}</ul>` : ''}
        ${d.applicationNumber && (e.action === 'enrollment.verified' || e.action === 'enrollment.correction_requested') ? html`<p class="mt-0.5 text-xs text-slate-500">Application number ${d.applicationNumber}</p>` : ''}
        ${d.onBehalfOf ? html`<p class="mt-0.5 text-xs text-slate-500">On behalf of ${d.onBehalfOf} (on paper)</p>` : ''}
        ${d.approver && e.action.startsWith('enrollment.paper_') ? html`<p class="mt-0.5 text-xs text-slate-500">Approver: ${d.approver}</p>` : ''}
        ${d.failed?.length ? html`<p class="mt-0.5 text-xs text-slate-500">Not fine: ${d.failed.join(', ')}</p>` : ''}
        ${d.note || d.comment || d.reason ? html`<blockquote class="mt-1 border-l-2 border-slate-200 pl-3 text-xs whitespace-pre-line text-slate-600">${d.note || d.comment || d.reason}</blockquote>` : ''}
        ${d.reference && e.action === 'enrollment.pack_sent' ? html`<p class="mt-0.5 text-xs text-slate-500">ATII reference ${d.reference} · ${(d.documents || []).join(', ')}</p>` : ''}
        ${e.action === 'enrollment.visa' ? html`<p class="mt-0.5 text-xs text-slate-500">${d.status || 'No status'}${d.arrivalDate ? ` · arriving ${fmtDate(d.arrivalDate)}` : ''}${d.followUps ? ` · follow-up emails ${d.followUps}` : ''}</p>` : ''}
        ${e.action === 'enrollment.arrived' && d.date ? html`<p class="mt-0.5 text-xs text-slate-500">Arrived ${fmtDate(d.date)}</p>` : ''}
        ${d.file ? html`<p class="mt-0.5 text-xs text-slate-500">${d.file}</p>` : ''}
        ${/enrollment\.document_(unclear|mismatch)/.test(e.action) && d.documents?.length ? html`<ul class="mt-0.5 space-y-0.5 text-xs text-slate-500">${d.documents.map((x) => html`<li>${x}</li>`)}</ul>` : ''}
      </div>
    </li>`;
  })}</ol>`;
}

/** The whole conversation with the applicant: the app's emails, staff messages, the applicant's replies and phone notes. */
function conversationHtml(a) {
  const items = [
    ...a.emails.map((m) => ({ ...m, type: m.kind === 'message' ? 'staff' : 'auto' })),
    ...a.messages.map((m) => ({ ...m, type: m.direction === 'in' ? 'in' : 'note' })),
  ].sort((x, y) => String(x.at).localeCompare(String(y.at)));
  if (!items.length) return html`<p class="text-sm text-slate-500">No messages yet.</p>`;
  const bubble = {
    auto: 'border-slate-200 bg-white', staff: 'border-brand-200 bg-brand-50/60', in: 'border-emerald-200 bg-emerald-50/60', note: 'border-amber-200 bg-amber-50/60',
  };
  return html`<ul class="space-y-3" data-conversation>${items.map((m) => html`
    <li class="rounded-lg border px-3 py-2 text-sm ${bubble[m.type]}">
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium text-slate-900">${m.type === 'auto' ? EMAIL_KIND[m.kind] || m.kind
          : m.type === 'staff' ? `${m.by?.name || 'Staff'} wrote`
          : m.type === 'in' ? `${a.applicantName} replied`
          : `${m.kind === 'other' ? 'Note' : 'Phone call'} logged by ${m.by?.name || 'staff'}`}</span>
        ${m.type === 'auto' || m.type === 'staff' ? (m.status === 'sent' ? '' : badge(...(EMAIL_STATUS[m.status] || [m.status, 'gray']))) : ''}
        ${m.unread ? badge('New', 'green') : ''}
      </div>
      <div class="text-xs text-slate-500">${fmtDateTime(m.at)}${m.type === 'in' && m.fromEmail && m.fromEmail !== (a.email || '').toLowerCase() ? ` · from ${m.fromEmail}` : ''}${m.type === 'auto' && m.to ? ` · to ${m.to}` : ''}</div>
      ${m.error && m.status === 'failed' ? html`<div class="text-xs text-rose-700">${m.error}</div>` : ''}
      ${m.type === 'auto' ? html`
        ${m.attachments?.length ? html`<div class="text-xs text-slate-500">${icon('paperclip', 'size-3 inline -mt-0.5')} ${m.attachments.join(', ')}</div>` : ''}
        <details class="mt-1 text-xs text-slate-600"><summary class="cursor-pointer">Show the email</summary><p class="mt-1 font-medium">${m.subject}</p><p class="mt-1 whitespace-pre-line">${m.body}</p></details>`
      : html`<p class="mt-1 whitespace-pre-line text-slate-700">${m.body || '(empty)'}</p>
        ${m.attachments?.length ? html`<div class="mt-1 space-y-0.5 text-xs">${m.attachments.map((f) => html`<div>${icon('paperclip', 'size-3 inline -mt-0.5 text-slate-400')} ${fileLink(f)}</div>`)}</div>` : ''}
        ${m.fullText ? html`<details class="mt-1 text-xs text-slate-600"><summary class="cursor-pointer">Show the whole email</summary><p class="mt-1 whitespace-pre-line">${m.fullText}</p></details>` : ''}`}
    </li>`)}</ul>`;
}

async function detailView(el, ctx, id) {
  const { application: a, checks, packDocuments, visaStatuses, correctionDays, canMessage, approvers = [] } = await api.get(`/apps/enrollment/${id}`);
  ctx.setTitle(`${a.applicationNumber || a.reference} · ${a.applicantName}`);
  const reload = () => detailView(el, ctx, id);
  const canEdit = ctx.can('enrollment.edit') && a.status === 'awaiting_processing';
  const canVerify = ctx.can('enrollment.validate') && a.status === 'awaiting_processing';
  const canDecide = ctx.can('enrollment.decide') && a.status === 'awaiting_approval';
  const canLetter = ctx.can('enrollment.letters') && a.status === 'awaiting_letter';
  const canPack = ctx.can('enrollment.validate') && a.status === 'awaiting_pack';
  const yrs = (n) => `${n} year${Number(n) === 1 ? '' : 's'}`;

  const v = a.verification;
  // Verification: each check is answered in the card it is about (above); this is where it is submitted
  const verificationFooter = () => (canVerify ? html`
    <form id="verify-form" class="space-y-4" novalidate>
      ${checksBlock(a._otherChecks, true)}
      <label class="block" data-study-years><span class="label">Duration of study (years) <span class="req">*</span> <span class="opt">(needed to submit for approval)</span></span>
        <input name="studyYears" type="number" inputmode="decimal" min="0.5" max="20" step="0.5" class="input w-40" value="${a.studyYears ?? ''}"></label>
      <label class="block"><span class="label">Note <span class="opt">(optional; included in the email to the applicant)</span></span><textarea name="note" class="input" rows="3" maxlength="2000"></textarea></label>
      <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
      <div class="flex flex-wrap justify-end gap-2">
        <button type="button" data-reapply class="btn btn-secondary text-rose-700" title="For an application that is clearly not genuine: no correction link is sent">${icon('x', 'size-4')} Fail and ask to re-apply</button>
        <button type="submit" data-verify-submit class="btn btn-primary">Submit for approval</button>
      </div>
    </form>` : a.correction ? html`
      <p class="text-sm text-slate-600">${statusBadge('Awaiting correction', 'gray')} <span class="ml-2">${by(v)}</span></p>
      <p class="mt-2 text-sm text-slate-600">The applicant was emailed a private link to correct the answers marked invalid above. It works until ${fmtDate(a.correction.expiresAt)}${a.correction.remindedAt ? `, and a reminder was sent on ${fmtDate(a.correction.remindedAt)}` : ''}. Once they send their corrections, the application comes back here with the corrected answers highlighted. If the link expires first, it fails verification and they are asked to re-apply.</p>
      ${checksBlock(a._otherChecks, false)}
      ${v.note ? html`<blockquote class="mt-3 border-l-2 border-slate-200 pl-3 text-sm whitespace-pre-line text-slate-600">${v.note}</blockquote>` : ''}
      ${ctx.can('enrollment.validate') ? html`<div class="mt-3 flex justify-end"><button type="button" data-correction-fail class="btn btn-secondary text-rose-700">${icon('x', 'size-4')} Fail now and ask to re-apply</button></div>` : ''}` : v ? html`
      <p class="text-sm text-slate-600">${v.passed ? statusBadge('Passed', 'green') : statusBadge('Failed', 'red')} <span class="ml-2">${by(v)}</span></p>
      ${checksBlock(a._otherChecks, false)}
      ${v.note ? html`<blockquote class="mt-3 border-l-2 border-slate-200 pl-3 text-sm whitespace-pre-line text-slate-600">${v.note}</blockquote>` : ''}`
    : html`<p class="text-sm text-slate-500">Not verified yet. An Application Coordinator verifies it.</p>`);

  const d = a.decision;
  // When the Approver doesn't use the app: the coordinator prints it, gives it to them, gets it back and records their decision
  const p = a.paper;
  const paperBody = a.status === 'awaiting_approval' && ctx.can('enrollment.validate') ? html`
    <div class="mt-4 border-t border-slate-200 pt-4">
      <h3 class="text-sm font-semibold text-slate-900">If the Approver is using paper</h3>
      <p class="mt-1 text-sm text-slate-600">Tick each step as you do it. Each step opens once the one before it is ticked. The Approver can still approve or reject it in the app at any time.</p>
      <ol class="mt-3 space-y-4 text-sm">
        <li>
          <div class="flex flex-wrap items-center gap-3">
            <a href="/api/apps/enrollment/${a.id}/print.pdf" target="_blank" rel="noopener" class="btn btn-secondary btn-sm">${icon('printer', 'size-4')} Print the application</a>
            <label class="flex items-center gap-2 font-medium text-slate-800"><input type="checkbox" data-paper-step="printed" class="size-4 rounded border-slate-300" ${p?.printedAt ? 'checked' : ''}> 1. Printed</label>
          </div>
          ${p?.printedAt ? html`<p class="mt-1 ml-6 text-xs text-slate-500">${by({ by: p.printedBy, at: p.printedAt })}</p>` : ''}
        </li>
        <li class="${p?.printedAt ? '' : 'opacity-50'}">
          <label class="flex items-center gap-2 font-medium text-slate-800"><input type="checkbox" data-paper-step="sent" class="size-4 rounded border-slate-300" ${p?.sentAt ? 'checked' : ''} ${p?.printedAt ? '' : 'disabled'}> 2. Delivered to the Approver</label>
          <div class="mt-2 ml-6">
            <label class="block"><span class="label">Approver delivered to</span>
              <input name="approver" data-paper-approver class="input w-full" list="approver-names" maxlength="150" value="${p?.approver || (approvers.length === 1 ? approvers[0].name : '')}" placeholder="The Approver’s name" ${p?.printedAt && !p?.sentAt ? '' : 'disabled'}>
              <datalist id="approver-names">${approvers.map((u) => html`<option value="${u.name}"></option>`)}</datalist></label>
            ${p?.sentAt ? html`<p class="mt-1 text-xs text-slate-500">Delivered to <span class="font-medium text-slate-700">${p.approver}</span> by ${by({ by: p.sentBy, at: p.sentAt })}</p>` : ''}
          </div>
        </li>
        <li class="${p?.sentAt ? '' : 'opacity-50'}">
          <label class="flex items-center gap-2 font-medium text-slate-800"><input type="checkbox" data-paper-step="returned" class="size-4 rounded border-slate-300" ${p?.returnedAt ? 'checked' : ''} ${p?.sentAt ? '' : 'disabled'}> 3. Received back from ${p?.sentAt ? p.approver : 'the Approver'}</label>
          ${p?.returnedAt ? html`<p class="mt-1 ml-6 text-xs text-slate-500">${by({ by: p.returnedBy, at: p.returnedAt })}</p>` : ''}
        </li>
        <li class="${p?.returnedAt ? '' : 'opacity-50'}">
          <p class="font-medium text-slate-800">4. Record ${p?.returnedAt ? `${p.approver}’s` : 'the Approver’s'} decision</p>
          ${p?.returnedAt ? html`
          <form id="behalf-form" class="mt-2 ml-6 space-y-3" novalidate>
            <label class="block"><span class="label">Comment <span class="opt">(optional when approved; the reason is required when rejected and is included in the email to the applicant)</span></span><textarea name="comment" class="input" rows="3" maxlength="2000"></textarea></label>
            <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700"></div>
            <div class="flex flex-wrap justify-end gap-2">
              <button type="button" data-behalf="reject" class="btn btn-secondary text-rose-700">${icon('x', 'size-4')} Rejected by ${p.approver}</button>
              <button type="button" data-behalf="approve" class="btn btn-primary">${icon('check', 'size-4')} Approved by ${p.approver}</button>
            </div>
          </form>` : html`<p class="mt-1 ml-6 text-xs text-slate-500">Available once it is back from the Approver.</p>`}
        </li>
      </ol>
      <div data-paper-error class="mt-2 hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
    </div>` : '';

  const decisionBody = canDecide ? html`
    <form id="decide-form" class="space-y-4" novalidate>
      <label class="block"><span class="label">Comment <span class="opt">(optional when approving; required when rejecting; a rejection reason is included in the email to the applicant)</span></span><textarea name="comment" class="input" rows="3" maxlength="2000"></textarea></label>
      <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
      <div class="flex justify-end gap-2">
        <button type="button" data-decide="reject" class="btn btn-secondary text-rose-700">${icon('x', 'size-4')} Reject</button>
        <button type="button" data-decide="approve" class="btn btn-primary">${icon('check', 'size-4')} Approve</button>
      </div>
    </form>` : d ? html`
      <p class="text-sm text-slate-600">${d.decision === 'approved' ? statusBadge('Approved', 'green') : statusBadge('Rejected', 'red')} <span class="ml-2">${by(d)}</span>${d.onBehalfOf ? html` <span class="text-slate-500">on behalf of <span class="font-medium text-slate-700">${d.onBehalfOf}</span>, on paper</span>` : ''}</p>
      ${d.comment ? html`<blockquote class="mt-3 border-l-2 border-slate-200 pl-3 text-sm whitespace-pre-line text-slate-600">${d.comment}</blockquote>` : ''}`
    : a.status === 'awaiting_approval' ? html`<p class="text-sm text-slate-500">Waiting for the Approver.</p>`
    : html`<p class="text-sm text-slate-500">${a.status === 'failed_validation' ? 'Not sent for approval: it failed verification.' : 'Waiting for verification first.'}</p>`;

  // 3. The ATII Coordinator approves (generating the ATII Letter) or rejects back to the coordinators
  const t = a.atii;
  const letterBody = canLetter ? html`
    <form id="atii-form" class="space-y-4" novalidate>
      <p class="text-sm text-slate-600">Approve the application with the duration of study you think appropriate and the ATII reference number. The ATII Letter is generated from these; preview it before approving. Once approved, the Application Coordinator sends the application pack with the letter.</p>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label class="block"><span class="label">Duration of study (years) <span class="req">*</span></span>
          <input name="studyYears" type="number" inputmode="decimal" min="0.5" max="20" step="0.5" class="input" value="${a.studyYears ?? ''}">
          ${a.studyYears ? html`<span class="mt-1 block text-xs text-slate-500">The Application Coordinator asked for ${yrs(a.studyYears)}.</span>` : ''}</label>
        <label class="block"><span class="label">ATII reference number <span class="req">*</span></span><input name="reference" class="input" maxlength="100"></label>
      </div>
      <label class="block"><span class="label">Comment <span class="opt">(optional)</span></span><textarea name="comment" class="input" rows="2" maxlength="2000"></textarea></label>
      <div class="flex flex-wrap justify-end gap-2">
        <button type="button" data-atii-preview class="btn btn-secondary">${icon('external', 'size-4')} Preview the ATII Letter</button>
        <button type="button" data-atii="approve" class="btn btn-primary">${icon('check', 'size-4')} Approve</button>
      </div>
      <div class="border-t border-slate-200 pt-4">
        <label class="block"><span class="label">Or reject: reason <span class="opt">(required; the application goes back to the Application Coordinators; nothing is emailed to the applicant)</span></span><textarea name="reason" class="input" rows="3" maxlength="2000"></textarea></label>
        <div class="mt-3 flex justify-end"><button type="button" data-atii="reject" class="btn btn-secondary text-rose-700">${icon('x', 'size-4')} Reject and send back</button></div>
      </div>
      <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
    </form>` : t ? html`
      <p class="text-sm text-slate-600">${statusBadge('Approved', 'green')} <span class="ml-2">${by(t)}</span></p>
      <dl class="mt-3 grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
        <dt class="text-slate-500">Duration of study</dt><dd class="font-medium">${yrs(t.years)}${a.studyYears && a.studyYears !== t.years ? html` <span class="font-normal text-slate-500">(${yrs(a.studyYears)} requested)</span>` : ''}</dd>
        <dt class="text-slate-500">ATII reference number</dt><dd class="font-mono font-medium">${t.reference}</dd>
        ${a.letterFile ? html`<dt class="text-slate-500">ATII Letter</dt><dd>${fileLink(a.letterFile)}</dd>` : ''}
      </dl>
      ${t.comment ? html`<blockquote class="mt-3 border-l-2 border-slate-200 pl-3 text-sm whitespace-pre-line text-slate-600">${t.comment}</blockquote>` : ''}`
    : html`<p class="text-sm text-slate-500">${a.status === 'awaiting_letter' ? 'Waiting for the ATII Coordinator.' : 'After the Approver, the ATII Coordinator approves the application and the ATII Letter is generated.'}</p>`;

  // 4. The Application Coordinator sends the application pack
  const packBody = canPack ? html`
    <form id="pack-form" class="space-y-4" novalidate>
      <p class="text-sm text-slate-600">The application pack is emailed to ${a.email || html`<span class="text-rose-700">(no email address)</span>`} with these attachments:</p>
      <ul class="space-y-1 text-sm">
        ${packDocuments.map((f) => html`<li class="flex items-center gap-2">${icon('paperclip', 'size-4 text-slate-400')}${fileLink(f)}</li>`)}
        <li class="flex items-center gap-2">${icon('paperclip', 'size-4 text-slate-400')}${a.letterFile ? html`${fileLink(a.letterFile)} <span class="text-xs text-slate-500">(ATII Letter)</span>` : html`<span class="text-rose-700">The ATII Letter is missing</span>`}</li>
      </ul>
      ${!packDocuments.length ? html`<p class="text-xs text-amber-700">No standard pack documents are set up yet (Enrollment → Settings).</p>` : ''}
      <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
      <div class="flex justify-end"><button type="button" data-send-pack class="btn btn-primary">${icon('mail', 'size-4')} Send application pack</button></div>
    </form>` : a.letter ? html`
      <p class="text-sm text-slate-600">${statusBadge('Application pack sent', 'green')} <span class="ml-2">${by(a.letter)}</span></p>`
    : html`<p class="text-sm text-slate-500">${a.status === 'awaiting_pack' ? 'Waiting for an Application Coordinator to send it.' : 'Once the ATII Coordinator approves, the Application Coordinator sends the application pack with the ATII Letter.'}</p>`;

  const vi = a.visa;
  const canVisa = ctx.can('enrollment.visa');
  const visaLabel = (k) => visaStatuses.find((v) => v.key === k)?.label || 'Not known yet';
  const optedOut = vi?.stoppedByApplicant;
  const visaSummary = vi ? html`
    <dl class="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
      <div><dt class="text-slate-500">Visa status</dt><dd class="font-medium text-slate-900">${visaLabel(vi.status)}</dd></div>
      <div><dt class="text-slate-500">Expected arrival</dt><dd class="font-medium text-slate-900">${vi.arrivalDate ? fmtDate(vi.arrivalDate) : 'Not known yet'}</dd></div>
      <div class="sm:col-span-2"><dt class="text-slate-500">Visa document</dt><dd>${a.visaDocument ? fileLink(a.visaDocument) : html`<span class="text-slate-500">Not received yet</span>`}</dd></div>
    </dl>
    ${vi.note ? html`<p class="mt-2 text-sm whitespace-pre-line text-slate-600">${vi.note}</p>` : ''}` : '';
  const visaBody = !vi ? '' : a.arrived ? html`
    <p class="text-sm">${statusBadge('Arrived', 'green')} <span class="ml-2 text-slate-600">on ${fmtDate(a.arrived.at)}, marked by ${a.arrived.by?.name || 'someone'}</span></p>
    ${visaSummary}` : html`
    <p class="text-sm text-slate-600">Every ${vi.every} days the applicant is emailed a private link to tell us about their visa. Once the visa is granted, the link asks for the arrival date and a copy of the visa. The emails stop when both are in, when the visa is refused, or when the applicant or staff stop them.</p>
    <p class="mt-2 text-sm">${vi.stoppedAt ? statusBadge('Follow-ups stopped', 'gray') : statusBadge('Follow-ups on', 'blue')}
      <span class="ml-2 text-slate-600">${vi.followUps} sent${vi.lastFollowUpAt ? `, last ${fmtDate(vi.lastFollowUpAt)}` : ''}${vi.nextFollowUpAt && !vi.stoppedAt ? ` · next ${fmtDate(vi.nextFollowUpAt)}` : ''}</span></p>
    ${optedOut ? html`<div class="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">The applicant asked to stop these emails on ${fmtDate(optedOut.at)}.${optedOut.reason ? html`<span class="mt-1 block whitespace-pre-line">“${optedOut.reason}”</span>` : ''}</div>` : ''}
    ${visaSummary}
    ${canVisa ? html`
      <form id="visa-form" class="mt-4 space-y-3 border-t border-slate-100 pt-4" novalidate>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label class="block"><span class="label">Visa status</span><select name="status" class="input"><option value="">Not known yet</option>${visaStatuses.map((v) => html`<option value="${v.key}" ${v.key === vi.status ? 'selected' : ''}>${v.label}</option>`)}</select></label>
          <label class="block"><span class="label">Expected arrival date <span class="opt">(once granted)</span></span><input name="arrivalDate" type="date" class="input" value="${vi.arrivalDate || ''}"></label>
          <label class="block sm:col-span-2"><span class="label">Note <span class="opt">(optional, e.g. what the applicant replied)</span></span><textarea name="note" class="input" rows="2" maxlength="2000">${vi.note || ''}</textarea></label>
        </div>
        <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
        <div class="flex flex-wrap justify-end gap-2">
          ${vi.status === 'granted' ? html`<label class="btn btn-secondary cursor-pointer">${icon('upload', 'size-4')} ${a.visaDocument ? 'Replace visa document' : 'Add visa document'}<input type="file" id="visa-file" class="sr-only"></label>` : ''}
          ${optedOut ? '' : vi.stoppedAt ? html`<button type="button" data-visa-follow="on" class="btn btn-secondary">Restart follow-ups</button>` : html`<button type="button" data-visa-follow="off" class="btn btn-secondary">Stop follow-ups</button>`}
          <button type="submit" class="btn btn-primary">Save</button>
        </div>
      </form>
      <form id="arrived-form" class="mt-4 flex flex-wrap items-end gap-2 border-t border-slate-100 pt-4" novalidate>
        <label class="block"><span class="label">Arrived on</span><input name="date" type="date" class="input" value="${localToday()}"></label>
        <button type="submit" class="btn btn-primary">${icon('check', 'size-4')} Mark as arrived</button>
        <div data-error class="hidden w-full rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
      </form>` : ''}`;

  mount(el, html`
    <a href="#/app/enrollment" class="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">${icon('chevronLeft', 'size-4')} Applications</a>
    <div class="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-slate-900">${a.applicantName}</h1>
        <p class="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-500">${status(a)}
          ${a.applicationNumber ? html`<span>Application <span class="font-mono text-slate-800">${a.applicationNumber}</span></span>` : ''}
          <span class="font-mono text-xs">${a.reference}</span> <span>Received ${fmtDate(a.receivedOn)}</span></p>
      </div>
      <div class="flex flex-wrap gap-2">
        <a href="/api/apps/enrollment/${a.id}/print.pdf" target="_blank" rel="noopener" class="btn btn-secondary" title="One PDF of the details and all attachments, to print">${icon('printer', 'size-4')} PDF for printing</a>
        ${ctx.can('enrollment.delete') ? html`<button data-action="delete" class="btn btn-secondary hover:text-rose-600">${icon('trash', 'size-4')} Delete</button>` : ''}
      </div>
    </div>
    ${a.returned && a.status === 'awaiting_processing' ? html`
      <div class="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
        ${icon('alert', 'size-4 inline -mt-0.5')} Sent back by the ATII Coordinator (${a.returned.by?.name || 'someone'}, ${fmtDateTime(a.returned.at)}). Please verify it again.
        <blockquote class="mt-1 border-l-2 border-rose-200 pl-3 whitespace-pre-line">${a.returned.reason}</blockquote>
      </div>` : ''}
    <div class="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <div class="space-y-4 lg:col-span-2">
        ${section('Application details', html`
          ${a.mail ? html`<p class="mb-4 text-sm text-slate-500">Received ${fmtDateTime(a.mail.received_at)}${a.mail.from_addr ? ` from ${a.mail.from_addr}` : ''}${a.mail.subject ? html` · <span class="text-slate-700">${a.mail.subject}</span>` : ''}</p>` : ''}
          ${canVerify ? html`<div class="mb-4 rounded-lg border border-brand-200 bg-brand-50/40 p-4">
            <h3 class="text-sm font-semibold text-slate-900">1. Verification (Application Coordinator)</h3>
            <p class="mt-1 text-sm text-slate-600">${checks.length ? 'Mark each verification point in the cards below as fine or not, and mark' : 'Examine each field and uploaded file below, and mark'} any that is invalid. If anything is marked, the applicant is emailed a private link to correct only those answers within ${correctionDays} days, and the application comes back here once they have. Otherwise it is verified and sent for approval.</p>
          </div>` : ''}
          ${a.corrections && a.status === 'awaiting_processing' ? html`<div class="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">${icon('pencil', 'size-4 inline -mt-0.5')} The applicant corrected ${a.corrections.fields.length === 1 ? 'one answer' : `${a.corrections.fields.length} answers`} on ${fmtDateTime(a.corrections.at)}: ${a.corrections.fields.map((f) => f.field).join(', ')}. They are highlighted below. Please verify the application again.</div>` : ''}
          <div class="space-y-4">${detailCards(a, canEdit, { checks, canVerify, ctx })}</div>
          ${canEdit ? html`
          <form id="details-form" class="mt-4 space-y-4 border-t border-slate-200 pt-4" novalidate>${a.locked ? html`
            <label class="block"><span class="label">Notes <span class="opt">(for staff; optional)</span></span><textarea name="notes" class="input" rows="3" maxlength="5000">${a.notes || ''}</textarea></label>` : detailsForm(a)}
            <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
            <div class="flex justify-end"><button class="btn btn-secondary" type="submit">${a.locked ? 'Save notes' : 'Save details'}</button></div>
          </form>` : a.notes ? html`<div class="mt-4 border-t border-slate-200 pt-4 text-sm"><p class="text-slate-500">Notes</p><p class="whitespace-pre-line">${a.notes}</p></div>` : ''}
          <div class="mt-4 rounded-lg border p-4 ${canVerify ? 'border-brand-200 ring-2 ring-brand-200' : 'border-slate-200'}">
            <h3 class="mb-3 text-sm font-semibold text-slate-900">${canVerify ? 'Submit verification' : '1. Verification (Application Coordinator)'}</h3>
            ${verificationFooter()}
          </div>`)}
        ${section('2. Approval (Approver)', html`${a.studyYears ? html`<p class="mb-3 text-sm"><span class="text-slate-500">Duration of study requested by the Application Coordinator:</span> <span class="font-medium">${yrs(a.studyYears)}</span></p>` : ''}${decisionBody}${paperBody}`, canDecide || paperBody ? 'ring-2 ring-brand-200' : '')}
        ${a.status !== 'rejected' && a.status !== 'failed_validation' ? section('3. ATII approval and ATII Letter (ATII Coordinator)', letterBody, canLetter ? 'ring-2 ring-brand-200' : '') : ''}
        ${a.status !== 'rejected' && a.status !== 'failed_validation' ? section('4. Application pack (Application Coordinator)', packBody, canPack ? 'ring-2 ring-brand-200' : '') : ''}
        ${vi ? section('5. Visa, arrival date and arrival', visaBody) : ''}
      </div>
      <div class="space-y-4">
        ${section('Messages', html`
          ${conversationHtml(a)}
          ${canMessage ? html`
          <div class="mt-4 border-t border-slate-200 pt-4">
            <div class="mb-3 flex gap-1.5 text-sm" role="tablist">
              <button type="button" data-msg-tab="reply" class="btn btn-sm btn-secondary">${icon('mail', 'size-4')} Write to the applicant</button>
              <button type="button" data-msg-tab="note" class="btn btn-sm btn-secondary">Log a phone call</button>
            </div>
            <form data-msg-form="reply" class="hidden space-y-3" novalidate>${a.email ? html`
              <p class="text-xs text-slate-500">Emailed to ${a.email} from the app, in the same conversation as the app’s other emails. It starts with “Dear ${a.applicantName},” and ends with your name.</p>
              <textarea name="body" class="input" rows="5" maxlength="10000" required placeholder="Your message"></textarea>
              <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
              <div class="flex justify-end"><button class="btn btn-primary" type="submit">Send</button></div>` : html`<p class="text-sm text-slate-500">This application has no email address. Log a phone call instead.</p>`}
            </form>
            <form data-msg-form="note" class="hidden space-y-3" novalidate>
              <p class="text-xs text-slate-500">For staff only; the applicant doesn’t see it.</p>
              <select name="kind" class="input"><option value="phone">Phone call</option><option value="other">Other contact (in person, WhatsApp…)</option></select>
              <textarea name="body" class="input" rows="4" maxlength="5000" required placeholder="What was discussed"></textarea>
              <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
              <div class="flex justify-end"><button class="btn btn-secondary" type="submit">Save note</button></div>
            </form>
          </div>` : ''}`)}
        ${section('History', html`<div data-history><p class="text-sm text-slate-500">Loading…</p></div>`)}
      </div>
    </div>`);

  api.get(`/apps/enrollment/${id}/history`).then(({ entries }) => mount($('[data-history]', el), historyHtml(entries)))
    .catch((err) => mount($('[data-history]', el), errorBox(err.message)));

  const submitting = async (form, fn) => {
    const err = $('[data-error]', form);
    err.classList.add('hidden');
    $$('button', form).forEach((b) => { b.disabled = true; });
    try { await fn(); return true; } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); return false; }
    finally { $$('button', form).forEach((b) => { b.disabled = false; }); }
  };

  on(el, 'click', '[data-msg-tab]', (_e, b) => {
    $$('[data-msg-form]', el).forEach((f) => f.classList.toggle('hidden', f.dataset.msgForm !== b.dataset.msgTab || !f.classList.contains('hidden')));
    $(`[data-msg-form="${b.dataset.msgTab}"] textarea`, el)?.focus();
  });
  $('[data-msg-form="reply"]', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (!f.body?.value.trim()) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/messages`, { body: f.body.value }))) { toast('Message sent.'); reload(); }
  });
  $('[data-msg-form="note"]', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (!f.body.value.trim()) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/notes`, { kind: f.kind.value, body: f.body.value }))) { toast('Note saved.'); reload(); }
  });

  $('#details-form', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = Object.fromEntries(['applicantName', 'email', 'phone', 'notes'].filter((k) => f[k]).map((k) => [k, f[k].value]));
    if (await submitting(f, () => api.patch(`/apps/enrollment/${id}`, body))) { toast('Details saved.'); reload(); }
  });

  // Marking an answer as not valid (and taking that back)
  on(el, 'click', '[data-flag-toggle]', (_e, b) => {
    const d = b.closest('[data-flag-field]');
    const on_ = d.classList.toggle('is-flagged');
    d.classList.toggle('bg-rose-50', on_); d.classList.toggle('rounded-md', on_); d.classList.toggle('px-2', on_); d.classList.toggle('-mx-2', on_);
    $('[data-flag-box]', d).classList.toggle('hidden', !on_);
    b.querySelector('span').textContent = on_ ? 'Marked as invalid (undo)' : 'Mark as invalid';
    for (const c of ['text-rose-700', 'border-rose-400', 'bg-rose-100']) b.classList.toggle(c, on_);
    if (on_) $('[data-flag-reason]', d).focus();
    // With anything marked, submitting emails the applicant a link to correct it: the button says so
    const submit = $('[data-verify-submit]', el);
    if (submit) {
      const marked = $$('[data-flag-field].is-flagged', el).length;
      submit.textContent = !marked ? 'Submit for approval' : a.email ? 'Send correction link to applicant' : 'Submit verification';
    }
  });

  $('#verify-form', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const answers = Object.fromEntries(checks.map((c) => { const v = f[`c${c.id}`].value; return [c.id, v === 'yes' ? true : v === 'no' ? false : null]; }));
    const flags = $$('[data-flag-field].is-flagged', el).map((d) => ({ field: d.dataset.flagField, reason: $('[data-flag-reason]', d).value.trim() }));
    const failing = Object.values(answers).includes(false) || flags.length > 0;
    const correcting = flags.length > 0 && !!a.email;
    if (failing && !(await confirmDialog(correcting
      ? { title: 'Ask the applicant to correct?', message: `The applicant will be emailed a private link to correct the ${flags.length === 1 ? 'answer' : `${flags.length} answers`} marked invalid. They have ${correctionDays} days.`, confirmLabel: 'Send the correction link' }
      : { title: 'Fail verification?', message: 'The application will fail verification, and the applicant will be emailed and asked to re-apply.', confirmLabel: 'Fail verification' }))) return;
    if (!flags.length && !(Number(f.studyYears.value) > 0)) {
      const err = $('[data-error]', f); err.textContent = 'Enter the duration of study in years (a number).'; err.classList.remove('hidden'); f.studyYears.focus(); return;
    }
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/verify`, { checks: answers, flags, note: f.note.value, studyYears: f.studyYears.value }))) {
      toast(correcting ? 'The applicant has been emailed a link to correct their answers.' : failing ? 'Verification failed; the applicant has been emailed.' : 'Verified and sent for approval.'); reload();
    }
  });
  // For an application that is clearly not genuine: fail it and ask the applicant to re-apply, without a correction link
  on(el, 'click', '[data-reapply]', async () => {
    const f = $('#verify-form', el);
    const answers = Object.fromEntries(checks.map((c) => { const v = f[`c${c.id}`].value; return [c.id, v === 'yes' ? true : v === 'no' ? false : null]; }));
    const flags = $$('[data-flag-field].is-flagged', el).map((d) => ({ field: d.dataset.flagField, reason: $('[data-flag-reason]', d).value.trim() }));
    if (!flags.length && !f.note.value.trim() && !Object.values(answers).includes(false)) {
      const err = $('[data-error]', f); err.textContent = 'Mark the answers that are invalid, or add a note saying why, first.'; err.classList.remove('hidden'); return;
    }
    if (!(await confirmDialog({ title: 'Fail and ask to re-apply?', message: 'The application fails verification, and the applicant is emailed to submit a new application. No correction link is sent.', confirmLabel: 'Fail verification' }))) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/verify`, { checks: answers, flags, note: f.note.value, outcome: 'reapply' }))) {
      toast('Verification failed; the applicant has been emailed to re-apply.'); reload();
    }
  });
  on(el, 'click', '[data-correction-fail]', async () => {
    if (!(await confirmDialog({ title: 'Fail now and ask to re-apply?', message: 'The correction link stops working, the application fails verification, and the applicant is emailed to submit a new application.', confirmLabel: 'Fail verification' }))) return;
    try { await api.post(`/apps/enrollment/${id}/correction/fail`, {}); toast('Verification failed; the applicant has been emailed to re-apply.'); reload(); } catch (err) { toast(err.message, 'error'); }
  });

  on(el, 'click', '[data-decide]', async (_e, b) => {
    const f = $('#decide-form', el);
    const reject = b.dataset.decide === 'reject';
    if (reject && !f.comment.value.trim()) { const err = $('[data-error]', f); err.textContent = 'A reason is required when rejecting an application.'; err.classList.remove('hidden'); f.comment.focus(); return; }
    if (reject && !(await confirmDialog({ title: 'Reject application?', message: 'The applicant will be emailed that the application has been declined.', confirmLabel: 'Reject' }))) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/decision`, { decision: b.dataset.decide, comment: f.comment.value }))) {
      toast(reject ? 'Rejected; the applicant has been emailed.' : 'Approved and sent to the ATII Coordinator.'); reload();
    }
  });

  on(el, 'change', '[data-paper-step]', async (e, box) => {
    const step = box.dataset.paperStep;
    const done = box.checked;
    const err = $('[data-paper-error]', el);
    err.classList.add('hidden');
    const approver = $('[data-paper-approver]', el)?.value.trim();
    if (step === 'sent' && done && !approver) {
      box.checked = false; err.textContent = 'Enter the name of the Approver it was delivered to.'; err.classList.remove('hidden'); $('[data-paper-approver]', el).focus(); return;
    }
    if (!done && step !== 'returned' && a.paper?.[step === 'printed' ? 'sentAt' : 'returnedAt']
      && !(await confirmDialog({ title: 'Untick this step?', message: 'The steps after it are unticked too.', confirmLabel: 'Untick' }))) { box.checked = true; return; }
    try { await api.post(`/apps/enrollment/${id}/paper/${step}`, { done, ...(step === 'sent' && { approver }) }); reload(); }
    catch (ex) { box.checked = !done; err.textContent = ex.message; err.classList.remove('hidden'); }
  });
  on(el, 'click', '[data-behalf]', async (_e, b) => {
    const f = $('#behalf-form', el);
    const reject = b.dataset.behalf === 'reject';
    if (reject && !f.comment.value.trim()) { const err = $('[data-error]', f); err.textContent = 'A reason is required when the application is rejected.'; err.classList.remove('hidden'); f.comment.focus(); return; }
    if (!(await confirmDialog({ title: reject ? `Record that ${a.paper.approver} rejected it?` : `Record that ${a.paper.approver} approved it?`,
      message: reject ? 'The applicant will be emailed that the application has been declined.' : 'It goes to the ATII Coordinator next.', confirmLabel: reject ? 'Reject' : 'Approve' }))) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/decision`, { decision: b.dataset.behalf, comment: f.comment.value, onBehalf: true }))) {
      toast(reject ? 'Rejected; the applicant has been emailed.' : 'Approved and sent to the ATII Coordinator.'); reload();
    }
  });

  on(el, 'click', '[data-doc-action]', async (_e, b) => {
    b.disabled = true;
    b.textContent = 'Checking…';
    try { await api.post(`/apps/enrollment/${id}/documents/check`, {}); toast('Checked again.'); reload(); }
    catch (err) { toast(err.message, 'error'); b.disabled = false; }
  });

  $('#visa-form', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/visa`, { status: f.status.value || null, note: f.note.value, arrivalDate: f.arrivalDate.value || null }))) { toast('Visa status saved.'); reload(); }
  });
  on(el, 'click', '[data-visa-follow]', async (_e, b) => {
    const f = $('#visa-form', el);
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/visa`, { followUps: b.dataset.visaFollow === 'on' }))) { toast(b.dataset.visaFollow === 'on' ? 'Follow-ups restarted.' : 'Follow-ups stopped.'); reload(); }
  });

  $('#visa-file', el)?.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try { await api.upload(`/apps/enrollment/${id}/visa-document?name=${encodeURIComponent(file.name)}`, file); toast('Visa document added.'); reload(); }
    catch (err) { toast(err.message, 'error'); }
  });
  $('#arrived-form', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (!(await confirmDialog({ title: 'Mark as arrived?', message: 'The application will be closed as arrived and no more emails will go to the applicant.', confirmLabel: 'Mark as arrived' }))) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/arrived`, { date: f.date.value || null }))) { toast('Marked as arrived.'); reload(); }
  });

  on(el, 'click', '[data-atii-preview]', () => {
    const f = $('#atii-form', el);
    window.open(`/api/apps/enrollment/${id}/atii/preview.pdf?${new URLSearchParams({ years: f.studyYears.value, reference: f.reference.value })}`, '_blank', 'noopener');
  });
  on(el, 'click', '[data-atii]', async (_e, b) => {
    const f = $('#atii-form', el);
    const reject = b.dataset.atii === 'reject';
    const err = $('[data-error]', f);
    const fail = (msg, field) => { err.textContent = msg; err.classList.remove('hidden'); field?.focus(); };
    if (reject && !f.reason.value.trim()) return fail('A reason is required when rejecting.', f.reason);
    if (!reject && !(Number(f.studyYears.value) > 0)) return fail('Enter the duration of study in years (a number).', f.studyYears);
    if (!reject && !f.reference.value.trim()) return fail('Enter the ATII reference number.', f.reference);
    if (!(await confirmDialog(reject ? { title: 'Reject and send back?', message: 'The application goes back to the Application Coordinators. Nothing is emailed to the applicant.', confirmLabel: 'Reject' }
      : { title: 'Approve and generate the ATII Letter?', message: `The letter states ${yrs(f.studyYears.value)}. The Application Coordinator then sends the application pack.`, confirmLabel: 'Approve', danger: false }))) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/atii`, reject ? { action: 'reject', reason: f.reason.value }
      : { action: 'approve', studyYears: f.studyYears.value, reference: f.reference.value, comment: f.comment.value }))) {
      toast(reject ? 'Sent back to the Application Coordinators.' : 'Approved; the ATII Letter is ready for the Application Coordinator.'); reload();
    }
  });
  on(el, 'click', '[data-send-pack]', async () => {
    const f = $('#pack-form', el);
    if (!(await confirmDialog({ title: 'Send the application pack?', message: `The pack is emailed to ${a.email || 'the applicant'} now.`, confirmLabel: 'Send pack', danger: false }))) return;
    if (await submitting(f, () => api.post(`/apps/enrollment/${id}/pack`, {}))) { toast('Application pack sent.'); reload(); }
  });

  on(el, 'click', '[data-action=delete]', async () => {
    if (!(await confirmDialog({ title: 'Delete application?', message: `${a.applicationNumber || a.reference} (${a.applicantName}) will be deleted. The audit log keeps a record of it.`, confirmLabel: 'Delete' }))) return;
    try { await api.del(`/apps/enrollment/${id}`); toast('Application deleted.'); ctx.navigate('/app/enrollment'); } catch (err) { toast(err.message, 'error'); }
  });
}

/* ---------- settings ---------- */

async function settingsView(el, ctx) {
  if (!ctx.can('enrollment.settings')) return mount(el, emptyState('lock', 'No access', 'Only administrators can change enrollment settings.'));
  const { settings: s, checks, packDocuments } = await api.get('/apps/enrollment/settings');
  ctx.setTitle('Enrollment settings');
  const reload = () => settingsView(el, ctx);
  const emailBlock = (k, title, help) => html`
    <fieldset class="space-y-2">
      <legend class="label">${title}</legend>
      <p class="text-xs text-slate-500">${help}</p>
      <input name="${k}.subject" class="input" value="${s.emails[k].subject}" maxlength="200">
      <textarea name="${k}.body" class="input font-mono text-xs" rows="12" maxlength="10000">${s.emails[k].body}</textarea>
    </fieldset>`;

  mount(el, html`
    <a href="#/app/enrollment" class="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">${icon('chevronLeft', 'size-4')} Applications</a>
    ${pageHeader('Enrollment settings', 'Verification checks, applicant emails, reminders and numbering.')}
    <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
      ${section('Verification checks', html`
        <p class="mb-3 text-sm text-slate-600">The points an Application Coordinator marks as fine or not fine. Switched-off checks are no longer asked.</p>
        <ul class="divide-y divide-slate-200 rounded-lg border border-slate-200">
          ${checks.map((c) => html`
            <li class="flex items-start gap-3 p-3 ${c.active ? '' : 'opacity-60'}">
              <div class="min-w-0 flex-1"><div class="text-sm font-medium">${c.label}</div>${c.description ? html`<div class="text-xs text-slate-500">${c.description}</div>` : ''}${c.documents.length ? html`<div class="mt-1 text-xs text-slate-500">Shows: ${c.documents.join(', ')}</div>` : ''}</div>
              <button type="button" data-check-edit="${c.id}" class="btn btn-ghost p-1.5" aria-label="Edit">${icon('pencil', 'size-4')}</button>
              <button type="button" data-check-toggle="${c.id}" class="btn btn-secondary btn-sm">${c.active ? 'Switch off' : 'Switch on'}</button>
            </li>`)}
        </ul>
        <form id="check-add" class="mt-3 flex flex-col gap-2 sm:flex-row">
          <input name="label" class="input" placeholder="New check, e.g. ID document attached" maxlength="200">
          <button class="btn btn-secondary shrink-0">${icon('plus', 'size-4')} Add check</button>
        </form>`)}
      ${section('Application pack documents', html`
        <p class="mb-3 text-sm text-slate-600">Standard documents attached to every application pack, together with the applicant’s ATII letter.</p>
        ${packDocuments.length ? html`<ul class="divide-y divide-slate-200 rounded-lg border border-slate-200">${packDocuments.map((f) => html`
          <li class="flex items-center gap-3 p-3 text-sm"><span class="min-w-0 flex-1 truncate">${fileLink(f)}</span>
            <button type="button" data-pack-remove="${f.id}" class="btn btn-ghost p-1.5 hover:text-rose-600" aria-label="Remove">${icon('trash', 'size-4')}</button></li>`)}</ul>`
          : html`<p class="text-sm text-slate-500">None yet.</p>`}
        <label class="btn btn-secondary mt-3 cursor-pointer">${icon('upload', 'size-4')} Add document<input type="file" id="pack-file" class="sr-only"></label>`)}
      <form id="settings-form" class="space-y-4 lg:row-span-2">
        ${section('Reminders', html`
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label class="block"><span class="label">Remind coordinators after (hours)</span><input name="reminderAfterHours" type="number" min="1" class="input" value="${s.reminderAfterHours}"></label>
            <label class="block"><span class="label">Then remind again every (hours)</span><input name="reminderRepeatHours" type="number" min="1" class="input" value="${s.reminderRepeatHours}"></label>
            <label class="block"><span class="label">Visa follow-up email every (days)</span><input name="visaFollowUpDays" type="number" min="1" class="input" value="${s.visaFollowUpDays}"></label>
            <label class="block"><span class="label">Days the applicant has to correct</span><input name="correctionDays" type="number" min="1" class="input" value="${s.correctionDays}"></label>
            <label class="block"><span class="label">Remind the applicant to correct after (days)</span><input name="correctionReminderDays" type="number" min="1" class="input" value="${s.correctionReminderDays}"></label>
            <label class="block"><span class="label">Applicants’ replies go to</span><input name="replyTo" type="email" class="input" value="${s.replyTo}" maxlength="254" placeholder="application_feedback@dua.org.za"></label>
            <label class="block"><span class="label">Institution name in emails</span><input name="institutionName" class="input" value="${s.institutionName}" maxlength="150" placeholder="${ctx.me ? 'DUA Admin' : ''}"></label>
          </div>`)}
        ${section('ATII Letter', html`
          <p class="mb-3 text-sm text-slate-600">Filled in on every ATII Letter the app generates.</p>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label class="block"><span class="label">Next academic year starts</span><input name="academicYearStart" type="date" class="input" value="${s.academicYearStart || ''}"></label>
            <label class="block"><span class="label">Signed by (name and title)</span><input name="atiiSignatory" class="input" value="${s.atiiSignatory || ''}" maxlength="200" placeholder="e.g. A. Name (Chairman)"></label>
          </div>`)}
        ${section('ID and passport copies', html`
          <p class="mb-3 text-sm text-slate-600">ID and passport copies that come with an application are checked for blur, size and readable text. Unclear copies are flagged on the application and coordinators are notified in the app. Applicants are not emailed.</p>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label class="block"><span class="label">Smallest photo (pixels, short side)</span><input name="dq.minShortSide" type="number" min="100" class="input" value="${s.documentQuality.minShortSide}"></label>
            <label class="block"><span class="label">Sharpness needed</span><input name="dq.minSharpness" type="number" min="1" class="input" value="${s.documentQuality.minSharpness}"></label>
            <label class="block"><span class="label">Readable words needed (ID)</span><input name="dq.minReadableWords" type="number" min="1" class="input" value="${s.documentQuality.minReadableWords}"></label>
          </div>
          <p class="mt-2 text-xs text-slate-500">Sharpness: higher asks for sharper photos. Each copy shows its own score, which helps when tuning this. A passport also passes the reading test when the two code lines at the bottom of the photo page can be read.</p>`)}
        ${section('Emails to applicants', html`
          <p class="mb-4 text-sm text-slate-600">All emails to an applicant share one subject and are sent as one conversation, so they show together in the applicant’s mailbox: keep the subjects the same. Once a conversation has started it keeps its first subject. Every email can also use {{number}} (the application number, or the ENR reference if it has none, which happens only when it was failed and the applicant was asked to re-apply), {{reference}} (the ENR reference), {{replyLine}} (“If you have any questions, reply to this email or write to …”, naming the address applicants’ replies go to) or {{replyTo}} (the address alone).</p>
          <div class="space-y-6">
            ${emailBlock('correction_request', 'When answers are marked invalid (asks the applicant to correct them)', 'Placeholders: {{applicantName}}, {{failedChecks}} (the answers to correct, with the reasons), {{reason}} (the coordinator’s note), {{correctionLink}} (the applicant’s private link), {{correctBy}} (the date it stops working), {{institution}}.')}
            ${emailBlock('correction_received', 'When the applicant’s corrections arrive (sent to the address the link went to, and to a corrected one)', 'Placeholders: {{applicantName}}, {{institution}}, {{replyLine}}.')}
            ${emailBlock('correction_reminder', 'Reminder to correct', 'Placeholders: {{applicantName}}, {{failedChecks}}, {{correctionLink}}, {{correctBy}}, {{institution}}.')}
            ${emailBlock('failed_validation', 'When an application fails verification (asked to re-apply, or the correction link expired)', 'Placeholders: {{applicantName}}, {{number}}, {{failedChecks}}, {{reason}} (the coordinator’s note), {{institution}}.')}
            ${emailBlock('pack', 'The application pack', 'Placeholders: {{applicantName}}, {{applicationNumber}}, {{letterReference}} (ATII reference number), {{institution}}. The pack documents and the ATII letter are attached.')}
            ${emailBlock('visa_followup', 'Visa follow-up (repeats until the applicant answers in full, opts out, or the visa is refused)', 'Placeholders: {{applicantName}}, {{applicationNumber}}, {{packSentOn}}, {{letterReference}}, {{updateLink}} (the applicant’s private link to answer and opt out), {{institution}}.')}
            ${emailBlock('arrival', 'When the visa is granted (asks for the arrival date and a copy of the visa)', 'Placeholders: {{applicantName}}, {{applicationNumber}}, {{updateLink}} (the applicant’s private link), {{institution}}.')}
            ${emailBlock('rejected', 'When an Approver rejects an application', 'Placeholders: {{applicantName}}, {{applicationNumber}}, {{reason}} (the Approver’s reason), {{institution}}. Remove {{reason}} to leave the reason out.')}
          </div>`)}
        <div class="flex justify-end"><button class="btn btn-primary">Save settings</button></div>
      </form>
    </div>`);

  $('#settings-form', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = {
      reminderAfterHours: f.reminderAfterHours.value, reminderRepeatHours: f.reminderRepeatHours.value, visaFollowUpDays: f.visaFollowUpDays.value,
      correctionDays: f.correctionDays.value, correctionReminderDays: f.correctionReminderDays.value,
      institutionName: f.institutionName.value, replyTo: f.replyTo.value, academicYearStart: f.academicYearStart.value || null, atiiSignatory: f.atiiSignatory.value,
      documentQuality: { minShortSide: f['dq.minShortSide'].value, minSharpness: f['dq.minSharpness'].value, minReadableWords: f['dq.minReadableWords'].value },
      emails: Object.fromEntries(['correction_request', 'correction_reminder', 'correction_received', 'failed_validation', 'pack', 'visa_followup', 'arrival', 'rejected'].map((k) => [k, { subject: f[`${k}.subject`].value, body: f[`${k}.body`].value }])),
    };
    try { await api.put('/apps/enrollment/settings', body); toast('Settings saved.'); reload(); } catch (err) { toast(err.message, 'error'); }
  });
  $('#pack-file', el).addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try { await api.upload(`/apps/enrollment/settings/pack-documents?name=${encodeURIComponent(file.name)}`, file); toast('Document added.'); reload(); }
    catch (err) { toast(err.message, 'error'); }
  });
  on(el, 'click', '[data-pack-remove]', async (_e, b) => {
    const f = packDocuments.find((x) => x.id === Number(b.dataset.packRemove));
    if (!(await confirmDialog({ title: 'Remove document?', message: `“${f.name}” will no longer be attached to new application packs.`, confirmLabel: 'Remove' }))) return;
    try { await api.del(`/apps/enrollment/settings/pack-documents/${f.id}`); reload(); } catch (err) { toast(err.message, 'error'); }
  });
  $('#check-add', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api.post('/apps/enrollment/settings/checks', { label: e.target.label.value }); toast('Check added.'); reload(); } catch (err) { toast(err.message, 'error'); }
  });
  on(el, 'click', '[data-check-toggle]', async (_e, b) => {
    const c = checks.find((x) => x.id === Number(b.dataset.checkToggle));
    try { await api.patch(`/apps/enrollment/settings/checks/${c.id}`, { active: !c.active }); reload(); } catch (err) { toast(err.message, 'error'); }
  });
  on(el, 'click', '[data-check-edit]', async (_e, b) => {
    const c = checks.find((x) => x.id === Number(b.dataset.checkEdit));
    const li = b.closest('li');
    mount(li, html`<form class="flex w-full flex-col gap-2">
      <input name="label" class="input" value="${c.label}" maxlength="200" required>
      <input name="description" class="input" value="${c.description || ''}" maxlength="500" placeholder="Description (optional)">
      <label class="block"><span class="label">Show these form answers and documents under the check <span class="opt">(start of each form label, comma-separated)</span></span><input name="documents" class="input" value="${c.documents.join(', ')}" maxlength="500" placeholder="e.g. Applicant name, ID Copy, Passport"></label>
      <div class="flex justify-end gap-2"><button type="button" data-cancel class="btn btn-secondary btn-sm">Cancel</button><button class="btn btn-primary btn-sm">Save</button></div>
    </form>`);
    $('[data-cancel]', li).addEventListener('click', reload);
    $('form', li).addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api.patch(`/apps/enrollment/settings/checks/${c.id}`, { label: e.target.label.value, description: e.target.description.value, documents: e.target.documents.value }); reload(); } catch (err) { toast(err.message, 'error'); }
    });
  });
}

/* ---------- the applications mailbox: emails that need attention ---------- */

async function inboxView(el, ctx) {
  ctx.setTitle('Applications mailbox');
  const { status: st, mails } = await api.get('/apps/enrollment/inbox');
  const reload = () => inboxView(el, ctx);
  mount(el, html`
    <a href="#/app/enrollment" class="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">${icon('chevronLeft', 'size-4')} Applications</a>
    ${pageHeader('Applications mailbox', 'Application emails are read automatically and logged as awaiting processing. The ones that could not be read are listed here.', st.configured ? html`<button data-action="check" class="btn btn-secondary">${icon('refresh', 'size-4')} Check now</button>` : '')}
    <section class="card mb-4 p-5 text-sm">
      ${st.configured ? html`
        <p><span class="text-slate-500">Mailbox:</span> <span class="font-medium">${st.mailbox}</span> · checked every ${Math.round(st.intervalSeconds / 60) || 1} min</p>
        <p class="mt-1"><span class="text-slate-500">Last check:</span> ${st.lastRunAt ? fmtDateTime(st.lastRunAt) : 'not yet'}${st.last ? ` · ${st.last.applications} new, ${st.last.attention} need attention` : ''}</p>
        ${st.lastError ? html`<p class="mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700">${st.lastError}</p>` : ''}`
      : html`<p class="text-slate-600">The applications mailbox is not set up yet, so applications are logged by hand. An administrator adds the <code>ENROLLMENT_IMAP_</code> settings to the <code>.env</code> file and restarts the app.</p>`}
    </section>
    <h2 class="mb-2 text-base font-semibold text-slate-900">Needs attention <span class="text-slate-400">${mails.length}</span></h2>
    ${mails.length ? html`<ul class="space-y-3">${mails.map((m) => html`
      <li class="card p-4" data-mail="${m.id}">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0"><p class="font-medium text-slate-900">${m.subject || '(no subject)'}</p>
            <p class="text-xs text-slate-500">${m.from || 'Unknown sender'} · ${fmtDateTime(m.receivedAt)}</p>
            <p class="mt-1 text-sm text-amber-700">${m.problem}</p></div>
          <button type="button" data-open-mail="${m.id}" class="btn btn-sm btn-secondary">Open</button>
        </div>
        <div data-mail-body class="hidden"></div>
      </li>`)}</ul>` : emptyState('Nothing needs attention', 'Every application email so far was read automatically.')}`);

  if (st.configured) on(el, 'click', '[data-action=check]', async (_e, b) => {
    b.disabled = true;
    try { const r = await api.post('/apps/enrollment/inbox/check'); toast(r.result.ok ? `Checked: ${r.result.applications} new application(s), ${r.result.attention} need attention.` : r.result.error, r.result.ok ? 'success' : 'error'); reload(); }
    catch (err) { toast(err.message, 'error'); b.disabled = false; }
  });

  on(el, 'click', '[data-open-mail]', async (_e, b) => {
    const li = b.closest('[data-mail]');
    const box = $('[data-mail-body]', li);
    if (!box.classList.contains('hidden')) { box.classList.add('hidden'); return; }
    const { mail: m } = await api.get(`/apps/enrollment/inbox/${li.dataset.mail}`);
    mount(box, html`
      <pre class="mt-3 max-h-96 overflow-auto rounded-lg bg-slate-50 p-3 text-xs whitespace-pre-wrap text-slate-700">${m.body || '(empty)'}</pre>
      ${m.attachments.length ? html`<p class="mt-2 text-xs text-slate-500">Attachments (saved on the application): ${m.attachments.map((a) => a.name).join(', ')}</p>` : ''}
      <form data-create class="mt-4 space-y-4 border-t border-slate-100 pt-4" novalidate>
        <p class="text-sm font-medium text-slate-900">Log it as an application</p>
        ${detailsForm({ applicantName: m.fromName || '', email: m.fromEmail || '', receivedOn: m.receivedAt.slice(0, 10) })}
        <div data-error class="hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
        <div class="flex flex-wrap justify-end gap-2">
          <button type="button" data-dismiss class="btn btn-secondary">Not an application: dismiss</button>
          <button type="submit" class="btn btn-primary">Log application</button>
        </div>
      </form>`);
    box.classList.remove('hidden');
    const f = $('[data-create]', box);
    const fail = (err) => { const e = $('[data-error]', f); e.textContent = err.message; e.classList.remove('hidden'); };
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api.post(`/apps/enrollment/inbox/${m.id}/create`, { applicantName: f.applicantName.value, email: f.email.value, phone: f.phone.value, notes: f.notes.value });
        toast('Application logged.'); ctx.navigate(`/app/enrollment/${r.application.id}`);
      } catch (err) { fail(err); }
    });
    $('[data-dismiss]', f).addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'Dismiss this email?', message: 'It will be removed from this list. It stays in the mailbox’s Processed folder.', confirmLabel: 'Dismiss' }))) return;
      try { await api.post(`/apps/enrollment/inbox/${m.id}/dismiss`, {}); toast('Dismissed.'); reload(); } catch (err) { fail(err); }
    });
  });
}

async function repliesView(el, ctx) {
  ctx.setTitle('Replies to file');
  const { status: st, messages } = await api.get('/apps/enrollment/replies');
  const reload = () => repliesView(el, ctx);
  mount(el, html`
    <a href="#/app/enrollment" class="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">${icon('chevronLeft', 'size-4')} Applications</a>
    ${pageHeader('Replies to file', 'Applicants reply to the feedback mailbox, and each reply is filed under its application automatically. The ones the app couldn’t match are listed here.', st.configured ? html`<button data-action="check" class="btn btn-secondary">${icon('refresh', 'size-4')} Check now</button>` : '')}
    <section class="card mb-4 p-5 text-sm">
      ${st.configured ? html`
        <p><span class="text-slate-500">Mailbox:</span> <span class="font-medium">${st.mailbox}</span> · checked every ${Math.round(st.intervalSeconds / 60) || 1} min</p>
        <p class="mt-1"><span class="text-slate-500">Last check:</span> ${st.lastRunAt ? fmtDateTime(st.lastRunAt) : 'not yet'}${st.last ? ` · ${st.last.filed} filed, ${st.last.unassigned} to file by hand` : ''}</p>
        ${st.lastError ? html`<p class="mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700">${st.lastError}</p>` : ''}`
      : html`<p class="text-slate-600">The feedback mailbox is not set up yet, so applicants’ replies aren’t read by the app. An administrator adds <code>ENROLLMENT_REPLIES_IMAP_USER</code> and <code>ENROLLMENT_REPLIES_IMAP_PASS</code> to the <code>.env</code> file and restarts the app.</p>`}
    </section>
    <h2 class="mb-2 text-base font-semibold text-slate-900">To file <span class="text-slate-400">${messages.length}</span></h2>
    ${messages.length ? html`<ul class="space-y-3">${messages.map((m) => html`
      <li class="card p-4" data-reply="${m.id}">
        <p class="font-medium text-slate-900">${m.subject || '(no subject)'}</p>
        <p class="text-xs text-slate-500">${m.from || 'Unknown sender'} · ${fmtDateTime(m.at)}</p>
        <p class="mt-2 max-h-48 overflow-auto whitespace-pre-line text-sm text-slate-700">${m.body || '(empty)'}</p>
        ${m.attachments.length ? html`<div class="mt-1 space-y-0.5 text-xs">${m.attachments.map((f) => html`<div>${icon('paperclip', 'size-3 inline -mt-0.5 text-slate-400')} ${fileLink(f)}</div>`)}</div>` : ''}
        ${m.fullText ? html`<details class="mt-1 text-xs text-slate-600"><summary class="cursor-pointer">Show the whole email</summary><p class="mt-1 whitespace-pre-line">${m.fullText}</p></details>` : ''}
        <form data-assign class="mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3 sm:flex-row sm:items-end" novalidate>
          <label class="block flex-1"><span class="label">File under application</span><input name="application" class="input" placeholder="ENR-2026-0001 or 2026-0001" required></label>
          <div class="flex gap-2"><button type="submit" class="btn btn-primary">File it</button><button type="button" data-dismiss-reply class="btn btn-secondary">Dismiss</button></div>
        </form>
        <div data-error class="mt-2 hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"></div>
      </li>`)}</ul>` : emptyState('Nothing to file', 'Every reply so far was filed under its application.')}`);

  if (st.configured) on(el, 'click', '[data-action=check]', async (_e, b) => {
    b.disabled = true;
    try { const r = await api.post('/apps/enrollment/replies/check'); toast(r.result.ok ? `Checked: ${r.result.filed} filed, ${r.result.unassigned} to file by hand.` : r.result.error, r.result.ok ? 'success' : 'error'); reload(); }
    catch (err) { toast(err.message, 'error'); b.disabled = false; }
  });
  const fail = (li, err) => { const e = $('[data-error]', li); e.textContent = err.message; e.classList.remove('hidden'); };
  $$('[data-reply]', el).forEach((li) => {
    $('[data-assign]', li).addEventListener('submit', async (e) => {
      e.preventDefault();
      try { const r = await api.post(`/apps/enrollment/replies/${li.dataset.reply}/assign`, { application: e.target.application.value }); toast('Filed.'); ctx.navigate(`/app/enrollment/${r.application.id}`); }
      catch (err) { fail(li, err); }
    });
    $('[data-dismiss-reply]', li).addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'Dismiss this reply?', message: 'Use this for mail that isn’t from an applicant, such as spam or an automatic reply. It stays in the mailbox’s Processed folder.', confirmLabel: 'Dismiss' }))) return;
      try { await api.post(`/apps/enrollment/replies/${li.dataset.reply}/dismiss`, {}); toast('Dismissed.'); reload(); } catch (err) { fail(li, err); }
    });
  });
}

export default {
  icon: 'enrollment',
  async render(el, ctx) {
    const [first] = ctx.path;
    if (first === 'settings') return settingsView(el, ctx);
    if (first === 'inbox') return inboxView(el, ctx);
    if (first === 'replies') return repliesView(el, ctx);
    if (first && /^\d+$/.test(first)) return detailView(el, ctx, Number(first));
    return listView(el, ctx);
  },
};
