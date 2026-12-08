/**
 * Local-time helpers. Scheduled jobs (e.g. the nightly backup) run at local times in TIMEZONE.
 */
export const TIMEZONE = process.env.TIMEZONE || 'Africa/Johannesburg';

const localParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const parts = (fmt, d) => Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));

/** Local calendar date (YYYY-MM-DD) in TIMEZONE. */
export function localDate(date) {
  const p = parts(localParts, new Date(date));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Converts a local date-time in TIMEZONE ('YYYY-MM-DDTHH:mm') to a UTC ISO string. */
export function localToUtc(value) {
  const guess = Date.parse(`${value}:00Z`);
  if (Number.isNaN(guess)) return null;
  const p = parts(localParts, guess);
  const asLocal = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
  return new Date(guess - (asLocal - guess)).toISOString();
}
