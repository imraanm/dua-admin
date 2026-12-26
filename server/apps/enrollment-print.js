/**
 * One printable PDF of an application: its details (in the same cards as the app shows them) followed by every
 * attachment. PDF attachments are added page by page; photos (JPG, PNG, HEIC, WebP) each get an A4 page. A file that
 * can't be added (a protected or damaged PDF, a Word document) is listed on a page of its own so nothing is missed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const require = createRequire(import.meta.url);

/** Which card a form answer goes in (anything else is a biographic detail). The app's page uses the same rules. */
export function cardOf(label) {
  if (/^parent\s*\/?\s*guardian/i.test(label)) return 'parent';
  if (/liable for (the )?payment|payment of fees/i.test(label)) return 'fees';
  if (/course|hafi[zd]|qur'?aa?n|quraan|proficiency|previous|institut|report card|academic|madrasah|reason for selecting|aalim|aalimah|studies/i.test(label)) return 'academic';
  return 'bio';
}
export const CARDS = [['bio', 'Biographic details'], ['parent', 'Parent/Guardian details'], ['academic', 'Academic details'], ['fees', 'Liability for payment of fees']];

const A4 = [595.28, 841.89];
const MARGIN = 50;
const ink = rgb(0.06, 0.09, 0.16);
const muted = rgb(0.39, 0.45, 0.55);
const rule = rgb(0.85, 0.87, 0.9);

/** The standard PDF fonts only have Western European letters: anything else becomes "?" rather than failing. */
const printable = (s) => String(s ?? '')
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/\t/g, ' ')
  .normalize('NFC')
  .replace(/[^\n\x20-\x7e\xa0-\xff]/g, '?');
/** A file answer "name.pdf (https://…)" prints as its name. */
const withoutLinks = (s) => String(s ?? '').replace(/ \(https?:\/\/[^\s)]+\)/g, '');

function wrap(text, font, size, width) {
  const out = [];
  for (const para of printable(text).split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      // A word longer than the line (a long email address) is broken anywhere
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width) {
        let n = w.length;
        while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > width) n--;
        out.push(w.slice(0, n));
        w = w.slice(n);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

/** Writes the details pages: a heading, then each card as label / answer rows. */
function detailsPages(pdf, fonts, a, files) {
  let page;
  let y;
  const width = A4[0] - MARGIN * 2;
  const newPage = () => { page = pdf.addPage(A4); y = A4[1] - MARGIN; };
  const need = (h) => { if (y - h < MARGIN) newPage(); };
  const text = (s, { font = fonts.regular, size = 10, color = ink, x = MARGIN, w = width, gap = 3 } = {}) => {
    for (const line of wrap(s, font, size, w)) {
      need(size + gap);
      page.drawText(line, { x, y: y - size, size, font, color });
      y -= size + gap;
    }
  };
  newPage();
  text(a.applicantName, { font: fonts.bold, size: 18, gap: 6 });
  text([a.applicationNumber && `Application ${a.applicationNumber}`, a.reference, a.statusLabel, a.receivedOn && `Received ${a.receivedOn}`].filter(Boolean).join('  ·  '), { size: 9, color: muted });
  y -= 10;

  const groups = { bio: [], parent: [], academic: [], fees: [] };
  groups.bio.push(['Applicant name', a.applicantName], ['Email', a.email || '-'], ['Phone', a.phone || '-']);
  for (const [k, v] of Object.entries(a.formFields || {})) groups[cardOf(k)].push([k, withoutLinks(v)]);
  const sections = CARDS.filter(([key]) => groups[key].length).map(([key, title]) => [title, groups[key]]);
  const fieldOf = (f) => {
    const urls = Object.entries(a.formFileLinks || {}).filter(([, id]) => id === f.id).map(([u]) => u);
    return Object.entries(a.formFields || {}).find(([, v]) => urls.some((u) => String(v).includes(`(${u})`)))?.[0] || 'Attached to the email';
  };
  sections.push([`All attachments (${files.length})`, files.length ? files.map((f, i) => [`${i + 1}. ${fieldOf(f)}`, f.name]) : [['', 'No attachments.']]]);
  if (a.notes) sections.push(['Notes', [['', a.notes]]]);

  const labelW = 170;
  for (const [title, rows] of sections) {
    need(70); // a heading isn't left alone at the foot of a page
    y -= 8;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + width, y }, thickness: 0.75, color: rule });
    y -= 6;
    text(title, { font: fonts.bold, size: 12, gap: 8 });
    for (const [label, value] of rows) {
      const labelLines = wrap(label, fonts.regular, 9, labelW - 10);
      const valueLines = wrap(value || '-', fonts.regular, 10, width - labelW);
      const h = Math.max(labelLines.length * 12, valueLines.length * 13) + 4;
      if (h < A4[1] - MARGIN * 2) need(h);
      const top = y;
      labelLines.forEach((l, i) => page.drawText(l, { x: MARGIN, y: top - 9 - i * 12, size: 9, font: fonts.regular, color: muted }));
      let vy = top;
      let turned = false;
      for (const l of valueLines) {
        if (vy - 13 < MARGIN) { newPage(); vy = y; turned = true; }
        page.drawText(l, { x: MARGIN + labelW, y: vy - 10, size: 10, font: fonts.regular, color: ink });
        vy -= 13;
      }
      y = (turned ? vy : Math.min(top - labelLines.length * 12, vy)) - 4;
    }
  }
}

/** A page that says a file couldn't be added, so the reader knows it exists. */
function notePage(pdf, fonts, file, reason) {
  const page = pdf.addPage(A4);
  page.drawText(printable(`Attachment: ${file.name}`), { x: MARGIN, y: A4[1] - MARGIN - 14, size: 14, font: fonts.bold, color: ink });
  let y = A4[1] - MARGIN - 40;
  for (const line of wrap(reason, fonts.regular, 10, A4[0] - MARGIN * 2)) { page.drawText(line, { x: MARGIN, y, size: 10, font: fonts.regular, color: muted }); y -= 14; }
}

/** A photo on an A4 page (turned to landscape when the photo is wide), with the file's name at the top. */
async function imagePage(pdf, fonts, file, image) {
  const landscape = image.width > image.height;
  const [pw, ph] = landscape ? [A4[1], A4[0]] : A4;
  const page = pdf.addPage([pw, ph]);
  page.drawText(printable(file.name), { x: MARGIN / 2, y: ph - MARGIN / 2 - 8, size: 8, font: fonts.regular, color: muted });
  const boxW = pw - MARGIN;
  const boxH = ph - MARGIN - 20;
  const scale = Math.min(boxW / image.width, boxH / image.height, 1.5);
  const w = image.width * scale;
  const h = image.height * scale;
  page.drawImage(image, { x: (pw - w) / 2, y: (ph - 20 - h) / 2, width: w, height: h });
}

const kindOf = (buf, mime, name) => {
  const head = buf.subarray(0, 12);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpg';
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (/^ftyp(heic|heix|hevc|hevx|mif1|msf1|heim|heis)/.test(head.subarray(4, 12).toString('latin1')) || /\.(heic|heif)$/i.test(name) || /hei[cf]/i.test(mime || '')) return 'heic';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
};

/** Photos that PDF can't hold directly (HEIC, WebP) are turned into JPG first. */
async function toJpeg(buf, kind) {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  if (kind === 'heic') {
    const decode = require('heic-decode');
    const { width, height, data } = await decode({ buffer: buf });
    const c = createCanvas(width, height);
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(width, height);
    img.data.set(data);
    ctx.putImageData(img, 0, 0);
    return c.encode('jpeg', 90);
  }
  const img = await loadImage(buf);
  const c = createCanvas(img.width, img.height);
  c.getContext('2d').drawImage(img, 0, 0);
  return c.encode('jpeg', 90);
}

/**
 * a: the application as the app shapes it (applicantName, reference, formFields, notes…)
 * files: [{name, path (inside filesDir), mime}] in the order to print them
 * → the PDF's bytes
 */
export async function applicationPdf(a, files, filesDir) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(printable(`${a.applicantName} - ${a.applicationNumber || a.reference}`));
  pdf.setCreator('DUA Admin');
  const fonts = { regular: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold) };
  detailsPages(pdf, fonts, a, files);
  for (const file of files) {
    let buf;
    try { buf = fs.readFileSync(path.join(filesDir, file.path)); } catch { notePage(pdf, fonts, file, 'This file is missing from the server, so it could not be added.'); continue; }
    const kind = kindOf(buf, file.mime, file.name);
    try {
      if (kind === 'pdf') {
        const src = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
        if (src.isEncrypted) throw new Error('encrypted');
        const pages = await pdf.copyPages(src, src.getPageIndices());
        for (const p of pages) pdf.addPage(p);
      } else if (kind === 'jpg') await imagePage(pdf, fonts, file, await pdf.embedJpg(buf));
      else if (kind === 'png') await imagePage(pdf, fonts, file, await pdf.embedPng(buf));
      else if (kind === 'heic' || kind === 'webp') await imagePage(pdf, fonts, file, await pdf.embedJpg(await toJpeg(buf, kind)));
      else notePage(pdf, fonts, file, 'This kind of file can’t be added to the PDF. Open it from the application in DUA Admin to print it.');
    } catch (err) {
      notePage(pdf, fonts, file, err.message === 'encrypted'
        ? 'This PDF is password-protected, so its pages could not be added. Open it from the application in DUA Admin to print it.'
        : 'This file could not be read (it may be damaged). Open it from the application in DUA Admin to print it.');
    }
  }
  return Buffer.from(await pdf.save());
}
