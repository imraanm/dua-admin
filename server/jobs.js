/**
 * Scheduled jobs.
 *
 * Each job is registered once with either an interval (`everyMinutes`) or a local time of day (`at`,
 * 'HH:MM' in TIMEZONE). One timer checks every 30 seconds which jobs are due. A job never overlaps
 * itself: while it runs, it is skipped. Every run is recorded in job_runs (kept: the last 200 per job),
 * and an administrator can run a job by hand from the Jobs page.
 */
import { db, now } from './db.js';
import { audit } from './audit.js';
import { TIMEZONE, localDate, localToUtc } from './time.js';

export const JOBS_SCHEMA = `
CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job TEXT NOT NULL,
  trigger TEXT NOT NULL,                 -- schedule | manual | startup
  started_at TEXT NOT NULL,
  finished_at TEXT,
  ok INTEGER,                            -- 1 done, 0 failed, NULL still running
  summary TEXT,                          -- JSON: what the run did
  error TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs(job, id);
`;

const jobs = new Map();
const running = new Map(); // key -> run id
let timer = null;

/**
 * @param def.key          unique key, e.g. 'enrollment.reminders'
 * @param def.name         shown on the Jobs page
 * @param def.description  one line: what it does
 * @param def.everyMinutes run every N minutes, or
 * @param def.at           run daily at this local time, 'HH:MM'
 * @param def.ready        () => true | 'reason it can't run yet'
 * @param def.run          async ({ trigger }) => summary object (shown on the Jobs page)
 * @param def.summarize    optional (summary) => short text for the Jobs page
 */
export function registerJob(def) {
  if (!def.key || typeof def.run !== 'function' || !(def.everyMinutes || def.at)) throw new Error(`Job ${def.key}: key, run and a schedule are required`);
  jobs.set(def.key, { ready: () => true, ...def });
}

const lastRun = (key) => db.prepare('SELECT * FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT 1').get(key);
const lastStarted = (key) => db.prepare("SELECT started_at FROM job_runs WHERE job = ? AND trigger != 'manual' ORDER BY id DESC LIMIT 1").get(key)?.started_at ?? null;

/** Today's (or the next day's) slot for a daily job, as a UTC ISO string. */
function dailySlot(at, dayOffset = 0) {
  return localToUtc(`${localDate(Date.now() + dayOffset * 864e5)}T${at}`);
}

/** When the job is next due (UTC ISO), from its schedule and last scheduled run. */
export function nextRunAt(job) {
  const last = lastStarted(job.key);
  if (job.everyMinutes) return last ? new Date(Date.parse(last) + job.everyMinutes * 60e3).toISOString() : now();
  const today = dailySlot(job.at);
  // Done today → tomorrow's slot; otherwise today's (if that has passed, the job runs within a minute)
  return last && last >= today ? dailySlot(job.at, 1) : today;
}

function isDue(job) {
  const last = lastStarted(job.key);
  if (job.everyMinutes) return !last || Date.now() - Date.parse(last) >= job.everyMinutes * 60e3 - 1000;
  const today = dailySlot(job.at);
  return Date.now() >= Date.parse(today) && (!last || last < today);
}

/** Runs a job now (unless it is already running). Resolves with the finished run. */
export async function runJob(key, { trigger = 'schedule', req = null } = {}) {
  const job = jobs.get(key);
  if (!job) throw new Error(`Unknown job ${key}`);
  if (running.has(key)) return { alreadyRunning: true, runId: running.get(key) };
  const ready = job.ready();
  if (ready !== true) {
    if (trigger === 'manual') return { notReady: ready };
    return null; // scheduled: skip quietly until it is set up
  }
  const { lastInsertRowid } = db.prepare('INSERT INTO job_runs (job, trigger, started_at, user_id) VALUES (?, ?, ?, ?)')
    .run(key, trigger, now(), req?.user?.id ?? null);
  const runId = Number(lastInsertRowid);
  running.set(key, runId);
  if (req) audit(req, 'job.run', { targetType: 'job', targetId: null, targetLabel: job.name, details: { job: key } });
  try {
    const summary = (await job.run({ trigger })) ?? {};
    db.prepare('UPDATE job_runs SET finished_at = ?, ok = ?, summary = ?, error = ? WHERE id = ?')
      .run(now(), summary.ok === false ? 0 : 1, JSON.stringify(summary), summary.ok === false ? summary.error ?? 'Failed' : null, runId);
  } catch (err) {
    console.error(`[job ${key}]`, err);
    db.prepare('UPDATE job_runs SET finished_at = ?, ok = 0, error = ? WHERE id = ?').run(now(), String(err.message || err).slice(0, 2000), runId);
  } finally {
    running.delete(key);
    db.prepare('DELETE FROM job_runs WHERE job = ? AND id <= (SELECT id FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT 1 OFFSET 200)').run(key, key);
  }
  return { runId, run: shapeRun(db.prepare('SELECT * FROM job_runs WHERE id = ?').get(runId), job) };
}

/** Starts a job in the background (for "Run now" buttons that shouldn't wait for long jobs). */
export function startJob(key, opts) {
  const p = runJob(key, opts);
  p.catch((err) => console.error(`[job ${key}]`, err));
  return p;
}

function shapeRun(r, job) {
  if (!r) return null;
  const summary = r.summary ? JSON.parse(r.summary) : null;
  return {
    id: r.id, trigger: r.trigger, startedAt: r.started_at, finishedAt: r.finished_at,
    status: r.ok == null ? (running.get(r.job) === r.id ? 'running' : 'stopped') : r.ok ? 'ok' : 'failed',
    error: r.error, summary,
    text: summary && job?.summarize ? job.summarize(summary) : null,
    by: r.user_id ? db.prepare('SELECT name FROM users WHERE id = ?').get(r.user_id)?.name ?? 'Former user' : null,
  };
}

/** Every job with its schedule, state and last run, for the Jobs page. */
export function jobList({ prefix = '' } = {}) {
  return [...jobs.values()].filter((j) => j.key.startsWith(prefix)).map((j) => {
    const ready = j.ready();
    return {
      key: j.key, name: j.name, description: j.description,
      schedule: j.everyMinutes ? (j.everyMinutes < 60 ? `Every ${j.everyMinutes} min` : `Every ${j.everyMinutes / 60} h`) : `Daily at ${j.at}`,
      ready: ready === true, notReady: ready === true ? null : ready,
      running: running.has(j.key),
      nextRunAt: ready === true ? nextRunAt(j) : null,
      lastRun: shapeRun(lastRun(j.key), j),
    };
  });
}

export function jobRuns(key, limit = 20) {
  const job = jobs.get(key);
  return db.prepare('SELECT * FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT ?').all(key, limit).map((r) => shapeRun(r, job));
}

export const hasJob = (key) => jobs.has(key);
export const isRunning = (key) => running.has(key);

/** Starts the timer. Runs left unfinished by a restart are marked as stopped. */
export function startJobs() {
  db.prepare("UPDATE job_runs SET finished_at = ?, ok = 0, error = 'Stopped: the app was restarted while this was running.' WHERE ok IS NULL").run(now());
  const tick = () => {
    for (const job of jobs.values()) {
      if (running.has(job.key)) continue;
      try { if (job.ready() === true && isDue(job)) startJob(job.key); } catch (err) { console.error(`[job ${job.key}]`, err); }
    }
  };
  setTimeout(tick, 5000).unref();
  timer = setInterval(tick, 30e3);
  timer.unref();
  console.log(`Jobs: ${jobs.size} scheduled (${TIMEZONE} time).`);
}

export function stopJobs() {
  if (timer) clearInterval(timer);
  timer = null;
}
