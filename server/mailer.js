import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

let transport = null;

async function getTransport() {
  if (!config.smtp.host) return null;
  if (!transport) {
    const nodemailer = (await import('nodemailer')).default;
    transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
  }
  return transport;
}

/**
 * Send an email. Without SMTP configured the message is written to
 * data/outbox/ and printed to the console so links can still be used.
 */
export async function sendMail({ to, subject, text }) {
  const t = await getTransport();
  if (t) {
    await t.sendMail({ from: config.smtp.from, to, subject, text });
    return { delivered: true };
  }
  const dir = path.join(config.dataDir, 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${to.replace(/[^a-z0-9@.]/gi, '_')}.txt`);
  fs.writeFileSync(file, `To: ${to}\nSubject: ${subject}\n\n${text}\n`);
  console.log(`\n[mail] (SMTP not configured) To: ${to}\n[mail] Subject: ${subject}\n${text}\n[mail] saved to ${file}\n`);
  return { delivered: false, file };
}
