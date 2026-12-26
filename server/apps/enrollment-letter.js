/**
 * Enrollment: the ATII Letter, generated in the app when the ATII Coordinator approves an application.
 *
 * PLACEHOLDER TEMPLATE. The institution's real ATII Letter template is still to come. When it arrives, replace
 * the body of atiiLetterPdf() below (or the LINES) with it; everything it needs is in `data`. Nothing else in the
 * app depends on how the letter looks.
 *
 * data: { institution, date (Date), applicantName, applicationNumber, reference (ENR-…), atiiReference,
 *         studyYears (number), course, nationality, idNumber, passportNumber, approvedBy }
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const longDate = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
export const yearsText = (n) => `${Number(n)} year${Number(n) === 1 ? '' : 's'}`;

/** The letter's lines; '' is a blank line, { bold } a heading. */
function LINES(d) {
  return [
    { bold: d.institution },
    '',
    longDate(d.date),
    '',
    `ATII reference: ${d.atiiReference || '(not given)'}`,
    `Application number: ${d.applicationNumber || d.reference}`,
    '',
    { bold: 'ATII LETTER' },
    '',
    `To whom it may concern,`,
    '',
    `This letter confirms that ${d.applicantName}${d.nationality ? `, a citizen of ${d.nationality}` : ''}${d.passportNumber ? ` (passport number ${d.passportNumber})` : d.idNumber ? ` (ID number ${d.idNumber})` : ''},`,
    `has been accepted to study at ${d.institution}${d.course ? ` (${d.course})` : ''}`,
    `for a duration of ${yearsText(d.studyYears)}.`,
    '',
    'Yours faithfully,',
    '',
    d.approvedBy || '',
    'ATII Coordinator',
    d.institution,
  ];
}

export async function atiiLetterPdf(data) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`ATII Letter ${data.applicationNumber || data.reference} ${data.applicantName}`);
  const page = pdf.addPage([595.28, 841.89]); // A4
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  // Marked so nobody sends it by mistake before the real template is in
  page.drawRectangle({ x: 40, y: 790, width: 515, height: 28, color: rgb(1, 0.95, 0.8) });
  page.drawText('PLACEHOLDER TEMPLATE: the real ATII Letter template is still to come', { x: 50, y: 800, size: 10, font: bold, color: rgb(0.6, 0.35, 0) });
  let y = 750;
  const clean = (t) => String(t).replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?'); // the standard font has no other characters
  for (const line of LINES(data)) {
    if (typeof line === 'object') page.drawText(clean(line.bold), { x: 60, y, size: 13, font: bold });
    else if (line) page.drawText(clean(line), { x: 60, y, size: 11, font });
    y -= line === '' ? 10 : 18;
  }
  return Buffer.from(await pdf.save());
}
