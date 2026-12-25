// Deterministic offline pre-apply verifier (Gates A-G) and plain-language
// diff generator for /refresh-info update batches.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EDITABLE_FIELDS, todayLocal } from '../../src/db/admin.js';
import { parseList } from '../../src/db/public.js';
import {
  isHttpUrl, isRestrictedListing, JSON_COLUMNS, privateTextHits, RESEARCH_FIELDS,
} from '../../src/lib/listing-rules.js';
import { legacyNeutralId } from '../../src/lib/neutral-id.js';
import {
  cleanSources, isDvListing, isRealDate, unsafeStoredText, validateListing,
} from '../../src/validate.js';
import { normalizePhone } from '../monitor/dedup-and-score.mjs';
import {
  buildSiblingGraph, loadOwnerProtections, normalizeStreetWithTown, openSnapshot,
} from './refresh-snapshot.mjs';

export const EXIT_READY = 0;
export const EXIT_BLOCKED = 1;
export const EXIT_HOLD = 2;
export const EXIT_INPUT_ERROR = 3;

const RESEARCH_SET = new Set(RESEARCH_FIELDS);
const OWNER_EDITABLE_SET = new Set([...EDITABLE_FIELDS, 'is_sensitive']);
const OWNER_FLAGS = new Set(['confirm_office_address', 'confirm_clear_sensitive', 'confirm_warnings']);
const NON_NEUTRAL_LABEL_RE = /\b(?:best|#1|top[- ]rated|most[- ]trusted|recommended|amazing|favorite|endorsed)\b/i;

const TIER_A_CATEGORIES = new Set([
  'Crisis Help', 'Crisis', 'Domestic Violence', 'Hospitals', 'Urgent Care',
  'Substance Use and Recovery', 'Housing and Shelter',
]);
const TIER_A_FIELDS = new Set([
  'phone', 'fax', 'address', 'status', 'eligibility', 'medicaid_plans',
  'medicaid_notes', 'accepting_status', 'website',
]);
const EVIDENCE_REQUIRED_FIELDS = new Set(['phone', 'address', 'status']);
const LEGACY_RETIRE_KEYS = ['reason', 'source_url', 'verbatim_quote'];
const FACTUAL_FIELDS = new Set([
  'name', 'organization', 'category', 'description', 'phone', 'fax', 'email',
  'website', 'address', 'town', 'hours', 'eligibility', 'age_groups', 'cost',
  'medicaid_plans', 'medicaid_notes', 'serves_counties', 'status',
  'intake_method', 'service_modes', 'languages', 'accepting_status',
  'accepting_as_of', 'accessibility', 'transit_access', 'what_to_bring', 'location_type',
]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Scan raw JSON text (after JSON.parse succeeds) for duplicate keys in any object scope.
 */
export function findDuplicateJsonKeys(raw) {
  const duplicates = [];
  const stack = [];
  for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}]/g)) {
    const [s] = token;
    if (s === '{') stack.push(new Set());
    else if (s === '}') stack.pop();
    else if (s.endsWith(':')) {
      const key = JSON.parse(s.slice(0, -1));
      const top = stack.at(-1);
      if (top?.has(key)) {
        const line = raw.slice(0, token.index).split('\n').length;
        duplicates.push({ line, key });
      }
      top?.add(key);
    }
  }
  return duplicates;
}

function isSameHostHttpsUpgrade(oldUrl, newUrl) {
  if (typeof oldUrl !== 'string' || typeof newUrl !== 'string') return false;
  if (!oldUrl.startsWith('http://') || !newUrl.startsWith('https://')) return false;
  try {
    const a = new URL(oldUrl);
    const b = new URL(newUrl);
    return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch { return false; }
}

function flattenStrings(val, out = [], depth = 0) {
  if (depth > 16 || val === null || val === undefined) return out;
  if (typeof val === 'string') out.push(val);
  else if (Array.isArray(val)) for (const item of val) flattenStrings(item, out, depth + 1);
  else if (typeof val === 'object') for (const child of Object.values(val)) flattenStrings(child, out, depth + 1);
  return out;
}

function isUnsafeOrPrivateText(str, { restricted = false, dv = false } = {}) {
  if (typeof str !== 'string' || !str) return false;
  return Boolean(unsafeStoredText(str, { dv: restricted || dv, anyShelter: true }))
    || privateTextHits(str).length > 0;
}

function redactValue(val, { restricted = false, dv = false, redactEmpty = true } = {}) {
  if (restricted) {
    if (!redactEmpty && (val === '' || val === null || val === undefined)) return '';
    return '[redacted]';
  }
  if (val === null || val === undefined || val === '') return val;
  if (Array.isArray(val)) {
    let changed = false;
    const mapped = val.map((item) => {
      const r = redactValue(item, { restricted, dv, redactEmpty });
      if (r !== item) changed = true;
      return r;
    });
    const joined = mapped.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
    if (isUnsafeOrPrivateText(joined, { restricted, dv })) return '[redacted]';
    return changed ? mapped : val;
  }
  if (typeof val === 'object') {
    const str = JSON.stringify(val);
    if (isUnsafeOrPrivateText(str, { restricted, dv })) return '[redacted]';
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = redactValue(v, { restricted, dv, redactEmpty });
    return out;
  }
  const s = String(val);
  return isUnsafeOrPrivateText(s, { restricted, dv }) ? '[redacted]' : val;
}

function isValidHttpsUrl(url) {
  return typeof url === 'string' && url.startsWith('https://') && isHttpUrl(url);
}

function maskId(row, fallbackId = '') {
  if (!row) {
    return (isRestrictedListing({ id: fallbackId }) || isUnsafeOrPrivateText(String(fallbackId), { restricted: true }))
      ? '[restricted listing]'
      : fallbackId;
  }
  return isRestrictedListing(row) ? (row.public_id || legacyNeutralId(row.id)) : row.id;
}

function formatDiffValue(v) {
  if (Array.isArray(v)) {
    if (!v.length) return '(none)';
    return v.map((x) => (typeof x === 'object' && x !== null ? JSON.stringify(x) : String(x))).join(', ');
  }
  if (v === '' || v === undefined || v === null) return '(empty)';
  return String(v);
}

function writePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function writePrivateFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function formatVerificationMarkdown(report) {
  const lines = [
    `# Pre-Apply Batch Verification (${report.as_of})`,
    '',
    `- **Status:** ${report.status} (exit code ${report.exit_code})`,
    `- **Mode:** ${report.as_owner ? 'Owner-authored (--as-owner)' : 'Online research'}`,
    `- **Operations checked:** ${report.summary.total_operations} (${report.summary.updates} updates, ${report.summary.no_change} unchanged checks, ${report.summary.retire} retirements)`,
    `- **Blocking errors:** ${report.errors.length}`,
    `- **Holds (owner conflicts / sibling checks):** ${report.holds.length}`,
    `- **Tier A changes needing second-look audit:** ${report.tier_a.length}`,
    '',
  ];

  if (report.errors.length) {
    lines.push('## Blocking Errors (Fix Before Applying)', '');
    for (const e of report.errors) {
      lines.push(`- **[Gate ${e.gate}]** ${e.listing ? `\`${e.listing}\`: ` : ''}${e.message}`);
    }
    lines.push('');
  }

  if (report.holds.length) {
    lines.push('## Holds for Owner Review', '');
    for (const h of report.holds) {
      lines.push(`- **[Gate ${h.gate}]** \`${h.listing}\`${h.field ? `.${h.field}` : ''}: ${h.message}`);
    }
    lines.push('');
  }

  if (report.warnings.length) {
    lines.push('## Warnings', '');
    for (const w of report.warnings) {
      lines.push(`- **[Gate ${w.gate}]** \`${w.listing}\`: ${w.message}`);
    }
    lines.push('');
  }

  if (report.tier_a.length) {
    lines.push('## Tier A High-Impact Changes (Pass-2 Audit Required)', '');
    for (const t of report.tier_a) {
      lines.push(`- **\`${t.listing}\`** (${t.reasons.join(', ')})`);
    }
    lines.push('');
  }

  lines.push('## Proposed Before / After Changes', '');
  if (!report.diffs.length) {
    lines.push('No factual changes in this batch.');
  } else {
    for (const d of report.diffs) {
      lines.push(`### ${d.restricted ? `[Restricted ${d.listing}]` : `${d.name} (\`${d.listing}\`)`} — ${d.kind}`);
      if (d.kind === 'retire') {
        lines.push(`- **Action:** Retire listing${d.note ? ` (${d.note})` : ''}`);
      } else if (d.kind === 'check') {
        lines.push(`- **Action:** Confirm unchanged online (${d.sources_count} source${d.sources_count === 1 ? '' : 's'})`);
      } else if (d.changes.length === 0) {
        lines.push('- **Action:** No field values changed');
      } else {
        for (const c of d.changes) {
          lines.push(`- **${c.field}:** ${formatDiffValue(c.old_value)} → ${formatDiffValue(c.new_value)}`);
        }
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

/**
 * Verify a refresh update batch offline against a database snapshot (Gates A-G).
 */
export async function verifyRefreshBatch(options = {}) {
  const {
    backup,
    local,
    localDir,
    batchPath,
    batchRaw: providedRaw,
    queuePath = '',
    asOf = todayLocal(),
    outDir = '',
    conflictsOut = '',
    asOwner = false,
  } = options;

  if (!isRealDate(asOf)) {
    const err = new Error(`Invalid --as-of date: ${asOf}. Expected YYYY-MM-DD.`);
    err.exitCode = EXIT_INPUT_ERROR;
    throw err;
  }

  let rawBatch;
  if (typeof providedRaw === 'string') {
    rawBatch = providedRaw;
  } else {
    if (!batchPath) {
      const err = new Error('Missing required --batch <updates.json> path.');
      err.exitCode = EXIT_INPUT_ERROR;
      throw err;
    }
    try {
      rawBatch = readFileSync(batchPath, 'utf8');
    } catch (e) {
      const err = new Error(`Cannot read batch file (${batchPath}): ${e.message}`);
      err.exitCode = EXIT_INPUT_ERROR;
      throw err;
    }
  }

  let payload;
  try {
    payload = JSON.parse(rawBatch);
  } catch (e) {
    const err = new Error(`Invalid batch JSON: ${e.message}`);
    err.exitCode = EXIT_INPUT_ERROR;
    throw err;
  }

  let queueData = null;
  if (queuePath) {
    try {
      queueData = JSON.parse(readFileSync(queuePath, 'utf8'));
    } catch (e) {
      const err = new Error(`Cannot read --queue JSON (${queuePath}): ${e.message}`);
      err.exitCode = EXIT_INPUT_ERROR;
      throw err;
    }
  }

  let snap;
  try {
    snap = openSnapshot({ backup, local, localDir });
  } catch (e) {
    e.exitCode = EXIT_INPUT_ERROR;
    throw e;
  }

  try {
    const db = snap.db;
    const errors = [];
    const holds = [];
    const warnings = [];
    const tierA = [];
    const diffs = [];
    const conflicts = [];

    const addErr = (gate, code, message, listing = '', extra = {}) => {
      errors.push({ gate, code, message, listing, ...extra });
    };
    const addHold = (gate, code, message, listing = '', extra = {}) => {
      holds.push({ gate, code, message, listing, ...extra });
    };
    const addWarn = (gate, code, message, listing = '', extra = {}) => {
      warnings.push({ gate, code, message, listing, ...extra });
    };

    // Gate A: Duplicate keys & top-level schema
    for (const dup of findDuplicateJsonKeys(rawBatch)) {
      addErr('A', 'duplicate_json_key', `Duplicate JSON key "${dup.key}" on line ${dup.line}.`);
    }
    if (!isPlainObject(payload)) {
      addErr('A', 'invalid_payload', 'Batch JSON root must be a plain object.');
      payload = {};
    }
    const allowedTop = new Set(['updates', 'no_change', 'retire']);
    for (const k of Object.keys(payload)) {
      if (!k.startsWith('_') && !allowedTop.has(k)) {
        addErr('A', 'unknown_top_key', `Unexpected top-level key "${k}" in batch JSON.`);
      }
    }

    const updatesObj = payload.updates === undefined ? {} : payload.updates;
    const retireArr = payload.retire === undefined ? [] : payload.retire;
    const checkArr = payload.no_change === undefined ? [] : payload.no_change;
    if (!isPlainObject(updatesObj)) addErr('A', 'invalid_updates', '"updates" must be an object keyed by listing ID.');
    if (!Array.isArray(retireArr)) addErr('A', 'invalid_retire', '"retire" must be an array.');
    if (!Array.isArray(checkArr)) addErr('A', 'invalid_no_change', '"no_change" must be an array.');

    // Load DB state
    const catRows = db.prepare('SELECT name, behavior_flags FROM categories').all();
    const categoryFlags = new Map(catRows.map((r) => [r.name, r.behavior_flags]));
    const lists = {
      categories: [...categoryFlags.keys()],
      categoryFlags,
      plans: db.prepare('SELECT name FROM medicaid_plans').all().map((r) => r.name),
    };

    const rawListings = db.prepare(
      'SELECT *, (SELECT behavior_flags FROM categories WHERE name = listings.category) AS behavior_flags FROM listings',
    ).all().map((r) => ({ ...r }));
    const parsedListings = rawListings.map((r) => {
      const copy = { ...r, retired: Boolean(r.retired) };
      for (const f of JSON_COLUMNS) copy[f] = parseList(r[f]);
      return copy;
    });
    const byId = new Map(parsedListings.map((l) => [l.id, l]));
    const openReportsSet = new Set(
      db.prepare("SELECT DISTINCT listing_id FROM listing_reports WHERE disposition = 'open'").all().map((r) => r.listing_id),
    );
    const ownerProtected = loadOwnerProtections(db);
    const siblingGraph = buildSiblingGraph(parsedListings);

    // Enqueue operations without aborting on first conflict
    const operations = [];
    const seenOps = new Map();
    const pushOp = (id, kind, entry) => {
      if (!id || typeof id !== 'string') {
        addErr('A', 'missing_listing_id', `Missing or invalid listing ID in ${kind} entry.`);
        return;
      }
      if (!isPlainObject(entry)) {
        const masked = maskId(byId.get(id), id);
        addErr('A', 'invalid_entry', `Operation entry for "${masked}" must be an object.`, masked);
        return;
      }
      if (entry.id !== undefined && entry.id !== id) {
        const masked = maskId(byId.get(id), id);
        addErr('A', 'mismatched_id', `Entry id does not match key "${masked}".`, masked);
      }
      if (seenOps.has(id)) {
        addErr('A', 'conflicting_operations', `Listing "${maskId(byId.get(id), id)}" has multiple/conflicting operations (${seenOps.get(id)} and ${kind}).`, maskId(byId.get(id), id));
      } else {
        seenOps.set(id, kind);
      }
      operations.push({ id, kind, entry });
    };

    if (isPlainObject(updatesObj)) {
      for (const [id, entry] of Object.entries(updatesObj)) pushOp(id, 'update', entry);
    }
    if (Array.isArray(retireArr)) {
      for (const item of retireArr) {
        const entry = typeof item === 'string' ? { id: item } : item;
        pushOp(entry?.id, 'retire', entry);
      }
    }
    if (Array.isArray(checkArr)) {
      for (const item of checkArr) {
        const entry = typeof item === 'string' ? { id: item } : item;
        pushOp(entry?.id, 'check', entry);
      }
    }

    // Track batch-wide updates by listing ID for Gate E sibling consistency
    const plannedUpdatesById = new Map();
    for (const op of operations) {
      if (op.kind === 'update' && !plannedUpdatesById.has(op.id)) plannedUpdatesById.set(op.id, op.entry);
      if (op.kind === 'retire' && !plannedUpdatesById.has(op.id)) plannedUpdatesById.set(op.id, { _retired: true });
    }

    // Evaluate Gates A-G for every operation
    for (const { id, kind, entry } of operations) {
      const existing = byId.get(id);
      const reportId = maskId(existing, id);
      const restricted = existing ? isRestrictedListing(existing) : isRestrictedListing({ id });
      const dv = existing ? (isDvListing(existing) || Boolean(existing.is_sensitive)) : restricted;

      if (!existing || existing.retired) {
        addErr('A', 'missing_or_retired', `Listing "${reportId}" does not exist or is already retired.`, reportId);
        continue;
      }

      if (typeof entry._base_updated_at !== 'string' || !entry._base_updated_at.trim()) {
        addErr('A', 'missing_base_updated_at', 'Missing required _base_updated_at.', reportId);
      } else if (entry._base_updated_at !== existing.updated_at) {
        const safeStamp = formatDiffValue(redactValue(entry._base_updated_at, { restricted, dv }));
        addErr('A', 'stale_base_updated_at',
          `Snapshot _base_updated_at (${safeStamp}) does not match current listing (${existing.updated_at}).`,
          reportId);
      }

      if (entry._base_version !== undefined && Number(entry._base_version) !== Number(existing.version)) {
        const safeVer = formatDiffValue(redactValue(entry._base_version, { restricted, dv }));
        addErr('A', 'stale_base_version',
          `Snapshot _base_version (${safeVer}) does not match current version (${existing.version}).`,
          reportId);
      }

      // Field allowlist
      const allowedFields = asOwner ? OWNER_EDITABLE_SET : RESEARCH_SET;
      for (const field of Object.keys(entry)) {
        if (field.startsWith('_') || (field === 'id' && kind !== 'update')) continue;
        if (asOwner && kind === 'update' && OWNER_FLAGS.has(field)) continue;
        const safeFieldName = formatDiffValue(redactValue(field, { restricted: false, dv }));
        if (kind === 'update') {
          if (!allowedFields.has(field)) {
            addErr('A', 'disallowed_field',
              `Field "${safeFieldName}" is not allowed in ${asOwner ? 'owner' : 'research'} update.`,
              reportId, { field: safeFieldName });
          }
        } else if (kind === 'check') {
          if (field !== 'sources') {
            addErr('A', 'disallowed_field', `Field "${safeFieldName}" is not allowed in no_change checks (only sources and _ metadata).`, reportId, { field: safeFieldName });
          }
        } else if (kind === 'retire') {
          if (!['reason', 'source_url', 'verbatim_quote', 'sources'].includes(field)) {
            addErr('A', 'disallowed_field', `Field "${safeFieldName}" is not allowed in retire entries.`, reportId, { field: safeFieldName });
          }
        }
      }

      const legacyRetireKeys = kind === 'retire'
        ? LEGACY_RETIRE_KEYS.filter((k) => Object.hasOwn(entry, k))
        : [];
      if (legacyRetireKeys.length > 0) {
        addWarn(
          'A',
          'legacy_retire_keys',
          `Use _-prefixed keys (_reason, _source_url, _verbatim_quote) on retire entries instead of ${legacyRetireKeys.join(', ')} for update-live.mjs compatibility.`,
          reportId,
        );
      }
      const retireReason = entry._reason ?? entry.reason;
      const retireSourceUrl = entry._source_url ?? entry.source_url;
      const retireQuote = entry._verbatim_quote ?? entry.verbatim_quote;

      // Build proposed field set
      const fields = kind === 'retire'
        ? { retired: 1 }
        : Object.fromEntries(
          [...(asOwner ? OWNER_EDITABLE_SET : RESEARCH_SET)]
            .filter((f) => Object.hasOwn(entry, f))
            .map((f) => [f, entry[f]]),
        );

      // Gate B: Owner protections
      const protectedForId = asOwner ? null : ownerProtected.get(id);
      if (protectedForId) {
        if (kind === 'retire' && (protectedForId.has('status') || protectedForId.has('retired'))) {
          const ownerProt = protectedForId.get('status') || protectedForId.get('retired');
          addHold('B', 'owner_conflict', 'Owner set status last; retiring is held for owner decision.', reportId, { field: 'status' });
          const safeOwnerVal = formatDiffValue(redactValue(ownerProt?.value ?? existing.status, { restricted, dv }));
          const safeReason = formatDiffValue(redactValue(entry._src || retireReason || '', { restricted, dv, redactEmpty: false })) || 'see batch';
          const safeTitleName = restricted ? `[Restricted ${reportId}]` : formatDiffValue(redactValue(existing.name, { restricted, dv }));
          const safeSource = redactValue(retireSourceUrl || entry._src || '', { restricted, dv, redactEmpty: false }) || 'Refresh verification';
          let detail = `Owner set status (${safeOwnerVal}) on ${String(ownerProt?.at || '').slice(0, 10) || 'earlier edit'}. Researched source indicates closure (${safeReason}). Should we retire it?`;
          if (isUnsafeOrPrivateText(detail, { restricted: false, dv })) detail = '[redacted]';
          conflicts.push({
            key: `conflict:${id}:status:retire`,
            kind: 'call',
            grp: 'Owner-protected conflicts to settle',
            title: `${safeTitleName} — confirm retirement`,
            detail,
            listing_id: restricted ? '' : id,
            source: typeof safeSource === 'string' ? safeSource : '[redacted]',
            field: 'status',
          });
        } else if (kind === 'update') {
          for (const [f, proposedVal] of Object.entries(fields)) {
            if (!protectedForId.has(f)) continue;
            if (JSON.stringify(proposedVal) === JSON.stringify(existing[f])) continue;
            const ownerProt = protectedForId.get(f);
            addHold('B', 'owner_conflict', `Field "${f}" was set last by the owner.`, reportId, { field: f });
            const safeOld = formatDiffValue(redactValue(existing[f], { restricted, dv }));
            const safeNew = formatDiffValue(redactValue(proposedVal, { restricted, dv }));
            const safeSrc = formatDiffValue(redactValue(entry._src || '', { restricted, dv, redactEmpty: false })) || 'no _src';
            const safeTitleName = restricted ? `[Restricted ${reportId}]` : formatDiffValue(redactValue(existing.name, { restricted, dv }));
            const safeSource = redactValue((Array.isArray(entry.sources) && entry.sources[0]?.url) || entry._src || '', { restricted, dv, redactEmpty: false }) || 'Refresh verification';
            let detail = `You set ${f} to "${safeOld}" on ${String(ownerProt?.at || '').slice(0, 10) || 'an earlier edit'}; online source says "${safeNew}" (${safeSrc}). Which value should stay?`;
            if (isUnsafeOrPrivateText(detail, { restricted: false, dv })) detail = '[redacted]';
            conflicts.push({
              key: `conflict:${id}:${f}`,
              kind: 'call',
              grp: 'Owner-protected conflicts to settle',
              title: `${safeTitleName} — ${f} conflict`,
              detail,
              listing_id: restricted ? '' : id,
              source: typeof safeSource === 'string' ? safeSource : '[redacted]',
              field: f,
            });
          }
        }
      }

      // Gate C: Evidence, sources, neutral labels, non-future seen dates, DV source allowlist
      if (!asOwner) {
        if (typeof entry._src !== 'string' || !entry._src.trim()) {
          addErr('C', 'missing_src', 'Missing required _src evidence note (no evidence -> no change/stamp).', reportId);
        }
        if (entry._evidence !== undefined) {
          if (!isPlainObject(entry._evidence)) {
            addErr('C', 'invalid_evidence', '_evidence must be an object keyed by field name.', reportId);
          } else {
            for (const [f, ev] of Object.entries(entry._evidence)) {
              if (!isPlainObject(ev)) {
                addErr('C', 'invalid_evidence_entry', `_evidence.${f} must be an object.`, reportId);
                continue;
              }
              if (typeof ev.verbatim_quote !== 'string' || !ev.verbatim_quote.trim()) {
                addErr('C', 'missing_verbatim_quote', `_evidence.${f}.verbatim_quote is required.`, reportId);
              }
              if (!isValidHttpsUrl(ev.source_url)) {
                addErr('C', 'invalid_evidence_url', `_evidence.${f}.source_url must be a valid https:// URL.`, reportId);
              }
              if (ev.seen && (!isRealDate(ev.seen) || ev.seen > asOf)) {
                addErr('C', 'future_evidence_seen', `_evidence.${f}.seen (${ev.seen}) must be a valid date <= ${asOf}.`, reportId);
              }
            }
          }
        }
        if (kind === 'check') {
          const effSources = Object.hasOwn(entry, 'sources') ? entry.sources : existing.sources;
          if (!Array.isArray(effSources) || effSources.length === 0) {
            addErr('C', 'sourceless_no_change', 'Sourceless no_change is not allowed; supply 1–3 HTTPS sources or verify existing sources.', reportId);
          }
        } else if (kind === 'update') {
          const changedFactual = Object.keys(fields).some(
            (f) => FACTUAL_FIELDS.has(f) && JSON.stringify(fields[f]) !== JSON.stringify(existing[f]),
          );
          const effSources = Object.hasOwn(entry, 'sources') ? entry.sources : existing.sources;
          if (changedFactual && (!Array.isArray(effSources) || effSources.length === 0)) {
            addErr('C', 'sourceless_edit', 'Factual updates require at least 1 valid HTTPS source.', reportId);
          }
        } else if (kind === 'retire') {
          const hasUrl = isValidHttpsUrl(retireSourceUrl);
          const evRetire = isPlainObject(entry._evidence) ? (entry._evidence.retire ?? entry._evidence.status) : null;
          const hasEvUrl = isPlainObject(evRetire) && isValidHttpsUrl(evRetire.source_url);
          const hasSources = Array.isArray(entry.sources) && entry.sources.length > 0;
          if (!hasUrl && !hasEvUrl && !hasSources) {
            addErr('C', 'sourceless_retire', 'Retirements require an https:// _source_url or sources array.', reportId);
          }
          if (
            (typeof retireReason !== 'string' || !retireReason.trim()) &&
            (typeof entry._src !== 'string' || !entry._src.trim())
          ) {
            addErr('C', 'missing_retire_reason', 'Retirements require a non-empty _reason or _src.', reportId);
          }
          const hasValidRetireEvidence =
            (hasUrl && typeof retireQuote === 'string' && retireQuote.trim().length > 0) ||
            (hasEvUrl && typeof evRetire.verbatim_quote === 'string' && evRetire.verbatim_quote.trim().length > 0);
          if (!hasValidRetireEvidence) {
            addHold(
              'C',
              'TIER_A_EVIDENCE_REQUIRED',
              'Retirements require https:// _source_url + non-empty _verbatim_quote (or _evidence.retire / _evidence.status).',
              reportId,
              { field: 'retire' },
            );
          }
        }
      }

      // Check supplied or effective sources in detail
      const sourcesToCheck = Object.hasOwn(entry, 'sources') ? entry.sources : existing.sources;
      if (Object.hasOwn(entry, 'sources') || (!asOwner && (kind === 'check' || kind === 'update'))) {
        const srcErrs = {};
        const cleaned = cleanSources(sourcesToCheck, srcErrs, asOf);
        if (srcErrs.sources) {
          addErr('C', 'invalid_sources', formatDiffValue(redactValue(srcErrs.sources, { restricted: false, dv })), reportId);
        } else if (Object.hasOwn(entry, 'sources')) {
          if (cleaned.length < 1 || cleaned.length > 3) {
            addErr('C', 'sources_count', 'Supplied sources must contain 1–3 valid HTTPS links.', reportId);
          }
          for (const s of cleaned) {
            const safeUrl = formatDiffValue(redactValue(s.url, { restricted, dv }));
            const safeLbl = formatDiffValue(redactValue(s.label, { restricted, dv }));
            if (!s.label || !s.label.trim()) {
              addErr('C', 'empty_source_label', `Source ${safeUrl} must have a neutral descriptive label.`, reportId);
            } else if (NON_NEUTRAL_LABEL_RE.test(s.label)) {
              addErr('C', 'non_neutral_label', `Source label "${safeLbl}" contains non-neutral/promotional wording.`, reportId);
            }
            if (!s.seen || !isRealDate(s.seen) || s.seen > asOf) {
              addErr('C', 'invalid_source_seen', `Source "${s.label ? safeLbl : safeUrl}" requires a valid non-future seen date (<= ${asOf}).`, reportId);
            }
          }
        }
      }

      // Gate D: Full validateListing() + accepting_as_of requirement
      let validatedValue = null;
      if (kind !== 'retire') {
        const input = Object.fromEntries(
          EDITABLE_FIELDS.map((f) => [f, Object.hasOwn(fields, f) ? fields[f] : existing[f]]),
        );
        if (asOwner && Object.hasOwn(fields, 'is_sensitive')) {
          input.is_sensitive = fields.is_sensitive;
          input.confirm_clear_sensitive = entry.confirm_clear_sensitive === true;
        }
        if (asOwner && entry.confirm_office_address === true) input.confirm_office_address = true;
        const confirmedAddr = isDvListing(existing) && existing.address ? existing.address : undefined;
        const v = validateListing(input, lists, {
          update: true,
          wasSensitive: isDvListing(existing),
          today: asOf,
          confirmedAddress: confirmedAddr,
        });
        validatedValue = v.value;
        for (const [f, msg] of Object.entries(v.errors)) {
          addErr('D', 'validation_error', `${f}: ${formatDiffValue(redactValue(msg, { restricted: false, dv }))}`, reportId, { field: f });
        }
        for (const w of v.warnings) {
          const safeWarn = formatDiffValue(redactValue(w, { restricted: false, dv }));
          if (asOwner && entry.confirm_warnings === true) addWarn('D', 'confirmed_warning', safeWarn, reportId);
          else addErr('D', 'validation_warning', safeWarn, reportId);
        }
        if (
          Object.hasOwn(fields, 'accepting_status') &&
          ['accepting', 'waitlist', 'not_accepting'].includes(fields.accepting_status) &&
          fields.accepting_status !== existing.accepting_status
        ) {
          if (!Object.hasOwn(fields, 'accepting_as_of') || !isRealDate(fields.accepting_as_of) || fields.accepting_as_of > asOf) {
            addErr('D', 'missing_accepting_as_of',
              `accepting_as_of (YYYY-MM-DD <= ${asOf}) is required when newly setting accepting_status to "${fields.accepting_status}".`,
              reportId, { field: 'accepting_as_of' });
          }
        }
        if (validatedValue?.website && validatedValue.website.startsWith('http://')) {
          addWarn('D', 'http_website', 'Website uses http:// rather than https://.', reportId);
        }
      }

      // Gate C (Tier A field-level evidence check for phone, address, status)
      if (!asOwner && kind === 'update') {
        const comp = validatedValue ?? fields;
        for (const f of EVIDENCE_REQUIRED_FIELDS) {
          if (!Object.hasOwn(fields, f) || JSON.stringify(comp[f]) === JSON.stringify(existing[f])) continue;
          const ev = isPlainObject(entry._evidence) ? entry._evidence[f] : null;
          if (!isPlainObject(ev) || typeof ev.verbatim_quote !== 'string' || !ev.verbatim_quote.trim() || !isValidHttpsUrl(ev.source_url)) {
            addHold(
              'C',
              'TIER_A_EVIDENCE_REQUIRED',
              `Tier A update to "${f}" requires field-level _evidence.${f} with non-empty verbatim_quote and https:// source_url.`,
              reportId,
              { field: f },
            );
          }
        }
      }

      // Gate E: Sibling consistency check (phone or address divergence without sibling update or explanation)
      if (kind === 'update' && !restricted) {
        const siblings = siblingGraph.siblingsOf(id);
        const explanation = String(
          entry._sibling_reason ?? entry._independent_reason ?? entry._sibling_explanation ?? '',
        ).trim();
        if (siblings.length > 0 && !explanation) {
          if (Object.hasOwn(fields, 'phone')) {
            const oldPhone = normalizePhone(existing.phone);
            const newPhone = normalizePhone(fields.phone);
            if (oldPhone && newPhone !== oldPhone) {
              const matchingSiblings = siblings.filter((s) => normalizePhone(s.phone) === oldPhone);
              const unaligned = matchingSiblings.filter((s) => {
                const sibPatch = plannedUpdatesById.get(s.id);
                if (!sibPatch) return true;
                if (sibPatch._retired) return false;
                return !Object.hasOwn(sibPatch, 'phone') || normalizePhone(sibPatch.phone) !== newPhone;
              });
              if (unaligned.length > 0) {
                addHold('E', 'sibling_phone_divergence',
                  `Shares phone ${existing.phone} with sibling(s) [${unaligned.map((s) => s.id).join(', ')}], which were not updated together and no _sibling_reason was given.`,
                  reportId, { field: 'phone', siblings: unaligned.map((s) => s.id) });
              }
            }
          }
          if (Object.hasOwn(fields, 'address') || Object.hasOwn(fields, 'town')) {
            const oldAddr = normalizeStreetWithTown(existing.address, existing.town);
            const newAddr = normalizeStreetWithTown(
              Object.hasOwn(fields, 'address') ? fields.address : existing.address,
              Object.hasOwn(fields, 'town') ? fields.town : existing.town,
            );
            if (oldAddr && newAddr !== oldAddr) {
              const matchingSiblings = siblings.filter((s) => normalizeStreetWithTown(s.address, s.town) === oldAddr);
              const unaligned = matchingSiblings.filter((s) => {
                const sibPatch = plannedUpdatesById.get(s.id);
                if (!sibPatch) return true;
                if (sibPatch._retired) return false;
                const sibAddr = normalizeStreetWithTown(
                  Object.hasOwn(sibPatch, 'address') ? sibPatch.address : s.address,
                  Object.hasOwn(sibPatch, 'town') ? sibPatch.town : s.town,
                );
                return sibAddr !== newAddr;
              });
              if (unaligned.length > 0) {
                addHold('E', 'sibling_address_divergence',
                  `Shares street address with sibling(s) [${unaligned.map((s) => s.id).join(', ')}], which were not updated together and no _sibling_reason was given.`,
                  reportId, { field: 'address', siblings: unaligned.map((s) => s.id) });
              }
            }
          }
        }
      }

      // Gates F & G: Rules 1-5 safety screening
      const isStickySensitive = dv || (validatedValue ? Boolean(validatedValue.is_sensitive) : false);
      const officeConfirmed = asOwner && entry.confirm_office_address === true;
      for (const [k, rawVal] of Object.entries(entry)) {
        const strs = flattenStrings(rawVal);
        for (const s of strs) {
          const allowOfficeAddr = isStickySensitive && k === 'address' && (officeConfirmed || s === existing.address);
          const unsafe = unsafeStoredText(s, { dv: isStickySensitive && !allowOfficeAddr, anyShelter: k === 'private_notes' });
          if (unsafe) addErr('F', 'unsafe_stored_text', `${k}: ${unsafe}`, reportId, { field: k });
          if (!k.startsWith('_') && k !== 'private_notes' && (existing.visibility === 'Public' && fields.visibility !== 'Internal')) {
            const hits = privateTextHits(s);
            if (hits.length) {
              addErr('G', 'private_text_in_public', `${k} mentions private text (${hits.join(', ')}).`, reportId, { field: k });
            }
          }
        }
      }

      // Tier A classification + diff entry (never leak restricted, DV, or PII values)
      const changedFields = [];
      if (kind === 'update') {
        const comp = validatedValue ?? fields;
        for (const f of Object.keys(fields)) {
          if (JSON.stringify(comp[f]) !== JSON.stringify(existing[f])) {
            changedFields.push({
              field: f,
              old_value: redactValue(existing[f], { restricted, dv }),
              new_value: redactValue(comp[f], { restricted, dv }),
            });
          }
        }
      }

      const tierAReasons = [];
      if (kind === 'retire') tierAReasons.push('retirement');
      if (TIER_A_CATEGORIES.has(existing.category) || existing.is_sensitive) tierAReasons.push(`category:${existing.category}`);
      if (openReportsSet.has(id)) tierAReasons.push('open_visitor_report');
      for (const ch of changedFields) {
        if (ch.field === 'website' && !restricted && isSameHostHttpsUpgrade(existing.website, (validatedValue ?? fields).website)) continue;
        if (TIER_A_FIELDS.has(ch.field)) tierAReasons.push(`field:${ch.field}`);
      }
      if (tierAReasons.length > 0 && (kind === 'retire' || changedFields.length > 0)) {
        tierA.push({
          listing: reportId,
          restricted,
          kind,
          reasons: [...new Set(tierAReasons)],
        });
      }

      const rawNote = typeof entry._src === 'string' ? entry._src : (retireReason || '');
      const safeNote = rawNote ? formatDiffValue(redactValue(rawNote, { restricted, dv, redactEmpty: false })) : '';
      diffs.push({
        listing: reportId,
        name: restricted ? `[Restricted ${reportId}]` : formatDiffValue(redactValue(existing.name, { restricted, dv })),
        restricted,
        kind,
        note: safeNote,
        sources_count: Array.isArray(entry.sources) ? entry.sources.length : existing.sources.length,
        changes: changedFields,
      });
    }

    const exit_code = errors.length > 0 ? EXIT_BLOCKED : holds.length > 0 ? EXIT_HOLD : EXIT_READY;
    const status = exit_code === EXIT_READY ? 'READY' : exit_code === EXIT_HOLD ? 'HOLD' : 'BLOCKED';

    // Deduplicate conflicts by key
    const uniqueConflicts = [...new Map(conflicts.map((c) => [c.key, c])).values()];
    if (conflictsOut) {
      writePrivateFile(conflictsOut, JSON.stringify({
        generated_at: new Date().toISOString(),
        as_of: asOf,
        source: 'Pre-apply refresh verification',
        group: 'Owner-protected conflicts to settle',
        items: uniqueConflicts,
      }, null, 2) + '\n');
    }

    const report = {
      generated_at: new Date().toISOString(),
      as_of: asOf,
      status,
      exit_code,
      as_owner: asOwner,
      snapshot: {
        source_type: snap.sourceType,
        source_path: snap.sourcePath,
        snapshot_sha256: snap.snapshot_sha256,
      },
      ...(queueData ? { queue_snapshot_sha256: queueData?.snapshot?.snapshot_sha256 || '' } : {}),
      summary: {
        total_operations: operations.length,
        updates: operations.filter((o) => o.kind === 'update').length,
        no_change: operations.filter((o) => o.kind === 'check').length,
        retire: operations.filter((o) => o.kind === 'retire').length,
        errors: errors.length,
        holds: holds.length,
        warnings: warnings.length,
        tier_a: tierA.length,
        conflicts_exported: uniqueConflicts.length,
      },
      errors,
      holds,
      warnings,
      tier_a: tierA,
      diffs,
    };

    const markdown = formatVerificationMarkdown(report);
    if (outDir) {
      writePrivateDir(outDir);
      writePrivateFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
      writePrivateFile(join(outDir, 'report.md'), markdown);
    }

    return { report, markdown, conflicts: uniqueConflicts };
  } finally {
    snap.close();
  }
}
