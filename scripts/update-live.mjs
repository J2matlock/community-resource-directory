// Apply one batch of updates, no_change checks and retirements. Remote entries
// must all carry the snapshot's _base_updated_at. Only --as-owner can override
// owner protections. Never mix research and owner edits in one invocation.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { cleanSources, cleanText, isDvListing, unsafeStoredText, validateListing } from '../src/validate.js';
import { EDITABLE_FIELDS, todayLocal } from '../src/db/admin.js';
import { legacyNeutralId } from '../src/lib/neutral-id.js';
import { isRestrictedListing, JSON_COLUMNS, RESEARCH_FIELDS, sourcesText } from '../src/lib/listing-rules.js';
import { OWNER_VIA_CLAUDE, asOwner, ownerSetFields } from './owner-edits-lib.mjs';

const USAGE = 'Usage: node scripts/update-live.mjs <updates>.json (--local | --remote --owner-approved) [--as-owner] [--dry-run] [--verbose] [--conflicts-out file.json] [--report-out file.json]';

const args = process.argv.slice(2);
const { values: flags, positionals } = parseArgs({
  args,
  allowPositionals: true,
  options: {
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    'owner-approved': { type: 'boolean' },
    'as-owner': { type: 'boolean' },
    'allow-unversioned': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    verbose: { type: 'boolean' },
    'conflicts-out': { type: 'string' },
    'report-out': { type: 'string' },
  },
});

const [file] = positionals;
const remote = Boolean(flags.remote);
const dryRun = Boolean(flags['dry-run']);
const verbose = Boolean(flags.verbose);
const owner = asOwner(args);

if (positionals.length !== 1 || !file?.endsWith('.json') || remote === Boolean(flags.local)) {
  throw new Error(USAGE);
}
if (remote && (!flags['owner-approved'] || flags['allow-unversioned'])) {
  throw new Error('Live operations require owner approval and versioned entries.');
}

const where = remote ? '--remote' : '--local';
function run(...params) {
  try {
    return execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', where, ...params], {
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
const historyValue = (f, v) => (f === 'retired' ? (v ? 'yes' : 'no')
  : f === 'sources' ? sourcesText(v) : JSON_COLUMNS.includes(f) ? (v ?? []).join(', ') : String(v ?? ''));
const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;

function writePrivateJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

let payload;
try {
  payload = JSON.parse(readFileSync(file, 'utf8'));
} catch {
  throw new Error('Cannot read updates JSON.');
}
if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
  throw new Error('Updates JSON root must be an object.');
}

const { updates = {}, retire = [], no_change: noChange = [] } = payload;
const researchSet = new Set(RESEARCH_FIELDS);
const ownerEditable = [...EDITABLE_FIELDS, 'is_sensitive'];
const ownerSet = new Set(ownerEditable);
const ownerFlags = new Set(['confirm_clear_sensitive', 'confirm_office_address', 'confirm_warnings']);
const operations = new Map();
const batchErrors = [];

function enqueue(id, kind, entry) {
  if (!id || typeof id !== 'string' || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
    batchErrors.push(`Invalid or missing listing ID in ${kind} entry.`);
    return;
  }
  if (operations.has(id)) {
    batchErrors.push(`Contradictory or duplicate operations for listing "${id}". Use one operation per ID.`);
    return;
  }
  if (remote && (typeof entry._base_updated_at !== 'string' || !entry._base_updated_at.trim())) {
    batchErrors.push(`${id}: Every remote operation requires _base_updated_at.`);
  }
  for (const field of Object.keys(entry)) {
    if (field.startsWith('_') || (field === 'id' && kind !== 'update')) continue;
    if (owner && kind === 'update' && ownerFlags.has(field)) continue;
    if (kind === 'update') {
      const allowed = owner ? ownerSet : researchSet;
      if (!allowed.has(field)) {
        batchErrors.push(`${id}: Field "${field}" is not allowed in ${owner ? 'owner' : 'research'} updates.`);
      }
    } else if (!(kind === 'check' && field === 'sources')) {
      batchErrors.push(`${id}: Unsupported field "${field}" for ${kind} operation.`);
    }
  }
  operations.set(id, { kind, entry });
}

for (const [id, entry] of Object.entries(updates)) enqueue(id, 'update', entry);
for (const [kind, items] of [['retire', retire], ['check', noChange]]) {
  for (const item of items) {
    const entry = typeof item === 'string' ? { id: item } : item;
    enqueue(entry?.id, kind, entry);
  }
}

const categoryFlags = new Map(query('SELECT name, behavior_flags FROM categories').map((r) => [r.name, r.behavior_flags]));
const lists = {
  categories: [...categoryFlags.keys()],
  categoryFlags,
  plans: query('SELECT name FROM medicaid_plans').map((r) => r.name),
};
const rows = new Map(query('SELECT * FROM listings').map((r) => [r.id, r]));
const fieldProtections = new Map();
for (const { listing_id, field, protected_at } of query('SELECT listing_id, field, protected_at FROM field_protections')) {
  if (!fieldProtections.has(listing_id)) fieldProtections.set(listing_id, new Map());
  const val = rows.get(listing_id)?.[field];
  fieldProtections.get(listing_id).set(field, protected_at ? { value: val, at: protected_at } : true);
}
const protectedFields = ownerSetFields(
  query('SELECT id, listing_id, field, new_value, new_json, changed_by, changed_at FROM listing_history'),
  { listings: rows, fieldProtections },
);

const day = todayLocal();
const sql = [];
const planned = new Map();
const held = [];
const conflictItems = [];
const missingIds = [];
const staleIds = [];
const restrictedIds = [];
let missing = 0;
let stale = 0;
let unchanged = 0;

function maskIdForRow(row, id) {
  if (!row) return isRestrictedListing({ id }) ? '[restricted listing]' : id;
  const full = { ...row, behavior_flags: categoryFlags.get(row.category) };
  if (isRestrictedListing(full)) return row.public_id || legacyNeutralId(row.id);
  return id;
}

for (const [id, { kind, entry }] of operations) {
  const row = rows.get(id);
  if (!row || row.retired) {
    missing++;
    missingIds.push(maskIdForRow(row, id));
    continue;
  }
  const existing = { ...row, behavior_flags: categoryFlags.get(row.category) };
  try {
    for (const f of JSON_COLUMNS) existing[f] = JSON.parse(row[f] || '[]');
  } catch {
    batchErrors.push(`${maskIdForRow(row, id)}: Invalid stored listing JSON.`);
    continue;
  }

  const restricted = isRestrictedListing(existing);
  const reportId = restricted ? (row.public_id || legacyNeutralId(id)) : id;
  if (restricted) restrictedIds.push(reportId);

  if (entry._base_updated_at != null && row.updated_at !== entry._base_updated_at) {
    stale++;
    staleIds.push(reportId);
    continue;
  }

  const dvFlag = isDvListing(existing) || Boolean(existing.is_sensitive);

  // Require _src + valid sources on no_change when not --as-owner
  if (kind === 'check' && !owner) {
    const hasSrc = typeof entry._src === 'string' && entry._src.trim().length > 0;
    const effSources = Object.hasOwn(entry, 'sources') ? entry.sources : existing.sources;
    const chkErrs = {};
    const cleanedChk = cleanSources(effSources, chkErrs, day);
    if (!hasSrc) {
      batchErrors.push(`${reportId}: no_change requires non-empty _src evidence note when not --as-owner.`);
    }
    if (chkErrs.sources || !Array.isArray(cleanedChk) || cleanedChk.length === 0) {
      batchErrors.push(`${reportId}: no_change requires at least 1 valid source when not --as-owner.`);
    }
  }

  // Require _src AND (_reason or https:// _source_url) on retire when not --as-owner
  if (kind === 'retire' && !owner) {
    const hasSrc = typeof entry._src === 'string' && entry._src.trim().length > 0;
    const hasReason = typeof entry._reason === 'string' && entry._reason.trim().length > 0;
    const hasSourceUrl = typeof entry._source_url === 'string' && entry._source_url.trim().startsWith('https://');
    if (!hasSrc) {
      batchErrors.push(`${reportId}: retire requires non-empty _src evidence note when not --as-owner.`);
    }
    if (!hasReason && !hasSourceUrl) {
      batchErrors.push(`${reportId}: retire requires _reason or https:// _source_url when not --as-owner.`);
    }
    for (const [metaKey, metaVal] of [
      ['_src', entry._src],
      ['_reason', entry._reason],
      ['_source_url', entry._source_url],
      ['_verbatim_quote', entry._verbatim_quote],
    ]) {
      if (metaVal === undefined) continue;
      const cleanedMeta = cleanText(String(metaVal), 2000);
      if (cleanedMeta === null) {
        batchErrors.push(`${reportId}: ${metaKey} exceeds maximum length.`);
      } else {
        const unsafe = unsafeStoredText(cleanedMeta, { dv: dvFlag, anyShelter: true });
        if (unsafe) batchErrors.push(`${reportId}: ${metaKey} failed safety check: ${unsafe}`);
      }
    }
  }

  const allowedKeys = owner ? ownerEditable : RESEARCH_FIELDS;
  const fields = kind === 'retire'
    ? { retired: 1 }
    : Object.fromEntries(allowedKeys.filter((f) => Object.hasOwn(entry, f)).map((f) => [f, entry[f]]));

  const effSourcesRaw = Object.hasOwn(fields, 'sources') ? fields.sources : existing.sources;
  const effSrcErrs = {};
  const validEffSources = cleanSources(effSourcesRaw, effSrcErrs, day);
  const hasValidSources = !effSrcErrs.sources && validEffSources.length > 0;

  if (kind === 'check' || (kind === 'update' && !owner && entry._src && hasValidSources && !Object.hasOwn(fields, 'last_checked_online'))) {
    fields.last_checked_online = day;
  }

  const protectedForId = owner ? null : protectedFields.get(id);
  if (kind === 'retire' && protectedForId && (protectedForId.has('status') || protectedForId.has('retired'))) {
    held.push(`${reportId}.status`);
    const prot = protectedForId.get('status') || protectedForId.get('retired');
    const safeOld = restricted ? '(redacted)' : JSON.stringify(prot?.value ?? existing.status);
    const safeReason = restricted ? '(redacted)' : String(entry._reason || entry._src || 'see batch');
    const title = `${restricted ? `[Restricted ${reportId}]` : existing.name} — confirm retirement`;
    const detail = `You set status to ${safeOld} on ${String(prot?.at || '').slice(0, 10) || 'an earlier edit'}; researched source indicates closure (${safeReason}). Should we retire it?`;
    const rawSource = entry._source_url || entry._src || 'update-live conflict holdback';
    const safeSource = restricted || unsafeStoredText(String(rawSource), { dv: restricted, anyShelter: true })
      ? 'update-live conflict holdback'
      : rawSource;
    if (!unsafeStoredText(`${title}\n${detail}`, { dv: restricted, anyShelter: true })) {
      conflictItems.push({
        key: `conflict:${id}:status:retire`,
        kind: 'call',
        grp: 'Owner-protected conflicts to settle',
        title,
        detail,
        listing_id: restricted ? '' : id,
        source: safeSource,
        field: 'status',
      });
    }
    continue;
  }

  let conflict = false;
  for (const f of Object.keys(fields)) {
    if (!protectedForId?.has(f)) continue;
    if (JSON.stringify(fields[f]) !== JSON.stringify(existing[f])) {
      held.push(`${reportId}.${f}`);
      if (f !== 'last_checked_online') {
        conflict = true;
        const prot = protectedForId.get(f);
        const safeOld = restricted && ['address', 'town', 'private_notes'].includes(f) ? '(redacted)' : JSON.stringify(existing[f]);
        const safeNew = restricted && ['address', 'town', 'private_notes'].includes(f) ? '(redacted)' : JSON.stringify(fields[f]);
        const title = `${restricted ? `[Restricted ${reportId}]` : existing.name} — ${f} conflict`;
        const detail = `You set ${f} to ${safeOld} on ${String(prot?.at || '').slice(0, 10) || 'an earlier edit'}; researched source says ${safeNew} (${entry._src || 'see batch'}). Which value should stay?`;
        const rawSource = (Array.isArray(entry.sources) && entry.sources[0]?.url) || entry._src || 'update-live conflict holdback';
        const safeSource = restricted || unsafeStoredText(String(rawSource), { dv: restricted, anyShelter: true })
          ? 'update-live conflict holdback'
          : rawSource;
        if (!unsafeStoredText(`${title}\n${detail}`, { dv: restricted, anyShelter: true })) {
          conflictItems.push({
            key: `conflict:${id}:${f}`,
            kind: 'call',
            grp: 'Owner-protected conflicts to settle',
            title,
            detail,
            listing_id: restricted ? '' : id,
            source: safeSource,
            field: f,
          });
        }
      }
    }
    delete fields[f];
  }
  if (conflict) delete fields.last_checked_online;
  if (!Object.keys(fields).length) continue;

  // Auto-stamp accepting_as_of = day when accepting_status changes to a known status without explicit accepting_as_of
  if (
    kind === 'update' &&
    Object.hasOwn(fields, 'accepting_status') &&
    fields.accepting_status !== existing.accepting_status &&
    ['accepting', 'waitlist', 'not_accepting'].includes(fields.accepting_status) &&
    !Object.hasOwn(fields, 'accepting_as_of') &&
    !protectedForId?.has('accepting_as_of')
  ) {
    fields.accepting_as_of = day;
  }

  let verNote = '';
  if (!owner && (kind === 'check' || kind === 'update')) {
    const rawNote = String(entry._src ?? '');
    const cleaned = cleanText(rawNote, 500);
    if (cleaned === null) {
      batchErrors.push(`${reportId}: _src note must be 500 characters or fewer.`);
      continue;
    }
    const unsafe = unsafeStoredText(cleaned, { dv: isDvListing(existing) || Boolean(existing.is_sensitive), anyShelter: true });
    if (unsafe) {
      batchErrors.push(`${reportId}: _src failed safety check: ${unsafe}`);
      continue;
    }
    verNote = cleaned;
  }

  let value = fields;
  if (kind !== 'retire') {
    const input = Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, Object.hasOwn(fields, f) ? fields[f] : existing[f]]));
    if (owner && Object.hasOwn(fields, 'is_sensitive')) {
      input.is_sensitive = fields.is_sensitive;
      input.confirm_clear_sensitive = entry.confirm_clear_sensitive === true;
    }
    if (owner && entry.confirm_office_address === true) input.confirm_office_address = true;
    const opts = {
      update: true,
      wasSensitive: isDvListing(existing),
      today: day,
      confirmedAddress: isDvListing(existing) && existing.address ? existing.address : undefined,
    };
    const result = validateListing(input, lists, opts);
    const hasWarnings = result.warnings.length && !(owner && entry.confirm_warnings === true);
    if (Object.keys(result.errors).length || hasWarnings) {
      const msgs = [
        ...Object.entries(result.errors).map(([k, v]) => `${k}: ${v}`),
        ...(hasWarnings ? result.warnings : []),
      ];
      batchErrors.push(`Validation failed for ${reportId} (${msgs.join('; ')}).`);
      continue;
    }
    value = result.value;
    if (value.is_sensitive !== undefined && value.is_sensitive !== existing.is_sensitive) {
      fields.is_sensitive = value.is_sensitive;
    }
  }

  const changed = Object.keys(fields).filter((f) => JSON.stringify(value[f]) !== JSON.stringify(existing[f]));
  if (!changed.length) {
    if (!conflict) unchanged++;
    continue;
  }

  const who = owner ? `${OWNER_VIA_CLAUDE} ${day}` : `research ${kind} ${day}`;
  const t = new Date(Math.max(Date.now(), (Date.parse(row.updated_at) || 0) + 1)).toISOString();
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 1) {
    batchErrors.push(`${reportId}: Unexpected listing version. Check migrations.`);
    continue;
  }

  const assignments = changed.map((f) => `${f} = ${q(JSON_COLUMNS.includes(f) ? JSON.stringify(value[f]) : value[f])}`);
  const becameSensitive = kind !== 'retire' && !row.is_sensitive && isDvListing(value);
  if (becameSensitive) {
    assignments.push("public_id = COALESCE(NULLIF(public_id, ''), 'h-' || lower(hex(randomblob(8))))");
  }
  const guardFields = kind === 'retire' ? [...new Set([...changed, 'status'])] : changed;
  const guard = owner ? '' : ' AND NOT EXISTS (SELECT 1 FROM field_protections WHERE listing_id = listings.id AND field IN ('
    + guardFields.map(q).join(', ') + '))';

  sql.push(`UPDATE listings SET ${assignments.join(', ')}, version = version + 1, updated_at = ${q(t)}
    WHERE id = ${q(id)} AND updated_at = ${q(row.updated_at)} AND version = ${version} AND retired = 0${guard};`);

  const operationId = crypto.randomUUID();

  if (owner) {
    const protectedOwnerFields = changed.filter((f) => f !== 'public_id');
    for (const f of protectedOwnerFields) {
      sql.push(`INSERT INTO field_protections (listing_id, field, protected_by, reason, protected_at)
        SELECT ${q(id)}, ${q(f)}, ${q(OWNER_VIA_CLAUDE)}, 'owner_edit', ${q(t)} WHERE changes() = 1
        ON CONFLICT(listing_id, field) DO UPDATE SET protected_by = excluded.protected_by,
          reason = excluded.reason, protected_at = excluded.protected_at;`);
    }
  } else if (kind === 'check' || kind === 'update') {
    sql.push(`INSERT INTO verification_events (listing_id, operation_id, method, outcome, note, actor, created_at)
      SELECT ${q(id)}, ${q(operationId)}, 'online', ${q(kind === 'check' ? 'online_checked' : 'changed')}, ${q(verNote)}, ${q(who)}, ${q(t)} WHERE changes() = 1;`);
  }

  const events = changed.map((f) => [
    id, f, historyValue(f, existing[f]), historyValue(f, value[f]),
    JSON.stringify(existing[f]), JSON.stringify(value[f]), operationId, who, t,
  ]);
  sql.push(`INSERT INTO listing_history (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at)
    SELECT * FROM (VALUES ${events.map((event) => `(${event.map(q).join(', ')})`).join(', ')}) WHERE changes() = 1;`);

  if ((existing.visibility === 'Public' || value.visibility === 'Public') && changed.some((f) => f !== 'private_notes')) {
    sql.push('UPDATE site_notice SET public_revision = public_revision + 1 WHERE id = 1 AND changes() > 0;');
  }

  sql.push(`UPDATE resource_proposals SET status = 'superseded', applied_by = ${q(who)}, applied_at = ${q(t)}
    WHERE listing_id = ${q(id)} AND status = 'pending'
      AND EXISTS (SELECT 1 FROM proposal_fields pf WHERE pf.proposal_id = resource_proposals.id)
      AND NOT EXISTS (SELECT 1 FROM proposal_fields pf WHERE pf.proposal_id = resource_proposals.id
        AND pf.field NOT IN (${changed.map(q).join(', ')}))
      AND EXISTS (SELECT 1 FROM listing_history WHERE listing_id = ${q(id)} AND operation_id = ${q(operationId)});`);

  if (becameSensitive) {
    sql.push(`INSERT OR IGNORE INTO listing_aliases (alias_id, listing_id)
      SELECT ${q(legacyNeutralId(id))}, id FROM listings WHERE id = ${q(id)} AND updated_at = ${q(t)} AND version = ${version + 1} AND is_sensitive = 1;`);
  }

  planned.set(id, { reportId, t, version: version + 1, kind, changed, value });
}

if (batchErrors.length) {
  throw new Error(`Validation failed (${batchErrors.length} error(s)):\n  - ${batchErrors.join('\n  - ')}`);
}

if (flags['conflicts-out']) {
  writePrivateJson(flags['conflicts-out'], {
    generated_at: new Date().toISOString(),
    as_of: day,
    source: 'update-live owner conflict holdback',
    group: 'Owner-protected conflicts to settle',
    items: conflictItems,
  });
}

let updated = 0;
let checked = 0;
const appliedIds = [];
const checkedIds = [];

if (dryRun) {
  for (const [, p] of planned) {
    if (p.kind === 'check') { checked++; checkedIds.push(p.reportId); }
    else { updated++; appliedIds.push(p.reportId); }
    if (verbose) console.log(`[dry-run] ${p.reportId} (${p.changed.join(', ')})`);
  }
} else if (sql.length) {
  const dir = mkdtempSync(join(tmpdir(), 'directory-update-'));
  const path = join(dir, 'update.sql');
  try {
    writeFileSync(path, sql.join('\n') + '\n', { mode: 0o600 });
    run(...(remote ? ['--yes'] : []), '--file', path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const after = new Map(query('SELECT * FROM listings').map((r) => [r.id, r]));
  for (const [id, p] of planned) {
    const r = after.get(id);
    if (
      r?.updated_at !== p.t ||
      Number(r.version) !== p.version ||
      !p.changed.every((f) => r[f] === (JSON_COLUMNS.includes(f) ? JSON.stringify(p.value[f]) : p.value[f]))
    ) {
      stale++;
      staleIds.push(p.reportId);
      continue;
    }
    if (p.kind === 'check') { checked++; checkedIds.push(p.reportId); }
    else { updated++; appliedIds.push(p.reportId); }
    if (verbose) console.log(`${p.reportId} (${p.changed.join(', ')})`);
  }
}

if (flags['report-out']) {
  writePrivateJson(flags['report-out'], {
    generated_at: new Date().toISOString(),
    target: remote ? 'remote' : 'local',
    dry_run: dryRun,
    as_of: day,
    updated,
    checked,
    unchanged,
    stale,
    missing,
    held,
    updated_ids: appliedIds,
    checked_ids: checkedIds,
    stale_ids: staleIds,
    missing_ids: missingIds,
    restricted_ids: [...new Set(restrictedIds)],
  });
}

const prefix = `${dryRun ? '[DRY RUN] ' : ''}${remote ? 'Live' : 'Local'}`;
console.log(`${prefix}: ${updated} listings updated, ${checked} online checks saved, ${unchanged} already up to date, ${stale} stale or unconfirmed, ${missing} missing or retired.`);
if (staleIds.length) console.log(`Stale or unconfirmed IDs (${staleIds.length}): ${staleIds.join(', ')}`);
if (missingIds.length) console.log(`Missing or retired IDs (${missingIds.length}): ${missingIds.join(', ')}`);
if (held.length) console.log(`Owner conflicts held back (${held.length}): ${held.join(', ')}`);
