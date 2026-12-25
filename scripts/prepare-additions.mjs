// Turn a strict JSON research additions file into validated listings, after launch.
//   node scripts/prepare-additions.mjs data/import/additions-<date>.json [--dry-run] [--out file.json]
// Executable .mjs data files are refused. Writes <file>.prepared.json next to
// the input by default (under data/, git-ignored). Load it with scripts/add-live.mjs.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { REGION } from '../src/region.js';
import { validateListing, unsafeStoredText } from '../src/validate.js';
import { todayLocal } from '../src/db/admin.js';
import {
  classifySensitiveListing, countyForTown, findTown, isOutOfArea, formatPhone, slugify, splitList,
  privateTextHits, PUBLIC_ACCESS_FIELDS, PUBLIC_FIELDS, RESEARCH_FIELDS,
} from '../src/lib/listing-rules.js';
import { warnIfLocalDrifted } from './local-db-drift.mjs';
import { findDuplicateJsonKeys } from './lib/refresh-verify.mjs';
import { openSnapshot } from './lib/refresh-snapshot.mjs';

const USAGE = 'Usage: node scripts/prepare-additions.mjs <additions>.json [--as-owner] [--dry-run] [--out <file>.json] [--backup <file>.sql]';
const OWNER_ONLY_FIELDS = [
  'organization_key', 'private_notes', 'visibility', 'last_verified',
  'last_checked_online', 'confirm_office', 'confirm_office_address', 'is_sensitive',
];

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'as-owner': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    out: { type: 'string' },
    backup: { type: 'string' },
  },
});

const file = positionals[0];
if (!file || positionals.length !== 1) {
  console.error(USAGE);
  process.exit(1);
}
if (/\.mjs$/i.test(file) || !/\.json$/i.test(file)) {
  console.error(`Refusing non-JSON file "${file}". Executable .mjs additions files are disabled; pass strict .json only.`);
  process.exit(1);
}

const dryRun = Boolean(flags['dry-run']);
const asOwner = Boolean(flags['as-owner']);
if (!flags.backup) warnIfLocalDrifted();

const rawText = readFileSync(file, 'utf8');
const dupKeys = findDuplicateJsonKeys(rawText);
if (dupKeys.length) {
  console.error(`Invalid additions JSON: duplicate key "${dupKeys[0].key}" on line ${dupKeys[0].line}.`);
  process.exit(1);
}
let payload;
try {
  payload = JSON.parse(rawText);
} catch (err) {
  console.error(`Cannot parse additions JSON (${file}): ${err.message}`);
  process.exit(1);
}
const newCategories = payload?.new_categories ?? payload?.NEW_CATEGORIES ?? [];
const rawAdditions = payload?.additions ?? payload?.listings ?? payload?.ADDITIONS;
if (!Array.isArray(newCategories) || !Array.isArray(rawAdditions)) {
  console.error('Additions JSON must contain an "additions" (or "listings") array.');
  process.exit(1);
}

function readCurrentLists() {
  if (flags.backup) {
    const snap = openSnapshot({ backup: flags.backup }, { allowLegacySchema: true });
    try {
      const catRows = snap.db.prepare('SELECT name, behavior_flags FROM categories').all();
      const plans = snap.db.prepare('SELECT name FROM medicaid_plans').all().map((r) => r.name);
      const ids = snap.db.prepare('SELECT id FROM listings').all().map((r) => r.id);
      return {
        categories: catRows.map((r) => r.name),
        categoryFlags: new Map(catRows.map((r) => [r.name, r.behavior_flags])),
        plans,
        used: new Set(ids),
      };
    } finally {
      snap.close();
    }
  }
  try {
    const query = (sql) => {
      const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return JSON.parse(out.slice(out.indexOf('[')))[0].results;
    };
    const rows = query('SELECT name, behavior_flags FROM categories');
    const cats = rows.map((r) => r.name);
    const plans = query('SELECT name FROM medicaid_plans').map((r) => r.name);
    const ids = query('SELECT id FROM listings').map((r) => r.id);
    if (cats.length && ids.length) {
      return { categories: cats, categoryFlags: new Map(rows.map((r) => [r.name, r.behavior_flags])), plans, used: new Set(ids) };
    }
  } catch { /* fall back below */ }
  if (!existsSync('data/import/listings.json')) {
    throw new Error('Local database is empty and data/import/listings.json is missing.');
  }
  const base = JSON.parse(readFileSync('data/import/listings.json', 'utf8'));
  return { categories: base.categories, plans: base.medicaid_plans, used: new Set(base.listings.map((l) => l.id)) };
}

const current = readCurrentLists();
const categories = [...new Set([...current.categories, ...newCategories])];
const plans = current.plans;
const used = current.used;
const today = todayLocal();

const problems = [];
const listings = rawAdditions.map((a, idx) => {
  if (!a || typeof a !== 'object' || Array.isArray(a)) {
    problems.push(`Listing ${idx + 1}: entry must be an object.`);
    return {};
  }
  const rawName = typeof a.name === 'string' ? a.name.trim() : '';
  const unsafeLabel = !rawName
    || Boolean(unsafeStoredText(rawName, { dv: true, anyShelter: true }))
    || privateTextHits(rawName).length > 0;
  const entryLabel = unsafeLabel ? `Listing ${idx + 1}` : rawName;

  if (!asOwner) {
    for (const field of OWNER_ONLY_FIELDS) {
      if (Object.hasOwn(a, field)) {
        problems.push(`${entryLabel}: field "${field}" requires --as-owner.`);
      }
    }
  }

  const address = a.address ?? '';
  const town = a.town ?? findTown(address);
  const counties = a.serves_counties ?? (countyForTown(town) ? [countyForTown(town)] : []);
  let description = a.description ?? '';
  if (address && isOutOfArea(town)) description = `${REGION.outOfAreaNote}: the office is in ${town}. ${description}`;

  const rawTags = Array.isArray(a.tags) ? a.tags : splitList(a.tags);
  const input = {
    name: a.name,
    organization: a.organization ?? '',
    category: a.category,
    tags: [...new Set(rawTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))],
    phone: a.phone ? formatPhone(a.phone) ?? a.phone : '',
    fax: a.fax ? formatPhone(a.fax) ?? a.fax : '',
    email: (a.email ?? '').toLowerCase(),
    website: a.website ?? '',
    address,
    town,
    serves_counties: counties,
    hours: a.hours ?? '',
    eligibility: a.eligibility ?? '',
    age_groups: a.ages ?? a.age_groups ?? [],
    cost: a.cost ?? [],
    medicaid_plans: a.medicaid_plans ?? [],
    medicaid_notes: a.medicaid_notes ?? '',
    description,
    sources: a.sources ?? [],
    status: a.status ?? 'Active',
    review_by: a.review_by ?? '',
    visibility: a.visibility ?? 'Public',
    last_verified: a.last_verified ?? '',
    last_checked_online: a.last_checked_online ?? '',
    organization_key: a.organization_key ?? '',
    private_notes: a.private_notes ?? '',
  };
  if (Object.hasOwn(a, 'is_sensitive')) {
    input.is_sensitive = a.is_sensitive === '1' || a.is_sensitive === 'true'
      ? 1
      : (a.is_sensitive === '0' || a.is_sensitive === 'false' ? 0 : a.is_sensitive);
  }
  for (const field of PUBLIC_ACCESS_FIELDS) {
    if (Object.hasOwn(a, field)) input[field] = a[field];
  }

  const confirmOffice = a.confirm_office === true || a.confirm_office_address === true;
  const { value, errors, warnings } = validateListing(
    { ...input, ...(confirmOffice ? { confirm_office_address: true } : {}) },
    { categories, plans, categoryFlags: current.categoryFlags },
    { today },
  );
  for (const [f, m] of Object.entries(errors)) problems.push(`${entryLabel}: ${f}: ${m}`);
  for (const w of warnings) problems.push(`${entryLabel}: ${w}`);
  for (const f of PUBLIC_FIELDS) {
    const t = Array.isArray(input[f]) ? input[f].join(' ') : String(input[f] ?? '');
    for (const hit of privateTextHits(t)) problems.push(`${entryLabel}: public field ${f} contains ${hit}`);
  }

  const sensitive = Boolean(
    input.is_sensitive === 1 || input.is_sensitive === true ||
    classifySensitiveListing({ ...input, is_sensitive: input.is_sensitive }, current.categoryFlags),
  );
  const hasUnsafeId = (candidate) => Boolean(
    unsafeStoredText(candidate, { dv: sensitive, anyShelter: true }) ||
    privateTextHits(candidate).length > 0 ||
    privateTextHits(candidate.replace(/-/g, ' ')).length > 0,
  );

  if (Object.hasOwn(a, 'id')) {
    if (typeof a.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.id) || /^h-/i.test(a.id)) {
      problems.push(`Listing ${idx + 1}: invalid or reserved supplied listing ID.`);
    } else if (hasUnsafeId(a.id)) {
      problems.push(`Listing ${idx + 1}: supplied listing ID failed safety screening.`);
    }
  }

  let id = typeof a.id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.id) && !/^h-/i.test(a.id) && !used.has(a.id)
    ? a.id
    : slugify(a.name) || 'listing';
  if (used.has(id)) {
    const base = id;
    for (let k = 2; used.has(id); k++) id = `${base}-${k}`;
  }
  if (hasUnsafeId(id)) {
    problems.push(`Listing ${idx + 1}: generated listing ID failed safety screening.`);
  }
  used.add(id);

  const srcObj = value ?? input;
  const outEntry = { id };
  for (const f of RESEARCH_FIELDS) {
    if (Object.hasOwn(srcObj, f)) outEntry[f] = srcObj[f];
  }
  if (asOwner) {
    if (Object.hasOwn(a, 'organization_key') && srcObj.organization_key !== '') {
      outEntry.organization_key = srcObj.organization_key;
    }
    for (const priv of ['private_notes', 'visibility', 'last_verified', 'last_checked_online']) {
      if (Object.hasOwn(a, priv) && srcObj[priv] !== undefined && srcObj[priv] !== '') {
        outEntry[priv] = srcObj[priv];
      }
    }
    const sensitiveMatch = Boolean(
      (a.is_sensitive !== undefined && a.is_sensitive !== 0 && a.is_sensitive !== false && a.is_sensitive !== '0' && a.is_sensitive !== 'false') ||
      Number(srcObj.is_sensitive) === 1 ||
      sensitive,
    );
    if (sensitiveMatch) {
      outEntry.is_sensitive = 1;
    } else if (Object.hasOwn(a, 'is_sensitive')) {
      outEntry.is_sensitive = 0;
    }
    if (confirmOffice) outEntry.confirm_office_address = true;
  }
  if (a._src || a.src) outEntry._src = String(a._src ?? a.src);
  return outEntry;
});

if (problems.length) {
  console.error(`NOT READY: ${problems.length} problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const out = flags.out || file.replace(/\.json$/i, '.prepared.json');
if (dryRun) {
  console.log(`[DRY RUN] Ready: ${listings.length} new listings, ${newCategories.length} new categories (would write ${out}).`);
  process.exit(0);
}

writeFileSync(out, JSON.stringify({ new_categories: newCategories, listings }, null, 2) + '\n', { mode: 0o600 });
chmodSync(out, 0o600);
console.log(`Ready: ${listings.length} new listings, ${newCategories.length} new categories -> ${out}`);
