/**
 * Nightly database backup: a consistent copy of the SQLite database in data/backups,
 * made with SQLite's online backup while the app keeps running. The last BACKUP_KEEP copies are kept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { backup } from 'node:sqlite';
import { db } from './db.js';
import { config } from './config.js';
import { registerJob } from './jobs.js';
import { localDate } from './time.js';

export const backupDir = () => path.resolve(config.dataDir, process.env.BACKUP_DIR || 'backups');
const keep = () => Math.max(1, Number(process.env.BACKUP_KEEP || 14));

export async function runBackup() {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `dua-admin-${localDate(new Date())}.db`);
  const tmp = `${file}.part`;
  fs.rmSync(tmp, { force: true });
  await backup(db, tmp);
  fs.renameSync(tmp, file);
  const size = fs.statSync(file).size;
  const copies = fs.readdirSync(dir).filter((f) => /^dua-admin-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  const removed = copies.slice(0, Math.max(0, copies.length - keep()));
  for (const f of removed) fs.rmSync(path.join(dir, f), { force: true });
  return { file: path.basename(file), bytes: size, kept: copies.length - removed.length, removed: removed.length };
}

const mb = (b) => `${(b / 1048576).toFixed(1)} MB`;

export function registerBackupJob() {
  registerJob({
    key: 'system.backup',
    name: 'Database backup',
    description: `Copies the database to ${path.relative(config.root, backupDir()) || 'data/backups'}; keeps the last ${keep()} copies.`,
    at: process.env.BACKUP_AT || '02:00',
    run: runBackup,
    summarize: (s) => `${s.file} (${mb(s.bytes)}), ${s.kept} kept`,
  });
}
