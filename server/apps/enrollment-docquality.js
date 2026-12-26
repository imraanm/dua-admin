/**
 * Enrollment: is an ID or passport copy clear enough to read?
 *
 * Applicants photograph their ID or passport. Before a coordinator relies on the copy (and before it is read by OCR),
 * the app checks it the way a person would at a glance, and flags unclear copies to the coordinator (in the app only;
 * the applicant is never contacted about it):
 *
 *   1. Resolution: the photo or scan is big enough to hold readable text.
 *   2. Sharpness: the variance of the Laplacian (how strongly edges change) of the picture, scaled to a fixed size so
 *      that big and small photos are judged alike. Blurry or shaken photos have soft edges and a low score.
 *   3. Readability: the copy is read with OCR (Tesseract). A passport should show its machine-readable zone (the two
 *      lines of letters, digits and <<< at the bottom of the photo page); an ID should show readable text (or a valid
 *      13-digit South African ID number). When the form has an ID or passport number, the app also notes whether that
 *      number was found on the copy, to help the coordinator's check.
 *
 * Takes JPG, PNG, HEIC (iPhone photos) and PDF (first page). Other files (e.g. Word documents) can't be checked.
 * Never throws: a file that can't be opened comes back as { verdict: 'unchecked' }.
 */
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Defaults; administrators can change the three thresholds under Enrollment → Settings. */
export const QUALITY_DEFAULTS = {
  minShortSide: 600,      // pixels on the shorter side of the photo
  minSharpness: 25,       // variance of the Laplacian at 1000 px on the long side
  minReadableWords: 6,    // words OCR reads with confidence ≥ 70 (IDs without an MRZ or a valid ID number)
};
export const MAX_BYTES = 10 * 1024 * 1024 + 512 * 1024; // "about 10 MB"

const SHARPNESS_SIDE = 1000;
const OCR_SIDE = 2000;
const OCR_MIN_SIDE = 1400;

/* ---------- which documents are ID or passport copies ---------- */

/** 'passport' | 'id' | null, from a form label ("ID Copy", "Passport") or a file name ("passport.jpg", "ID front.png"). */
export function documentType(text) {
  const s = String(text || '').toLowerCase().replace(/[_\-.]+/g, ' ');
  if (/passport/.test(s)) return 'passport';
  if (/\b(id|identity|identification)\b(?! number| no\b)/.test(s) || /\bid ?(copy|card|book|document|doc|front|back)\b/.test(s)) return 'id';
  return null;
}
export const DOCUMENT_LABEL = { id: 'ID copy', passport: 'Passport copy' };

/* ---------- opening the file ---------- */

const sniff = (buf, name = '', mime = '') => {
  const head = buf.subarray(0, 16);
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpeg';
  if (head.subarray(0, 4).toString('latin1') === '\x89PNG') return 'png';
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  const brand = head.subarray(4, 12).toString('latin1');
  if (/^ftyp(heic|heix|hevc|hevx|mif1|msf1|heim|heis)/.test(brand)) return 'heic';
  if (/^ftypavif/.test(brand)) return 'avif';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (/\.(heic|heif)$/i.test(name) || /hei[cf]/i.test(mime)) return 'heic';
  return null;
};

/** A canvas holding the picture: the photo itself, or the first page of a PDF at 200 dpi. */
async function toCanvas(buf, kind) {
  if (kind === 'heic') {
    const decode = require('heic-decode');
    const { width, height, data } = await decode({ buffer: buf });
    const c = createCanvas(width, height);
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(width, height);
    img.data.set(data);
    ctx.putImageData(img, 0, 0);
    return c;
  }
  if (kind === 'pdf') {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 });
    const doc = await task.promise;
    try {
      const page = await doc.getPage(1);
      // A scanned page is drawn at the scan's own resolution (at least 200, at most 600 dpi), so a card that fills
      // only part of an A4 scan keeps enough pixels to be read once it is cropped out.
      const pdfImage = await largestImageSize(page, pdfjs);
      const base = page.getViewport({ scale: 1 });
      const dpiScale = Math.min(600 / 72, Math.max(200 / 72, pdfImage ? pdfImage.width / base.width : 0));
      let viewport = page.getViewport({ scale: dpiScale });
      const long = Math.max(viewport.width, viewport.height);
      if (long > 5000) viewport = page.getViewport({ scale: dpiScale * (5000 / long) });
      const c = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, canvas: c, viewport }).promise;
      return { canvas: c, pdfPages: doc.numPages, pdfImage };
    } finally { await task.destroy(); }
  }
  const img = await loadImage(buf);
  const c = createCanvas(img.width, img.height);
  c.getContext('2d').drawImage(img, 0, 0);
  return c;
}

/** A scanned PDF holds a photo: its own size (not the 200 dpi page) is what the resolution check needs. */
async function largestImageSize(page, pdfjs) {
  try {
    const ops = await page.getOperatorList();
    let best = null;
    for (let i = 0; i < ops.fnArray.length; i++) {
      if (ops.fnArray[i] !== pdfjs.OPS.paintImageXObject) continue;
      const id = ops.argsArray[i][0];
      const obj = await new Promise((resolve) => { try { page.objs.get(id, resolve); } catch { resolve(null); } });
      if (obj?.width && (!best || obj.width * obj.height > best.width * best.height)) best = { width: obj.width, height: obj.height };
    }
    return best;
  } catch { return null; }
}

/** The picture scaled so its long side is `side` (never enlarged), as 8-bit grey values. */
function grey(canvas, side, { enlargeTo = 0 } = {}) {
  const long = Math.max(canvas.width, canvas.height);
  const scale = long < enlargeTo ? enlargeTo / long : Math.min(1, side / long);
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  return { w, h, g, canvas: c };
}

/**
 * The part of the picture the document is on. A scanner page is mostly empty paper with the card in one corner; this
 * finds the area that differs from the page's edge colour and crops to it (at full resolution) so the card's writing
 * is big enough to read. A phone photo that fills the frame comes back unchanged.
 */
export function cropToDocument(canvas) {
  const { w, h, g } = grey(canvas, 1000);
  if (w < 20 || h < 20) return canvas;
  const edge = [];
  for (let x = 0; x < w; x++) edge.push(g[x], g[(h - 1) * w + x]);
  for (let y = 0; y < h; y++) edge.push(g[y * w], g[y * w + w - 1]);
  edge.sort((a, b) => a - b);
  const bg = edge[Math.floor(edge.length / 2)];
  const rows = new Uint32Array(h);
  const cols = new Uint32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.abs(g[y * w + x] - bg) > 40) { rows[y]++; cols[x]++; }
  const span = (counts, other) => {
    const min = Math.max(2, other * 0.02);
    let a = 0;
    let b = counts.length - 1;
    while (a < b && counts[a] < min) a++;
    while (b > a && counts[b] < min) b--;
    return [a, b];
  };
  const [y0, y1] = span(rows, w);
  const [x0, x1] = span(cols, h);
  if (x1 - x0 < w * 0.05 || y1 - y0 < h * 0.05) return canvas; // nothing found
  if ((x1 - x0) * (y1 - y0) > w * h * 0.8) return canvas; // already fills the picture
  const k = canvas.width / w;
  const pad = 0.03 * Math.max(x1 - x0, y1 - y0);
  const sx = Math.max(0, Math.floor((x0 - pad) * k));
  const sy = Math.max(0, Math.floor((y0 - pad) * k));
  const sw = Math.min(canvas.width - sx, Math.ceil((x1 - x0 + 2 * pad) * k));
  const sh = Math.min(canvas.height - sy, Math.ceil((y1 - y0 + 2 * pad) * k));
  const c = createCanvas(sw, sh);
  c.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return c;
}

/* ---------- the measures ---------- */

/** Variance of the 4-neighbour Laplacian over the picture, at SHARPNESS_SIDE px on the long side. */
export function sharpness(canvas) {
  const { w, h, g } = grey(canvas, SHARPNESS_SIDE);
  if (w < 3 || h < 3) return 0;
  let sum = 0;
  let sq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = g[i - 1] + g[i + 1] + g[i - w] + g[i + w] - 4 * g[i];
      sum += v; sq += v * v; n++;
    }
  }
  const mean = sum / n;
  return Math.round((sq / n - mean * mean) * 10) / 10;
}

const MRZ_VALUES = Object.fromEntries([...'0123456789'].map((d, i) => [d, i]).concat([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c, i) => [c, i + 10]), [['<', 0]]));
const mrzCheck = (s) => [...s].reduce((t, ch, i) => t + (MRZ_VALUES[ch] ?? 0) * [7, 3, 1][i % 3], 0) % 10;

/**
 * Finds a passport's machine-readable zone (TD3: two lines of 44 characters) in OCR text. OCR often misreads a few
 * characters, so a zone is "found" by its shape and "valid" when its check digits add up.
 */
export function findMrz(text) {
  const all = String(text || '').split('\n').map((l) => l.replace(/\s+/g, '').replace(/[«‹]/g, '<').toUpperCase());
  const lines = all.filter((l) => l.length >= 30 && (l.match(/</g) || []).length >= 3);
  // Line 2 has no <<< when the passport fills its optional data field, so any long line may be it
  const long = all.filter((l) => l.length >= 30);
  if (!lines.length) return { found: false };
  // Line 2: document number, check digit, nationality, date of birth + check, sex, expiry + check. OCR reads the
  // OCR-B font's 0 as O now and then, so digits are compared with O read as 0.
  // (OCR sometimes drops the first character, e.g. reading the L of L898902C3 as a bar: the zone is still found.)
  const LINE2 = /([A-Z0-9<]{8,9})([0-9O])([A-Z0<]{3})([0-9O]{7})([MF<X])([0-9O]{7})/;
  const num = (x) => x.replace(/O/g, '0');
  const check = (m) => m[1].length === 9 && [m[1], num(m[1])].some((n) => String(mrzCheck(n)) === num(m[2]))
    && String(mrzCheck(num(m[4].slice(0, 6)))) === num(m[4][6]) && String(mrzCheck(num(m[6].slice(0, 6)))) === num(m[6][6]);
  // A number that also adds up with every O read as 0 is shown that way (B0003… rather than BO0O3…)
  const tidy = (m) => { const n = m[1].replace(/<+$/, ''); return String(mrzCheck(num(m[1]))) === num(m[2]) ? num(n) : n; };
  const line1 = lines.find((l) => /^P[A-Z<][A-Z<]{3}/.test(l)) || null;
  let first = null;
  for (const raw of long) {
    const l = raw.replace(/[^A-Z0-9<]/g, '');
    const m = LINE2.exec(l);
    if (!m) continue;
    if (check(m)) return { found: true, valid: true, number: tidy(m), line1 };
    first = first || m;
    // OCR sometimes reads one character of the number twice ("BO0O0375547" for "B000375547"): try without each one
    for (let i = 0; i < Math.min(11, l.length); i++) {
      const fixed = LINE2.exec(l.slice(0, i) + l.slice(i + 1));
      if (fixed && fixed.index === 0 && check(fixed)) return { found: true, valid: true, number: tidy(fixed), line1 };
    }
  }
  if (!first) return { found: true, valid: false, line1 };
  return { found: true, valid: false, number: first[1].replace(/<+$/, ''), line1 };
}

/** A valid South African ID number (13 digits, Luhn) in the text, if any. */
export function findSaId(text) {
  for (const m of String(text || '').replace(/(\d)[ ](?=\d)/g, '$1').matchAll(/(?<!\d)\d{13}(?!\d)/g)) {
    const d = m[0];
    let sum = 0;
    for (let i = 0; i < 13; i++) { let v = Number(d[12 - i]); if (i % 2) { v *= 2; if (v > 9) v -= 9; } sum += v; }
    if (sum % 10 === 0) return d;
  }
  return null;
}

let workerPromise = null;
let ocrQueue = Promise.resolve();
async function ocrWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import('tesseract.js');
      const data = require('@tesseract.js-data/eng');
      return createWorker('eng', 1, { langPath: data.langPath, gzip: data.gzip, cacheMethod: 'none', logger: () => {}, errorHandler: () => {} });
    })().catch((err) => { workerPromise = null; throw err; });
  }
  return workerPromise;
}
/** Stops the OCR worker (tests; shutting down). */
export async function closeOcr() {
  const w = workerPromise;
  workerPromise = null;
  if (w) await (await w).terminate().catch(() => {});
}

/** Reads the text (one OCR at a time, so a burst of uploads doesn't use every core). */
function ocr(canvas) {
  const run = async () => {
    // A small crop (a card cut out of a scanned page) is enlarged so its writing is big enough for OCR
    const { canvas: small } = grey(canvas, OCR_SIDE, { enlargeTo: OCR_MIN_SIDE });
    const worker = await ocrWorker();
    const { data } = await worker.recognize(await small.encode('png'), {}, { text: true, blocks: true });
    const words = (data.blocks || []).flatMap((b) => b.paragraphs || []).flatMap((p) => p.lines || []).flatMap((l) => l.words || []);
    return { text: data.text || '', words: words.map((w) => ({ text: w.text, confidence: w.confidence })) };
  };
  const next = ocrQueue.then(run, run);
  ocrQueue = next.catch(() => {});
  return next;
}

/** The picture turned by 90, 180 or 270 degrees clockwise. */
export function rotate(canvas, deg) {
  const side = deg % 180 !== 0;
  const c = createCanvas(side ? canvas.height : canvas.width, side ? canvas.width : canvas.height);
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return c;
}

const goodWords = (words) => words.filter((w) => w.confidence >= 70 && /[A-Za-z0-9]{2,}/.test(w.text));

/**
 * Reads the copy the right way up. Scans and phone photos are often sideways or upside down, which OCR can't read.
 * A copy is the right way up when its passport code lines or a valid ID number can be read; until then it is turned a
 * quarter at a time. If no turn shows them, the turn with the most readable words wins.
 */
async function readUpright(canvas, type, s) {
  let best = null;
  for (const deg of [0, 270, 90, 180]) {
    const r = await ocr(deg ? rotate(canvas, deg) : canvas);
    r.good = goodWords(r.words);
    r.rotation = deg;
    const mrz = findMrz(r.text);
    if (mrz.valid || (mrz.found && mrz.line1) || (type !== 'passport' && findSaId(r.text))) return r;
    if (!best || r.good.length > best.good.length) best = r;
  }
  return best;
}

/* ---------- does the copy show the name and number on the form? ---------- */

const plain = (s) => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z]+/g, ' ').trim();
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** The names in a passport's code line 1: P<UTOERIKSSON<<ANNA<MARIA<<< → ['ERIKSSON', 'ANNA', 'MARIA']. */
export const mrzNames = (line1) => (line1 ? line1.slice(5).replace(/[^A-Z<]/g, '').split('<').filter((w) => w.length >= 2) : []);

/**
 * Is each word of the applicant's name on the copy? OCR misreads a letter now and then, so a name of 5 or more letters
 * may differ by one letter (8 or more: two), and the passport's code line counts too.
 * → { verdict: 'match' | 'partial' | 'mismatch' | 'unread', found: [words], missing: [words] }
 */
const CARD_WORDS = new Set(['REPUBLIC', 'SOUTH', 'AFRICA', 'NATIONAL', 'IDENTITY', 'CARD', 'PASSPORT', 'SURNAME', 'NAMES', 'NAME', 'GIVEN', 'NATIONALITY', 'DATE', 'BIRTH', 'SEX', 'COUNTRY', 'ISSUE', 'EXPIRY', 'AUTHORITY', 'HOME', 'AFFAIRS', 'TYPE', 'CODE', 'NUMBER', 'SIGNATURE', 'HOLDER', 'STATUS', 'CITIZEN']);
export function matchName(name, text, mrzLine1 = null) {
  const wanted = [...new Set(plain(name).split(' ').filter((w) => w.length >= 2))];
  const words = new Set([...plain(text).split(' ').filter((w) => w.length >= 2), ...mrzNames(mrzLine1)]);
  if (!wanted.length) return { verdict: 'unread', found: [], missing: [] };
  if (!words.size) return { verdict: 'unread', found: [], missing: wanted };
  const joined = plain(text).replace(/ /g, '');
  const onCopy = (w) => words.has(w) || (w.length >= 4 && joined.includes(w))
    || (w.length >= 5 && [...words].some((x) => distance(w, x) <= (w.length >= 8 ? 2 : 1)));
  // Words printed on every card ("REPUBLIC OF SOUTH AFRICA") only count when the rest of the name is there too
  const own = wanted.filter((w) => !CARD_WORDS.has(w) && onCopy(w));
  const found = wanted.filter((w) => (CARD_WORDS.has(w) ? own.length === wanted.filter((x) => !CARD_WORDS.has(x)).length && onCopy(w) : own.includes(w)));
  const missing = wanted.filter((w) => !found.includes(w));
  return { verdict: !missing.length ? 'match' : found.length ? 'partial' : 'mismatch', found, missing };
}

/* ---------- the check ---------- */

// Letters OCR mixes up with digits count as the same character on both sides, so "L898902C3" matches "1898902C3".
const LOOKALIKE = { O: '0', Q: '0', D: '0', I: '1', L: '1', S: '5', B: '8', Z: '2', G: '6' };
const digitsOf = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/[OQDILSBZG]/g, (c) => LOOKALIKE[c]);

/**
 * Checks one ID or passport copy.
 *   type: 'id' | 'passport'
 *   formNumber: the ID or passport number typed on the form, if any (only reported, never a reason to fail)
 *   formName: the applicant's name on the form, if any (only reported): is each part of it on the copy?
 *   settings: { minShortSide, minSharpness, minReadableWords }
 * → { verdict: 'good' | 'poor' | 'unchecked', problems: [text], width, height, sharpness, readableWords, mrz, idNumber, numberOnCopy,
 *     numberMatch: {verdict: match | mismatch | not_found | no_form_number, form, read}, nameMatch: {verdict, found, missing}, checkedAt }
 */
export async function checkDocument(buf, { type = 'id', name = '', mime = '', formNumber = null, formName = null, settings = {} } = {}) {
  const s = { ...QUALITY_DEFAULTS, ...settings };
  const result = { verdict: 'unchecked', type, problems: [], checkedAt: new Date().toISOString() };
  if (!Buffer.isBuffer(buf) || !buf.length) return { ...result, problems: ['The file is empty.'] };
  if (buf.length > MAX_BYTES) return { ...result, verdict: 'poor', problems: ['The file is larger than 10 MB.'] };
  const kind = sniff(buf, name, mime);
  if (!kind) return { ...result, problems: ['This kind of file can’t be checked (only JPG, PNG, HEIC and PDF can).'] };
  let canvas;
  let source;
  try {
    const out = await toCanvas(buf, kind);
    canvas = out.canvas || out;
    source = out.pdfImage || { width: canvas.width, height: canvas.height };
  } catch (err) {
    console.warn(`[enrollment] could not open ${name || 'a document'} (${kind}):`, err.message);
    return { ...result, problems: ['The file could not be opened; it may be damaged.'] };
  }
  result.width = source.width;
  result.height = source.height;
  result.sharpness = sharpness(canvas);

  const problems = [];
  if (Math.min(source.width, source.height) < s.minShortSide) problems.push(`The picture is too small (${source.width} × ${source.height} pixels) to read reliably.`);
  const blurry = result.sharpness < s.minSharpness;
  if (blurry) problems.push('The picture is blurry.');

  try {
    const { text, good, rotation } = await readUpright(cropToDocument(canvas), type, s);
    result.readableWords = good.length;
    if (rotation) result.rotation = rotation;
    result.mrz = findMrz(text);
    result.idNumber = findSaId(text);
    const formDigits = digitsOf(formNumber);
    // (OCR sometimes drops the code line's first character, so the code line's number may be one character short)
    const mrzDigits = digitsOf(result.mrz.number);
    if (formDigits.length >= 5) result.numberOnCopy = digitsOf(text).includes(formDigits) || (!!mrzDigits && (mrzDigits === formDigits || (mrzDigits.length >= 7 && formDigits.length - mrzDigits.length === 1 && formDigits.endsWith(mrzDigits))));
    // The number the copy itself shows: the passport's (from a valid code line) or a valid South African ID number
    const numberRead = type === 'passport' ? (result.mrz.valid ? result.mrz.number : null) : result.idNumber;
    result.numberMatch = {
      verdict: formDigits.length < 5 ? 'no_form_number' : result.numberOnCopy ? 'match' : numberRead ? 'mismatch' : 'not_found',
      form: formNumber ? String(formNumber).trim() : null, read: numberRead || null,
    };
    if (formName) result.nameMatch = matchName(formName, text, type === 'passport' ? result.mrz.line1 : null);
    const readable = type === 'passport'
      ? (result.mrz.found || good.length >= s.minReadableWords * 2)
      : (!!result.idNumber || result.mrz.found || good.length >= s.minReadableWords);
    // A copy that can't be read says nothing about whose it is: the name is "unread", not a mismatch
    if (!readable && result.nameMatch && result.nameMatch.verdict !== 'match') result.nameMatch = { ...result.nameMatch, verdict: 'unread', found: [] };
    if (!readable) {
      problems.push(type === 'passport'
        ? 'The passport’s details can’t be read: the two code lines (letters and <<<) at the bottom of the photo page weren’t found.'
        : 'The writing on the ID can’t be read (it may be cut off, covered by glare, or out of focus).');
    }
  } catch (err) {
    console.error('[enrollment] OCR failed:', err.message);
  }
  result.problems = problems;
  result.verdict = problems.length ? 'poor' : 'good';
  return result;
}
