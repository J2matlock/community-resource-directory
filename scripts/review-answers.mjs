// Prints the owner's answers from the admin panel's "Review" list, so
// Claude can act on them. By default shows only newly answered items whose
// `applied_at` is empty.
//   node scripts/review-answers.mjs --local [--include-deferred] [--include-applied] [--all] [--json]
//   node scripts/review-answers.mjs --remote --owner-approved [--include-deferred] [--include-applied] [--all] [--json]
// Mark answered items as applied once acted on (atomically records review_item_history):
//   node scripts/review-answers.mjs --local --mark-applied 12,15,19 [--dry-run]
//   node scripts/review-answers.mjs --local --mark-applied-before 2026-10-29 [--dry-run]
//   node scripts/review-answers.mjs --remote --owner-approved --mark-applied 12,15
// Resolve owner-approved open items cleanly (validated with validateReviewAnswer + history):
//   node scripts/review-answers.mjs --local --resolve-file resolutions.json [--dry-run]
//   node scripts/review-answers.mjs --remote --owner-approved --resolve-file resolutions.json

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { todayLocal } from '../src/db/admin.js';
import { classifySensitiveListing, isRestrictedListing } from '../src/lib/listing-rules.js';
import { isDvListing, isRealDate, unsafeStoredText, validateReviewAnswer } from '../src/validate.js';

const { values: flags } = parseArgs({
  options: {
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    'owner-approved': { type: 'boolean' },
    'include-deferred': { type: 'boolean' },
    'include-applied': { type: 'boolean' },
    all: { type: 'boolean' },
    json: { type: 'boolean' },
    'mark-applied': { type: 'string' },
    'mark-applied-before': { type: 'string' },
    'resolve-file': { type: 'string' },
    'dry-run': { type: 'boolean' },
  },
});

const remote = Boolean(flags.remote);
const local = Boolean(flags.local);
if (remote === local) {
  console.error('Usage: node scripts/review-answers.mjs (--local | --remote --owner-approved) [--include-deferred] [--include-applied] [--all] [--json] [--mark-applied id,id] [--mark-applied-before YYYY-MM-DD] [--resolve-file file.json] [--dry-run]');
  process.exit(1);
}
if (remote && !flags['owner-approved']) {
  console.error('Refusing: --remote accesses the live database. Add --owner-approved only after the owner says yes.');
  process.exit(1);
}

const where = remote ? '--remote' : '--local';
const wrangler = (args) => execFileSync('npx', ['wrangler', ...args], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const runD1 = (sql) => {
  const out = wrangler(['d1', 'execute', 'DB', where, '--json', '--command', sql]);
  return JSON.parse(out.slice(out.indexOf('[')))[0];
};
const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;

function runSqlBatch(prefix, sqlStatements) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const sqlFile = join(dir, 'batch.sql');
  try {
    writeFileSync(sqlFile, sqlStatements.join('\n') + '\n', { mode: 0o600 });
    wrangler(['d1', 'execute', 'DB', where, ...(remote ? ['--yes'] : []), '--file', sqlFile]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseStrictReviewId(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return /^[1-9]\d{0,9}$/.test(trimmed) ? Number(trimmed) : null;
  }
  return null;
}

function parseResolveFile(filePath, fail) {
  let rawText;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    fail(`Refusing --resolve-file: unable to read file (${err.code || 'read error'}).`);
  }
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    fail('Refusing --resolve-file: file is not valid JSON.');
  }
  const rawList = Array.isArray(payload)
    ? payload
    : (payload && typeof payload === 'object' ? (payload.closures ?? payload.items) : null);
  if (!Array.isArray(rawList) || !rawList.length) {
    fail('Expected a non-empty array (or { closures / items }) in --resolve-file.');
  }

  const byId = new Map();
  const inputErrors = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      inputErrors.push(`Entry #${i + 1}: expected a JSON object.`);
      continue;
    }
    const id = parseStrictReviewId(item.review_id ?? item.id);
    if (id === null) {
      inputErrors.push(`Entry #${i + 1}: invalid review_id (expected a positive integer).`);
      continue;
    }
    if (byId.has(id)) {
      inputErrors.push(`Entry #${i + 1}: duplicate review_id ${id}.`);
      continue;
    }
    const expectedVersion = item.expected_version;
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      inputErrors.push(`Entry #${i + 1} (review #${id}): expected_version must be a positive integer.`);
      continue;
    }
    const rawStatus = item.status ?? item.suggested_status;
    if (typeof rawStatus !== 'string' || !rawStatus.trim()) {
      inputErrors.push(`Entry #${i + 1} (review #${id}): status must be a non-empty string.`);
      continue;
    }
    const status = rawStatus.trim();
    if (status === 'open') {
      inputErrors.push(`#${id}: status must close the open item.`);
      continue;
    }
    if (status === 'later') {
      inputErrors.push(`#${id}: status "later" defers an item and cannot close it as completed.`);
      continue;
    }
    const hasNote = item.note !== undefined;
    if (hasNote && typeof item.note !== 'string') {
      inputErrors.push(`Entry #${i + 1} (review #${id}): note must be a string.`);
      continue;
    }
    byId.set(id, {
      id,
      expectedVersion,
      status,
      hasNote,
      note: hasNote ? item.note : undefined,
    });
  }

  if (inputErrors.length) {
    fail('Refusing --resolve-file: validation failed:\n  - ' + inputErrors.join('\n  - '), {
      errors: inputErrors,
    });
  }
  return byId;
}

function isReviewRowSensitive(r) {
  const listingRecord = r.listing_id ? {
    id: r.listing_id,
    public_id: r.listing_public_id,
    name: r.listing_name,
    organization: r.listing_organization,
    category: r.listing_category,
    category_slug: r.listing_category_slug,
    behavior_flags: r.listing_behavior_flags,
    description: r.listing_description,
    tags: r.listing_tags,
    eligibility: r.listing_eligibility,
    private_notes: r.listing_private_notes,
    is_sensitive: r.listing_sensitive,
    visibility: r.listing_visibility,
    retired: r.listing_retired,
  } : null;
  const reviewMetaText = `${r.title || ''} ${r.grp || ''} ${r.detail || ''} ${r.source || ''}`;
  return Boolean(
    (listingRecord && (
      isRestrictedListing(listingRecord, r.listing_behavior_flags)
      || isDvListing(listingRecord, r.listing_behavior_flags)
      || classifySensitiveListing(listingRecord, r.listing_behavior_flags)
    ))
    || /domestic violence|\bDV\b|shelter|safe[- ]?(?:house|home)|refuge|\bIPV\b|intimate[\s-]+partner/i.test(reviewMetaText)
    || classifySensitiveListing({ description: reviewMetaText }),
  );
}

function formatSkippedSummary(skippedItems) {
  if (!skippedItems.length) return '0 skipped';
  const counts = new Map();
  for (const s of skippedItems) {
    counts.set(s.workflow_state, (counts.get(s.workflow_state) || 0) + 1);
  }
  const parts = [...counts.entries()].map(([state, n]) => `${n} ${state}`);
  return `${skippedItems.length} skipped non-open (${parts.join(', ')})`;
}

const markIds = flags['mark-applied'];
const markBefore = flags['mark-applied-before'];
const resolveFile = flags['resolve-file'];
const dryRun = Boolean(flags['dry-run']);

const hasMarkIds = markIds !== undefined;
const hasMarkBefore = markBefore !== undefined;
const hasResolveFile = resolveFile !== undefined;
if ([hasMarkIds, hasMarkBefore, hasResolveFile].filter(Boolean).length > 1) {
  console.error('Use at most one of --resolve-file, --mark-applied, or --mark-applied-before.');
  process.exit(1);
}

const failResolve = (message, details = {}) => {
  console.error(message);
  if (flags.json) {
    console.log(JSON.stringify({
      target: remote ? 'remote' : 'local',
      dry_run: dryRun,
      error: message,
      planned_count: 0,
      planned_ids: [],
      resolved_count: 0,
      resolved_ids: [],
      conflict_ids: [],
      skipped_ids: details.skipped_ids ?? [],
      skipped_reasons: details.skipped_reasons ?? [],
      missing_ids: details.missing_ids ?? [],
      unsupported_ids: details.unsupported_ids ?? [],
      version_mismatch_ids: details.version_mismatch_ids ?? [],
      ...(details.errors ? { errors: details.errors } : {}),
    }, null, 2));
  }
  process.exit(1);
};

if (hasResolveFile) {
  if (!resolveFile) failResolve('Expected a file path for --resolve-file.');
  const byId = parseResolveFile(resolveFile, failResolve);
  const requestedIds = [...byId.keys()].sort((a, b) => a - b);
  const idList = requestedIds.join(',');
  const candidates = runD1(
    `SELECT r.id, r.kind, r.grp, r.title, r.detail, r.listing_id, r.source, r.status, r.workflow_state, r.owner_note, r.version,
            l.name AS listing_name, l.organization AS listing_organization, l.description AS listing_description,
            l.tags AS listing_tags, l.category AS listing_category, l.eligibility AS listing_eligibility,
            l.private_notes AS listing_private_notes, l.is_sensitive AS listing_sensitive,
            l.visibility AS listing_visibility, l.public_id AS listing_public_id, l.retired AS listing_retired,
            c.slug AS listing_category_slug, c.behavior_flags AS listing_behavior_flags
     FROM review_items r
     LEFT JOIN listings l ON l.id = r.listing_id
     LEFT JOIN categories c ON c.name = l.category
     WHERE r.id IN (${idList})
     ORDER BY r.id`,
  ).results;

  const byRowId = new Map(candidates.map((r) => [r.id, r]));
  const missingIds = [];
  const unsupportedIds = [];
  const versionMismatchIds = [];
  const versionMismatches = [];
  const skippedItems = [];
  const openRows = [];

  for (const id of requestedIds) {
    const r = byRowId.get(id);
    if (!r) {
      missingIds.push(id);
      continue;
    }
    if (r.kind === 'info') {
      unsupportedIds.push(id);
      continue;
    }
    if (r.workflow_state !== 'open') {
      skippedItems.push({ id: r.id, workflow_state: r.workflow_state, status: r.status });
      continue;
    }
    const req = byId.get(id);
    if (r.version !== req.expectedVersion) {
      versionMismatchIds.push(r.id);
      versionMismatches.push({ id: r.id, expected_version: req.expectedVersion, actual_version: r.version });
      continue;
    }
    openRows.push(r);
  }

  const now = new Date().toISOString();
  const actor = 'owner via Claude';
  const sql = [];
  const plannedIds = [];
  const errors = [];

  for (const r of openRows) {
    const req = byId.get(r.id);
    const dv = isReviewRowSensitive(r);
    const effectiveNote = req.hasNote ? req.note : String(r.owner_note ?? '');
    const { value, error } = validateReviewAnswer(r.kind, { status: req.status, note: effectiveNote }, { dv });
    const combinedUnsafe = value
      ? unsafeStoredText(`${r.title || ''} ${r.detail || ''} ${value.note}`, { dv, anyShelter: true })
      : '';
    if (error || !value || combinedUnsafe) {
      errors.push(`#${r.id} (${r.kind}): ${error || combinedUnsafe || 'Invalid review answer.'}`);
      continue;
    }
    plannedIds.push(r.id);
    sql.push(
      `UPDATE review_items SET status = ${q(value.status)}, owner_note = ${q(value.note)},
        workflow_state = 'completed', deferred_until = '', applied_at = ${q(now)}, updated_at = ${q(now)},
        version = version + 1
        WHERE id = ${r.id} AND version = ${req.expectedVersion} AND workflow_state = 'open';`,
      `INSERT INTO review_item_history
        (review_item_id, old_status, new_status, old_workflow_state, new_workflow_state, old_note, new_note, actor, changed_at)
        SELECT ${r.id}, ${q(r.status)}, ${q(value.status)}, ${q(r.workflow_state)}, 'completed', ${q(r.owner_note)}, ${q(value.note)}, ${q(actor)}, ${q(now)}
        WHERE changes() = 1;`,
    );
  }

  const skippedIds = skippedItems.map((s) => s.id);
  const allFailures = [];
  if (missingIds.length) allFailures.push(`missing review ID(s): ${missingIds.join(', ')}`);
  if (unsupportedIds.length) allFailures.push(`unsupported kind "info" review ID(s): ${unsupportedIds.join(', ')}`);
  if (versionMismatches.length) {
    allFailures.push(
      `stale expected_version for review ID(s): ${versionMismatches.map((m) => `#${m.id} (expected ${m.expected_version}, actual ${m.actual_version})`).join(', ')}`,
    );
  }
  allFailures.push(...errors);

  if (allFailures.length) {
    failResolve('Refusing --resolve-file: validation failed:\n  - ' + allFailures.join('\n  - '), {
      skipped_ids: skippedIds,
      skipped_reasons: skippedItems,
      missing_ids: missingIds,
      unsupported_ids: unsupportedIds,
      version_mismatch_ids: versionMismatchIds,
      errors: allFailures,
    });
  }

  let resolvedIds = [];
  let conflictIds = [];
  if (!dryRun && sql.length) {
    runSqlBatch('directory-review-resolve-', sql);
    resolvedIds = runD1(
      `SELECT id FROM review_items WHERE id IN (${plannedIds.join(',')}) AND applied_at = ${q(now)} AND workflow_state = 'completed' ORDER BY id`,
    ).results.map((r) => r.id);
    conflictIds = plannedIds.filter((id) => !resolvedIds.includes(id));
  }

  if (flags.json) {
    console.log(JSON.stringify({
      target: remote ? 'remote' : 'local',
      dry_run: dryRun,
      planned_count: plannedIds.length,
      planned_ids: plannedIds,
      resolved_count: resolvedIds.length,
      resolved_ids: resolvedIds,
      conflict_ids: conflictIds,
      skipped_ids: skippedIds,
      skipped_reasons: skippedItems,
      missing_ids: missingIds,
      unsupported_ids: unsupportedIds,
      version_mismatch_ids: versionMismatchIds,
    }, null, 2));
  } else if (dryRun) {
    console.log(`[DRY RUN] ${remote ? 'Live' : 'Local'}: planned ${plannedIds.length} open item(s) to resolve (0 written; ${formatSkippedSummary(skippedItems)}).`);
  } else {
    console.log(`${remote ? 'Live' : 'Local'}: resolved ${resolvedIds.length} of ${plannedIds.length} open item(s) (${formatSkippedSummary(skippedItems)}${conflictIds.length ? `; ${conflictIds.length} conflict(s)` : ''}).`);
  }

  if (conflictIds.length) {
    console.error(`Concurrent conflict: review item(s) changed before update: ${conflictIds.join(', ')}. Reload and try again.`);
    process.exit(1);
  }
} else if (hasMarkIds || hasMarkBefore) {
  const now = new Date().toISOString();
  let candidates = [];
  let missingIds = [];
  let unsupportedIds = [];
  let skippedIds = [];

  if (hasMarkIds) {
    const rawParts = markIds.split(',').map((s) => s.trim());
    if (!rawParts.length || rawParts.some((id) => !/^[1-9]\d{0,9}$/.test(id))) {
      console.error('Expected positive numeric item ids, e.g. --mark-applied 12,15');
      process.exit(1);
    }
    const requestedIds = [...new Set(rawParts.map(Number))].sort((a, b) => a - b);
    const rows = runD1(
      `SELECT id, kind, status, workflow_state, owner_note, applied_at, version FROM review_items
       WHERE id IN (${requestedIds.join(',')}) ORDER BY id`,
    ).results;
    const byRowId = new Map(rows.map((r) => [r.id, r]));
    for (const id of requestedIds) {
      const r = byRowId.get(id);
      if (!r) missingIds.push(id);
      else if (r.kind === 'info') unsupportedIds.push(id);
      else if (r.status !== 'open' && r.workflow_state === 'answered' && r.applied_at === '') candidates.push(r);
      else skippedIds.push(id);
    }
  } else {
    if (!/^\d{4}-\d{2}-\d{2}(?:T[\d:.Z+-]+)?$/.test(markBefore) || !isRealDate(markBefore.slice(0, 10)) ||
        (markBefore.length > 10 && Number.isNaN(Date.parse(markBefore)))) {
      console.error('Expected a valid date like 2026-10-29 for --mark-applied-before.');
      process.exit(1);
    }
    const bound = markBefore.length === 10 ? `${markBefore}T23:59:59.999Z` : markBefore;
    candidates = runD1(
      `SELECT id, status, workflow_state, owner_note, version FROM review_items
       WHERE kind != 'info' AND status != 'open' AND workflow_state = 'answered' AND applied_at = '' AND updated_at <= ${q(bound)}
       ORDER BY id`,
    ).results;
  }

  const plannedIds = candidates.map((c) => c.id);
  let appliedIds = [];
  let conflictIds = [];

  if (!dryRun && candidates.length) {
    const actor = 'owner via Claude';
    const sql = [];
    for (const r of candidates) {
      sql.push(
        `UPDATE review_items SET applied_at = ${q(now)}, updated_at = ${q(now)},
          workflow_state = 'completed', deferred_until = '', version = version + 1
          WHERE id = ${r.id} AND version = ${r.version} AND workflow_state = 'answered' AND applied_at = '';`,
        `INSERT INTO review_item_history
          (review_item_id, old_status, new_status, old_workflow_state, new_workflow_state, old_note, new_note, actor, changed_at)
          SELECT ${r.id}, ${q(r.status)}, ${q(r.status)}, ${q(r.workflow_state)}, 'completed', ${q(r.owner_note)}, ${q(r.owner_note)}, ${q(actor)}, ${q(now)}
          WHERE changes() = 1;`,
      );
    }
    runSqlBatch('directory-review-apply-', sql);
    appliedIds = runD1(
      `SELECT id FROM review_items WHERE id IN (${plannedIds.join(',')}) AND applied_at = ${q(now)} AND workflow_state = 'completed' ORDER BY id`,
    ).results.map((r) => r.id);
    conflictIds = plannedIds.filter((id) => !appliedIds.includes(id));
  }

  if (flags.json) {
    console.log(JSON.stringify({
      target: remote ? 'remote' : 'local',
      dry_run: dryRun,
      planned_count: plannedIds.length,
      planned_ids: plannedIds,
      marked_count: appliedIds.length,
      marked_ids: appliedIds,
      conflict_ids: conflictIds,
      skipped_ids: skippedIds,
      missing_ids: missingIds,
      unsupported_ids: unsupportedIds,
    }, null, 2));
  } else if (dryRun) {
    const notes = ['0 written'];
    if (skippedIds.length) notes.push(`${skippedIds.length} skipped`);
    if (missingIds.length) notes.push(`${missingIds.length} missing`);
    if (unsupportedIds.length) notes.push(`${unsupportedIds.length} unsupported`);
    console.log(`[DRY RUN] ${remote ? 'Live' : 'Local'}: planned ${plannedIds.length} answered item(s) to mark as applied (${notes.join('; ')}).`);
  } else {
    const notes = [];
    if (skippedIds.length) notes.push(`${skippedIds.length} skipped`);
    if (missingIds.length) notes.push(`${missingIds.length} missing`);
    if (unsupportedIds.length) notes.push(`${unsupportedIds.length} unsupported`);
    if (conflictIds.length) notes.push(`${conflictIds.length} conflict(s)`);
    const suffix = notes.length ? ` (${notes.join(', ')})` : '';
    console.log(`${remote ? 'Live' : 'Local'}: marked ${appliedIds.length} answered item(s) as applied${suffix}.`);
  }

  if (conflictIds.length) {
    console.error(`Concurrent conflict: review item(s) changed before update: ${conflictIds.join(', ')}. Reload and try again.`);
    process.exit(1);
  }
} else {
  const today = todayLocal();
  const all = Boolean(flags.all);
  const includeApplied = Boolean(flags['include-applied']);
  const includeDeferred = Boolean(flags['include-deferred']);

  const filter = all
    ? ''
    : includeApplied
      ? "AND (status != 'open' OR workflow_state != 'open')"
      : includeDeferred
        ? `AND ((workflow_state = 'answered' AND applied_at = '') OR (workflow_state = 'deferred' AND deferred_until != '' AND deferred_until <= '${today}'))`
        : "AND workflow_state = 'answered' AND applied_at = ''";

  const rows = runD1(
    `SELECT id, key, kind, grp, title, detail, listing_id, source, status, workflow_state, deferred_until, owner_note, applied_at, updated_at, version
     FROM review_items WHERE kind != 'info' ${filter} ORDER BY grp, sort, id`,
  ).results;

  if (flags.json) {
    console.log(JSON.stringify({ target: remote ? 'remote' : 'local', as_of: today, count: rows.length, items: rows }, null, 2));
  } else {
    let grp = null;
    for (const r of rows) {
      if (r.grp !== grp) { grp = r.grp; console.log(`\n## ${grp}`); }
      const applied = r.applied_at ? ` (applied ${r.applied_at.slice(0, 10)})` : '';
      const deferred = r.workflow_state === 'deferred' && r.deferred_until ? ` (deferred until ${r.deferred_until})` : '';
      console.log(`- #${r.id} [${r.status}/${r.workflow_state}]${applied}${deferred} ${r.title}${r.listing_id ? ` (listing ${r.listing_id})` : ''}${r.owner_note ? `\n    note: ${r.owner_note}` : ''}${r.detail ? `\n    detail: ${r.detail}` : ''}${r.source ? `\n    source: ${r.source}` : ''}`);
    }
    console.log(`\n${rows.length} item(s).`);
  }
}
