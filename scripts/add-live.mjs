// Add validated listings only. Use --as-owner only for an owner-authored batch.
import { defaultBehaviorFlags, slugifyCategory } from '../src/lib/category-registry.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { generatePublicId, legacyNeutralId } from '../src/lib/neutral-id.js';
import { isDvListing, unsafeStoredText, validateListing, validateListName } from '../src/validate.js';
import { EDITABLE_FIELDS, todayLocal } from '../src/db/admin.js';
import { privateTextHits, RESEARCH_FIELDS } from '../src/lib/listing-rules.js';
import { OWNER_VIA_CLAUDE, asOwner } from './owner-edits-lib.mjs';

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    'owner-approved': { type: 'boolean' },
    'as-owner': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    out: { type: 'string' },
  },
});

const [file] = positionals;
const remote = Boolean(flags.remote);
const owner = asOwner(process.argv.slice(2));
const dryRun = Boolean(flags['dry-run']);

if (remote === Boolean(flags.local) || positionals.length !== 1 || !file?.endsWith('.json')) {
  throw new Error('Usage: node scripts/add-live.mjs <file>.json (--local | --remote --owner-approved) [--as-owner] [--dry-run] [--out file.sql]');
}
if (remote && !flags['owner-approved']) throw new Error('Live additions require --owner-approved.');

const where = remote ? '--remote' : '--local';
function run(...args) {
  try {
    return execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', where, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: 'pipe',
    });
  } catch {
    throw new Error('D1 operation failed. Check the database before retrying.');
  }
}
const query = (sql) => {
  const out = run('--json', '--command', sql);
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
};

let payload;
try {
  payload = JSON.parse(readFileSync(file, 'utf8'));
} catch {
  throw new Error('Cannot read additions JSON.');
}
const { new_categories: categories = [], listings = payload.additions } = payload;
if (!Array.isArray(listings)) throw new Error('Additions JSON must contain a listings array.');

const newCats = categories.map((c) => {
  const { value, error } = validateListName(c);
  if (typeof c !== 'string' || error) throw new Error('Invalid new category.');
  return value;
});

const existing = query('SELECT id, name FROM listings');
const ids = new Set(existing.map((r) => r.id));
const nameKey = (name) => name.trim().toLowerCase();
const names = new Set(existing.map((r) => nameKey(r.name)));
const existingCategories = query('SELECT name, slug, behavior_flags FROM categories');
const categoryFlags = new Map(existingCategories.map((r) => [r.name, r.behavior_flags]));
const lists = {
  categories: [...new Set([...categoryFlags.keys(), ...newCats])],
  categoryFlags,
  plans: query('SELECT name FROM medicaid_plans').map((r) => r.name),
};

const researchAllowed = new Set(['id', ...RESEARCH_FIELDS]);
const ownerAllowed = new Set(['id', ...EDITABLE_FIELDS, 'is_sensitive', 'confirm_office_address', 'confirm_clear_sensitive', 'confirm_warnings']);
const day = todayLocal();
const toAdd = [];

for (const [i, raw] of listings.entries()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Listing ${i + 1} must be an object.`);
  }
  const allowed = owner ? ownerAllowed : researchAllowed;
  for (const field of Object.keys(raw)) {
    if (field.startsWith('_')) continue;
    if (!allowed.has(field)) {
      throw new Error(`Listing ${i + 1}: field "${field}" is not allowed without --as-owner.`);
    }
  }
  const validatedId = raw.id;
  if (typeof validatedId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(validatedId) || /^h-/i.test(validatedId)) {
    throw new Error(`Invalid or reserved listing ID at row ${i + 1}.`);
  }
  const sensitive = Boolean(
    raw.is_sensitive !== undefined && raw.is_sensitive !== 0 && raw.is_sensitive !== false
    && raw.is_sensitive !== '0' && raw.is_sensitive !== 'false',
  ) || raw.category === 'Domestic Violence' || isDvListing({ ...raw, behavior_flags: categoryFlags.get(raw.category) });
  if (
    unsafeStoredText(validatedId, { dv: sensitive, anyShelter: true }) ||
    privateTextHits(validatedId).length > 0 ||
    privateTextHits(validatedId.replace(/-/g, ' ')).length > 0
  ) {
    throw new Error(`Listing ${i + 1}: listing ID failed safety screening.`);
  }
  if (ids.has(validatedId)) continue;

  const v = validateListing(raw, lists, { today: day });
  const hasWarnings = v.warnings.length && !(owner && raw.confirm_warnings === true);
  if (Object.keys(v.errors).length || hasWarnings) {
    throw new Error(`Listing ${i + 1} failed validation (${Object.keys(v.errors).join(', ') || 'warnings'}).`);
  }

  const listing = { ...v.value, id: validatedId };
  if (!owner && (raw._src || listing.sources.length)) listing.last_checked_online = day;

  const name = nameKey(listing.name);
  if (names.has(name)) continue;
  ids.add(validatedId);
  names.add(name);
  const ownerFields = owner ? EDITABLE_FIELDS.filter((f) => Object.hasOwn(raw, f)) : [];
  toAdd.push({ listing, ownerFields });
}

const skipped = listings.length - toAdd.length;
if (!toAdd.length) {
  console.log(`Nothing to add (${skipped} duplicates).`);
  process.exit(0);
}

if (dryRun) {
  console.log(`[DRY RUN] Ready to add ${toAdd.length} listings (${skipped} duplicates skipped).`);
  process.exit(0);
}

const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;
const cols = ['id', ...EDITABLE_FIELDS];
const nowIso = new Date().toISOString();
const who = q(`${owner ? OWNER_VIA_CLAUDE : 'research import'} ${day}`);
const used = new Set(existingCategories.map((r) => r.slug));
const sql = [];

for (const name of new Set(newCats)) {
  if (categoryFlags.has(name)) continue;
  const base = slugifyCategory(name);
  let slug = base;
  for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
  used.add(slug);
  const flagsJson = JSON.stringify(defaultBehaviorFlags(name));
  sql.push(`INSERT INTO categories (name, slug, behavior_flags) VALUES (${q(name)}, ${q(slug)}, ${q(flagsJson)});`);
}

for (const { listing: l, ownerFields } of toAdd) {
  const sensitive = Boolean(l.is_sensitive) || l.category === 'Domestic Violence' ||
    isDvListing({ ...l, behavior_flags: categoryFlags.get(l.category) });
  const publicId = sensitive ? generatePublicId() : null;
  const values = cols.map((c) => q(Array.isArray(l[c]) ? JSON.stringify(l[c]) : l[c]));
  sql.push(
    `INSERT INTO listings (${cols.join(', ')}, retired, version, is_sensitive${sensitive ? ', public_id' : ''})
    VALUES (${values.join(', ')}, 0, 1, ${sensitive ? '1, ' + q(publicId) : '0'});`,
    `INSERT INTO listing_history (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by)
     VALUES (${q(l.id)}, 'created', '', ${q(l.name)}, 'null', ${q(JSON.stringify({ ...l, public_id: publicId, version: 1, retired: false }))}, ${q(crypto.randomUUID())}, ${who});`,
  );
  if (owner) {
    for (const f of ownerFields) {
      sql.push(`INSERT INTO field_protections (listing_id, field, protected_by, reason, protected_at)
        SELECT ${q(l.id)}, ${q(f)}, ${q(OWNER_VIA_CLAUDE)}, 'owner_create', ${q(nowIso)} WHERE changes() = 1
        ON CONFLICT(listing_id, field) DO UPDATE SET protected_by = excluded.protected_by,
          reason = excluded.reason, protected_at = excluded.protected_at;`);
    }
  }
  if (sensitive) {
    sql.push(`INSERT OR IGNORE INTO listing_aliases (alias_id, listing_id) VALUES (${q(legacyNeutralId(l.id))}, ${q(l.id)});`);
  }
}
sql.push('UPDATE site_notice SET public_revision = public_revision + 1 WHERE id = 1;');

const dir = flags.out ? null : mkdtempSync(join(tmpdir(), 'directory-add-'));
const sqlFile = dir ? join(dir, 'add.sql') : flags.out;
try {
  writeFileSync(sqlFile, sql.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  run(...(remote ? ['--yes'] : []), '--file', sqlFile);
} finally {
  if (dir) rmSync(dir, { recursive: true, force: true });
}
console.log(`Added ${toAdd.length} listings (${skipped} duplicates skipped).`);
