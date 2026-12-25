// Puts the Medicaid-plan evidence report's call list into the admin panel's
// "Review" list (review_items): one "call" item per office worth a phone call,
// a task about recording how each plan was confirmed, and one reference note.
//   node scripts/seed-mco-review.mjs --local [--from evidence-YYYY-MM-DD-calls.json] [--dry-run]
//   node scripts/seed-mco-review.mjs --remote --owner-approved [--from ...] [--dry-run]
// Reads data/mco/evidence-<date>-calls.json (made by `npm run mco:evidence`).
// Safe to run again: each item has a stable key, so existing items (and the
// owner's answers) are never duplicated or reset. --remote changes the LIVE
// database: only after the owner says yes (CLAUDE.md). Proposals only; no listing is changed.
// Items hold public listing facts and plan names only; never private notes or client information.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRestrictedListing } from '../src/lib/listing-rules.js';
import { unsafeStoredText } from '../src/validate.js';

const { values: flags } = parseArgs({
  options: {
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    'owner-approved': { type: 'boolean' },
    from: { type: 'string' },
    'dry-run': { type: 'boolean' },
  },
});

const remote = Boolean(flags.remote);
const local = Boolean(flags.local);
const dryRun = Boolean(flags['dry-run']);

if (remote === local) {
  console.error('Usage: node scripts/seed-mco-review.mjs --local | --remote --owner-approved [--from file.json] [--dry-run]');
  process.exit(1);
}
if (remote && !flags['owner-approved']) {
  console.error('Refusing: --remote changes the live database. Add --owner-approved only after the owner says yes.');
  process.exit(1);
}

const where = remote ? '--remote' : '--local';
const wrangler = (args) => execFileSync('npx', ['wrangler', ...args], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const query = (sql) => {
  const out = wrangler(['d1', 'execute', 'DB', where, '--json', '--command', sql]);
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
};
const key = (...parts) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);

let sourcePath = flags.from;
if (!sourcePath) {
  const file = readdirSync('data/mco').filter((n) => /^evidence-\d{4}-\d{2}-\d{2}-calls\.json$/.test(n)).sort().at(-1);
  if (!file) {
    console.error('No data/mco/evidence-<date>-calls.json. Run `npm run mco:evidence` first.');
    process.exit(1);
  }
  sourcePath = `data/mco/${file}`;
}

const { date, calls } = JSON.parse(readFileSync(sourcePath, 'utf8'));
const listingRows = query(
  'SELECT l.*, (SELECT c.behavior_flags FROM categories c WHERE c.name = l.category) AS behavior_flags FROM listings l',
);
const ids = new Set(listingRows.map((r) => r.id));
const restrictedById = new Map(listingRows.map((r) => [r.id, isRestrictedListing(r)]));

const labelDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
  ? new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`))
  : String(date || 'current');
const GRP = `Medicaid plans: dental and eye care (${labelDate})`;
const SRC = `Medicaid plan evidence report, ${date}`;
const LABEL = { takes: 'takes it', 'likely takes': 'likely takes it', mixed: 'mixed', conflict: 'CONFLICT', 'does not take': 'does not take it', 'lean no': 'likely does not', unknown: 'nothing found' };
const LEVEL = { 1: 'you confirmed', 2: "office's website", 3: 'plan data, 2+ looks', 4: 'plan data, newest look only', 5: 'nothing' };

const items = [];
let sort = 0;
const add = (kind, title, detail, extra = {}) => items.push({
  key: extra.key,
  kind,
  grp: GRP,
  title: title.slice(0, 300),
  detail: detail.slice(0, 4000),
  listing_id: extra.listing_id ?? '',
  source: SRC,
  sort: sort++,
});

for (const c of calls) {
  const plans = c.plans.filter((p) => !(p.sold === 'no' && p.answer === 'unknown'));
  const lines = plans.map((p) => `- ${p.plan}${p.ours === 'names it' ? ' (our listing names it)' : p.ours.startsWith('says') ? ' (our listing says it does not take it)' : ''}: ${LABEL[p.answer]} (${LEVEL[p.level]})${p.basis ? `. ${p.basis}.` : ''}`);
  const why = c.why.map((w) => w.replace(/^federal registry: /, 'Federal registry: '));
  add('call', `Call ${c.name} about Medicaid plans`,
    `Ask: "Do you take CDPHP, Fidelis, MVP or UnitedHealthcare Medicaid, and are you taking new patients?" Write the answer, the date and who you spoke to in your note.\n\nWhy this one: ${why.join('; ')}.\n\nWhat we have so far:\n${lines.join('\n')}`,
    { listing_id: ids.has(c.id) ? c.id : '', key: key('mco-call', c.id) });
}
add('task', 'When you confirm a plan, note how: phone, date, who',
  'Today the "Confirmed with the program" stamp does not say how a plan was confirmed, so most answers in the Medicaid evidence report can only reach level 3 of 5. If you write "phone, date, who" in your note on each call item here, the report can be rerun and those answers move up to level 1. Nothing changes on the site until you say so.',
  { key: key('mco-task', 'record-how') });
add('info', `Medicaid plan evidence report (${date}): what it found`,
  'Local files on Claude\'s computer (data/mco/): evidence, website check, federal registry check, state Look-Up tool check, quarter history and trust score reports. Summary: 56 offices checked (the 11 you retired are left out). Only a few answers are confirmed by you or by an office\'s own website; most are "likely" because the state\'s plan data is one source repeated. "Not in the state\'s list" is not a no. No listing, tag or the live site was changed by the reports. Ask Claude to open the evidence report for details.',
  { key: key('mco-info', date) });

const unsafe = items
  .map((i) => [i, unsafeStoredText(`${i.title}\n${i.detail}`, { dv: Boolean(i.listing_id && restrictedById.get(i.listing_id)), anyShelter: true })])
  .filter(([, why]) => why);
if (unsafe.length) {
  console.error(`NOT WRITTEN: ${unsafe.length} item(s) failed the safety checks:`);
  for (const [i, why] of unsafe) console.error(`  - ${i.title.slice(0, 80)}: ${why}`);
  process.exit(1);
}

if (dryRun) {
  console.log(`[DRY RUN] ${remote ? 'Live' : 'Local'}: ${items.length} MCO review item(s) ready (${calls.length} calls, 1 task, 1 note) under "${GRP}".`);
  process.exit(0);
}

const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;
const sql = items.map((i) => `INSERT OR IGNORE INTO review_items (key, kind, grp, title, detail, listing_id, source, sort) VALUES (${[i.key, i.kind, i.grp, i.title, i.detail, i.listing_id, i.source].map(q).join(', ')}, ${i.sort + 1000});`);

const before = query('SELECT COUNT(*) AS n FROM review_items')[0].n;
const dir = mkdtempSync(join(tmpdir(), 'directory-seed-mco-'));
const sqlFile = join(dir, 'seed-mco.sql');
try {
  writeFileSync(sqlFile, sql.join('\n') + '\n', { mode: 0o600 });
  wrangler(['d1', 'execute', 'DB', where, ...(remote ? ['--yes'] : []), '--file', sqlFile]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const after = query("SELECT COUNT(*) AS n, SUM(workflow_state = 'open' AND kind != 'info') AS open FROM review_items")[0];
console.log(`${remote ? 'Live' : 'Local'}: ${after.n - before} new items (${items.length} in the seed: ${calls.length} calls, 1 task, 1 note; ${after.n} total, ${after.open} waiting).`);
