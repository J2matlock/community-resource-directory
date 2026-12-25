// Anonymous "barriers to getting help" reports (Community needs page).
// Same order as the provider form: size limit, trap field, Turnstile, checks,
// hourly limit, save, email the owner. The public summary only ever returns
// totals, and hides any number under 5 so no one can be singled out.

import { REGION } from '../region.js';
import { todayLocal } from '../db/admin.js';
import { pausedJson } from './paused.js';
import { json } from '../http.js';
import { validateBarrierReport, BARRIERS, BARRIER_COUNTIES } from '../validate.js';
import { barrierEmail } from '../email.js';
import { takeHourlySlot, readAnonymousForm } from '../lib/form-guard.js';

const MAX_BYTES = 8_000;
const PER_SENDER_PER_HOUR = 3;
const ALL_PER_HOUR = 60;
export const MIN_SHOWN = 5;

export async function handleBarrierReport(request, env, url) {
  const { input, hashes, response } = await readAnonymousForm(request, env, url, MAX_BYTES, 'barrier');
  if (response) return response;
  const { value, errors } = validateBarrierReport(input);
  if (!value) return json({ error: 'Please check the highlighted answers.', errors }, 422);

  const db = env.DB;
  if (!(await takeHourlySlot(db, 'barrier_rate', hashes, PER_SENDER_PER_HOUR, ALL_PER_HOUR))) {
    return json({ error: 'We\'ve had a lot of reports in the last hour. Please try again later.' }, 429);
  }
  const saved = await db.prepare(`INSERT INTO barrier_reports (county, barriers, reporter, comment) SELECT ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM site_notice WHERE id = 1 AND paused = 0) RETURNING id`)
    .bind(value.county, JSON.stringify(value.barriers), value.reporter, value.comment).first();
  if (!saved) return pausedJson();
  if (env.SEND_EMAIL && env.EMAIL_FROM && env.FORWARD_TO) {
    try {
      const { subject, text: body } = barrierEmail(saved.id, value);
      await env.SEND_EMAIL.send({ from: env.EMAIL_FROM, to: env.FORWARD_TO, subject, text: body });
      await db.prepare('UPDATE barrier_reports SET email_sent = 1 WHERE id = ?').bind(saved.id).run();
    } catch {
      console.error('ERR_EMAIL_SEND');
    }
  }
  return json({ ok: true }, 201);
}

// Find the first instant of a local day, including zones where midnight
// is skipped or repeated. The result matches the UTC timestamps in D1.
export function startOfDay(day, timeZone = REGION.timezone) {
  return dayBoundary(day, dayFormatter(timeZone));
}

function dayFormatter(timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
}

function dayBoundary(day, fmt) {
  const utc = Date.parse(day);
  let low = utc - 86_400_000, high = utc + 86_400_000;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fmt.format(mid) < day) low = mid;
    else high = mid;
  }
  return new Date(high).toISOString();
}

// Compatibility export for callers that used the former region-specific name.
export { startOfDay as startOfDayNewYork };

function nextDay(day) {
  return new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
}

// Read only gaps between completed rollups via the created_at index. Using
// the same coverage snapshot for totals and gaps prevents double counting
// if a cron job commits while a public request is in progress.
async function pendingDays(db, meta, today, timeZone) {
  let first = '';
  const gaps = [];
  for (const { day } of meta) {
    if (day !== first) gaps.push([first, day]);
    first = nextDay(day);
  }
  if (first < today) gaps.push([first, today]);
  const fmt = dayFormatter(timeZone);
  const ranges = gaps.map(([from, until]) => [from ? dayBoundary(from, fmt) : '', dayBoundary(until, fmt)]);
  const { results } = await db.prepare(`WITH reports AS (SELECT created_at, county, barriers FROM barrier_reports)
    SELECT r.* FROM json_each(?) gap CROSS JOIN reports r
    WHERE r.created_at >= json_extract(gap.value, '$[0]') AND r.created_at < json_extract(gap.value, '$[1]')`)
    .bind(JSON.stringify(ranges)).all();
  const days = new Map();
  const known = new Set(BARRIERS.map(([id]) => id));
  for (const row of results) {
    const day = fmt.format(new Date(row.created_at));
    if (!days.has(day)) days.set(day, { day, submissions: 0, counts: new Map() });
    const group = days.get(day);
    group.submissions++;
    let list;
    try { list = JSON.parse(row.barriers); } catch { continue; }
    if (!Array.isArray(list)) continue;
    for (const barrier of list) {
      if (!known.has(barrier)) continue;
      const key = JSON.stringify([row.county, barrier]);
      if (!group.counts.has(key)) group.counts.set(key, { day, county: row.county, barrier, report_count: 0 });
      group.counts.get(key).report_count++;
    }
  }
  return [...days.values()];
}

export async function aggregateBarrierDays(db, now = new Date(), timeZone = REGION.timezone) {
  const today = todayLocal(now, timeZone);
  const meta = await db.prepare('SELECT day FROM barrier_daily_meta WHERE day < ? ORDER BY day').bind(today).all();
  const days = await pendingDays(db, meta.results, today, timeZone);
  if (!days.length) return 0;
  const counts = days.flatMap((d) => [...d.counts.values()]);
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO barrier_daily_totals (day, county, barrier, report_count)
      SELECT json_extract(value, '$.day'), json_extract(value, '$.county'),
        json_extract(value, '$.barrier'), json_extract(value, '$.report_count') FROM json_each(?)`)
      .bind(JSON.stringify(counts)),
    db.prepare(`INSERT OR IGNORE INTO barrier_daily_meta (day, submission_count, aggregated_at)
      SELECT json_extract(value, '$.day'), json_extract(value, '$.submissions'), ? FROM json_each(?)`)
      .bind(now.toISOString(), JSON.stringify(days.map(({ day, submissions }) => ({ day, submissions })))),
  ]);
  return days.length;
}

export async function barrierSummary(db, now = new Date(), timeZone = REGION.timezone) {
  const today = todayLocal(now, timeZone);
  const [meta, totals] = await db.batch([
    db.prepare('SELECT day, submission_count FROM barrier_daily_meta WHERE day < ? ORDER BY day').bind(today),
    db.prepare(`SELECT county, barrier, SUM(report_count) AS report_count FROM barrier_daily_totals
      JOIN barrier_daily_meta USING (day) WHERE day < ? GROUP BY county, barrier`).bind(today),
  ]);
  const pending = await pendingDays(db, meta.results, today, timeZone);
  const reports = meta.results.reduce((sum, r) => sum + r.submission_count, 0)
    + pending.reduce((sum, d) => sum + d.submissions, 0);
  const step = (n) => (n >= MIN_SHOWN ? Math.floor(n / MIN_SHOWN) * MIN_SHOWN : null);
  const byBarrier = Object.fromEntries(BARRIERS.map(([id]) => [id, { all: 0, byCounty: Object.fromEntries(BARRIER_COUNTIES.map((c) => [c, 0])) }]));
  for (const { county, barrier, report_count } of [...totals.results, ...pending.flatMap((d) => [...d.counts.values()])]) {
    if (!Object.hasOwn(byBarrier, barrier)) continue;
    const totals = byBarrier[barrier];
    totals.all += report_count;
    if (Object.hasOwn(totals.byCounty, county)) totals.byCounty[county] += report_count;
  }
  return {
    min_shown: MIN_SHOWN,
    as_of: today,
    reports: step(reports),
    barriers: BARRIERS.map(([id, label]) => ({
      id, label, count: step(byBarrier[id].all),
      by_county: Object.fromEntries(BARRIER_COUNTIES.map((c) => [c, step(byBarrier[id].byCounty[c])])),
    })),
  };
}
