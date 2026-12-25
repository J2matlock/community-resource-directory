// Fills the admin panel's "Review" list (review_items) with structured
// questions from --from <questions.json> or --questions <call-list.md>.
//   node scripts/seed-review.mjs --local --from questions.json [--dry-run]
//   node scripts/seed-review.mjs --remote --owner-approved --from questions.json [--dry-run]
// Safe to run again: each item has a stable key, so existing items (and the
// owner's answers) are never duplicated or reset. --remote changes the LIVE
// database: only after the owner says yes (CLAUDE.md).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRestrictedListing, privateTextHits } from '../src/lib/listing-rules.js';
import { unsafeStoredText } from '../src/validate.js';

const { values: flags } = parseArgs({
  options: {
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    'owner-approved': { type: 'boolean' },
    from: { type: 'string' },
    questions: { type: 'string' },
    'dry-run': { type: 'boolean' },
  },
});

const remote = Boolean(flags.remote);
const local = Boolean(flags.local);
const dryRun = Boolean(flags['dry-run']);

if (remote === local || (!flags.from && !flags.questions)) {
  console.error('Usage: node scripts/seed-review.mjs (--local | --remote --owner-approved) (--from questions.json | --questions call-list.md) [--dry-run]');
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

const VALID_KINDS = new Set(['check', 'call', 'decision', 'fyi', 'idea', 'task', 'info']);
const items = [];
let sort = 0;
const key = (...parts) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
function add(kind, grp, title, detail = '', extra = {}) {
  title = String(title ?? '').replace(/\*\*/g, '').trim();
  detail = String(detail ?? '').replace(/\*\*/g, '').trim();
  items.push({
    key: extra.key ?? key(kind, grp, title),
    kind,
    grp,
    title: title.slice(0, 300),
    detail: detail.slice(0, 4000),
    listing_id: extra.listing_id ?? '',
    source: extra.source ?? '',
    sort: sort++,
  });
}

const names = {};
const byName = {};
const restrictedById = new Map();
const normName = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
try {
  const rows = query(
    'SELECT l.*, (SELECT c.behavior_flags FROM categories c WHERE c.name = l.category) AS behavior_flags FROM listings l',
  );
  for (const l of rows) {
    names[l.id] = l.name;
    byName[normName(l.name)] = l.id;
    restrictedById.set(l.id, isRestrictedListing(l));
  }
} catch { /* names are optional in empty/test contexts */ }

if (flags.from) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(flags.from, 'utf8'));
  } catch (err) {
    console.error(`Cannot read --from JSON (${flags.from}): ${err.message}`);
    process.exit(1);
  }
  const rawList = Array.isArray(payload) ? payload : (payload?.items ?? payload?.calls ?? []);
  if (!Array.isArray(rawList)) {
    console.error('Expected --from JSON to be an array or an object with "items" or "calls".');
    process.exit(1);
  }

  const defaultGrp = String(payload?.grp ?? payload?.group ?? 'Call list: refresh questions');
  const defaultSrc = String(payload?.source ?? '');

  const normalized = rawList.map((raw, idx) => {
    const kind = String(raw.kind || 'call');
    if (!VALID_KINDS.has(kind)) {
      throw new Error(`Invalid review item kind "${kind}" at index ${idx}.`);
    }
    const grp = String(raw.grp ?? raw.group ?? defaultGrp).replace(/\*\*/g, '').trim();
    const rawTitle = String(raw.title ?? raw.name ?? raw.claim ?? '').replace(/\*\*/g, '').trim();
    if (!rawTitle) throw new Error(`Missing title at index ${idx}.`);
    let detail = raw.detail;
    if (detail === undefined) {
      detail = [raw.question, raw.issue, raw.why, raw.suggestion ? `Suggestion: ${raw.suggestion}` : '', raw.phone ? `Phone: ${raw.phone}` : '']
        .filter(Boolean).join('\n');
    }
    const candidateId = String(raw.listing_id ?? raw.id ?? '');
    const listingId = candidateId && Object.hasOwn(names, candidateId) ? candidateId : '';
    const source = String(raw.source ?? raw.source_url ?? defaultSrc).slice(0, 500);
    const stableKey = raw.key ? String(raw.key) : key(kind, grp, listingId, rawTitle);
    const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 0;
    const explicitSort = Number.isFinite(Number(raw.sort)) ? Number(raw.sort) : idx;
    return { key: stableKey, kind, grp, title: rawTitle, detail: String(detail ?? ''), listing_id: listingId, source, priority, explicitSort };
  });

  normalized.sort((a, b) => b.priority - a.priority || a.explicitSort - b.explicitSort || a.title.localeCompare(b.title));
  for (const n of normalized) {
    add(n.kind, n.grp, n.title, n.detail, { key: n.key, listing_id: n.listing_id, source: n.source });
  }
} else if (flags.questions) {
  if (!existsSync(flags.questions)) {
    console.error(`Questions file not found: ${flags.questions}`);
    process.exit(1);
  }
  const lines = readFileSync(flags.questions, 'utf8').split('\n');
  let section = 'General';
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^#{2,3}\s+(.*)/);
    if (h) { section = h[1].replace(/\s*\(\d+\)\s*$/, '').trim() || 'General'; continue; }
    const m = lines[i].match(/^(\d+)\.\s+(.*)/);
    if (!m) continue;
    let answered = false;
    for (let j = i + 1; j < lines.length && !/^\d+\.\s|^#/.test(lines[j]); j++) {
      if (/^\s*(?:--|Answer:|Owner:)/i.test(lines[j])) answered = true;
    }
    if (answered) continue;
    const text = m[2].trim();
    const t = text.match(/^\*\*(.+?)\*\*[:\s]*(.*)$/);
    const title = t ? t[1].trim() : text.slice(0, 80);
    const detail = t ? t[2].trim() : text;
    const idGuess = /^[a-z0-9-]+$/.test(title) ? title : '';
    const cleaned = title.replace(/^new:\s*/i, '').replace(/\s*\[new\]$/i, '').trim();
    const matchedId = (idGuess && Object.hasOwn(names, idGuess) ? idGuess : '')
      || byName[normName(cleaned)]
      || byName[normName(cleaned.split(/\s*\/\s*/)[0])]
      || '';
    add('call', `Call list: ${section}`, matchedId && names[matchedId] ? names[matchedId] : title, detail,
      { listing_id: matchedId, source: 'Call list', key: key('call', section, m[1], title) });
  }
}

// ---- safety checks (rules 1 and 2) before anything is written ----
const unsafe = [];
for (const i of items) {
  const isRestricted = Boolean(i.listing_id && restrictedById.get(i.listing_id));
  if (i.kind === 'info' && unsafeStoredText(`${i.title}\n${i.detail}`, { dv: isRestricted, anyShelter: true })) {
    i.detail = 'Details left out here because they mention a location. See this listing\'s change history.';
  }
  const combined = `${i.key}\n${i.grp}\n${i.title}\n${i.detail}\n${i.source}`;
  const why = unsafeStoredText(combined, { dv: isRestricted, anyShelter: true });
  const privHits = [
    ...privateTextHits(i.key),
    ...privateTextHits(i.grp),
    ...privateTextHits(i.source),
  ];
  if (why || privHits.length) {
    const reason = why || `Metadata (key/grp/source) mentions private text (${privHits.join(', ')}).`;
    unsafe.push([i, reason, isRestricted]);
  }
}
if (unsafe.length) {
  console.error(`NOT WRITTEN: ${unsafe.length} item(s) failed the safety checks:`);
  for (const [i, why, isRestricted] of unsafe) {
    const safeGrp = unsafeStoredText(i.grp, { dv: isRestricted, anyShelter: true }) || privateTextHits(i.grp).length
      ? '[redacted group]'
      : i.grp;
    const safeTitle = unsafeStoredText(i.title, { dv: isRestricted, anyShelter: true }) || privateTextHits(i.title).length
      ? '[redacted title]'
      : i.title.slice(0, 80);
    console.error(`  - ${safeGrp}: ${safeTitle}: ${why}`);
  }
  process.exit(1);
}

const byGroup = {};
for (const i of items) byGroup[i.grp] = (byGroup[i.grp] || 0) + 1;

if (dryRun) {
  console.log(Object.entries(byGroup).map(([g, n]) => `  ${n}  ${g}`).join('\n'));
  console.log(`[DRY RUN] ${remote ? 'Live' : 'Local'}: ${items.length} review item(s) validated and ready to seed.`);
  process.exit(0);
}

// ---- write 0o600 temp SQL and execute ----
const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;
const sql = items.flatMap((i) => {
  const ins = `INSERT OR IGNORE INTO review_items (key, kind, grp, title, detail, listing_id, source, sort) VALUES (${[i.key, i.kind, i.grp, i.title, i.detail, i.listing_id, i.source].map(q).join(', ')}, ${i.sort});`;
  return i.listing_id && names[i.listing_id]
    ? [ins, `UPDATE review_items SET listing_id = ${q(i.listing_id)}, version = version + 1 WHERE key = ${q(i.key)} AND listing_id = '';`]
    : [ins];
});

const before = query('SELECT COUNT(*) AS n FROM review_items')[0].n;
if (sql.length) {
  const dir = mkdtempSync(join(tmpdir(), 'directory-seed-review-'));
  const sqlFile = join(dir, 'seed.sql');
  try {
    writeFileSync(sqlFile, sql.join('\n') + '\n', { mode: 0o600 });
    wrangler(['d1', 'execute', 'DB', where, ...(remote ? ['--yes'] : []), '--file', sqlFile]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const after = query("SELECT COUNT(*) AS n, SUM(workflow_state = 'open' AND kind != 'info') AS open FROM review_items")[0];
if (Object.keys(byGroup).length) {
  console.log(Object.entries(byGroup).map(([g, n]) => `  ${n}  ${g}`).join('\n'));
}
console.log(`${remote ? 'Live' : 'Local'}: ${after.n - before} new items (${items.length} in the seed; ${after.n} total, ${after.open} waiting).`);
