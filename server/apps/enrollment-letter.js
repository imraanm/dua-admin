/**
 * Enrollment: the ATII Letter, generated in the app when the ATII Coordinator approves an application.
 *
 * The wording and layout follow the ATII's study permit letter (PDF, 26 Dec 2026). The letterhead is drawn in text
 * (no logo yet) and the letter has no signature image; both come with the Word version of the template. To change
 * the letter, edit the paragraphs in atiiLetterPdf() below: everything it needs is in `data`, and nothing else in the
 * app depends on how the letter looks.
 *
 * data: { date (Date), applicantName, passportNumber, idNumber, atiiReference, studyYears (number),
 *         academicYearStart ('YYYY-MM-DD' or ''), signatory ('Name (Title)' or ''), applicationNumber, reference }
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export const yearsText = (n) => `${Number(n)} year${Number(n) === 1 ? '' : 's'}`;
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
/** "six years", "one year", "two and a half years", "3.2 years" */
export function yearsInWords(n) {
  const v = Number(n);
  const whole = Math.floor(v);
  if (v === whole && WORDS[v]) return `${WORDS[v]} year${v === 1 ? '' : 's'}`;
  if (v - whole === 0.5 && WORDS[whole]) return whole ? `${WORDS[whole]} and a half years` : 'half a year';
  return yearsText(v);
}
const ordinal = (d) => (d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th');
const ddmmyyyy = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export async function atiiLetterPdf(data) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`ATII Letter ${data.applicationNumber || data.reference} ${data.applicantName}`);
  const page = pdf.addPage([595.28, 841.89]); // A4
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const boldItalic = await pdf.embedFont(StandardFonts.HelveticaBoldOblique);
  const clean = (t) => String(t ?? '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');
  const green = rgb(0.47, 0.67, 0.2);
  const navy = rgb(0.1, 0.27, 0.45);
  const L = 50; const R = 545; const W = R - L;

  // Letterhead (text until the Word template brings the logo)
  page.drawRectangle({ x: 0, y: 745, width: 595.28, height: 96.89, color: navy });
  page.drawRectangle({ x: 0, y: 745, width: 595.28, height: 34, color: green });
  page.drawText('Association of Traditional', { x: 200, y: 812, size: 20, font: bold, color: rgb(1, 1, 1) });
  page.drawText('Islamic Institutes (ATII)', { x: 200, y: 789, size: 20, font: bold, color: rgb(1, 1, 1) });
  page.drawText('1 Azaad Avenue ~ P. O. Box 9786, Azaadville, South Africa 1750 ~ +27 11 413 2785/6 ~ office@atii.org.za', { x: 60, y: 765, size: 8, font: bold, color: rgb(1, 1, 1) });
  page.drawText('NPC: 2016/365033/08  ~  PBO: 930061561  ~  NPO: 172-102', { x: 200, y: 750, size: 7.5, font, color: rgb(1, 1, 1) });

  // Reference box and date
  const ref = clean(`ATII REF NO: ${data.atiiReference || ''}`);
  const refW = bold.widthOfTextAtSize(ref, 10) + 20;
  page.drawRectangle({ x: L + 10, y: 703, width: refW, height: 22, borderColor: rgb(0.85, 0.1, 0.1), borderWidth: 1 });
  page.drawText(ref, { x: L + 20, y: 710, size: 10, font: bold, color: rgb(0.85, 0.1, 0.1) });
  const date = ddmmyyyy(data.date);
  page.drawText(date, { x: R - font.widthOfTextAtSize(date, 10), y: 690, size: 10, font });

  // Text with bold runs, wrapped to the page: runs are [text, font]
  let y = 660;
  const SIZE = 9.5; const LEAD = 12.5;
  const para = (runs, { gap = 9 } = {}) => {
    const words = [];
    for (const [text, f] of runs) for (const w of clean(text).split(/(\s+)/)) if (w) words.push([w, f]);
    let line = []; let width = 0;
    const flush = () => {
      let x = L;
      while (line.length && /^\s+$/.test(line[line.length - 1][0])) line.pop();
      for (const [w, f] of line) { page.drawText(w, { x, y, size: SIZE, font: f }); x += f.widthOfTextAtSize(w, SIZE); }
      y -= LEAD; line = []; width = 0;
    };
    for (const [w, f] of words) {
      const ww = f.widthOfTextAtSize(w, SIZE);
      if (/^\s+$/.test(w) && !line.length) continue;
      if (width + ww > W && line.length) flush();
      if (/^\s+$/.test(w) && !line.length) continue;
      line.push([w, f]); width += ww;
    }
    if (line.length) flush();
    y -= gap;
  };
  const N = font; const B = bold;

  para([['South African Embassy/VFS', N]], { gap: 0 });
  para([['Minister of Home Affairs', N]], { gap: 0 });
  para([['Sir / Madam', N]], { gap: 0 });
  para([['Re: Application for Study Permit:', B]]);

  const id = data.passportNumber ? ['Passport Number: ', data.passportNumber] : data.idNumber ? ['ID Number: ', data.idNumber] : null;
  const start = data.academicYearStart ? new Date(`${data.academicYearStart}T12:00:00`) : null;
  para([
    ['This letter serves to confirm that ', N], [String(data.applicantName || '').toUpperCase(), B],
    ...(id ? [[` (${id[0]}`, N], [id[1], B], ['),', N]] : [[',', N]]),
    [' has been accepted to study Islamic traditional theology with the above mentioned institute. We have accreditation for the ', N],
    ['IMAAM AND AALIM COURSES (SAQA CODE ID: 103264 and 104798)', B], [' as well as the ', N],
    ['MUALLIM COURSE (SAQA CODE ID: 104801 - QCTO CURRICULUM CODE: 263601-000)', B],
    [`, which are all included in Islamic traditional theology studies. The duration he requires is ${yearsInWords(data.studyYears)}.`, N],
    ...(start ? [[` The next academic year will commence on ${start.getDate()}${ordinal(start.getDate())} ${MONTHS[start.getMonth()]} ${start.getFullYear()}.`, N]] : []),
  ]);
  para([['He has chosen to study in the Republic of South Africa for the following reasons:', N]], { gap: 0 });
  for (const r of [
    '1. Our institutions offer internationally recognized traditional Islamic education.',
    '2. The medium of instruction are both Arabic and English, which makes it easier for international students.',
    '3. Our institutions are equipped to offer better living conditions for learners compared to other similar institutes internationally.',
    '4. Our institutions implement strict learning conditions and protocols to achieve the best results.',
    '5. Our institutions are mostly promoted by referrals due to the high standards of education.',
    '6. Not forgetting the good reputation of South Africa as a country due to the year-round moderate climate, the absence of which is a challenge for long term studies in many other countries.',
  ]) para([[r, N]], { gap: 0 });
  y -= 9;
  para([['Note that the applicant is not taking the place of any South African learner.', N]]);
  para([['Residence: The above student will reside and conduct his studies at the above-mentioned address:  1 Azaad Avenue, Azaadville 1750, Gauteng.', N]]);
  para([['The student has medical aid membership to be renewed annually.', N]]);
  para([['The institute gives an undertaking that the student will return to his home country upon completion of his studies. All expenses incurred in studying and accommodation at the institute will be borne by the institute, as well as repatriation from South Africa, if necessary.', N]]);
  para([['The institute also takes full responsibility of his studies at the institute. The institute will notify the Department should the learner discontinue his course or fail to qualify for re-enrolment. The institute undertakes that all international learners will abide with the travel regulations in force upon arrival. The institute undertakes to also:, i) Provide proof of registration of the said student with the institute within 60 days of his arrival, (ii) In the event of failure to register by the closing date of applications to study here, to provide the Director-General with a notification of his failure to register within 7 days of the closing date of registration, (iii) Within 30 days, to notify the Director-General that the applicant is no longer registered with our institution, (iv) Within 30 days, notify the Director-General when the applicant has completed his studies or requires extending such period of study.', N]]);
  para([['Important Note: This letter is valid for 2 months from date of issue.', boldItalic]], { gap: 0 });
  para([['If there is a need to verify this letter, please contact ATII on the above email address or atiisa786@gmail.com or +27114132785/6 (ext 213) or +27722914193.', boldItalic]]);
  para([['Thanking you,', N]], { gap: 26 });
  page.drawText('------------------------------------------', { x: L, y: y + 10, size: SIZE, font });
  para([[data.signatory || '(Signatory: set under Enrollment > Settings > ATII Letter)', N]]);
  return Buffer.from(await pdf.save());
}
