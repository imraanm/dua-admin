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
/**
 * messageId / inReplyTo / references (optional) make a series of emails one conversation in the recipient's mailbox.
 */
export async function sendMail({ to, subject, text, attachments = [], replyTo = null, messageId = null, inReplyTo = null, references = null }) {
  const t = await getTransport();
  if (t) {
    await t.sendMail({ from: config.smtp.from, to, ...(replyTo && { replyTo }), ...(messageId && { messageId }), ...(inReplyTo && { inReplyTo }), ...(references && { references }), subject, text, attachments: attachments.map((a) => ({ filename: a.filename, path: a.path, contentType: a.contentType })) });
    return { delivered: true };
  }
  const dir = path.join(config.dataDir, 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${to.replace(/[^a-z0-9@.]/gi, '_')}.txt`);
  const att = attachments.length ? `\nAttachments:\n${attachments.map((a) => `- ${a.filename}`).join('\n')}\n` : '';
  fs.writeFileSync(file, `To: ${to}\n${replyTo ? `Reply-To: ${replyTo}\n` : ''}${messageId ? `Message-ID: ${messageId}\n` : ''}${inReplyTo ? `In-Reply-To: ${inReplyTo}\n` : ''}${references?.length ? `References: ${[].concat(references).join(' ')}\n` : ''}Subject: ${subject}\n\n${text}\n${att}`);
  console.log(`\n[mail] (SMTP not configured) To: ${to}\n[mail] Subject: ${subject}\n${text}\n[mail] saved to ${file}\n`);
  return { delivered: false, file };
}
