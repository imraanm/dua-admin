// Makes the sample ID and passport photos the document-quality tests use (fictional ICAO specimen data).
// Run from the project folder: node test/fixtures/documents/make.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';

const out = path.dirname(new URL(import.meta.url).pathname);

function passportPage() {
  const c = createCanvas(1400, 1000);
  const x = c.getContext('2d');
  x.fillStyle = '#f3efe4'; x.fillRect(0, 0, 1400, 1000);
  x.fillStyle = '#1e293b';
  x.font = 'bold 40px DejaVu Sans'; x.fillText('PASSPORT', 480, 80);
  x.font = '26px DejaVu Sans'; x.fillText('UTOPIA', 900, 80);
  x.fillStyle = '#94a3b8'; x.fillRect(60, 130, 340, 440);
  x.fillStyle = '#1e293b';
  const rows = [['Type', 'P'], ['Surname', 'ERIKSSON'], ['Given names', 'ANNA MARIA'], ['Nationality', 'UTOPIAN'], ['Date of birth', '12 AUG 1974'], ['Sex', 'F'], ['Date of expiry', '15 APR 2012'], ['Passport number', 'L898902C3']];
  rows.forEach(([k, v], i) => { x.font = '22px DejaVu Sans'; x.fillText(k, 460, 150 + i * 62); x.font = 'bold 30px DejaVu Sans'; x.fillText(v, 460, 182 + i * 62); });
  x.font = '46px DejaVu Sans Mono';
  x.fillText('P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<', 40, 830);
  x.fillText('L898902C36UTO7408122F1204159ZE184226B<<<<<10', 40, 905);
  return c;
}

function idCard() {
  const c = createCanvas(1300, 820);
  const x = c.getContext('2d');
  x.fillStyle = '#e8f1ea'; x.fillRect(0, 0, 1300, 820);
  x.fillStyle = '#14532d';
  x.font = 'bold 44px DejaVu Sans'; x.fillText('REPUBLIC OF UTOPIA', 380, 80);
  x.font = 'bold 34px DejaVu Sans'; x.fillText('NATIONAL IDENTITY CARD', 380, 130);
  x.fillStyle = '#94a3b8'; x.fillRect(50, 170, 300, 380);
  x.fillStyle = '#1e293b';
  const rows = [['Surname', 'TESTMAN'], ['Names', 'YUSUF IBRAHIM'], ['Sex', 'M'], ['Nationality', 'RSA'], ['Identity Number', '8001015009087'], ['Date of Birth', '01 JAN 1980']];
  rows.forEach(([k, v], i) => { x.font = '24px DejaVu Sans'; x.fillText(k, 400, 200 + i * 95); x.font = 'bold 36px DejaVu Sans'; x.fillText(v, 400, 240 + i * 95); });
  return c;
}

/** The document photographed on a dark table, a little turned, as a phone would. */
function photo(doc, { width = 2400, blur = 0 } = {}) {
  const height = Math.round(width * 0.75);
  const c = createCanvas(width, height);
  const x = c.getContext('2d');
  x.fillStyle = '#26221f'; x.fillRect(0, 0, width, height);
  x.translate(width / 2, height / 2); x.rotate(-0.03);
  const s = (width * 0.82) / doc.width;
  if (blur) x.filter = `blur(${blur * width / 2400}px)`;
  x.drawImage(doc, (-doc.width * s) / 2, (-doc.height * s) / 2, doc.width * s, doc.height * s);
  return c;
}

const save = async (name, c) => fs.writeFileSync(path.join(out, name), await c.encode('jpeg', 82));
await save('passport-sharp.jpg', photo(passportPage()));
await save('passport-blurry.jpg', photo(passportPage(), { blur: 9 }));
await save('passport-small.jpg', photo(passportPage(), { width: 640 }));
await save('id-sharp.jpg', photo(idCard()));
await save('id-blurry.jpg', photo(idCard(), { blur: 9 }));
const plain = createCanvas(1600, 1200); const p = plain.getContext('2d'); p.fillStyle = '#3b3b3b'; p.fillRect(0, 0, 1600, 1200);
p.fillStyle = '#ddd'; p.fillRect(300, 250, 1000, 700); // a blank card: sharp edges, nothing to read
await save('id-blank.jpg', plain);
