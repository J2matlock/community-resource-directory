// All writes are owner-authenticated. Treat monitor output as untrusted data.
import { UserError, cleanText, unsafeStoredText, isDvListing, safeEventContent, decodeURIComponentSafe, hasResidualEncoding, isRealDate } from '../validate.js';
import {
  COUNTIES, AGE_GROUPS, COSTS, INTAKE_METHODS, ACCEPTING_STATUSES, SERVICE_MODES,
  isHttpUrl, privateTextHits, isDonationUrl, isRestrictedListing, RESEARCH_FIELDS,
} from '../lib/listing-rules.js';
import {
  AUTOMATION_COUNTS_SQL, applyChanges, createListing, getListing,
  nextTimestamp, parseRow, validatedChanges, LISTING_SELECT, todayLocal, ownerProtectedSql,
} from './admin.js';
import { revisionStatement } from './notice.js';

const SOURCE_KINDS = ['website', 'nys_socrata', 'oasas', 'hrsa', 'npi', 'local_feed', 'manual'];
const TYPES = ['https_upgrade', 'field_change', 'closure_signal', 'status_change', 'other'];
const RUN_ID = '(SELECT id FROM monitor_runs WHERE idempotency_key = ?)';
const AUTO = 'automation:tier1';
const MAX_JSON_FIELD_BYTES = 16 * 1024;

function requireValue(valid, message) {
  if (!valid) throw new UserError(422, message);
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(raw, max = 500, required = false) {
  const value = cleanText(raw, max);
  requireValue(value !== null && (!required || value), 'Missing or invalid text field.');
  return value;
}

function timestamp(raw, fallback) {
  if (raw === undefined) return fallback;
  requireValue(typeof raw === 'string' && Number.isFinite(Date.parse(raw)), 'Invalid timestamp.');
  return new Date(raw).toISOString();
}

function parsed(raw) {
  requireValue(typeof raw === 'string' && new TextEncoder().encode(raw).length <= MAX_JSON_FIELD_BYTES, 'Invalid or oversized JSON.');
  try { return JSON.parse(raw); } catch { throw new UserError(422, 'Invalid JSON value.'); }
}

function boundedJson(value) {
  let json;
  try { json = JSON.stringify(value); } catch { throw new UserError(422, 'Invalid monitor data.'); }
  requireValue(new TextEncoder().encode(json).length <= MAX_JSON_FIELD_BYTES, 'Monitor data exceeds 16 KiB.');
  return json;
}

// Inspect nested values, including bounded stringified JSON, \uXXXX escapes
// and URL-encoded text. Combine values so a DV reference and an address in
// separate fields are checked together.
const MAX_SCREEN_NODES = 2000;
const MAX_SCREEN_TEXT_BYTES = 256 * 1024;
const MAX_JSON_UNWRAP_DEPTH = 3;
const MAX_UNICODE_DECODE_PASSES = 3;
const encoder = new TextEncoder();

function decodeUnicodeEscapesSafe(s) {
  let cur = String(s ?? '');
  for (let i = 0; i < MAX_UNICODE_DECODE_PASSES && /\\u[\da-f]{4}/i.test(cur); i++) {
    const next = cur.replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function tryParseNestedJson(str) {
  const trimmed = str.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[' && trimmed[0] !== '"')) return null;
  if (encoder.encode(trimmed).length > MAX_JSON_FIELD_BYTES * 2) return null;
  try {
    const value = JSON.parse(trimmed);
    return (value !== null && (typeof value === 'object' || typeof value === 'string')) ? value : null;
  } catch {
    return null;
  }
}

function screen(item, listing) {
  const parts = [], keys = [];
  let nodes = 0;
  let totalBytes = 0;
  function pushText(target, value) {
    const s = cleanText(value, Infinity);
    if (!s) return;
    totalBytes += encoder.encode(s).length;
    requireValue(totalBytes <= MAX_SCREEN_TEXT_BYTES, 'Monitor data is too large to screen.');
    target.push(s);
  }
  function collect(value, depth = 0, jsonDepth = 0) {
    requireValue(depth <= 32, 'Monitor data is too deeply nested.');
    requireValue(++nodes <= MAX_SCREEN_NODES, 'Monitor data has too many fields.');
    if (typeof value === 'string') {
      const cleaned = cleanText(value, Infinity);
      if (cleaned === null || !cleaned) return;
      requireValue(!hasResidualEncoding(cleaned), 'Omit private details and sensitive locations.');
      const decodedUrl = decodeURIComponentSafe(cleaned);
      const decodedUni = decodeUnicodeEscapesSafe(decodedUrl);
      requireValue(!/\\u[\da-f]{4}/i.test(decodedUni) && !hasResidualEncoding(decodedUni),
        'Omit private details and sensitive locations.');
      const decodedUniUrl = decodeURIComponentSafe(decodedUni);
      pushText(parts, decodedUrl);
      if (decodedUni !== decodedUrl) pushText(parts, decodedUni);
      if (decodedUniUrl !== decodedUni && decodedUniUrl !== decodedUrl) pushText(parts, decodedUniUrl);
      const candidates = [...new Set([cleaned, decodedUni, decodedUniUrl])];
      for (const candidate of candidates) {
        const nested = tryParseNestedJson(candidate);
        if (nested !== null) {
          requireValue(jsonDepth < MAX_JSON_UNWRAP_DEPTH, 'Monitor data is too deeply nested.');
          collect(nested, depth + 1, jsonDepth + 1);
          break;
        }
      }
    } else if (typeof value === 'number') {
      pushText(parts, String(value));
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (!Array.isArray(value)) {
          requireValue(!hasResidualEncoding(key), 'Omit private details and sensitive locations.');
          const name = decodeURIComponentSafe(key);
          const nameUni = decodeUnicodeEscapesSafe(name);
          requireValue(!/\\u[\da-f]{4}/i.test(nameUni) && !hasResidualEncoding(nameUni),
            'Omit private details and sensitive locations.');
          const nameUniUrl = decodeURIComponentSafe(nameUni);
          pushText(keys, typeof child === 'number' ? name + ' ' + child : name);
          if (nameUni !== name) pushText(keys, typeof child === 'number' ? nameUni + ' ' + child : nameUni);
          if (nameUniUrl !== nameUni && nameUniUrl !== name) pushText(keys, typeof child === 'number' ? nameUniUrl + ' ' + child : nameUniUrl);
        }
        collect(child, depth + 1, jsonDepth);
      }
    }
  }
  collect(item);
  const text = [...parts, ...keys].join(' ');
  const dv = isDvListing(listing) || isDvListing(item) || isDvListing({ description: text });
  requireValue(!privateTextHits(text).length && !privateTextHits(text.replace(/[+_]/g, ' ')).length &&
    !unsafeStoredText(text, { dv, anyShelter: true }),
    'Omit private details and sensitive locations.');
  return dv;
}

function evidenceOf(item) {
  const evidence = item.evidence ?? (item.evidence_json ? parsed(item.evidence_json) : {});
  requireValue(record(evidence), 'Expected evidence object.');
  return evidence;
}

function healthy(status) {
  return Number.isInteger(status) && status >= 200 && status <= 299;
}

function safeUpgrade(oldUrl, newUrl, evidence) {
  if (typeof newUrl !== 'string' || !oldUrl.startsWith('http://') || !newUrl.startsWith('https://') ||
      newUrl.length > 500 || evidence.tls_verified !== true || evidence.content_matched !== true ||
      !healthy(evidence.http_status) || evidence.final_url !== newUrl ||
      typeof evidence.content_hash !== 'string' || !evidence.content_hash.trim()) return false;
  try {
    for (const url of [oldUrl, newUrl]) {
      if (!isHttpUrl(url) || /[\s\\]/.test(url) || isDonationUrl(url) || /^https?:\/\/[^/?#]*:\d*(?:[/?#]|$)/i.test(url)) return false;
    }
    const a = new URL(oldUrl), b = new URL(newUrl);
    return !a.port && !b.port && !isDonationUrl(a.href) && !isDonationUrl(b.href) &&
      a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search && a.hash === b.hash;
  } catch { return false; }
}

// Snapshot the actual listing values for review and undo. A monitor's claimed
// old value can disqualify an upgrade but never supplies the undo target.
function proposalFields(raw, listing, proposalType = 'field_change') {
  const entries = raw === undefined && proposalType === 'closure_signal' ? []
    : record(raw) ? Object.entries(raw).map(([field, value]) =>
      record(value) ? { ...value, field } : { field, value }) : raw;
  requireValue(Array.isArray(entries) && (entries.length > 0 || proposalType === 'closure_signal'), 'Expected proposed fields.');
  const seen = new Set();
  const values = [];
  const fields = entries.map((f) => {
    requireValue(record(f) && RESEARCH_FIELDS.includes(f.field) && !seen.has(f.field), 'Invalid or repeated proposal field.');
    seen.add(f.field);
    const value = f.new_json !== undefined ? parsed(f.new_json) : f.new_value ?? f.new ?? f.value;
    requireValue(value !== undefined && value !== null, 'Missing proposed value.');
    const old = f.old_json ? parsed(f.old_json) : f.old_value ?? f.old;
    values.push(old, value, listing[f.field]);
    return { field: f.field, old_json: boundedJson(listing[f.field]), new_json: boundedJson(value),
      stale: old !== undefined && old !== listing[f.field], reason: str(f.reason) };
  });
  return { fields, values };
}

function stageProposal(db, batch, key, { item, listing, fields, evidence, evidenceJson }) {
  const type = item.proposal_type ?? 'field_change';
  requireValue(TYPES.includes(type), 'Unknown proposal type.');
  const confidence = item.confidence ?? 0.5;
  requireValue(Number.isFinite(confidence), 'Invalid confidence.');
  // Start pending. Recheck protections in the write transaction, including
  // owner edits committed after the import read its listing snapshots.
  batch.push(
    db.prepare(`INSERT INTO resource_proposals
      (run_id, listing_id, proposal_type, tier, confidence, summary, evidence_json, base_listing_version)
      VALUES (${RUN_ID}, ?, ?, 'tier2_review', ?, ?, ?, ?)`)
      .bind(key, listing.id, type, confidence, str(item.summary, 2000), evidenceJson, listing.version),
  );
  if (fields.length) {
    batch.push(
      db.prepare(`INSERT INTO proposal_fields (proposal_id, field, old_json, new_json, reason, owner_conflict)
        SELECT p.id, j.value ->> 'field', j.value ->> 'old_json', j.value ->> 'new_json', j.value ->> 'reason',
          ${ownerProtectedSql('p.listing_id', "(j.value ->> 'field')")}
        FROM resource_proposals p, json_each(?) j WHERE p.id = (SELECT MAX(id) FROM resource_proposals)`)
        .bind(JSON.stringify(fields)),
    );
  }
  if (!fields.length) return;

  const [field] = fields;
  const next = parsed(field.new_json);
  if (type !== 'https_upgrade' || fields.length !== 1 || field.field !== 'website' || field.stale ||
      listing.visibility !== 'Public' || listing.retired || listing.is_sensitive !== 0 ||
      isRestrictedListing(listing) || isDvListing(listing) ||
      (item.base_listing_version !== undefined && item.base_listing_version !== listing.version) ||
      !safeUpgrade(listing.website, next, evidence)) return;

  // No other writer can interleave within a D1 batch. MAX(id) is the proposal
  // just staged. A missed UPDATE leaves it pending with no history or revision.
  const time = nextTimestamp(listing.updated_at);
  batch.push(
    db.prepare(`UPDATE listings SET website = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND version = ? AND website = ? AND visibility = 'Public' AND retired = 0 AND is_sensitive = 0
        AND id NOT LIKE 'h-%' AND (public_id IS NULL OR public_id NOT LIKE 'h-%')
        AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.name = listings.category
          AND EXISTS (SELECT 1 FROM json_each(c.behavior_flags) WHERE value = 'sensitive'))
        AND NOT ${ownerProtectedSql('listings.id', "'website'")}
        AND EXISTS (SELECT 1 FROM site_notice WHERE id = 1)`)
      .bind(next, time, listing.id, listing.version, listing.website),
    db.prepare(`INSERT INTO listing_history
      (listing_id, field, old_value, new_value, old_json, new_json, operation_id, proposal_id, changed_by, changed_at)
      SELECT ?, 'website', ?, ?, ?, ?, ?, (SELECT MAX(id) FROM resource_proposals), ?, ? WHERE changes() = 1`)
      .bind(listing.id, listing.website, next, field.old_json, field.new_json, crypto.randomUUID(), AUTO, time),
    db.prepare(`UPDATE resource_proposals SET tier = 'tier1_auto', status = 'auto_applied', applied_by = ?, applied_at = ?
      WHERE id = (SELECT MAX(id) FROM resource_proposals) AND changes() = 1`).bind(AUTO, time),
    revisionStatement(db, true),
  );
}

function checkObservation(item, listing, finished, now) {
  const evidence = evidenceOf(item);
  screen({ ...item, evidence, url: item.url || item.source_url || listing?.website }, listing);
  const status = item.http_status ?? evidence.http_status ?? 0;
  requireValue(Number.isInteger(status), 'Invalid HTTP status.');
  const verified = item.verified_live === true ||
    (item.verified_live === undefined && evidence.verified_live === true);
  const live = (healthy(status) || status === 304) && verified;
  const observed = new Date(Math.min(Date.parse(timestamp(item.observed_at, finished)), now)).toISOString();
  const evidenceJson = boundedJson({ ...evidence, verified_live: live });
  return { item, listing, observed, status, live, evidenceJson };
}

function observe(db, batch, key, kind, { item, listing, observed, status, live, evidenceJson }) {
  const finalUrl = str(item.final_url);
  const url = str(item.url || item.source_url || listing?.website || finalUrl);
  const hash = str(item.content_hash);
  const sourceKey = str(item.source_key || url);
  let source = 'NULL', args = [];
  if (item.source_id != null) {
    requireValue(Number.isSafeInteger(item.source_id), 'Invalid source ID.');
    source = '?';
    args = [item.source_id];
  } else if (sourceKey) {
    const sourceKind = item.source_kind ?? kind;
    requireValue(SOURCE_KINDS.includes(sourceKind), 'Unknown monitor source kind.');
    const domain = isHttpUrl(url) ? new URL(url).hostname : '';
    batch.push(db.prepare(`INSERT INTO monitor_sources (source_key, kind, name, url, domain)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(source_key) DO NOTHING`)
      .bind(sourceKey, sourceKind, str(item.source_name) || domain || sourceKey, url, domain));
    source = '(SELECT id FROM monitor_sources WHERE source_key = ?)';
    args = [sourceKey];
  }
  const canLive = live && (status !== 304 || args.length > 0);
  const hasBaseline = `EXISTS (SELECT 1 FROM monitor_sources WHERE id = ${source} AND last_success_at != '' AND last_hash != '')`;
  if (args.length) {
    // A 304 never seeds a baseline, never overwrites last_hash, and only succeeds after a verified baseline.
    const sourceOk = `(? AND (? != 304 OR (last_success_at != '' AND last_hash != '')))`;
    batch.push(db.prepare(`UPDATE monitor_sources SET
      last_checked_at = ?,
      last_status = CASE WHEN ${sourceOk} THEN 'success' ELSE 'failed' END,
      last_http_status = ?,
      last_hash = CASE WHEN (? AND ? != 304 AND ? != '') THEN ? ELSE last_hash END,
      last_success_at = CASE WHEN ${sourceOk} THEN ? ELSE last_success_at END,
      consecutive_failures = CASE WHEN ${sourceOk} THEN 0 ELSE consecutive_failures + 1 END,
      error_note = CASE WHEN ${sourceOk} THEN '' ELSE ? END
      WHERE id = ${source} AND (last_checked_at = '' OR julianday(last_checked_at) <= julianday(?))`)
      .bind(
        observed,
        Number(canLive), status,
        status,
        Number(canLive), status, hash, hash,
        Number(canLive), status, observed,
        Number(canLive), status,
        Number(canLive), status, str(item.error_note) || (status === 304 && canLive ? '304 without verified baseline.' : ''),
        ...args, observed,
      ));
    if (listing) batch.push(db.prepare(`INSERT OR IGNORE INTO monitor_source_links (source_id, listing_id)
      VALUES (${source}, ?)`).bind(...args, listing.id));
  }
  const obsEvidenceSql = status === 304 && live
    ? (args.length
      ? `json_set(?, '$.verified_live', CASE WHEN ${hasBaseline} THEN json('true') ELSE json('false') END)`
      : `json_set(?, '$.verified_live', json('false'))`)
    : '?';
  const obsEvidenceArgs = status === 304 && live && args.length ? [evidenceJson, ...args] : [evidenceJson];
  batch.push(db.prepare(`INSERT INTO monitor_observations
    (run_id, source_id, listing_id, kind, http_status, final_url, content_hash, evidence_json, observed_at)
    VALUES (${RUN_ID}, ${source}, ?, ?, ?, ?, ?, ${obsEvidenceSql}, ?)`)
    .bind(key, ...args, listing?.id ?? null, str(item.kind) || kind, status, finalUrl, hash,
      ...obsEvidenceArgs, observed));
  if (listing && canLive) {
    const guard = status === 304 ? ` AND ${hasBaseline}` : '';
    batch.push(db.prepare(`UPDATE listings SET last_monitored_at = ?
      WHERE id = ? AND (last_monitored_at = '' OR julianday(last_monitored_at) < julianday(?))${guard}`)
      .bind(observed, listing.id, observed, ...(status === 304 ? args : [])));
  }
  return canLive;
}

function discoveryStatement(db, key, kind, { item, payloadJson }) {
  const name = str(item.name, 200, true);
  const external = str(item.external_id);
  const source = str(item.source_kind) || kind;
  const dedup = str(item.dedup_key) || source + ':' + (external || name.toLowerCase());
  const score = item.score ?? 0;
  requireValue(Number.isFinite(score), 'Invalid discovery score.');
  return db.prepare(`INSERT INTO discovery_candidates
    (run_id, source_kind, external_id, dedup_key, name, category, county, phone, website, address, score, payload_json)
    SELECT ${RUN_ID}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM discovery_candidates WHERE status = 'pending'
      AND (dedup_key = ? OR (source_kind = ? AND external_id = ? AND external_id <> '')))`)
    .bind(key, source, external, dedup, name, str(item.category), str(item.county), str(item.phone),
      str(item.website), str(item.address), score, payloadJson, dedup, source, external);
}

export async function importBundle(db, body, who) {
  const key = str(body.idempotency_key, 500, true);
  const lookup = () => db.prepare('SELECT * FROM monitor_runs WHERE idempotency_key = ?').bind(key).first();
  const prior = await lookup();
  if (prior) return { ok: true, idempotent: true, run: prior };
  const { observations = [], proposals = [], discoveries = [], events = [] } = body;
  const kind = str(body.source_kind, 100, true);
  for (const group of [observations, proposals, discoveries, events]) {
    requireValue(Array.isArray(group) && group.every(record), 'Expected an array of objects.');
  }
  requireValue(body.proposal_fields === undefined, 'Supply fields inside each proposal.');
  const now = Date.now();
  const finished = timestamp(body.finished_at, new Date(now).toISOString());
  const started = timestamp(body.started_at, finished);
  requireValue(started <= finished, 'Invalid run interval.');
  const ids = [...new Set([...observations, ...proposals, ...events].map((i) => i.listing_id).filter(Boolean))];
  const rows = ids.length ? (await db.prepare(LISTING_SELECT + ' WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids)).all()).results : [];
  const listings = new Map(rows.map((r) => [r.id, parseRow(r)]));
  requireValue(ids.every((id) => listings.has(id)) && proposals.every((p) => listings.has(p.listing_id)), 'Unknown listing.');

  // The first eight hex digits of a UUID can resemble a Medicaid ID.
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  screen({ key: uuid.test(key) ? '' : key, kind });
  const checkedObservations = observations.map((item) => checkObservation(item, listings.get(item.listing_id), finished, now));
  const checkedProposals = proposals.map((item) => {
    const listing = listings.get(item.listing_id);
    requireValue(item.proposal_fields === undefined, 'Use fields for proposal changes.');
    const type = item.proposal_type ?? 'field_change';
    const { fields, values } = proposalFields(item.fields, listing, type);
    const evidence = evidenceOf(item);
    screen({ ...item, evidence, snapshots: values }, listing);
    return { item, listing, fields, evidence, evidenceJson: boundedJson(evidence) };
  });
  const sensitiveCategories = new Set(discoveries.length ? (await db.prepare(`SELECT name FROM categories
    WHERE EXISTS (SELECT 1 FROM json_each(behavior_flags) WHERE value = 'sensitive')`).all()).results.map((c) => c.name) : []);
  const checkedDiscoveries = discoveries.map((item) => {
    const payload = item.payload ?? (item.payload_json ? parsed(item.payload_json) : {});
    requireValue(!screen({ ...item, payload }) && !isDvListing(payload) && !sensitiveCategories.has(str(item.category)),
      'Sensitive discoveries cannot be imported.');
    return { item, payloadJson: boundedJson(payload) };
  });
  const checkedEvents = events.map((item) => {
    const listing = listings.get(item.listing_id);
    screen(item, listing);
    return validateEvent(item, listing);
  });

  // A concurrent replay hits the unique key before any side effects. A
  // malformed child rolls back the run itself, so a retry can still succeed.
  const batch = [db.prepare(`INSERT INTO monitor_runs
    (idempotency_key, source_kind, status, started_at, finished_at, checked_count, discovery_count, imported_by)
    VALUES (?, ?, 'running', ?, ?, ?, ?, ?)`).bind(key, kind, started, finished, observations.length, discoveries.length, who)];
  for (const observation of checkedObservations) observe(db, batch, key, kind, observation);
  for (const proposal of checkedProposals) stageProposal(db, batch, key, proposal);
  for (const discovery of checkedDiscoveries) batch.push(discoveryStatement(db, key, kind, discovery));
  for (const event of checkedEvents) batch.push(eventStatement(db, event));
  batch.push(db.prepare(`UPDATE monitor_runs SET
    error_count = (SELECT COUNT(*) FROM monitor_observations
      WHERE run_id = monitor_runs.id AND json_extract(evidence_json, '$.verified_live') != 1),
    status = CASE WHEN EXISTS (SELECT 1 FROM monitor_observations
      WHERE run_id = monitor_runs.id AND json_extract(evidence_json, '$.verified_live') != 1)
      THEN 'partial' ELSE 'success' END,
    discovery_count = (SELECT COUNT(*) FROM discovery_candidates WHERE run_id = monitor_runs.id),
    auto_applied_count = (SELECT COUNT(*) FROM resource_proposals WHERE run_id = monitor_runs.id AND status = 'auto_applied'),
    staged_count = (SELECT COUNT(*) FROM resource_proposals WHERE run_id = monitor_runs.id AND status = 'pending')
    WHERE idempotency_key = ? RETURNING *`).bind(key));
  try {
    const result = await db.batch(batch);
    return { ok: true, idempotent: false, run: result.at(-1).results[0] };
  } catch (err) {
    const run = await lookup();
    if (run) return { ok: true, idempotent: true, run };
    if (/FOREIGN KEY/i.test(err.message)) throw new UserError(422, 'Unknown source or listing.');
    throw err;
  }
}

export async function overview(db) {
  const [sources, runs, counts, domains] = await db.batch([
    db.prepare('SELECT * FROM monitor_sources ORDER BY domain, id'),
    db.prepare('SELECT * FROM monitor_runs ORDER BY id DESC LIMIT 25'),
    db.prepare(`SELECT ${AUTOMATION_COUNTS_SQL},
      (SELECT count(DISTINCT p.id) FROM resource_proposals p JOIN proposal_fields f ON f.proposal_id = p.id
        WHERE p.status = 'pending' AND (f.owner_conflict = 1 OR ${ownerProtectedSql('p.listing_id', 'f.field')})) AS owner_conflicts,
      (SELECT count(*) FROM resource_proposals WHERE status = 'auto_applied'
        AND unixepoch(applied_at) >= unixepoch('now', '-7 days')) AS recent_auto_applied,
      (SELECT count(*) FROM resource_events WHERE event_status = 'draft') AS draft_events,
      (SELECT count(*) FROM resource_events WHERE approved = 1 AND event_status = 'published'
        AND ends_at > unixepoch() AND expires_at > unixepoch()) AS active_events`),
    db.prepare(`SELECT domain, count(*) AS enabled_sources,
      count(*) FILTER (WHERE consecutive_failures > 0) AS failing_sources,
      max(last_checked_at) AS last_checked_at, max(last_success_at) AS last_success_at
      FROM monitor_sources WHERE enabled = 1 GROUP BY domain ORDER BY failing_sources DESC, domain`),
  ]);
  return { sources: sources.results, domains: domains.results, runs: runs.results, counts: counts.results[0] };
}

const QUEUES = {
  proposals: ['resource_proposals', 'status', ['pending', 'auto_applied', 'approved', 'rejected', 'reverted', 'superseded']],
  discoveries: ['discovery_candidates', 'status', ['pending', 'approved', 'dismissed', 'duplicate']],
  events: ['resource_events', 'event_status', ['draft', 'published', 'cancelled']],
};

// Include protections added since import, even when the stored snapshot
// didn't mark a conflict. The UPDATE repeats the check at commit time.
const FIELDS_SQL = `SELECT f.id, f.proposal_id, f.field, f.old_json, f.new_json, f.reason,
  (f.owner_conflict = 1 OR ${ownerProtectedSql('p.listing_id', 'f.field')}) AS owner_conflict
  FROM proposal_fields f JOIN resource_proposals p ON p.id = f.proposal_id`;

export async function queue(db, name, params, { limit, offset }) {
  const [table, column, statuses] = QUEUES[name];
  const status = params.get('status') ?? (name === 'events' ? 'all' : 'pending');
  const tier = params.get('tier') ?? 'all';
  const conditions = [], args = [];
  if (status !== 'all') {
    if (!statuses.includes(status)) throw new UserError(400, 'Invalid status.');
    conditions.push(column + ' = ?');
    args.push(status);
  }
  if (tier !== 'all') {
    if (name !== 'proposals' || !['tier1_auto', 'tier2_review'].includes(tier)) throw new UserError(400, 'Invalid tier.');
    conditions.push('tier = ?');
    args.push(tier);
  }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const page = `SELECT * FROM ${table}${where} ORDER BY id DESC LIMIT ? OFFSET ?`;
  const statements = [
    db.prepare(page).bind(...args, limit, offset),
    db.prepare(`SELECT count(*) AS total FROM ${table}${where}`).bind(...args),
  ];
  if (name === 'proposals') {
    statements.push(
      db.prepare(`${FIELDS_SQL} WHERE f.field <> 'private_notes' AND f.proposal_id IN (SELECT id FROM (${page})) ORDER BY f.id`).bind(...args, limit, offset),
      db.prepare(`${LISTING_SELECT} WHERE id IN (SELECT listing_id FROM (${page}))`).bind(...args, limit, offset),
    );
  }
  const [items, count, fields, listings] = await db.batch(statements);
  if (fields) {
    const current = new Map(listings.results.map((r) => [r.id, parseRow(r)]));
    const proposals = new Map();
    for (const p of items.results) {
      const listing = current.get(p.listing_id);
      Object.assign(p, { listing_name: listing.name, listing_version: listing.version, fields: [] });
      proposals.set(p.id, p);
    }
    for (const f of fields.results) {
      const p = proposals.get(f.proposal_id);
      p.fields.push({ ...f, current_value: current.get(p.listing_id)[f.field] });
    }
  }
  return { [name]: items.results, total: count.results[0].total, limit, offset };
}

function checkPending(result) {
  if (!result) throw new UserError(409, 'This item has already been reviewed.');
  return result;
}

export async function proposalAction(db, id, action, body, who) {
  if (action === 'reject') {
    const proposal = await db.prepare(`UPDATE resource_proposals SET status = 'rejected', applied_by = ?, applied_at = ?
      WHERE id = ? AND status = 'pending' RETURNING *`).bind(who, new Date().toISOString(), id).first();
    return { ok: true, proposal: checkPending(proposal) };
  }
  const undo = action === 'undo';
  const p = await db.prepare('SELECT * FROM resource_proposals WHERE id = ?').bind(id).first();
  if (!p) throw new UserError(404, 'Proposal not found.');
  if (undo ? p.status !== 'auto_applied' || p.tier !== 'tier1_auto' || p.proposal_type !== 'https_upgrade'
    : p.status !== 'pending') throw new UserError(409, 'Proposal is no longer eligible.');
  const listing = await getListing(db, p.listing_id);
  if (body.expected_listing_version !== undefined && listing.version !== body.expected_listing_version) {
    throw new UserError(409, 'Listing changed. Reload before reviewing.');
  }
  const { results } = await db.prepare(FIELDS_SQL + ' WHERE p.id = ?').bind(id).all();
  requireValue(results.every((f) => RESEARCH_FIELDS.includes(f.field)), 'Invalid proposal field.');
  let fields = results;
  if (!undo && body.field_ids !== undefined) {
    const ids = body.field_ids;
    requireValue(Array.isArray(ids) && ids.length > 0, 'Select proposed fields.');
    fields = results.filter((f) => ids.includes(f.id));
    requireValue(fields.length === ids.length, 'Invalid selection.');
  }
  const override = !undo && body.override_owner_conflict === true;
  if (!override && fields.some((f) => f.owner_conflict)) throw new UserError(409, 'This would overwrite an owner edit.');
  if (undo && (fields.length !== 1 || fields[0].field !== 'website' || listing.website !== parsed(fields[0].new_json))) {
    throw new UserError(409, 'Website has changed since the upgrade.');
  }
  const patch = {};
  for (const f of fields) {
    requireValue(RESEARCH_FIELDS.includes(f.field), 'Invalid proposal field.');
    patch[f.field] = parsed(undo ? f.old_json : f.new_json);
  }
  if (Object.hasOwn(patch, 'accepting_status') && patch.accepting_status !== listing.accepting_status &&
      !Object.hasOwn(patch, 'accepting_as_of')) {
    const asOfProtected = Boolean((await db.prepare(
      `SELECT ${ownerProtectedSql('listings.id', "'accepting_as_of'")} AS protected FROM listings WHERE id = ?`,
    ).bind(listing.id).first())?.protected);
    if (asOfProtected && (!override || body.field_ids !== undefined)) {
      throw new UserError(409, 'This would overwrite an owner edit (accepting_as_of).');
    }
    const today = todayLocal();
    let asOf = today;
    if (patch.accepting_status === 'unknown') {
      asOf = '';
    } else {
      let evidence = {};
      try { evidence = JSON.parse(p.evidence_json || '{}'); } catch { /* fall back to today */ }
      const observed = evidence?.observed_at;
      const day = typeof observed === 'string' && (/^\d{4}-\d{2}-\d{2}$/.test(observed) || Number.isFinite(Date.parse(observed)))
        ? observed.slice(0, 10) : '';
      if (isRealDate(day) && day <= today) asOf = day;
    }
    patch.accepting_as_of = asOf;
  }
  const changes = await validatedChanges(db, listing, patch);
  const saved = await applyChanges(db, listing, changes, who, {
    proposal: { id, status: p.status, selected: Object.keys(patch), override },
  });
  return { ok: true, listing: saved, proposal: await db.prepare('SELECT * FROM resource_proposals WHERE id = ?').bind(id).first() };
}

const DISCOVERY_PREFILL_STRINGS = [
  ['organization', 200],
  ['description', 4000],
  ['hours', 500],
  ['eligibility', 1000],
  ['medicaid_notes', 1000],
  ['transit_access', 500],
  ['what_to_bring', 1000],
  ['accessibility', 1000],
  ['location_type', 100],
  ['town', 80],
];

function pickPrefillList(raw, allowed, { max = 30, itemMax = 60 } = {}) {
  if (!Array.isArray(raw)) return [];
  const allowedSet = allowed ? new Set(allowed) : null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = cleanText(item, itemMax);
    if (!value) continue;
    if (allowedSet && !allowedSet.has(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

export function discoveryPrefill(rawPayload, allowedPlans = []) {
  let payload = rawPayload;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return {}; }
  }
  if (!record(payload)) return {};
  const out = {};
  for (const [key, max] of DISCOVERY_PREFILL_STRINGS) {
    if (!Object.hasOwn(payload, key)) continue;
    const value = cleanText(payload[key], max);
    if (value) out[key] = value;
  }
  const directCounties = pickPrefillList(
    Object.hasOwn(payload, 'serves_counties') ? payload.serves_counties : undefined,
    COUNTIES,
    { max: 30, itemMax: 60 },
  );
  const resolvedCounties = directCounties.length
    ? directCounties
    : pickPrefillList(
      Object.hasOwn(payload, 'service_counties') ? payload.service_counties : undefined,
      COUNTIES,
      { max: 30, itemMax: 60 },
    );
  if (resolvedCounties.length) out.serves_counties = resolvedCounties;
  const listSpecs = [
    ['age_groups', AGE_GROUPS, { max: 30, itemMax: 60 }],
    ['cost', COSTS, { max: 30, itemMax: 60 }],
    ['medicaid_plans', allowedPlans, { max: 30, itemMax: 80 }],
    ['intake_method', INTAKE_METHODS, { max: 30, itemMax: 60 }],
    ['service_modes', SERVICE_MODES, { max: 30, itemMax: 60 }],
    ['languages', null, { max: 30, itemMax: 60 }],
    ['tags', null, { max: 30, itemMax: 40 }],
  ];
  for (const [field, allowed, opts] of listSpecs) {
    if (!Object.hasOwn(payload, field)) continue;
    const values = pickPrefillList(payload[field], allowed, opts);
    if (values.length) out[field] = values;
  }
  const today = todayLocal();
  if (Object.hasOwn(payload, 'accepting_status') && typeof payload.accepting_status === 'string' &&
      ACCEPTING_STATUSES.includes(payload.accepting_status)) {
    out.accepting_status = payload.accepting_status;
    if (payload.accepting_status !== 'unknown' && Object.hasOwn(payload, 'accepting_as_of')) {
      const asOf = cleanText(payload.accepting_as_of, 10);
      if (asOf && isRealDate(asOf) && asOf <= today) out.accepting_as_of = asOf;
    }
  }
  if (Object.hasOwn(payload, 'sources') && Array.isArray(payload.sources)) {
    const sources = [];
    const seenUrls = new Set();
    for (const item of payload.sources) {
      if (!record(item)) continue;
      const url = cleanText(item.url, 500);
      if (!url || !/^https:\/\//i.test(url)) continue;
      let parsedUrl = null;
      try { parsedUrl = new URL(url); } catch { parsedUrl = null; }
      if (!parsedUrl || parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.href.length > 500) continue;
      if (seenUrls.has(parsedUrl.href)) continue;
      seenUrls.add(parsedUrl.href);
      const label = cleanText(item.label, 120) || '';
      const rawSeen = cleanText(item.seen, 10) || '';
      const seen = rawSeen && isRealDate(rawSeen) && rawSeen <= today ? rawSeen : '';
      sources.push({ url: parsedUrl.href, label, seen });
      if (sources.length >= 3) break;
    }
    if (sources.length) out.sources = sources;
  }
  return out;
}

export async function decideDiscovery(db, id, body, who) {
  const { action, listing_patch: patch = {} } = body;
  requireValue(['approve', 'dismiss', 'duplicate'].includes(action), 'Invalid decision.');
  if (action !== 'approve') {
    const discovery = await db.prepare(`UPDATE discovery_candidates SET status = ?, reviewed_by = ?, reviewed_at = ?
      WHERE id = ? AND status = 'pending' RETURNING *`)
      .bind(action === 'dismiss' ? 'dismissed' : 'duplicate', who, new Date().toISOString(), id).first();
    return { ok: true, discovery: checkPending(discovery) };
  }
  const candidate = await db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').bind(id).first();
  if (!candidate) throw new UserError(404, 'Discovery not found.');
  checkPending(candidate.status === 'pending');
  requireValue(record(patch), 'Expected a listing patch.');
  const allowedPlans = (await db.prepare('SELECT name FROM medicaid_plans').all()).results.map((r) => r.name);
  const prefill = discoveryPrefill(candidate.payload_json, allowedPlans);
  const { name, category, address, phone, website, county } = candidate;
  const serves_counties = prefill.serves_counties?.length ? prefill.serves_counties : (county ? [county] : []);
  const listing = await createListing(db, {
    ...prefill,
    name, category, address, phone, website,
    serves_counties,
    visibility: 'Internal',
    ...patch,
  }, who, candidate);
  return { ok: true, listing, discovery: await db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').bind(id).first() };
}

function checkTimes({ starts_at, ends_at, expires_at }) {
  requireValue([starts_at, ends_at, expires_at].every((t) => Number.isSafeInteger(t) && t >= 0 && t <= 253402300799)
    && starts_at <= ends_at && ends_at <= expires_at, 'Use ordered UTC epoch seconds for start, end and expiry.');
}

function validateEvent(item, listing) {
  checkTimes(item);
  requireValue(!item.listing_id || listing, 'Unknown listing.');
  const title = str(item.title, 200, true), summary = str(item.summary, 2000);
  const county = str(item.county, 100), location = str(item.location_text), url = str(item.url);
  const event = { title, summary, county, location_text: location, url };
  requireValue(safeEventContent(event, isDvListing(listing)), 'Omit invalid links, private details and sensitive locations.');
  return { ...event, listing_id: listing?.id ?? null, starts_at: item.starts_at, ends_at: item.ends_at, expires_at: item.expires_at };
}

function eventStatement(db, item) {
  const { title, summary, county, location_text: location, url } = item;
  return db.prepare(`INSERT INTO resource_events
    (listing_id, title, summary, county, location_text, url, starts_at, ends_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(item.listing_id, title, summary, county, location, url, item.starts_at, item.ends_at, item.expires_at);
}

export async function createEvent(db, body) {
  const listing = body.listing_id ? await getListing(db, str(body.listing_id)) : null;
  const result = await eventStatement(db, validateEvent(body, listing)).run();
  return { ok: true, event: await db.prepare('SELECT * FROM resource_events WHERE id = ?').bind(result.meta.last_row_id).first() };
}

export async function eventStatus(db, id, body, who) {
  const action = body.action ?? body.event_status ?? body.status;
  const publish = ['publish', 'published'].includes(action);
  const cancel = ['cancel', 'cancelled'].includes(action);
  requireValue(publish || cancel || ['approve', 'approved'].includes(action), 'Invalid event action.');
  const event = await db.prepare('SELECT * FROM resource_events WHERE id = ?').bind(id).first();
  if (!event) throw new UserError(404, 'Event not found.');
  if ((body.expected_status !== undefined && body.expected_status !== event.event_status) ||
      event.event_status === 'cancelled' || (!cancel && event.event_status !== 'draft')) {
    throw new UserError(409, 'Event status changed. Reload before reviewing.');
  }
  let guard = '';
  const params = [];
  const l = !cancel && event.listing_id ? await getListing(db, event.listing_id) : null;
  if (!cancel) {
    validateEvent(event, l);
    guard = ` AND title = ? AND summary = ? AND county = ? AND location_text = ? AND url = ?
      AND starts_at = ? AND ends_at = ? AND expires_at = ?`;
    params.push(event.title, event.summary, event.county, event.location_text, event.url,
      event.starts_at, event.ends_at, event.expires_at);
  }
  if (publish) {
    const now = Math.floor(Date.now() / 1000);
    requireValue(event.ends_at > now && event.expires_at > now, 'This event has ended or expired.');
    guard += ' AND ends_at > unixepoch() AND expires_at > unixepoch()';
  }
  if (publish && event.listing_id) {
    requireValue(l && l.visibility === 'Public' && !l.retired && !isDvListing(l), 'This listing cannot publish events.');
    guard += ` AND EXISTS (SELECT 1 FROM listings WHERE id = resource_events.listing_id
      AND visibility = 'Public' AND retired = 0 AND is_sensitive = 0 AND version = ?
      AND NOT EXISTS (SELECT 1 FROM categories c, json_each(c.behavior_flags) j
        WHERE c.name = listings.category AND j.value = 'sensitive'))`;
    params.push(l.version);
  }
  const status = cancel ? 'cancelled' : publish ? 'published' : 'draft';
  const [updated] = await db.batch([
    db.prepare(`UPDATE resource_events SET approved = ?, event_status = ?, approved_by = ?, approved_at = ?
      WHERE id = ? AND listing_id IS ? AND event_status = ?${guard} RETURNING *`)
      .bind(cancel ? 0 : 1, status, cancel ? event.approved_by : who, cancel ? event.approved_at : new Date().toISOString(),
        id, event.listing_id, event.event_status, ...params),
    revisionStatement(db, true),
  ]);
  if (!updated.results.length) throw new UserError(409, 'Event or listing changed.');
  return { ok: true, event: updated.results[0] };
}
