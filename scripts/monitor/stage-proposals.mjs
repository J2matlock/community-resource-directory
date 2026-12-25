import { MAX_JSON_BYTES } from '../../src/http.js';
import { RESEARCH_FIELDS, isHttpUrl, isRestrictedListing, privateTextHits } from '../../src/lib/listing-rules.js';
import { unsafeStoredText } from '../../src/validate.js';
import { candidate, dedupAndScore, safeRecord } from './dedup-and-score.mjs';
import { reconcileRecords } from './reconcile-records.mjs';
import { sha256 } from './safe-fetch.mjs';

const groups = ['observations', 'proposals', 'discoveries', 'events'];
function keyed(data) {
  const { idempotency_key, ...contents } = data;
  return { idempotency_key: 'monitor-' + sha256(JSON.stringify(contents)), ...contents };
}

function draftEvents(events, listings) {
  const known = new Map(listings.map(l => [l.id, l]));
  const drafts = new Map();
  for (const e of events) {
    if (!safeRecord(e) || isRestrictedListing(e) || (e.listing_id && isRestrictedListing(known.get(e.listing_id)))) continue;
    const { title, summary = '', county = '', location_text = '', url = '', starts_at, ends_at, expires_at } = e;
    if (![starts_at, ends_at, expires_at].every(Number.isSafeInteger)
        || starts_at < 0 || ends_at < starts_at || expires_at < ends_at || expires_at > 253402300799) continue;
    const fields = [title, summary, county, location_text, url];
    if (!fields.every((v, i) => typeof v === 'string' && v.length <= [200, 2000, 100, 500, 500][i])
      || !title.trim() || (url && !isHttpUrl(url))) continue;
    const text = fields.join(' ');
    if (unsafeStoredText(text, { anyShelter: true }) || privateTextHits(text).length) continue;
    const draft = { title, summary, county, location_text, url, starts_at, ends_at, expires_at };
    if (typeof e.external_id === 'string' && e.external_id) draft.external_id = e.external_id;
    if (e.listing_id) draft.listing_id = e.listing_id;
    drafts.set(JSON.stringify([title, county, starts_at, location_text]), draft);
  }
  return [...drafts.values()];
}

function completeUpgrade(p) {
  if (p.proposal_type !== 'https_upgrade') return true;
  const evidence = p.evidence ?? JSON.parse(p.evidence_json || 'null');
  return evidence?.tls_verified === true && evidence.content_matched === true
    && Number.isInteger(evidence.http_status) && evidence.http_status >= 200 && evidence.http_status < 300
    && typeof evidence.final_url === 'string' && isHttpUrl(evidence.final_url) && evidence.final_url.startsWith('https://')
    && typeof evidence.content_hash === 'string' && /^[0-9a-f]{64}$/i.test(evidence.content_hash);
}

function allowedFields(p) {
  const { fields } = p;
  if (fields === undefined) return p.proposal_type === 'closure_signal';
  if (!fields || typeof fields !== 'object') return false;
  const keys = Array.isArray(fields) ? fields.map(f => f?.field) : Object.keys(fields);
  return (keys.length > 0 || p.proposal_type === 'closure_signal') &&
    new Set(keys).size === keys.length && keys.every(key => RESEARCH_FIELDS.includes(key));
}

export function stageProposals({ listings = [], observations = [], proposals = [], candidates = [],
  events = [], region, started_at = new Date().toISOString(), finished_at = started_at }) {
  const sensitive = new Set(listings.filter(l => isRestrictedListing(l)).flatMap(l => [l.id, l.public_id]).filter(Boolean));
  const restricted = row => isRestrictedListing(row) || sensitive.has(row.listing_id);
  const records = candidates.filter(row => safeRecord(row) && !restricted(row))
    .map(row => candidate(row, region)).filter(Boolean);
  proposals = [...proposals, ...reconcileRecords(records, listings, { region, observed_at: finished_at })]
    .filter(p => safeRecord(p) && !restricted(p) && allowedFields(p) && completeUpgrade(p));
  // Only retain a heartbeat for sensitive listings. Free-form evidence can contain redirects too.
  observations = observations.map(o => {
    if (!o || !restricted(o)) return o;
    const origin = url => isHttpUrl(url) ? new URL(url).origin : '';
    return { source_kind: 'website', url: origin(o.url), final_url: origin(o.final_url),
      http_status: Number.isInteger(o.http_status) ? o.http_status : 0, verified_live: o.verified_live === true,
      content_hash: typeof o.content_hash === 'string' && /^[0-9a-f]{64}$/i.test(o.content_hash) ? o.content_hash : '' };
  }).filter(safeRecord);
  const discoveries = dedupAndScore(records, listings, region);
  return keyed({ source_kind: 'website', started_at, finished_at, observations, proposals,
    discoveries, events: draftEvents(events.filter(e => !restricted(e)), listings) });
}

// The admin route limits UTF-8 request bytes, including JSON punctuation.
// Each part can be imported independently or replayed in any order.
export function splitBundle(bundle) {
  if (Buffer.byteLength(JSON.stringify(bundle)) <= MAX_JSON_BYTES) return [bundle];
  const empty = () => ({ ...bundle, observations: [], proposals: [], discoveries: [], events: [] });
  const parts = [];
  let part = empty();
  const overhead = Buffer.byteLength(JSON.stringify(part));
  let bytes = overhead;
  for (const group of groups) for (const row of bundle[group]) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (size + overhead > MAX_JSON_BYTES) throw new Error('Single record exceeds admin import limit');
    if (bytes + size + Number(part[group].length > 0) > MAX_JSON_BYTES) {
      parts.push(keyed(part));
      part = empty();
      bytes = overhead;
    }
    bytes += size + Number(part[group].length > 0);
    part[group].push(row);
  }
  parts.push(keyed(part));
  return parts;
}
