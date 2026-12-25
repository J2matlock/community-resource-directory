import { isHttpUrl } from '../../src/lib/listing-rules.js';
import { classifyPage } from './classify-page.mjs';
import { normalizeDomain, safeRecord } from './dedup-and-score.mjs';
import { safeFetch, visibleText } from './safe-fetch.mjs';

const keyFor = (url, type) => (type || 'website') + ':' + new URL(url).href.split('#')[0];

// Bundle parts can be supplied in any order. A failed check never replaces a
// known good baseline. Only use validators for the exact URL they describe.
export function previousBaselines(previous = []) {
  const index = new Map();
  for (const part of [previous].flat()) {
    for (const row of part?.observations || [part]) {
      if (!isHttpUrl(row?.url) || !safeRecord(row) || row.verified_live === false ||
          (row.http_status != null && row.http_status !== 304 && !(row.http_status >= 200 && row.http_status < 300)) ||
          (row.page_kind && !['healthy', 'not_modified'].includes(row.page_kind)) ||
          (row.source_kind && row.source_kind !== 'website') || row.kind === 'content_issue') continue;
      const key = keyFor(row.url, row.content_kind);
      const time = Date.parse(row.observed_at || part.finished_at || part.started_at) || 0;
      if (!index.has(key) || index.get(key).time <= time) index.set(key, { time, row });
    }
  }
  return (url, type) => index.get(keyFor(url, type))?.row;
}

const validator = value => typeof value === 'string' && /^[\x20-\x7e]{1,500}$/.test(value)
  && safeRecord({ value }) ? value : '';

export function conditionalHeaders(previous) {
  if (!previous || (previous.final_url && (!isHttpUrl(previous.final_url) ||
      new URL(previous.url).origin !== new URL(previous.final_url).origin))) return {};
  return { ifNoneMatch: validator(previous.etag), ifModifiedSince: validator(previous.last_modified) };
}

// Return the evidence carried by a healthy response. Never treat an unsolicited
// 304, or one from a different destination, as proof the old page is live.
export function pageFingerprint(page, previous) {
  if (page.notModified) {
    const { ifNoneMatch, ifModifiedSince } = conditionalHeaders(previous);
    if (!(ifNoneMatch || ifModifiedSince) || !/^[a-f0-9]{64}$/i.test(previous.content_hash) ||
        keyFor(previous.final_url || previous.url) !== keyFor(page.finalUrl) ||
        page.chain.some(h => new URL(h.to).origin !== new URL(previous.url).origin)) return;
  }
  const prior = page.notModified ? previous : {};
  return {
    content_hash: page.contentHash || prior.content_hash || '',
    semantic_hash: page.semanticHash || prior.semantic_hash || '',
    raw_sha256: page.rawSha256 || prior.raw_sha256 || '',
    etag: validator(page.etag) || validator(prior.etag),
    last_modified: validator(page.lastModified) || validator(prior.last_modified),
  };
}

export function changedSignals(current, previous, facts = false) {
  if (!previous) return [];
  const keys = [previous.semantic_hash && current.semantic_hash ? 'semantic_hash' : 'content_hash'];
  if (facts) keys.push('etag', 'last_modified', 'raw_sha256');
  return keys.filter(k => previous[k] && current[k] && previous[k] !== current[k]);
}

const ended = /\b(?:(?:campaign|fundraiser|fundraising page|event|drive|wish ?list|giving page) (?:has |is |was )?(?:now )?(?:ended|over|closed|expired|no longer (?:active|available|accepting donations))|(?:donations|contributions|registrations?) (?:are )?(?:closed|no longer (?:accepted|being accepted))|no longer accepting (?:donations|contributions))\b/i;
const related = (a, b) => a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
function issueFor(item, page, kind, pdf, revalidated) {
  if (kind === 'domain_change') return 'domain_mismatch';
  if (kind !== 'healthy' && !pdf && !revalidated) return kind;
  if (item.content_kind === 'help') {
    if (ended.test(visibleText(page.body))) return 'campaign_ended';
    if (item.expected_domain && !related(item.expected_domain, normalizeDomain(page.finalUrl))) return 'domain_mismatch';
  }
}

function observation(item, page, previous, observed_at) {
  const { content_kind, content_id, field, source_key, url } = item;
  const result = { source_kind: 'website', source_key, content_kind, content_id, field, url,
    observed_at, http_status: page?.status || 0, verified_live: false, content_hash: '', final_url: '' };
  let issue = 'unreachable', changes = [];
  if (page) {
    if (page.finalUrl.length <= 500 && safeRecord({ url: page.finalUrl })) result.final_url = page.finalUrl;
    const { kind } = classifyPage({ ...page, originalUrl: url });
    const pdf = content_kind === 'facts' && kind === 'unsupported_content' &&
      (/^application\/pdf\b/i.test(page.contentType) || page.body.startsWith('%PDF-')) &&
      page.body.length > 0 && !/^\s*</.test(page.body);
    const hashes = pageFingerprint(page, previous);
    issue = issueFor(item, page, kind, pdf, kind === 'not_modified' && Boolean(hashes));
    if (!issue) {
      Object.assign(result, hashes, { verified_live: true });
      if (pdf || (page.notModified && previous.pdf)) {
        result.pdf = true;
        result.content_hash = hashes.raw_sha256;
      }
      if (!page.notModified) changes = changedSignals(result, previous, content_kind === 'facts');
    }
  }
  if (issue) {
    result.issue = issue;
    result.error_note = 'Public content link needs review.';
  }
  result.kind = issue ? 'content_issue' : changes.length ? 'content_changed' : 'content_checked';
  result.evidence_json = JSON.stringify({ observed_at, content_kind, content_id, field,
    ...(issue ? { signal: issue } : { signals: changes, raw_sha256: result.raw_sha256,
      semantic_hash: result.semantic_hash, etag: result.etag, last_modified: result.last_modified }) });
  return result;
}

// Group by source so several facts referring to a single PDF cost one fetch.
// Only fingerprints and a reference to public content leave this function.
export async function monitorContent(inventory, options = {}) {
  const observations = [];
  const baseline = previousBaselines(options.previous);
  const groups = new Map();
  for (const item of inventory) {
    if (!safeRecord(item) || !isHttpUrl(item.url)) continue;
    const key = keyFor(item.url, item.content_kind);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const group of groups.values()) {
    const { url, content_kind } = group[0];
    const previous = baseline(url, content_kind);
    let page;
    try {
      page = await safeFetch(url, { maxBytes: content_kind === 'facts' ? 16 * 1024 * 1024 : undefined,
        ...options, ...conditionalHeaders(previous) });
    } catch { /* A single unreachable source should not prevent other checks. */ }
    const observed_at = new Date().toISOString();
    for (const item of group) observations.push(observation(item, page, previous, observed_at));
  }
  return { observations: observations.filter(safeRecord) };
}
