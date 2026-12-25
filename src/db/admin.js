// Admin queries. Only called from routes that have passed the admin check.
// Every change to a listing writes one history row per changed field.

import { UserError, validateListing, makeListingId, validateListName, isDvListing, cleanText, unsafeStoredText, isRealDate, REPORT_REASONS } from '../validate.js';
import { sourcesText, JSON_COLUMNS, PUBLIC_ACCESS_FIELDS } from '../lib/listing-rules.js';
import { generatePublicId, legacyNeutralId } from '../lib/neutral-id.js';
import { prepareAnswer, answerStatements } from './review.js';
import { SCHEMA_VERSION } from '../lib/backup-tables.js';
import { defaultBehaviorFlags, isFastRecheckCategory, slugifyCategory } from '../lib/category-registry.js';
import { REGION } from '../region.js';
import { revisionStatement, pauseStateFromRow } from './notice.js';
import { parseList } from './public.js';

export const EDITABLE_FIELDS = [
  'name', 'organization', 'category', 'tags', 'phone', 'fax', 'email', 'website', 'address', 'town',
  'serves_counties', 'hours', 'eligibility', 'age_groups', 'cost', 'medicaid_plans', 'medicaid_notes',
  'description', 'private_notes', 'status', 'review_by', 'visibility', 'last_verified', 'last_checked_online',
  'sources', ...PUBLIC_ACCESS_FIELDS, 'organization_key',
];

export { UserError };

function now() {
  return new Date().toISOString();
}

// Calendar day in the directory's timezone.
export function todayLocal(date = new Date(), timeZone = REGION.timezone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Every listing the admin panel gets carries its re-check date, worked out
// here only (the panel shows it; it has no copy of the rule).
export function parseRow(row) {
  if (!row) return null;
  const out = { ...row, retired: Boolean(row.retired) };
  for (const c of JSON_COLUMNS) out[c] = parseList(row[c]);
  out.recheck_due = recheckDueDate(out);
  return out;
}

function toDb(field, value) {
  return JSON_COLUMNS.includes(field) ? JSON.stringify(value ?? []) : value ?? '';
}

function historyValue(field, value) {
  if (field === 'sources') return sourcesText(value);
  if (JSON_COLUMNS.includes(field)) return (value ?? []).join(', ');
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return String(value ?? '');
}

async function managedLists(db) {
  const [c, p] = await db.batch([
    db.prepare('SELECT name, behavior_flags FROM categories ORDER BY name COLLATE NOCASE'),
    db.prepare('SELECT name FROM medicaid_plans ORDER BY name COLLATE NOCASE'),
  ]);
  return {
    categories: c.results.map(r => r.name),
    categoryFlags: new Map(c.results.map(r => [r.name, r.behavior_flags])),
    plans: p.results.map(r => r.name),
  };
}

export const CATEGORY_FLAGS = '(SELECT behavior_flags FROM categories WHERE name = listings.category) AS behavior_flags';
export const LISTING_SELECT = `SELECT *, ${CATEGORY_FLAGS} FROM listings`;

export async function listAllListings(db) {
  const [all, qRows] = await db.batch([
    db.prepare(LISTING_SELECT + ' ORDER BY name COLLATE NOCASE'),
    db.prepare("SELECT listing_id, COUNT(*) AS n FROM review_items WHERE workflow_state = 'open' AND kind != 'info' AND listing_id != '' GROUP BY listing_id"),
  ]);
  const openQuestions = new Map(qRows.results.map((r) => [r.listing_id, r.n]));
  return all.results.map((r) => ({ ...parseRow(r), open_questions: openQuestions.get(r.id) || 0 }));
}

export async function getListing(db, id) {
  return parseRow(await db.prepare(LISTING_SELECT + ' WHERE id = ?').bind(id).first());
}

const HISTORY_VALUES = `CASE WHEN redacted = 1 THEN '[redacted]' ELSE old_value END AS old_value,
  CASE WHEN redacted = 1 THEN '[redacted]' ELSE new_value END AS new_value`;

export async function getHistory(db, id, { limit, offset }) {
  const [page, count, events] = await db.batch([
    db.prepare(`SELECT id, field, ${HISTORY_VALUES},
      CASE WHEN redacted = 1 THEN '' ELSE old_json END AS old_json,
      CASE WHEN redacted = 1 THEN '' ELSE new_json END AS new_json, operation_id, proposal_id,
      redacted, changed_by, changed_at FROM listing_history WHERE listing_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`)
      .bind(id, limit, offset),
    db.prepare('SELECT COUNT(*) AS total FROM listing_history WHERE listing_id = ?').bind(id),
    db.prepare('SELECT * FROM verification_events WHERE listing_id = ? ORDER BY id DESC LIMIT 25').bind(id),
  ]);
  const total = count.results[0].total;
  return { verification_events: events.results, history: page.results, history_total: total, total, limit, offset };
}

function checkInput(input, lists, opts = {}) {
  const { value, errors, warnings: found } = validateListing(input, lists, opts);
  const warnings = [...found, ...(Object.keys(errors).length ? [] : opts.extraWarnings ?? [])];
  if (Object.keys(errors).length) throw new UserError(422, { error: 'Please fix the highlighted fields.', errors, warnings });
  if (warnings.length && input.confirm_warnings !== true) {
    throw new UserError(422, { error: 'Please check these warnings, then choose "Save anyway" if they are fine.', errors: {}, warnings });
  }
  return value;
}

const OWNER_HISTORY_BY = `(lh.changed_by LIKE '%@%' OR lower(lh.changed_by) LIKE 'owner%')
  AND lh.changed_by NOT LIKE '%(list rename)%'
  AND NOT (lh.changed_by LIKE '%@%' AND EXISTS (
    SELECT 1 FROM listing_history lh2
    WHERE lh2.changed_by = lh.changed_by AND lh2.changed_at = lh.changed_at AND lh2.listing_id != lh.listing_id
  ))`;

export function ownerProtectedSql(listingRef, fieldRef) {
  return `(
    EXISTS (SELECT 1 FROM field_protections fp WHERE fp.listing_id = ${listingRef} AND fp.field = ${fieldRef})
    OR COALESCE((
      SELECT ${OWNER_HISTORY_BY}
      FROM listing_history lh
      WHERE lh.listing_id = ${listingRef} AND lh.field = ${fieldRef}
      ORDER BY lh.changed_at DESC, lh.id DESC LIMIT 1
    ), (
      SELECT ${OWNER_HISTORY_BY}
        AND CASE
          WHEN json_valid(lh.new_json) = 1 THEN
            CASE
              WHEN json_type(lh.new_json) = 'object' AND lh.new_json != '{}'
                THEN coalesce(json_extract(lh.new_json, '$.' || ${fieldRef}), '') NOT IN ('', '[]')
              ELSE 1
            END
          ELSE 1
        END
      FROM listing_history lh
      WHERE lh.listing_id = ${listingRef} AND lh.field = 'created'
      ORDER BY lh.changed_at DESC, lh.id DESC LIMIT 1
    ), 0) = 1
  )`;
}

function protectFields(db, id, fields, who, reason, time) {
  return db.prepare(`INSERT INTO field_protections (listing_id, field, protected_by, reason, protected_at)
    SELECT ?, value, ?, ?, ? FROM json_each(?) WHERE changes() > 0
    ON CONFLICT(listing_id, field) DO UPDATE SET protected_by = excluded.protected_by,
      reason = excluded.reason, protected_at = excluded.protected_at`)
    .bind(id, who, reason, time, JSON.stringify(fields));
}

export async function createListing(db, input, who, discovery = null) {
  const lists = await managedLists(db);
  const { results } = await db.prepare('SELECT id, name, retired FROM listings').all();
  // A listing with the same name is usually a double tap or a duplicate:
  // ask before adding a second one ("Save anyway" adds it).
  const same = results.find((r) => r.name.trim().toLowerCase() === String(input?.name ?? '').trim().toLowerCase());
  const v = checkInput(input, lists, {
    today: todayLocal(),
    extraWarnings: same ? [`A listing named "${same.name}" already exists${same.retired ? ' (retired; you can restore it from "Retired")' : ''}. Add another one only if this is a different program.`] : [],
  });
  const id = makeListingId(v.name, new Set(results.map((r) => r.id)));
  const t = now();
  const fromRequest = discovery ? undefined : input.from_request_id;
  if (fromRequest !== undefined && (!Number.isInteger(fromRequest) || fromRequest < 1)) {
    throw new UserError(422, 'Unknown provider request.');
  }
  const cols = ['id', ...EDITABLE_FIELDS, 'is_sensitive', 'public_id', 'retired', 'created_at', 'updated_at'];
  const op = crypto.randomUUID();
  try {
    const [first] = await withPublicId(db, v.is_sensitive, async (publicId) => {
      const vals = [id, ...EDITABLE_FIELDS.map((f) => toDb(f, v[f])), v.is_sensitive, publicId, 0, t, t];
      const statements = [];
      // Only the request's first claimant can insert a listing.
      if (fromRequest !== undefined) {
        statements.push(db.prepare("UPDATE provider_requests SET status = 'Handled', handled_note = ?, handled_at = ?, listing_id = ? WHERE id = ? AND status = 'New'")
          .bind(`Listing created: ${v.name}`, t, id, fromRequest));
      }
      // Claim a discovery via the guarded INSERT. Its matched_listing_id
      // cannot be set until the listing exists (immediate foreign key).
      const guard = discovery
        ? " WHERE EXISTS (SELECT 1 FROM discovery_candidates WHERE id = ? AND status = 'pending') AND EXISTS (SELECT 1 FROM site_notice WHERE id = 1)"
        : statements.length ? ' WHERE changes() = 1' : '';
      if (discovery) vals.push(discovery.id);
      statements.push(
        db.prepare(`INSERT INTO listings (${cols.join(', ')}) SELECT ${cols.map(() => '?').join(', ')}${guard}`).bind(...vals),
        db.prepare(`INSERT INTO listing_history (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at)
          SELECT ?, 'created', '', ?, 'null', ?, ?, ?, ? WHERE changes() = 1`)
          .bind(id, v.name, JSON.stringify({ id, ...v, public_id: publicId, version: 1, retired: false, last_monitored_at: '', created_at: t, updated_at: t }), op, who, t),
        revisionStatement(db, true),
      );
      if (discovery) {
        statements.push(db.prepare(`UPDATE discovery_candidates SET status = 'approved', reviewed_by = ?,
          reviewed_at = ?, matched_listing_id = ? WHERE id = ? AND changes() = 1`).bind(who, t, id, discovery.id));
        if (discovery.external_id) {
          statements.push(db.prepare(`INSERT INTO external_resource_ids (listing_id, source_kind, external_id)
            SELECT ?, ?, ? WHERE changes() = 1`).bind(id, discovery.source_kind, discovery.external_id));
        }
      }
      const ownerFields = EDITABLE_FIELDS.filter((f) => Object.hasOwn(input, f));
      statements.push(protectFields(db, id, ownerFields, who, 'owner_create', t));
      if (v.is_sensitive) statements.push(aliasStatement(db, id));
      return db.batch(statements);
    });
    if (first.meta.changes !== 1) throw new UserError(409, discovery ? 'Discovery already reviewed.' : 'That provider request was already handled.');
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new UserError(409, 'This listing was just added. Reload the list.');
    throw err;
  }
  return getListing(db, id);
}

// The unique index also protects against two simultaneous allocations.
async function withPublicId(db, needed, save, allocated) {
  if (!needed) return save(null);
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = generatePublicId();
    if (allocated?.has(id)) continue;
    if (await db.prepare('SELECT 1 FROM listing_aliases WHERE alias_id = ? UNION ALL SELECT 1 FROM listings WHERE id = ? OR public_id = ?')
      .bind(id, id, id).first()) continue;
    try {
      return await save(id);
    } catch (err) {
      if (!/UNIQUE.*listings\.public_id/i.test(err.message)) throw err;
    }
  }
  throw new UserError(409, 'Could not allocate a public link. Try again.');
}

function aliasStatement(db, id) {
  return db.prepare('INSERT OR IGNORE INTO listing_aliases (alias_id, listing_id) SELECT ?, ? WHERE changes() > 0')
    .bind(legacyNeutralId(id), id);
}

function historyStatement(db, existing, field, value, who, t, op, proposalId = null) {
  return db.prepare(`INSERT INTO listing_history
    (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at, proposal_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`)
    .bind(existing.id, field, historyValue(field, existing[field]), historyValue(field, value),
      JSON.stringify(existing[field]), JSON.stringify(value), op, who, t, proposalId);
}

function staleEdit() {
  return new UserError(409, 'This listing was changed somewhere else (another tab?). Reload it and try again.');
}

function checkVersion(existing, input, required = false) {
  const version = input?.expected_version;
  const stamp = input?.expected_updated_at;
  if ((required && version === undefined && stamp === undefined) ||
      (version !== undefined && (!Number.isInteger(version) || version < 1)) ||
      (stamp !== undefined && (typeof stamp !== 'string' || !stamp))) {
    throw new UserError(400, 'Supply expected_version or expected_updated_at.');
  }
  if ((version !== undefined && version !== existing.version) || (stamp !== undefined && stamp !== existing.updated_at)) throw staleEdit();
}

// A second save in the same millisecond must invalidate timestamp-only edits.
export function nextTimestamp(previous) {
  return new Date(Math.max(Date.now(), (Date.parse(previous) || 0) + 1)).toISOString();
}

// Test every child inside the initial optimistic UPDATE. D1 serializes the
// entire batch. If the UPDATE misses, changes() stays zero through every
// subsequent write. Multi-row writes must follow all single-row guards.
export async function applyChanges(db, existing, changes, who, options = {}) {
  const { event, proposal, answers = [], request, restore, reportIds = [], disposition } = options;
  const sensitive = changes.is_sensitive ?? Number(isDvListing(existing));
  if (sensitive) changes.is_sensitive = 1;
  return withPublicId(db, sensitive && !existing.public_id, async (publicId) => {
    if (publicId) changes.public_id = publicId;
    const fields = Object.keys(changes).filter((f) => JSON.stringify(changes[f]) !== JSON.stringify(existing[f]));
    if (restore && !fields.includes(restore.field)) fields.push(restore.field);
    if (proposal && !fields.length) throw new UserError(422, 'Select a change to apply.');
    if (!fields.length && !event && !request) {
      // A pre-existing neutral ID can still lack a legacy alias.
      if (sensitive) {
        await db.batch([
          db.prepare(`INSERT OR IGNORE INTO listing_aliases (alias_id, listing_id)
            SELECT ?, id FROM listings WHERE id = ? AND version = ?`)
            .bind(legacyNeutralId(existing.id), existing.id, existing.version),
          revisionStatement(db, true),
        ]);
      }
      return existing;
    }
    const t = nextTimestamp(existing.updated_at);
    const op = event?.operation_id || crypto.randomUUID();
    const sets = fields.map((f) => `${f} = ?`);
    const guards = ['id = ?', 'updated_at = ?', 'version = ?', 'EXISTS (SELECT 1 FROM site_notice WHERE id = 1)'];
    const params = [existing.id, existing.updated_at, existing.version];
    if (proposal) {
      guards.push('EXISTS (SELECT 1 FROM resource_proposals WHERE id = ? AND listing_id = ? AND status = ?)');
      params.push(proposal.id, existing.id, proposal.status);
      if (!proposal.override) {
        guards.push(`NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE ${ownerProtectedSql('listings.id', 'j.value')})`);
        params.push(JSON.stringify(proposal.selected));
      }
      if (proposal.status === 'auto_applied') {
        guards.push('website = ?');
        params.push(existing.website);
        guards.push(`EXISTS (SELECT 1 FROM listing_history h WHERE h.proposal_id = ?
          AND h.listing_id = listings.id AND h.field = 'website' AND h.redacted = 0
          AND h.changed_by = 'automation:tier1' AND h.old_json = ? AND h.new_json = ?
          AND h.id = (SELECT MAX(id) FROM listing_history WHERE listing_id = listings.id AND field = 'website'))`);
        params.push(proposal.id, JSON.stringify(changes.website), JSON.stringify(existing.website));
      }
    }
    if (request) {
      guards.push("EXISTS (SELECT 1 FROM provider_requests WHERE id = ? AND listing_id = ? AND status = 'New')");
      params.push(request.id, existing.id);
    }
    if (restore) {
      guards.push('EXISTS (SELECT 1 FROM listing_history WHERE id = ? AND listing_id = ? AND field = ? AND old_json = ? AND redacted = 0)');
      params.push(restore.id, existing.id, restore.field, restore.old_json);
    }
    if (answers.length) {
      guards.push(`(SELECT COUNT(*) FROM json_each(?) a JOIN review_items i ON i.id = json_extract(a.value, '$.id')
        WHERE i.version = json_extract(a.value, '$.version') AND i.listing_id = ?) = ?`);
      params.push(JSON.stringify(answers.map(({ item }) => ({ id: item.id, version: item.version }))), existing.id, answers.length);
    }
    if (reportIds.length) {
      guards.push(`(SELECT COUNT(*) FROM listing_reports WHERE id IN (SELECT value FROM json_each(?))
        AND listing_id = ? AND disposition = 'open') = ?`);
      params.push(JSON.stringify(reportIds), existing.id, reportIds.length);
    }
    sets.push('updated_at = ?', 'version = version + 1');
    const update = db.prepare(`UPDATE listings SET ${sets.join(', ')} WHERE ${guards.join(' AND ')} RETURNING *, ${CATEGORY_FLAGS}`)
      .bind(...fields.map((f) => f === 'retired' ? Number(changes[f]) : toDb(f, changes[f])), t, ...params);
    const batch = [update, ...fields.map((f) => historyStatement(db, existing, f, changes[f], who, t, op, proposal?.id)), revisionStatement(db, true)];
    if (proposal) {
      const sql = proposal.status === 'auto_applied'
        ? "UPDATE resource_proposals SET status = 'reverted', reverted_by = ?, reverted_at = ?"
        : "UPDATE resource_proposals SET status = 'approved', applied_by = ?, applied_at = ?";
      batch.push(db.prepare(sql + ' WHERE id = ? AND changes() = 1').bind(who, t, proposal.id));
    }
    if (request) {
      batch.push(db.prepare(`UPDATE provider_requests SET status = 'Handled', handled_note = ?, handled_at = ?
        WHERE id = ? AND changes() = 1`).bind(request.note, t, request.id));
    }
    for (const answer of answers) batch.push(...answerStatements(db, answer, who, t, true));
    if (event) {
      batch.push(db.prepare(`INSERT INTO verification_events
        (listing_id, operation_id, method, outcome, callback_on, note, resolved_reports, actor, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`)
        .bind(existing.id, op, event.method, event.outcome, event.callback_on, event.note, reportIds.length, who, t));
      if (reportIds.length) {
        batch.push(db.prepare(`UPDATE listing_reports SET disposition = ?, resolved_at = ?,
          resolved_event_id = (SELECT id FROM verification_events WHERE operation_id = ? AND operation_id != '')
          WHERE changes() = 1 AND id IN (SELECT value FROM json_each(?))`)
          .bind(disposition, t, op, JSON.stringify(reportIds)));
      }
    }
    // Last multi-row write before the optional alias. A failed optimistic
    // update leaves changes() at zero, including on a call-session retry.
    const ownerFields = fields.filter((f) => f !== 'public_id');
    if (ownerFields.length) {
      const reason = !proposal ? 'owner_edit' : proposal.status === 'auto_applied' ? 'owner_undo' : 'owner_approval';
      batch.push(protectFields(db, existing.id, ownerFields, who, reason, t));
    }
    if (sensitive) batch.push(db.prepare(`INSERT OR IGNORE INTO listing_aliases (alias_id, listing_id)
      SELECT ?, ? WHERE changes() > 0`).bind(legacyNeutralId(existing.id), existing.id));
    if (!proposal && fields.length) {
      batch.push(db.prepare(`UPDATE resource_proposals SET status = 'superseded', applied_by = ?, applied_at = ?
        WHERE listing_id = ? AND status = 'pending'
          AND EXISTS (SELECT 1 FROM proposal_fields pf WHERE pf.proposal_id = resource_proposals.id)
          AND NOT EXISTS (SELECT 1 FROM proposal_fields pf WHERE pf.proposal_id = resource_proposals.id
            AND pf.field NOT IN (SELECT value FROM json_each(?)))
          AND EXISTS (SELECT 1 FROM listing_history WHERE listing_id = ? AND operation_id = ?)`)
        .bind(who, t, existing.id, JSON.stringify(fields), existing.id, op));
    }
    const [res] = await db.batch(batch);
    if (res.meta.changes !== 1) throw new UserError(409, 'The listing or a linked record changed. Reload and try again.');
    return parseRow(res.results[0]);
  });
}

export async function updateListing(db, id, input, who, partial = false) {
  const existing = await getListing(db, id);
  if (!existing) throw new UserError(404, 'Listing not found.');
  checkVersion(existing, input, true);
  const changes = await validatedChanges(db, existing, input, partial);
  const request = partial ? requestToHandle(input) : null;
  return applyChanges(db, existing, changes, who, { request });
}

export async function validatedChanges(db, existing, input, partial = true) {
  if (!partial) {
    const missing = EDITABLE_FIELDS.filter((f) => !Object.hasOwn(input, f));
    if (missing.length) {
      const errors = Object.fromEntries(missing.map((f) => [f, 'Required for a full listing update.']));
      throw new UserError(422, { error: 'Incomplete listing. Use PATCH for partial edits.', errors, warnings: [] });
    }
  }
  const fields = [...EDITABLE_FIELDS, 'is_sensitive'];
  const merged = {};
  for (const f of fields) {
    if (Object.hasOwn(input, f)) merged[f] = input[f];
    else if (partial && f !== 'is_sensitive') merged[f] = existing[f];
  }
  for (const flag of ['confirm_office_address', 'confirm_clear_sensitive', 'confirm_warnings']) merged[flag] = input[flag];
  const wasSensitive = isDvListing(existing);
  const v = checkInput(merged, await managedLists(db), {
    update: true, wasSensitive, today: todayLocal(),
    confirmedAddress: wasSensitive && existing.address ? existing.address : undefined,
  });
  const changes = {};
  for (const f of fields) {
    if (!partial || Object.hasOwn(input, f) || f === 'is_sensitive') changes[f] = v[f];
  }
  return changes;
}

const DISPOSITIONS = ['confirmed_fixed', 'confirmed_accurate', 'unconfirmed', 'callback', 'duplicate', 'not_applicable'];
const METHODS = ['phone', 'email', 'in_person', 'online', 'call_session'];
const OUTCOMES = ['confirmed', 'changed', 'no_answer', 'left_message', 'callback', 'closed', 'online_checked'];

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function validateIds(ids) {
  if (!Array.isArray(ids) || !ids.every(validId) || new Set(ids).size !== ids.length) {
    throw new UserError(400, 'Give each record ID once, as a positive integer.');
  }
}

function checkedNote(raw = '', dv = true) {
  const note = cleanText(raw, 500);
  if (typeof raw !== 'string' || note === null) throw new UserError(422, 'Use a note of 500 characters or fewer.');
  const unsafe = unsafeStoredText(note, { dv, anyShelter: true });
  if (unsafe) throw new UserError(422, unsafe);
  return note;
}

function requestToHandle(input) {
  if (input.handle_request_id === undefined) return null;
  if (!validId(input.handle_request_id)) throw new UserError(400, 'Invalid provider request ID.');
  return { id: input.handle_request_id, note: checkedNote(input.handle_note) };
}

function checkDisposition(disposition) {
  if (!DISPOSITIONS.includes(disposition)) throw new UserError(422, 'Choose a report disposition.');
}

export async function resolveReport(db, id, disposition) {
  if (!/^\d+$/.test(id) || !validId(Number(id))) throw new UserError(400, 'Invalid report ID.');
  checkDisposition(disposition);
  const report = await db.prepare(`UPDATE listing_reports SET disposition = ?, resolved_at = ?
    WHERE id = ? AND disposition = 'open' RETURNING id, listing_id, reason, disposition, resolved_at`)
    .bind(disposition, now(), Number(id)).first();
  if (!report) throw new UserError(409, 'This report is no longer open.');
  return { ok: true, report };
}

export async function restoreField(db, id, input, who) {
  if (!validId(input?.history_id)) throw new UserError(400, 'Invalid history ID.');
  const existing = await getListing(db, id);
  if (!existing) throw new UserError(404, 'Listing not found.');
  checkVersion(existing, input, true);
  const restore = await db.prepare('SELECT id, field, old_json, redacted FROM listing_history WHERE id = ? AND listing_id = ?')
    .bind(input.history_id, id).first();
  if (!restore) throw new UserError(404, 'History entry not found.');
  if (restore.redacted || !EDITABLE_FIELDS.includes(restore.field) || !restore.old_json) {
    throw new UserError(422, 'This field cannot be restored.');
  }
  let value;
  try { value = JSON.parse(restore.old_json); } catch { throw new UserError(422, 'Invalid stored value.'); }
  if (JSON_COLUMNS.includes(restore.field) ? !Array.isArray(value) : typeof value !== 'string') {
    throw new UserError(422, 'Invalid stored field type.');
  }
  const changes = await validatedChanges(db, existing, {
    [restore.field]: value, confirm_warnings: input.confirm_warnings, confirm_office_address: input.confirm_office_address,
  });
  return applyChanges(db, existing, changes, who, { restore });
}

async function sessionAnswers(db, listingId, inputs, sensitive) {
  if (!Array.isArray(inputs)) throw new UserError(400, 'Expected a list of review answers.');
  const ids = inputs.map((a) => a?.id);
  validateIds(ids);
  if (!ids.length) return [];
  const { results } = await db.prepare(`SELECT * FROM review_items
    WHERE listing_id = ? AND id IN (SELECT value FROM json_each(?))`).bind(listingId, JSON.stringify(ids)).all();
  if (results.length !== ids.length) throw new UserError(409, 'A review item is missing or belongs to another listing.');
  const items = new Map(results.map((item) => [item.id, item]));
  return inputs.map((a) => {
    if (typeof a.status !== 'string') throw new UserError(400, 'Missing answer status.');
    return prepareAnswer(items.get(a.id), a, sensitive);
  });
}

function findEvent(db, op) {
  return db.prepare("SELECT * FROM verification_events WHERE operation_id = ? AND operation_id != ''").bind(op).first();
}

async function replay(db, id, event) {
  if (event.listing_id !== id) throw new UserError(409, 'That operation belongs to another listing.');
  return { ok: true, idempotent: true, listing: await getListing(db, id), event };
}

export async function callSession(db, id, input, who) {
  const op = input?.operation_id === undefined ? crypto.randomUUID() : input.operation_id;
  if (typeof op !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(op)) throw new UserError(400, 'Invalid operation ID.');
  if (input?.operation_id !== undefined) {
    const prior = await findEvent(db, op);
    if (prior) return replay(db, id, prior);
  }
  const existing = await getListing(db, id);
  if (!existing) throw new UserError(404, 'Listing not found.');
  try {
    checkVersion(existing, input, true);
    const { outcome, method = 'call_session', callback_on = '', changes = {}, resolve_report_ids: reportIds = [],
      clear_review_by = false, confirm_retire = false, review_answers = [] } = input;
    if (!METHODS.includes(method) || !OUTCOMES.includes(outcome) || (method === 'online' && outcome !== 'online_checked')) throw new UserError(422, 'Invalid verification method or outcome.');
    if (outcome === 'callback' ? !isRealDate(callback_on) : callback_on !== '') {
      throw new UserError(422, 'Give a callback date as YYYY-MM-DD for a callback.');
    }
    if (typeof clear_review_by !== 'boolean' || typeof confirm_retire !== 'boolean' || (confirm_retire && outcome !== 'closed')) {
      throw new UserError(422, 'Invalid review or retirement flag.');
    }
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) ||
        Object.keys(changes).some((f) => !EDITABLE_FIELDS.includes(f) || f === 'last_verified' || changes[f] === null)) {
      throw new UserError(422, 'Invalid listing changes. The outcome sets the verification date.');
    }
    validateIds(reportIds);
    const defaultDisposition = { changed: 'confirmed_fixed', confirmed: 'confirmed_accurate', callback: 'callback' };
    const confirmed = outcome === 'confirmed' || outcome === 'changed';
    const disposition = input.report_disposition === undefined
      ? defaultDisposition[outcome] ?? 'unconfirmed'
      : input.report_disposition;
    checkDisposition(disposition);
    const patch = { ...changes, confirm_warnings: input.confirm_warnings, confirm_office_address: input.confirm_office_address };
    if (confirmed) patch.last_verified = todayLocal();
    if (outcome === 'online_checked') patch.last_checked_online = todayLocal();
    if (outcome === 'closed' && !confirm_retire) patch.status = 'Temporarily closed';
    if (clear_review_by) patch.review_by = '';
    const values = await validatedChanges(db, existing, patch);
    if (confirm_retire) values.retired = true;
    const sensitive = Boolean(values.is_sensitive || isDvListing(existing));
    const event = { operation_id: op, method, outcome, callback_on, note: checkedNote(input.note, sensitive) };
    const answers = await sessionAnswers(db, id, review_answers, sensitive);
    const listing = await applyChanges(db, existing, values, who, {
      event, answers, reportIds, disposition, request: requestToHandle(input),
    });
    return { ok: true, listing, event: await findEvent(db, op) };
  } catch (err) {
    // A simultaneous retry can lose either a version check or the unique insert.
    if (input?.operation_id && (err.status === 409 || /UNIQUE/i.test(err.message))) {
      const prior = await findEvent(db, op);
      if (prior) return replay(db, id, prior);
    }
    throw err;
  }
}

export async function markVerified(db, id, who, rawNote = '', input = {}) {
  const existing = await getListing(db, id);
  if (!existing) throw new UserError(404, 'Listing not found.');
  checkVersion(existing, input);
  const note = checkedNote(rawNote, isDvListing(existing));
  const today = todayLocal();
  const changes = { last_verified: today };
  if (note) {
    const stamp = `[Confirmed ${today}: ${note}]`;
    const nextNotes = existing.private_notes ? `${existing.private_notes}\n${stamp}` : stamp;
    if (nextNotes.length > 10000) {
      throw new UserError(422, 'Private notes are full (over 10,000 characters); shorten them before adding a confirmation note.');
    }
    changes.private_notes = nextNotes;
  }
  // Legacy "Verified today" confirms the outstanding reports shown at save time.
  const reportIds = input?.resolve_report_ids === undefined
    ? (await openReportsForListing(db, id)).map((r) => r.id) : input.resolve_report_ids;
  validateIds(reportIds);
  const disposition = input?.report_disposition ?? 'confirmed_accurate';
  checkDisposition(disposition);
  return applyChanges(db, existing, changes, who, {
    event: { method: 'phone', outcome: 'confirmed', callback_on: '', note }, reportIds, disposition,
  });
}

export async function setRetired(db, id, retired, who, input = {}) {
  const existing = await getListing(db, id);
  if (!existing) throw new UserError(404, 'Listing not found.');
  checkVersion(existing, input);
  return applyChanges(db, existing, { retired }, who);
}

// "Due for re-check", in tiers sized for one volunteer. Life-safety and
// basic-needs categories are checked every 3 months; everything else yearly.
// A listing counts as checked by the later of its two dates (confirmed with
// the program, or checked online). Past a "Re-check by" date always counts.
export const RECHECK_MONTHS_FAST = 3;
export const RECHECK_MONTHS = 12;
export { FAST_RECHECK_CATEGORIES } from '../lib/category-registry.js';

export function recheckDueDate(l) {
  const checked = [l.last_verified, l.last_checked_online].filter(Boolean).sort().pop();
  if (!checked) return '';
  const d = new Date(`${checked}T12:00:00Z`);
  const months = isFastRecheckCategory(l) ? RECHECK_MONTHS_FAST : RECHECK_MONTHS;
  // Same day of the month, or the last day if that month is shorter
  // (Jan 31 + 3 months is Apr 30, not May 1).
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, 12));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0, 12)).getUTCDate();
  first.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return first.toISOString().slice(0, 10);
}

const CALLBACKS_SQL = `SELECT e.listing_id, e.callback_on, e.note, e.id AS event_id
  FROM verification_events e JOIN (SELECT MAX(id) AS id FROM verification_events GROUP BY listing_id) latest
  ON e.id = latest.id WHERE e.outcome = 'callback' AND e.callback_on != ''`;

function cutoffDate(today, days) {
  const d = new Date(today);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function nextCheck(l) {
  return l.review_by && l.review_by < l.recheck_due ? l.review_by : l.recheck_due;
}

function acceptingDueState(l, today) {
  if (!['accepting', 'waitlist', 'not_accepting'].includes(l.accepting_status)) return '';
  if (!isRealDate(l.accepting_as_of)) return '';
  const age = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${l.accepting_as_of}T12:00:00Z`)) / 86400000);
  if (age >= 90) return 'due';
  if (age >= 60) return 'soon';
  return '';
}

export async function getRecheckData(db, today = todayLocal(), days = 30) {
  const [listings, callbacks, reports] = await db.batch([
    db.prepare(LISTING_SELECT + ' WHERE retired = 0'),
    db.prepare(CALLBACKS_SQL),
    openListingReports(db),
  ]);
  const byListing = new Map(callbacks.results.map((r) => [r.listing_id, r]));
  const flagged = new Map(reports.results.map((r) => [r.listing_id, r]));
  const cutoff = cutoffDate(today, days);
  const due = [], soon = [], never_verified = [], callbacks_due = [], callbacks_upcoming = [], reported = [];
  for (const raw of listings.results) {
    const l = parseRow(raw);
    const next = nextCheck(l);
    const acceptState = acceptingDueState(l, today);
    if (next <= today || acceptState === 'due') due.push(l);
    else if (next <= cutoff || acceptState === 'soon') soon.push(l);
    if (!l.last_verified) never_verified.push(l);
    const cb = byListing.get(l.id);
    if (cb) {
      const queue = cb.callback_on <= today ? callbacks_due : callbacks_upcoming;
      queue.push({ ...l, ...cb });
    }
    const report = flagged.get(l.id);
    if (report) reported.push({ ...report, id: l.id, name: l.name, listing_phone: l.phone });
  }
  const pastReview = (l) => Boolean(l.review_by && l.review_by <= today);
  const byName = (a, b) => a.name.localeCompare(b.name);
  due.sort((a, b) => pastReview(b) - pastReview(a) || a.recheck_due.localeCompare(b.recheck_due) || byName(a, b));
  soon.sort((a, b) => nextCheck(a).localeCompare(nextCheck(b)) || byName(a, b));
  never_verified.sort((a, b) => a.last_checked_online.localeCompare(b.last_checked_online) || byName(a, b));
  reported.sort((a, b) => b.total - a.total || b.latest.localeCompare(a.latest));
  for (const queue of [callbacks_due, callbacks_upcoming]) {
    queue.sort((a, b) => a.callback_on.localeCompare(b.callback_on) || byName(a, b));
  }
  return { due, soon, never_verified, callbacks_due, callbacks_upcoming, reported };
}

export async function dueForRecheck(db, today) {
  return (await getRecheckData(db, today)).due;
}

export async function dueSoonForRecheck(db, today, days) {
  return (await getRecheckData(db, today, days)).soon;
}

export const AUTOMATION_COUNTS_SQL = `
  (SELECT count(*) FROM resource_proposals WHERE status = 'pending') AS pending_proposals,
  (SELECT count(*) FROM discovery_candidates WHERE status = 'pending') AS pending_discoveries,
  (SELECT count(*) FROM monitor_sources WHERE enabled = 1 AND consecutive_failures > 0) AS failing_sources`;

export async function getHealth(db, env, today = todayLocal()) {
  const [jobs, notice, requests, questions, listings, callbacks, reports] = await db.batch([
    db.prepare("SELECT * FROM operational_health WHERE job_name IN ('weekly-backup','daily-maintenance')"),
    db.prepare('SELECT paused, public_revision, cache_generation FROM site_notice WHERE id = 1'),
    db.prepare(`SELECT COUNT(*) FILTER (WHERE status = 'New') AS open_requests,
      COUNT(*) FILTER (WHERE email_sent = 0) AS unsent_request_emails FROM provider_requests`),
    db.prepare(`SELECT COUNT(*) FILTER (WHERE workflow_state = 'open') AS open_questions,
      COUNT(*) FILTER (WHERE workflow_state = 'answered' AND applied_at = '') AS answered_unapplied,
      COUNT(*) FILTER (WHERE workflow_state = 'open' AND listing_id = '') AS unlinked_open_questions
      FROM review_items WHERE kind != 'info'`),
    db.prepare(`SELECT id, visibility, retired, category, last_verified, last_checked_online, review_by,
      accepting_status, accepting_as_of, ${CATEGORY_FLAGS} FROM listings`),
    db.prepare(`SELECT listing_id FROM (${CALLBACKS_SQL}) WHERE callback_on <= ?`).bind(today),
    db.prepare(`SELECT COUNT(*) AS open_reports, ${AUTOMATION_COUNTS_SQL} FROM listing_reports WHERE disposition = 'open'`),
  ]);
  const dueCallbacks = new Set(callbacks.results.map((r) => r.listing_id));
  const cutoff = cutoffDate(today, 30);
  const counts = { ...requests.results[0], ...questions.results[0], ...reports.results[0],
    callbacks_due: 0, due_now: 0, due_soon: 0, total_public: 0, total_internal: 0, total_retired: 0 };
  for (const row of listings.results) {
    if (row.retired) { counts.total_retired++; continue; }
    if (row.visibility === 'Public') counts.total_public++;
    else counts.total_internal++;
    if (dueCallbacks.has(row.id)) counts.callbacks_due++;
    row.recheck_due = recheckDueDate(row);
    const next = nextCheck(row);
    const acceptState = acceptingDueState(row, today);
    if (next <= today || acceptState === 'due') counts.due_now++;
    else if (next <= cutoff || acceptState === 'soon') counts.due_soon++;
  }
  const job = (name) => jobs.results.find((r) => r.job_name === name) ?? { status: 'unknown' };
  const row = notice.results[0];
  return {
    backup: job('weekly-backup'), daily_maintenance: job('daily-maintenance'),
    schema_version: SCHEMA_VERSION, public_revision: row?.public_revision ?? null,
    pause: pauseStateFromRow(row, env), counts,
  };
}

// ---- Managed lists (categories and Medicaid plans) ----

const LIST_TABLES = {
  categories: { table: 'categories', column: 'category', json: false },
  plans: { table: 'medicaid_plans', column: 'medicaid_plans', json: true },
};

// `locked` names (src/lib/site-names.js) come back with locked: true, so the
// admin panel can say why they can't be renamed.
export async function getManagedList(db, kind, locked = new Set()) {
  const L = LIST_TABLES[kind];
  const usage = L.json
    ? `(SELECT COUNT(*) FROM listings, json_each(listings.medicaid_plans) j WHERE j.value = t.name)`
    : `(SELECT COUNT(*) FROM listings WHERE listings.category = t.name)`;
  const { results } = await db.prepare(`SELECT t.name, ${usage} AS used FROM ${L.table} t ORDER BY t.name COLLATE NOCASE`).all();
  return results.map((r) => ({ ...r, locked: locked.has(r.name) }));
}

export async function addListItem(db, kind, rawName, locked) {
  const L = LIST_TABLES[kind];
  const { value, error } = validateListName(rawName);
  if (error) throw new UserError(422, error);
  const exists = await db.prepare(`SELECT 1 FROM ${L.table} WHERE name = ? COLLATE NOCASE`).bind(value).first();
  if (exists) throw new UserError(409, `"${value}" is already on the list.`);
  let insert;
  if (kind === 'categories') {
    const base = slugifyCategory(value);
    const { results } = await db.prepare('SELECT slug FROM categories WHERE slug = ? OR slug GLOB ?').bind(base, base + '-*').all();
    const used = new Set(results.map(r => r.slug));
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = base + '-' + n;
    insert = db.prepare('INSERT INTO categories (name, slug, behavior_flags) VALUES (?, ?, ?)')
      .bind(value, slug, JSON.stringify(defaultBehaviorFlags(value)));
  } else {
    insert = db.prepare('INSERT INTO medicaid_plans (name) VALUES (?)').bind(value);
  }
  try {
    await db.batch([insert, revisionStatement(db)]);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw staleEdit();
    throw err;
  }
  return getManagedList(db, kind, locked);
}

// Renaming updates every listing that uses the old name, with history. Names
// the site's code or content depends on (`locked`) are refused. History rows
// are labeled "(list rename)" so research updates know the owner didn't edit
// each listing by hand (scripts/owner-edits-lib.mjs).
export async function renameListItem(db, kind, oldName, rawNew, who, locked = new Set()) {
  const L = LIST_TABLES[kind];
  const { value: newName, error } = validateListName(rawNew);
  if (error) throw new UserError(422, error);
  const found = await db.prepare(`SELECT * FROM ${L.table} WHERE name = ?`).bind(oldName).first();
  if (!found) throw new UserError(404, 'Not found.');
  if (newName === oldName) return getManagedList(db, kind, locked);
  if (locked.has(oldName)) {
    throw new UserError(409, `"${oldName}" can't be renamed here: the site's safety features, search words or Learn page use this exact name. Update all references before renaming it.`);
  }
  const clash = await db.prepare(`SELECT 1 FROM ${L.table} WHERE name = ? COLLATE NOCASE AND name <> ?`).bind(newName, oldName).first();
  if (clash) throw new UserError(409, `"${newName}" is already on the list.`);

  const usesName = L.json ? 'EXISTS (SELECT 1 FROM json_each(l.medicaid_plans) j WHERE j.value = ?)' : 'l.category = ?';
  const affected = (await db.prepare(`SELECT * FROM listings l WHERE ${usesName}`).bind(oldName).all()).results;
  const by = `${who} (list rename)`;
  const op = crypto.randomUUID();
  // A new or removed reference (including a JSON plan) must also abort the
  // rename. An empty name fails the managed table's length constraint.
  const guard = L.json ? '' : ' AND slug IS ? AND behavior_flags = ?';
  const metadata = L.json ? [] : [found.slug, found.behavior_flags];
  const stmts = [db.prepare(`INSERT INTO ${L.table} (name)
    SELECT CASE WHEN EXISTS (SELECT 1 FROM ${L.table} WHERE name = ?${guard})
      AND (SELECT COUNT(*) FROM listings l WHERE ${usesName}) = ?
      AND (SELECT COUNT(*) FROM json_each(?) a JOIN listings l ON l.id = json_extract(a.value, '$.id')
        WHERE l.version = json_extract(a.value, '$.version') AND ${usesName}) = ?
      THEN ? ELSE '' END`).bind(oldName, ...metadata, oldName, affected.length,
        JSON.stringify(affected.map(({ id, version }) => ({ id, version }))), oldName, affected.length, newName)];
  const allocated = new Set();
  for (const raw of affected) {
    const row = parseRow(raw);
    if (!L.json) row.behavior_flags = found.behavior_flags;
    const t = nextTimestamp(row.updated_at);
    const changes = { [L.column]: L.json ? row.medicaid_plans.map((p) => p === oldName ? newName : p) : newName };
    const sensitive = isDvListing(row) || isDvListing({ ...row, ...changes });
    if (sensitive && !isDvListing(row)) {
      throw new UserError(422, 'Review the affected listings individually before moving them into a sensitive category.');
    }
    if (sensitive && !row.is_sensitive) changes.is_sensitive = 1;
    if (sensitive && !row.public_id) {
      changes.public_id = await withPublicId(db, true, (id) => id, allocated);
      allocated.add(changes.public_id);
    }
    const fields = Object.keys(changes);
    // A stale row violates the version constraint, rolling back the whole rename.
    stmts.push(db.prepare(`UPDATE listings SET ${fields.map((f) => f + ' = ?').join(', ')}, updated_at = ?,
      version = CASE WHEN version = ? THEN version + 1 ELSE 0 END WHERE id = ?`)
      .bind(...fields.map((f) => toDb(f, changes[f])), t, row.version, row.id));
    for (const f of fields) stmts.push(historyStatement(db, row, f, changes[f], by, t, op));
    if (sensitive) stmts.push(aliasStatement(db, row.id));
  }
  // Foreign keys require both names during the move. Transfer the unique
  // slug after freeing it, in the same guarded D1 transaction.
  stmts.push(db.prepare(`DELETE FROM ${L.table} WHERE name = ?`).bind(oldName));
  if (!L.json) stmts.push(db.prepare('UPDATE categories SET slug = ?, behavior_flags = ? WHERE name = ?')
    .bind(...metadata, newName));
  stmts.push(revisionStatement(db));
  try {
    await db.batch(stmts);
  } catch (err) {
    if (/CHECK.*(version|length\(name\))|UNIQUE.*\.name/i.test(err.message)) throw staleEdit();
    throw err;
  }
  return getManagedList(db, kind, locked);
}

export async function deleteListItem(db, kind, name, locked) {
  const L = LIST_TABLES[kind];
  const list = await getManagedList(db, kind, locked);
  const item = list.find((x) => x.name === name);
  if (!item) throw new UserError(404, 'Not found.');
  if (item.used > 0) throw new UserError(409, `"${name}" is used by ${item.used} listing(s). Change those listings first, or rename it instead.`);
  if (item.locked) throw new UserError(409, `"${name}" is used by the site's safety features, search words or Learn page, so it stays on the list.`);
  const remove = L.json
    ? db.prepare(`DELETE FROM medicaid_plans WHERE name = ? AND NOT EXISTS (
        SELECT 1 FROM listings l WHERE EXISTS (SELECT 1 FROM json_each(l.medicaid_plans) j WHERE j.value = ?))`).bind(name, name)
    : db.prepare('DELETE FROM categories WHERE name = ?').bind(name);
  const [deleted] = await db.batch([remove, revisionStatement(db, true)]);
  if (deleted.meta.changes !== 1) throw staleEdit();
  return getManagedList(db, kind, locked);
}

// ---- Export to Excel (admin only; includes private notes) ----

export async function exportSheets(db) {
  const [listings, history, requests] = await db.batch([
    db.prepare('SELECT * FROM listings ORDER BY name COLLATE NOCASE'),
    db.prepare(`SELECT listing_id, field, ${HISTORY_VALUES}, changed_by, changed_at FROM listing_history ORDER BY id`),
    db.prepare('SELECT id, created_at, status, handled_note, handled_at, listing_id, fields FROM provider_requests ORDER BY id'),
  ]);
  const cols = ['id', ...EDITABLE_FIELDS, 'retired', 'created_at', 'updated_at'];
  const listingRows = listings.results.map(parseRow).map((l) =>
    cols.map((c) => (c === 'sources' ? sourcesText(l[c]) : Array.isArray(l[c]) ? l[c].join(', ') : typeof l[c] === 'boolean' ? (l[c] ? 'yes' : 'no') : l[c])));
  const requestRows = requests.results.map((r) => {
    let f = {};
    try { f = JSON.parse(r.fields); } catch { /* keep empty */ }
    return [r.id, r.created_at, r.status, f.organization ?? '', f.services ?? '', f.phone ?? '', f.email ?? '', f.website ?? '',
      f.submitter_name ?? '', f.submitter_contact ?? '', r.handled_note, r.handled_at, r.listing_id, r.fields];
  });
  return [
    { name: 'Listings', rows: [cols, ...listingRows] },
    { name: 'Change history', rows: [['listing_id', 'field', 'old_value', 'new_value', 'changed_by', 'changed_at'], ...history.results.map((h) => Object.values(h))] },
    { name: 'Provider requests', rows: [['id', 'received', 'status', 'organization', 'services', 'phone', 'email', 'website', 'submitter', 'submitter contact', 'handled note', 'handled at', 'listing id', 'all fields'], ...requestRows] },
  ];
}

// ---- Provider requests inbox ----

export async function listRequests(db, { limit, offset }) {
  const [page, count, events] = await db.batch([
    db.prepare(`SELECT id, fields, status, handled_note, handled_at, listing_id, email_sent, created_at
      FROM provider_requests ORDER BY status DESC, id DESC LIMIT ? OFFSET ?`).bind(limit, offset),
    db.prepare('SELECT COUNT(*) AS total FROM provider_requests'),
  ]);
  // The status constraint permits only New and Handled, in this index order.
  const requests = page.results.map((r) => {
    let fields = {};
    try { fields = JSON.parse(r.fields); } catch { /* keep empty */ }
    return { ...r, fields, email_sent: Boolean(r.email_sent) };
  });
  return { requests, total: count.results[0].total, limit, offset };
}

export async function markRequestHandled(db, id, rawNote) {
  if (!/^\d{1,10}$/.test(String(id))) throw new UserError(404, 'Request not found.');
  const note = checkedNote(rawNote);
  const res = await db.prepare("UPDATE provider_requests SET status = 'Handled', handled_note = ?, handled_at = ? WHERE id = ? AND status = 'New'")
    .bind(note, now(), Number(id)).run();
  if (res.meta.changes !== 1) throw new UserError(409, 'That request was not found or was already handled.');
}

// Only an explicit disposition removes a report from the queue.
function openListingReports(db) {
  const counts = REPORT_REASONS.map(([reason]) => `SUM(reason = '${reason}') AS ${reason}`);
  return db.prepare(`SELECT listing_id, COUNT(*) AS total, MAX(created_at) AS latest, ${counts.join(', ')}
    FROM listing_reports WHERE disposition = 'open' GROUP BY listing_id`);
}

export async function openReportsForListing(db, id) {
  return (await db.prepare(`SELECT id, reason, disposition, created_at FROM listing_reports
    WHERE listing_id = ? AND disposition = 'open' ORDER BY created_at DESC, id DESC`).bind(id).all()).results;
}

export function reportSummary(rows) {
  if (!rows.length) return null;
  const counts = Object.fromEntries(REPORT_REASONS.map(([reason]) => [reason, 0]));
  for (const row of rows) counts[row.reason]++;
  return { ...counts, total: rows.length, latest: rows[0].created_at };
}

// Active listings from the same organization (same address first), so the owner
// can see sibling or twin listings when editing one. Admin-only.
export async function siblingListings(db, existing) {
  const org = String(existing?.organization ?? '').trim().toLowerCase();
  if (!org) return [];
  const addr = String(existing?.address ?? '').trim().toLowerCase();
  const { results } = await db.prepare(
    `SELECT id, name, category, phone, hours, address, visibility FROM listings
     WHERE retired = 0 AND id != ? AND lower(trim(organization)) = ?
     ORDER BY name COLLATE NOCASE`,
  ).bind(existing.id, org).all();
  const sameAddr = (r) => Boolean(addr) && String(r.address ?? '').trim().toLowerCase() === addr;
  return results
    .sort((a, b) => (sameAddr(b) - sameAddr(a)) || a.name.localeCompare(b.name))
    .slice(0, 6);
}
