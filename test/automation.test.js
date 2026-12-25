import { beforeEach, describe, expect, it } from 'vitest';
import { REGION } from '../src/region.js';
import { getRecheckData, todayLocal } from '../src/db/admin.js';
import { getPublicListing } from '../src/db/public.js';
import { isRestrictedListing, RESEARCH_FIELDS } from '../src/lib/listing-rules.js';
import { env } from 'cloudflare:test';
import { call, countRows, interceptListingWrite, OWNER, resetDb, token } from './helpers.js';

const listing_id = 'sample-food-pantry';
const path = '/api/admin/listings/' + listing_id;
const api = '/api/admin/automation/';
const oldUrl = 'http://example.org/help?q=1';
const newUrl = 'https://example.org/help?q=1';
const evidence = { tls_verified: true, content_matched: true, http_status: 200, final_url: newUrl, content_hash: 'abc' };
const upgrade = (url = newUrl, extra = {}) => ({
  listing_id, proposal_type: 'https_upgrade', fields: [{ field: 'website', new_value: url }], evidence: { ...evidence, final_url: url }, ...extra,
});
const bundle = (extra = {}) => ({
  source_kind: 'website', idempotency_key: crypto.randomUUID(), actor: 'fake',
  started_at: '2026-01-11T10:00:00Z', finished_at: '2026-01-11T11:00:00Z', ...extra,
});
let as;
async function request(url, body, status = 200, method = body === undefined ? 'GET' : 'POST') {
  const r = await call(url, { method, as, body });
  const data = await r.json();
  expect(r.status, url + ' ' + JSON.stringify(data)).toBe(status);
  return data;
}
const get = (route) => request(api + route);
const post = (route, body = {}, status) => request(api + route, body, status);
const patch = (fields, expected_version = 1, status) => request(path, { expected_version, ...fields }, status, 'PATCH');
const ingest = (extra) => post('import', bundle(extra));
const revision = async () => (await env.DB.prepare('SELECT public_revision FROM site_notice').first()).public_revision;
const publicData = async () => (await call('/api/listings', { sitePublic: true })).json();

describe('Access fields and automation', () => {
  beforeEach(async () => {
    await resetDb();
    as = await token();
    await env.DB.prepare('UPDATE listings SET website = ? WHERE id = ?').bind(oldUrl, listing_id).run();
  });

  it('deduplicates public arrays, validates vocabulary, dates and DV safety, and keeps internal identifiers private', async () => {
    const fields = {
      intake_method: ['walk_in', 'phone'], service_modes: ['telehealth'], languages: ['English'],
      accepting_status: 'waitlist', accepting_as_of: '2025-01-01', accessibility: 'Ramp',
      transit_access: 'Bus', what_to_bring: 'Photo ID', location_type: 'office',
    };
    const { listing } = await patch({ ...fields, intake_method: [...fields.intake_method, 'phone'],
      service_modes: ['telehealth', 'telehealth'], languages: ['English', 'english'], organization_key: 'private-id' });
    expect(listing).toMatchObject({ ...fields, organization_key: 'private-id' });
    const row = (await publicData()).listings.find((l) => l.id === listing_id);
    expect(row).toMatchObject(fields);
    expect(row).not.toHaveProperty('organization_key');
    expect(row).not.toHaveProperty('last_monitored_at');
    const invalid = await patch({ intake_method: ['drive'], service_modes: 'phone', languages: [1],
      accepting_as_of: '2025-02-29', accepting_status: 'yes', location_type: [], organization_key: {} }, 2, 422);
    expect(Object.keys(invalid.errors)).toHaveLength(7);
    const dv = await patch({ is_sensitive: 1, confirm_office_address: true, transit_access: '12 Elm Street',
      what_to_bring: '88 maple ave', accessibility: '1092 state route 9' }, 2, 422);
    for (const key of ['transit_access', 'what_to_bring', 'accessibility']) expect(dv.errors[key]).toBeTruthy();
  });

  it('applies one verified upgrade once, records audit values and reverts only once', async () => {
    const input = bundle({ proposals: [upgrade(newUrl, { tier: 'tier2_review', auto_apply: false })] });
    const { run } = await post('import', input);
    expect(run).toMatchObject({ auto_applied_count: 1, staged_count: 0, imported_by: OWNER });
    expect(await post('import', input)).toMatchObject({ ok: true, idempotent: true, run });
    const { proposals: [proposal], total } = await get('proposals?status=auto_applied&tier=tier1_auto&limit=1');
    expect(total).toBe(1);
    expect(proposal.fields[0]).toMatchObject({ current_value: newUrl, owner_conflict: 0 });
    const detail = await request(path);
    expect(detail.listing).toMatchObject({ version: 2, website: newUrl });
    expect(detail.history).toHaveLength(1);
    expect(detail.history[0]).toMatchObject({ proposal_id: proposal.id, old_json: JSON.stringify(oldUrl),
      new_json: JSON.stringify(newUrl), changed_by: 'automation:tier1' });
    expect(await revision()).toBe(2);
    expect((await get('overview')).counts.recent_auto_applied).toBe(1);
    const url = 'proposals/' + proposal.id + '/undo';
    await post(url, { expected_listing_version: 1 }, 409);
    const result = await post(url, { expected_listing_version: 2 });
    expect(result.listing).toMatchObject({ version: 3, website: oldUrl });
    expect(result.proposal).toMatchObject({ status: 'reverted', reverted_by: OWNER });
    expect((await request(path)).history[0]).toMatchObject({ proposal_id: proposal.id, changed_by: OWNER });
    await post(url, {}, 409);
    expect(await revision()).toBe(3);
    expect(await env.DB.prepare("SELECT reason FROM field_protections WHERE field='website'").first())
      .toMatchObject({ reason: 'owner_undo' });
    expect((await ingest({ proposals: [upgrade()] })).run.auto_applied_count).toBe(0);
  });

  it('does not confuse an opaque run UUID with a Medicaid ID', async () => {
    const result = await ingest({ idempotency_key: 'ab12345c-0000-4000-a000-012345678901' });
    expect(result.run.status).toBe('success');
  });

  it('rolls back a failed batch including the run key, then permits a clean retry', async () => {
    const data = bundle({ proposals: [upgrade()], discoveries: [{ name: 'Test clinic', category: 'Dental' }] });
    const DB = interceptListingWrite((statements) => env.DB.batch([
      ...statements, env.DB.prepare('UPDATE listings SET version = 0 WHERE id = ?').bind(listing_id),
    ]));
    const failed = await call(api + 'import', { method: 'POST', body: data, as, envExtra: { DB } });
    expect(failed.status).toBe(500);
    for (const table of ['monitor_runs', 'resource_proposals', 'proposal_fields', 'listing_history', 'discovery_candidates']) {
      expect(await countRows(table)).toBe(0);
    }
    expect((await request(path)).listing).toMatchObject({ website: oldUrl, version: 1 });
    expect(await revision()).toBe(1);
    expect((await post('import', data)).run.auto_applied_count).toBe(1);
  });

  it('never undoes a later website edit, even with conflict override', async () => {
    await ingest({ proposals: [upgrade()] });
    const { proposals: [p] } = await get('proposals?status=all');
    await patch({ website: 'https://other.example.org' }, 2);
    await post('proposals/' + p.id + '/undo', { override_owner_conflict: true }, 409);
    expect((await request(path)).listing.website).toBe('https://other.example.org');
  });

  it('stages unsafe and forged upgrades and keeps proposal fields attached to the correct parent', async () => {
    const proposals = [
      upgrade('https://other.example.org/help?q=1'), upgrade('https://example.org/other?q=1'),
      upgrade('https://example.org/help?q=2'), upgrade('https://example.org:8443/help?q=1'),
      upgrade('https://user@example.org/help?q=1'), upgrade(newUrl, { evidence: { ...evidence, tls_verified: 1 } }),
      upgrade(newUrl, { evidence: { ...evidence, content_matched: false } }),
      upgrade(newUrl, { evidence: { ...evidence, http_status: 300 } }),
      upgrade(newUrl, { evidence: { ...evidence, final_url: undefined } }),
      upgrade(newUrl, { evidence: { ...evidence, content_hash: '  ' } }),
      upgrade('https://example.org:443/help?q=1'),
      upgrade(newUrl, { evidence: { ...evidence, final_url: 'https://other.example.org' } }),
      upgrade(newUrl, { fields: { website: newUrl, hours: 'Later' } }),
      upgrade(newUrl, { proposal_type: 'field_change' }),
    ].map((p) => ({ ...p, actor: 'fake', tier: 'tier1_auto', auto_apply: true, approved: true, status: 'auto_applied' }));
    const { run } = await ingest({ proposals });
    expect(run).toMatchObject({ staged_count: proposals.length, auto_applied_count: 0 });
    const page = await get('proposals?tier=tier2_review&limit=1&offset=1');
    expect(page.total).toBe(proposals.length);
    expect(page.proposals[0].fields).toHaveLength(2);
    expect(await countRows('listing_history')).toBe(0);
    expect(await revision()).toBe(1);
  });

  it('keeps donation, sensitive (including inferred DV), retired and protected upgrades pending', async () => {
    for (const tail of ['/donate', '/GiveButter', '/%64onate', '/GoFundMe', '/giving', '/%2564onate', '/?action=donate']) {
      await env.DB.prepare('UPDATE listings SET website = ? WHERE id = ?').bind('http://example.org' + tail, listing_id).run();
      expect((await ingest({ proposals: [upgrade('https://example.org' + tail)] })).run.staged_count).toBe(1);
    }
    await env.DB.prepare("UPDATE listings SET website='http://www.donate.example.org/' WHERE id=?").bind(listing_id).run();
    expect((await ingest({ proposals: [upgrade('https://www.donate.example.org/')] })).run.staged_count).toBe(1);
    await env.DB.prepare(`UPDATE listings SET website = ?, is_sensitive = (id = 'sample-dental-clinic'),
      description = CASE WHEN id = 'sample-legal-help' THEN 'DV services' ELSE description END`).bind(oldUrl).run();
    await patch({ website: 'http://example.org/new' });
    const proposals = ['sample-dental-clinic', 'sample-legal-help', 'sample-retired-shelter', 'sample-internal-contacts'].map((id) => upgrade(newUrl, { listing_id: id }));
    proposals.push(upgrade('https://example.org/new'));
    expect((await ingest({ proposals })).run.staged_count).toBe(5);
    expect((await get('proposals')).proposals[0].fields[0].owner_conflict).toBe(1);
    expect(await revision()).toBe(2);
  });

  it('rechecks protections inside the import batch if an owner edits between read and write', async () => {
    const DB = interceptListingWrite(async (statements) => {
      await patch({ website: 'https://owner.example.org' });
      return env.DB.batch(statements);
    });
    const res = await call(api + 'import', { method: 'POST', body: bundle({ proposals: [upgrade()] }), as, envExtra: { DB } });
    expect((await res.json()).run).toMatchObject({ staged_count: 1, auto_applied_count: 0 });
    expect((await request(path)).listing.website).toBe('https://owner.example.org');
    expect((await get('proposals')).proposals[0].fields[0].owner_conflict).toBe(1);
  });

  it('keeps live monitoring separate from verification and tracks failing sources', async () => {
    const o = { listing_id, source_key: 'pantry', verified_live: true, http_status: 204 };
    const { run } = await ingest({ observations: [o] });
    await ingest({ observations: [{ ...o, http_status: 503 }, { ...o, verified_live: false }] });
    const { listing } = await request(path);
    expect(listing).toMatchObject({ last_monitored_at: run.finished_at, last_verified: '2026-01-15', last_checked_online: '', version: 1 });
    const health = await get('overview');
    expect(health.domains[0]).toMatchObject({ domain: 'example.org', enabled_sources: 1, failing_sources: 1 });
    expect(health.sources[0]).toMatchObject({ last_success_at: run.finished_at, consecutive_failures: 2 });
    expect((await request('/api/admin/health')).counts).toMatchObject({ failing_sources: 1, pending_proposals: 0, pending_discoveries: 0 });
    expect(await revision()).toBe(1);
  });

  it('protects call edits, persists review and verification history and requires explicit conflict override', async () => {
    const review = await env.DB.prepare(`INSERT INTO review_items (listing_id, key, title, kind)
      VALUES (?, 'question', 'Hours?', 'call') RETURNING id`).bind(listing_id).first();
    await request(path + '/call-session', { expected_version: 1, outcome: 'changed', changes: { hours: 'Morning' },
      review_answers: [{ id: review.id, status: 'done', note: 'Answered' }] });
    expect((await request(path)).verification_events[0]).toMatchObject({ actor: OWNER, outcome: 'changed' });
    expect((await request('/api/admin/review')).history[0]).toMatchObject({ review_item_id: review.id, actor: OWNER });
    expect(await env.DB.prepare("SELECT * FROM field_protections WHERE field = 'hours'").first())
      .toMatchObject({ protected_by: OWNER, reason: 'owner_edit' });
    await ingest({ proposals: [{ listing_id, fields: { hours: 'Evening', phone: '5185550102' } }] });
    const { proposals: [p] } = await get('proposals');
    expect(p.fields[0].owner_conflict).toBe(1);
    expect((await get('overview')).counts.owner_conflicts).toBe(1);
    const url = 'proposals/' + p.id + '/approve';
    await post(url, {}, 409);
    await post(url, { override_owner_conflict: true, expected_listing_version: 1 }, 409);
    const result = await post(url, { override_owner_conflict: true, expected_listing_version: 2, field_ids: [p.fields[0].id] });
    expect(result.listing).toMatchObject({ hours: 'Evening', phone: '(518) 555-0101', version: 3 });
    expect(result.proposal).toMatchObject({ status: 'approved', applied_by: OWNER });
    expect((await request(path)).history[0].proposal_id).toBe(p.id);
    await post(url, {}, 409);
  });

  it('allows an unprotected subset, rejects unrelated field IDs and validates DV proposals before applying', async () => {
    await patch({ hours: 'Owner hours' });
    await post('import', bundle({ proposals: [
      { listing_id, fields: { organization: 'DV support', transit_access: '1 Example Street' } },
    ] }), 422);
    await ingest({ proposals: [{ listing_id, fields: { hours: 'Replacement', languages: ['English', 'Spanish', 'English'] } }] });
    const { proposals: [safe] } = await get('proposals');
    const url = 'proposals/' + safe.id + '/approve';
    await post(url, { field_ids: [-1] }, 422);
    const result = await post(url, { field_ids: [safe.fields.find((f) => f.field === 'languages').id] });
    expect(result.listing).toMatchObject({ hours: 'Owner hours', languages: ['English', 'Spanish'] });
    expect((await get('proposals')).total).toBe(0);
    expect(await revision()).toBe(3);
  });

  it('checks protections added later and validates the merged listing before approval', async () => {
    await ingest({ proposals: [{ listing_id, fields: { hours: 'Late', service_modes: ['invalid'] } }] });
    await patch({ hours: 'Early' });
    const { proposals: [p] } = await get('proposals');
    const route = 'proposals/' + p.id;
    await post(route + '/approve', {}, 409);
    await post(route + '/approve', { override_owner_conflict: true }, 422);
    expect((await post(route + '/reject')).proposal).toMatchObject({ status: 'rejected', applied_by: OWNER });
    expect((await request(path)).listing.hours).toBe('Early');
    expect(await revision()).toBe(2);
  });

  it('creates discoveries only on validated approval and links external IDs atomically', async () => {
    const d = { name: 'New program', category: 'Food', external_id: '123', approved: true, status: 'approved' };
    await ingest({ discoveries: [d, { ...d, external_id: '456', name: 'Another' }, { ...d, external_id: '789', name: 'Dismiss me' }] });
    expect(await countRows('listings')).toBe(5);
    const { discoveries: [first, second, third] } = await get('discoveries');
    const decide = (item, action, listing_patch, status) => post('discoveries/' + item.id + '/decision', { action, listing_patch }, status);
    expect((await decide(first, 'dismiss')).discovery.status).toBe('dismissed');
    await decide(third, 'approve', { name: 'DV services', transit_access: '12 Elm Street' }, 422);
    const { listing, discovery } = await decide(third, 'approve', { hours: 'Evening' });
    expect(listing).toMatchObject({ visibility: 'Internal', hours: 'Evening' });
    expect(discovery).toMatchObject({ status: 'approved', reviewed_by: OWNER, matched_listing_id: listing.id });
    expect(await env.DB.prepare('SELECT * FROM external_resource_ids').first()).toMatchObject({ listing_id: listing.id, external_id: '123' });
    await env.DB.prepare("INSERT INTO external_resource_ids (listing_id, source_kind, external_id) VALUES (?, 'website', '456')").bind(listing.id).run();
    await decide(second, 'approve', {}, 409);
    expect(await countRows('listings')).toBe(6);
    expect(await revision()).toBe(2);
    expect((await decide(second, 'duplicate')).discovery.status).toBe('duplicate');
  });

  it('only publishes owner-approved events on eligible listings and enforces integer UTC expiry', async () => {
    const now = Math.floor(Date.now() / 1000);
    const event = { listing_id, title: 'Community event', starts_at: now - 100, ends_at: now + 50, expires_at: now + 500,
      approved: true, event_status: 'published' };
    await post('events', { ...event, starts_at: String(now - 100) }, 422);
    await post('events', { ...event, ends_at: now + 501 }, 422);
    await post('events', { ...event, expires_at: now + 0.5 }, 422);
    await ingest({ events: [event, { ...event, listing_id: null, ends_at: now, expires_at: now }] });
    const { events: [expired, draft] } = await get('events');
    expect(draft).toMatchObject({ approved: 0, event_status: 'draft' });
    const status = (e, action, code) => post('events/' + e.id + '/status', { action, actor: 'fake' }, code);
    await status(expired, 'publish', 422);
    await post('events/' + draft.id + '/status', { action: 'publish', expected_status: 'published' }, 409);
    await status(draft, 'approve');
    expect((await publicData()).events).toEqual([]);
    await status(draft, 'publish');
    expect((await publicData()).events.map((e) => e.id)).toEqual([draft.id]);
    await status(draft, 'publish', 409);
    await status(draft, 'cancel');
    await status(draft, 'publish', 409);
    await status(draft, 'approve', 409);
    expect((await publicData()).events).toEqual([]);
    await env.DB.prepare("UPDATE listings SET tags = '[\"DV\"]' WHERE id = ?").bind(listing_id).run();
    for (const id of [listing_id, 'sample-internal-contacts', 'sample-retired-shelter']) {
      const created = await post('events', { ...event, listing_id: id }, 201);
      await status(created.event, 'publish', 422);
    }
    expect((await publicData()).events).toEqual([]);
  });

  it('screens nested monitor inputs before storing any part of a run', async () => {
    const pii = 'Direct line 5185550101';
    const huge = 'é'.repeat(8300);
    const event = { title: 'DV support', starts_at: 100, ends_at: 200, expires_at: 300, listing_id: null };
    for (const input of [
      { discoveries: [{ name: 'Help', eligibility: 'Domestic abuse survivors' }] },
      { discoveries: [{ name: 'Help', payload_json: JSON.stringify({ note: pii }) }] },
      { discoveries: [{ name: 'Help', payload: { note: huge } }] },
      { proposals: [{ listing_id, fields: { private_notes: 'replace' } }] },
      { proposals: [upgrade(newUrl, { summary: pii })] },
      { proposals: [upgrade(newUrl, { evidence: { details: [pii] } })] },
      { proposals: [upgrade(newUrl, { evidence: { details: huge } })] },
      { proposals: [{ listing_id, fields: [{ field: 'hours', new_json: JSON.stringify(pii) }] }] },
      { proposals: [{ listing_id, fields: { hours: { value: 'open', reason: 'DV shelter: Hudson Falls' } } }] },
      { observations: [{ listing_id, error_note: pii }] },
      { observations: [{ evidence: { MRN: 12345 } }] },
      { observations: [{ url: 'https://example.org/direct%20line' }] },
      { observations: [{ evidence_json: JSON.stringify({ note: 'DV shelter at 12 2nd Street' }) }] },
      { observations: [{ evidence: { note: huge } }] },
      { events: [{ ...event, location_text: '12 2nd Street' }] },
      { events: [{ ...event, url: 'https://maps.apple.com/' }] },
      { events: [{ ...event, summary: pii }] },
    ]) await post('import', bundle({ proposals: [upgrade()], ...input }), 422);
    expect(await countRows('monitor_runs')).toBe(0);
    expect(await countRows('proposal_fields')).toBe(0);
  });

  it('checks category flags when loading and again during the upgrade', async () => {
    const DB = interceptListingWrite(async (statements) => {
      await env.DB.prepare(`UPDATE categories SET behavior_flags='["sensitive"]' WHERE name='Food'`).run();
      return env.DB.batch(statements);
    });
    const r = await call(api + 'import', { method: 'POST', as, body: bundle({ proposals: [upgrade()] }), envExtra: { DB } });
    expect((await r.json()).run.staged_count).toBe(1);
    expect((await ingest({ proposals: [upgrade()] })).run.staged_count).toBe(1);
    await post('import', bundle({ observations: [{ listing_id, error_note: '5 1st Rd' }] }), 422);
    expect((await request(path)).listing.website).toBe(oldUrl);
  });

  it('caps future observations and deduplicates pending discoveries across runs', async () => {
    const d = { name: 'New', external_id: 'ext', dedup_key: 'key' };
    const observations = [{ listing_id, observed_at: '2099-01-01', verified_live: true, http_status: 200 }];
    await ingest({ observations, discoveries: [d, d] });
    const { run } = await ingest({ discoveries: [{ ...d, dedup_key: 'other' }, { ...d, external_id: 'other' }] });
    expect(run.discovery_count).toBe(0);
    expect(await countRows('discovery_candidates')).toBe(1);
    const date = (await request(path)).listing.last_monitored_at;
    expect(Date.parse(date) <= Date.now()).toBe(true);
    expect((await get('overview')).sources[0].last_checked_at).toBe(date);
    expect((await env.DB.prepare('SELECT observed_at FROM monitor_observations').first()).observed_at).toBe(date);
  });

  it('requires the latest unredacted automation history for undo even if the URL matches', async () => {
    await ingest({ proposals: [upgrade()] });
    const { proposals: [p] } = await get('proposals?status=all');
    const undo = () => post('proposals/' + p.id + '/undo', {}, 409);
    await env.DB.prepare('UPDATE listing_history SET redacted = 1').run();
    await undo();
    await env.DB.prepare('UPDATE listing_history SET redacted = 0').run();
    await env.DB.prepare(`INSERT INTO listing_history (listing_id, field, old_value, new_value, changed_by, changed_at)
      SELECT listing_id, field, old_value, new_value, 'owner', changed_at FROM listing_history`).run();
    await undo();
    await env.DB.prepare('DELETE FROM listing_history').run();
    await undo();
    expect((await request(path)).listing.website).toBe(newUrl);
  });

  it('protects approved values and refreshes or clears accepting dates', async () => {
    await env.DB.prepare("UPDATE listings SET accepting_as_of='2020-01-01' WHERE id=?").bind(listing_id).run();
    for (const [status, date] of [['accepting', todayLocal()], ['unknown', ''], ['waitlist', '2025-02-03']]) {
      const fields = { accepting_status: status };
      if (status === 'waitlist') fields.accepting_as_of = date;
      await ingest({ proposals: [{ listing_id, fields }] });
      const { proposals: [p] } = await get('proposals');
      if (status !== 'accepting') expect(p.fields[0].owner_conflict).toBe(1);
      const { listing } = await post('proposals/' + p.id + '/approve', { override_owner_conflict: true });
      expect(listing.accepting_as_of).toBe(date);
    }
  });

  it('rechecks stored event safety and excludes unsafe or ended rows even after direct publication', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { event } = await post('events', { title: 'Program', starts_at: now - 60, ends_at: now + 100, expires_at: now + 200 }, 201);
    const publish = () => post('events/' + event.id + '/status', { action: 'publish' }, 422);
    const DB = {
      prepare: (sql) => env.DB.prepare(sql),
      async batch(statements) {
        await env.DB.prepare("UPDATE resource_events SET title='DV support', location_text='34 3rd Ave'").run();
        return env.DB.batch(statements);
      },
    };
    const stale = await call(api + 'events/' + event.id + '/status', {
      as, method: 'POST', body: { action: 'publish', expected_status: 'draft' }, envExtra: { DB },
    });
    expect(stale.status).toBe(409);
    await publish();
    await env.DB.prepare("UPDATE resource_events SET event_status='published', approved=1").run();
    expect((await publicData()).events).toEqual([]);
    await env.DB.prepare("UPDATE resource_events SET title='Other', event_status='draft', ends_at=unixepoch()").run();
    await publish();
    await env.DB.prepare("UPDATE resource_events SET event_status='published'").run();
    expect((await publicData()).events).toEqual([]);
  });

  it('enforces RESEARCH_FIELDS allowlist on proposals and fail-closed isRestrictedListing rules', async () => {
    for (const bad of ['private_notes', 'visibility', 'retired', 'is_sensitive', 'public_id', 'organization_key', 'last_verified', 'last_checked_online']) {
      expect(RESEARCH_FIELDS).not.toContain(bad);
    }
    for (const fields of [
      { visibility: 'Internal' },
      { last_verified: '2026-01-01' },
      { last_checked_online: '2026-01-01' },
      { organization_key: 'org-key' },
      { is_sensitive: 1 },
      { private_notes: 'internal note' },
    ]) {
      await post('import', bundle({ proposals: [{ listing_id, fields }] }), 422);
    }
    // Deeply nested \uXXXX escapes and unicode-encoded percent escapes cannot bypass screening.
    await post('import', bundle({
      proposals: [{
        listing_id,
        fields: { hours: 'Mon-Fri' },
        evidence: { note: '\\u005cu005cu005cu0031\\u005cu005cu005cu0032\\u005cu005cu005cu0033-45-6789' },
      }],
    }), 422);
    await post('import', bundle({
      proposals: [{
        listing_id,
        fields: { hours: 'Mon-Fri' },
        evidence: { note: '\\u002561sk for Jane' },
      }],
    }), 422);
    expect(await countRows('monitor_runs')).toBe(0);
    expect(await countRows('resource_proposals')).toBe(0);

    expect(isRestrictedListing(null)).toBe(true);
    expect(isRestrictedListing('row')).toBe(true);
    expect(isRestrictedListing({ id: 'a', retired: '1' })).toBe(true);
    expect(isRestrictedListing({ id: 'a', retired: true })).toBe(true);
    expect(isRestrictedListing({ id: 'a', visibility: 'Internal' })).toBe(true);
    expect(isRestrictedListing({ id: 'a', visibility: null })).toBe(true);
    for (const badFlag of [1, '1', true, 'true', 'maybe']) {
      expect(isRestrictedListing({ id: 'a', is_sensitive: badFlag })).toBe(true);
    }
    expect(isRestrictedListing({ id: 'h-1234abcd' })).toBe(true);
    expect(isRestrictedListing({ id: 'a', public_id: 'H-999' })).toBe(true);
    expect(isRestrictedListing({ listing_id: 'h-xyz' })).toBe(true);
    expect(isRestrictedListing({ id: 'a', category: 'Custom' }, new Map([['Custom', '["sensitive"]']]))).toBe(true);
    expect(isRestrictedListing({ id: 'sample-food-pantry', category: 'Food', visibility: 'Public', retired: 0, is_sensitive: '0' })).toBe(false);
  });

  it('blocks Tier 1 HTTPS auto-apply and flags owner_conflict on history-only owner edits', async () => {
    await env.DB.prepare(`INSERT INTO listing_history
      (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at)
      VALUES (?, 'website', '', ?, '""', ?, 'op-hist-1', ?, '2026-01-01T00:00:00.000Z')`)
      .bind(listing_id, oldUrl, JSON.stringify(oldUrl), OWNER).run();
    const { run } = await ingest({ proposals: [upgrade()] });
    expect(run).toMatchObject({ auto_applied_count: 0, staged_count: 1 });
    expect((await request(path)).listing.website).toBe(oldUrl);
    const { proposals: [p] } = await get('proposals');
    expect(p.fields[0].owner_conflict).toBe(1);
    expect((await get('overview')).counts.owner_conflicts).toBe(1);
    await post(`proposals/${p.id}/approve`, {}, 409);

    await env.DB.prepare(`INSERT INTO listing_history
      (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at)
      VALUES ('sample-legal-help', 'hours', '', 'Mon-Fri', '""', '"Mon-Fri"', 'op-hist-2', 'owner via Claude', '2026-01-02T00:00:00.000Z')`).run();
    await ingest({ proposals: [{ listing_id: 'sample-legal-help', fields: { hours: 'Sat-Sun' } }] });
    const legalProposal = (await get('proposals')).proposals.find((x) => x.listing_id === 'sample-legal-help');
    expect(legalProposal.fields[0].owner_conflict).toBe(1);

    await env.DB.prepare(`INSERT INTO listing_history
      (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at)
      VALUES (?, 'website', '', ?, '""', ?, 'op-hist-3', 'research update', '2026-01-03T00:00:00.000Z')`)
      .bind(listing_id, oldUrl, JSON.stringify(oldUrl)).run();
    const released = await ingest({ proposals: [upgrade()] });
    expect(released.run).toMatchObject({ auto_applied_count: 1, staged_count: 0 });
  });

  it('preserves last_hash on failed observations and treats 304 as live when verified_live is true', async () => {
    const base = { listing_id, source_key: 'pantry-hash' };
    await ingest({ observations: [{ ...base, http_status: 200, verified_live: true, content_hash: 'hash-good' }] });
    await ingest({ observations: [{ ...base, http_status: 503, verified_live: false, content_hash: '' }] });
    await ingest({ observations: [{ ...base, http_status: 500, verified_live: false, content_hash: 'hash-error-body' }] });
    let src = (await get('overview')).sources.find((s) => s.source_key === 'pantry-hash');
    expect(src).toMatchObject({ last_hash: 'hash-good', last_status: 'failed', consecutive_failures: 2 });

    await ingest({ observations: [{ ...base, http_status: 304, verified_live: true, content_hash: '' }] });
    src = (await get('overview')).sources.find((s) => s.source_key === 'pantry-hash');
    expect(src).toMatchObject({ last_hash: 'hash-good', last_status: 'success', last_http_status: 304, consecutive_failures: 0 });
  });

  it('supersedes matching pending proposals on manual admin edits without dropping partial or 0-field proposals', async () => {
    await ingest({ proposals: [
      { listing_id, fields: { hours: 'Proposed hours' } },
      { listing_id, fields: { hours: 'Proposed hours 2', phone: '5185550199' } },
      { listing_id, proposal_type: 'closure_signal', fields: [], summary: 'Check possible closure' },
    ] });
    await patch({ hours: 'Owner confirmed hours' });
    const all = (await get('proposals?status=all')).proposals;
    const single = all.find((p) => p.fields.length === 1);
    const multi = all.find((p) => p.fields.length === 2);
    const closure = all.find((p) => p.proposal_type === 'closure_signal');
    expect(single).toMatchObject({ status: 'superseded', applied_by: OWNER });
    expect(single.applied_at).toBeTruthy();
    expect(multi.status).toBe('pending');
    expect(multi.fields.find((f) => f.field === 'hours').owner_conflict).toBe(1);
    expect(closure.status).toBe('pending');
  });

  it('stages 0-field review-only closure_signal proposals and rejects 0-field field_change proposals', async () => {
    await post('import', bundle({ proposals: [{ listing_id, proposal_type: 'field_change', fields: [] }] }), 422);
    const { run } = await ingest({ proposals: [
      { listing_id, proposal_type: 'closure_signal', fields: [], summary: 'Notice says closed for renovations', evidence: { signal: 'banner' } },
    ] });
    expect(run).toMatchObject({ staged_count: 1, auto_applied_count: 0 });
    const { proposals: [p] } = await get('proposals');
    expect(p).toMatchObject({ proposal_type: 'closure_signal', tier: 'tier2_review', status: 'pending', fields: [] });
    await post(`proposals/${p.id}/approve`, {}, 422);
    expect((await post(`proposals/${p.id}/reject`)).proposal.status).toBe('rejected');
  });

  it('strips non-org/non-gov sources on sensitive rows in getPublicListing', async () => {
    const publicId = 'h-abcdef0123456789';
    const sources = [
      { url: 'https://example.org/legal/help', label: 'Program page', seen: '2026-10-11' },
      { url: 'https://opdv.ny.gov/survivors', label: 'State page', seen: '2026-10-11' },
      { url: 'https://thirdparty.org/dir', label: 'Outside directory', seen: '2026-10-11' },
    ];
    await env.DB.prepare('UPDATE listings SET is_sensitive = 1, public_id = ?, sources = ? WHERE id = ?')
      .bind(publicId, JSON.stringify(sources), 'sample-legal-help').run();
    expect(await getPublicListing(env.DB, 'sample-legal-help')).toBeNull();
    const pub = await getPublicListing(env.DB, publicId);
    expect(pub).toMatchObject({ id: publicId, is_sensitive: true });
    expect(pub.sources.map((s) => s.url)).toEqual([
      'https://example.org/legal/help',
      'https://opdv.ny.gov/survivors',
    ]);
  });

  it('prefers valid observed_at for accepting_as_of and flags stale accepting_as_of in getRecheckData', async () => {
    await ingest({ proposals: [
      { listing_id, fields: { accepting_status: 'waitlist' }, evidence: { observed_at: '2026-03-10T15:00:00Z' } },
      { listing_id: 'sample-legal-help', fields: { accepting_status: 'accepting' }, evidence: { observed_at: '2099-05-01T00:00:00Z' } },
    ] });
    const { proposals } = await get('proposals');
    const p1 = proposals.find((p) => p.listing_id === listing_id);
    const p2 = proposals.find((p) => p.listing_id === 'sample-legal-help');
    expect((await post(`proposals/${p1.id}/approve`)).listing.accepting_as_of).toBe('2026-03-10');
    expect((await post(`proposals/${p2.id}/approve`)).listing.accepting_as_of).toBe(todayLocal());

    await env.DB.prepare("UPDATE listings SET last_verified = '2026-05-01', accepting_status = 'waitlist', accepting_as_of = '2026-02-01' WHERE id = ?")
      .bind(listing_id).run();
    const at65 = await getRecheckData(env.DB, '2026-04-07', 30);
    expect(at65.soon.map((l) => l.id)).toContain(listing_id);
    expect(at65.due.map((l) => l.id)).not.toContain(listing_id);
    const at90 = await getRecheckData(env.DB, '2026-05-02', 30);
    expect(at90.due.map((l) => l.id)).toContain(listing_id);
    expect(at90.soon.map((l) => l.id)).not.toContain(listing_id);
  });

  it('preserves owner protection on legacy created rows with empty, object, or null new_json without throwing', async () => {
    const cases = [
      ['sample-food-pantry', '', '2025-01-01T00:00:00.000Z'],
      ['sample-dental-clinic', '{}', '2025-01-01T00:00:01.000Z'],
      ['sample-legal-help', 'null', '2025-01-01T00:00:02.000Z'],
    ];
    for (const [id, legacyJson, changedAt] of cases) {
      await env.DB.prepare('UPDATE listings SET website = ? WHERE id = ?').bind(oldUrl, id).run();
      await env.DB.prepare(`INSERT INTO listing_history
        (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at)
        VALUES (?, 'created', '', 'Legacy Name', '', ?, ?, ?, ?)`)
        .bind(id, legacyJson, 'op-legacy-' + id, OWNER, changedAt).run();
    }
    const { run } = await ingest({ proposals: cases.map(([id]) => upgrade(newUrl, { listing_id: id })) });
    expect(run).toMatchObject({ auto_applied_count: 0, staged_count: 3 });
    const pending = await get('proposals');
    expect(pending.proposals).toHaveLength(3);
    for (const p of pending.proposals) {
      expect(p.fields[0].owner_conflict).toBe(1);
      await post(`proposals/${p.id}/approve`, {}, 409);
      expect((await request('/api/admin/listings/' + p.listing_id)).listing.website).toBe(oldUrl);
    }

    await env.DB.prepare("INSERT INTO listings (id, name, category, website) VALUES ('research-created', 'Research Created', 'Food', ?)")
      .bind(oldUrl).run();
    await env.DB.prepare(`INSERT INTO listing_history
      (listing_id, field, old_value, new_value, old_json, new_json, operation_id, changed_by, changed_at)
      VALUES ('research-created', 'created', '', 'Research Created', '', '', 'op-res-create', 'research import', '2025-01-01T00:00:00.000Z')`).run();
    const res = await ingest({ proposals: [upgrade(newUrl, { listing_id: 'research-created' })] });
    expect(res.run).toMatchObject({ auto_applied_count: 1, staged_count: 0 });
  });

  it('never Tier-1 auto-applies h- alias rows by id or public_id', async () => {
    await env.DB.prepare("INSERT INTO listings (id, name, category, website, visibility, retired, is_sensitive) VALUES ('h-alias-row', 'Alias Row', 'Food', ?, 'Public', 0, 0)")
      .bind(oldUrl).run();
    await env.DB.prepare("INSERT INTO listings (id, public_id, name, category, website, visibility, retired, is_sensitive) VALUES ('pub-alias-row', 'h-pub-1', 'Public Alias Row', 'Food', ?, 'Public', 0, 0)")
      .bind(oldUrl).run();
    const { run } = await ingest({ proposals: [
      upgrade(newUrl, { listing_id: 'h-alias-row' }),
      upgrade(newUrl, { listing_id: 'pub-alias-row' }),
    ] });
    expect(run).toMatchObject({ auto_applied_count: 0, staged_count: 2 });
    expect((await request('/api/admin/listings/h-alias-row')).listing.website).toBe(oldUrl);
    expect((await request('/api/admin/listings/pub-alias-row')).listing.website).toBe(oldUrl);
  });

  it('rejects a first-ever 304 without a verified baseline while keeping a later 304 live without overwriting last_hash', async () => {
    const srcKey = 'stray-304-source';
    const stray = await ingest({
      observations: [{ listing_id, source_key: srcKey, http_status: 304, verified_live: true, content_hash: 'forged-hash', observed_at: '2026-01-05T10:00:00Z' }],
    });
    expect(stray.run).toMatchObject({ status: 'partial', error_count: 1 });
    let src = (await get('overview')).sources.find((s) => s.source_key === srcKey);
    expect(src).toMatchObject({ last_status: 'failed', last_http_status: 304, last_hash: '', last_success_at: '', consecutive_failures: 1 });
    expect((await request(path)).listing.last_monitored_at).toBe('');
    const strayObs = await env.DB.prepare('SELECT evidence_json FROM monitor_observations WHERE run_id = ?').bind(stray.run.id).first();
    expect(JSON.parse(strayObs.evidence_json).verified_live).toBe(false);

    const noSource = await ingest({
      observations: [{ listing_id, source_key: '', url: '', http_status: 304, verified_live: true, observed_at: '2026-01-06T10:00:00Z' }],
    });
    expect(noSource.run).toMatchObject({ status: 'partial', error_count: 1 });
    expect((await request(path)).listing.last_monitored_at).toBe('');

    const verified200 = await ingest({
      observations: [{ listing_id, source_key: srcKey, http_status: 200, verified_live: true, content_hash: 'good-hash', observed_at: '2026-01-10T10:00:00Z' }],
    });
    expect(verified200.run).toMatchObject({ status: 'success', error_count: 0 });
    expect((await request(path)).listing.last_monitored_at).toBe('2026-01-10T10:00:00.000Z');

    const revalidated304 = await ingest({
      observations: [{ listing_id, source_key: srcKey, http_status: 304, verified_live: true, content_hash: 'attacker-hash', observed_at: '2026-01-11T10:00:00Z' }],
    });
    expect(revalidated304.run).toMatchObject({ status: 'success', error_count: 0 });
    src = (await get('overview')).sources.find((s) => s.source_key === srcKey);
    expect(src).toMatchObject({ last_status: 'success', last_http_status: 304, last_hash: 'good-hash', consecutive_failures: 0 });
    expect((await request(path)).listing.last_monitored_at).toBe('2026-01-11T10:00:00.000Z');
  });

  it('prevents approving accepting_status from overwriting an owner-protected accepting_as_of even with override for another field', async () => {
    await patch({ hours: 'Owner hours', accepting_as_of: '2026-01-15' }, 1);
    await ingest({ proposals: [
      { listing_id, fields: { accepting_status: 'waitlist' } },
      { listing_id, fields: { hours: 'Proposed hours', accepting_status: 'waitlist', accepting_as_of: '2026-03-01' } },
      { listing_id, fields: { hours: 'Proposed hours 2', accepting_status: 'waitlist' } },
    ] });
    const { proposals } = await get('proposals');
    const p1 = proposals.find((p) => p.fields.length === 1);
    const p2 = proposals.find((p) => p.fields.length === 3);
    const p3 = proposals.find((p) => p.fields.length === 2);
    expect(p1.fields[0].owner_conflict).toBe(0);

    const r1 = await post(`proposals/${p1.id}/approve`, {}, 409);
    expect(r1.error).toContain('accepting_as_of');

    const hours2 = p2.fields.find((f) => f.field === 'hours').id;
    const status2 = p2.fields.find((f) => f.field === 'accepting_status').id;
    const asOf2 = p2.fields.find((f) => f.field === 'accepting_as_of').id;
    const r2 = await post(`proposals/${p2.id}/approve`, { field_ids: [hours2, status2], override_owner_conflict: true }, 409);
    expect(r2.error).toContain('accepting_as_of');

    const hours3 = p3.fields.find((f) => f.field === 'hours').id;
    const status3 = p3.fields.find((f) => f.field === 'accepting_status').id;
    const r3 = await post(`proposals/${p3.id}/approve`, { field_ids: [hours3, status3], override_owner_conflict: true }, 409);
    expect(r3.error).toContain('accepting_as_of');

    const current = (await request(path)).listing;
    expect(current).toMatchObject({ hours: 'Owner hours', accepting_status: 'unknown', accepting_as_of: '2026-01-15' });

    const approved = await post(`proposals/${p2.id}/approve`, { field_ids: [hours2, status2, asOf2], override_owner_conflict: true });
    expect(approved.listing).toMatchObject({ hours: 'Proposed hours', accepting_status: 'waitlist', accepting_as_of: '2026-03-01' });
  });

  it('pre-fills allowlisted structured fields from discovery payload_json on approve and lets owner listing_patch override them', async () => {
    const c1 = REGION.counties[0];
    const c2 = REGION.counties[1] ?? 'Regional';
    const town = REGION.towns[0];
    const fullPayload = {
      organization: 'Community Health Network',
      description: 'Primary care and preventive services on a sliding fee scale.',
      hours: 'Mon-Fri 8 AM-5 PM',
      eligibility: 'Open to all area residents regardless of ability to pay.',
      medicaid_notes: 'Bring insurance card if you have one.',
      transit_access: 'CDTA bus stop on Main Street.',
      what_to_bring: 'Photo ID and proof of income for sliding fee.',
      accessibility: 'Wheelchair accessible entrance.',
      location_type: 'clinic',
      town,
      serves_counties: [c1, c2, c1, 'NotARealCounty'],
      age_groups: ['Adults', 'Seniors', 'Adults', 'InvalidAge'],
      cost: ['Sliding scale', 'Insurance', 'Uninsured OK', 'NotACost'],
      medicaid_plans: ['Straight Medicaid', 'Medicaid (call to check plan)', 'Unregistered Plan', 'Straight Medicaid'],
      intake_method: ['walk_in', 'appointment_only', 'walk_in', 'carrier_pigeon'],
      service_modes: ['in_person', 'telehealth', 'in_person', 'teleport'],
      languages: ['English', 'Spanish', 'english'],
      tags: ['Clinic', 'Primary Care', 'clinic'],
      accepting_status: 'accepting',
      accepting_as_of: '2026-02-15',
      sources: [
        { url: 'https://data.cms.gov/provider-data/dataset/4pq5-n9py', label: 'CMS Provider Data', seen: '2026-02-15' },
        { url: 'http://insecure.example.org/skip', label: 'Skipped HTTP', seen: '2026-02-15' },
        { url: 'https://example.org/clinic-info', label: 'Clinic Info', seen: '2099-01-01' },
        { url: 'https://example.org/third', label: 'Third Source', seen: '2026-02-10' },
        { url: 'https://example.org/fourth-over-limit', label: 'Fourth Source', seen: '2026-02-10' },
      ],
    };

    await ingest({
      discoveries: [
        { name: 'Prefilled Clinic', category: 'Dental', county: c1, phone: '5185550141', website: 'https://clinic.example.org', external_id: 'prefill-1', payload: fullPayload },
        { name: 'Override Clinic', category: 'Dental', county: c1, phone: '5185550142', external_id: 'prefill-2', payload: fullPayload },
      ],
    });
    const { discoveries } = await get('discoveries');
    const first = discoveries.find((d) => d.external_id === 'prefill-1');
    const second = discoveries.find((d) => d.external_id === 'prefill-2');

    const { listing } = await post(`discoveries/${first.id}/decision`, { action: 'approve', listing_patch: {} });
    expect(listing).toMatchObject({
      name: 'Prefilled Clinic',
      organization: 'Community Health Network',
      category: 'Dental',
      visibility: 'Internal',
      description: 'Primary care and preventive services on a sliding fee scale.',
      hours: 'Mon-Fri 8 AM-5 PM',
      eligibility: 'Open to all area residents regardless of ability to pay.',
      medicaid_notes: 'Bring insurance card if you have one.',
      transit_access: 'CDTA bus stop on Main Street.',
      what_to_bring: 'Photo ID and proof of income for sliding fee.',
      accessibility: 'Wheelchair accessible entrance.',
      location_type: 'clinic',
      town,
      serves_counties: [c1, c2],
      age_groups: ['Adults', 'Seniors'],
      cost: ['Sliding scale', 'Insurance', 'Uninsured OK'],
      medicaid_plans: ['Straight Medicaid', 'Medicaid (call to check plan)'],
      intake_method: ['walk_in', 'appointment_only'],
      service_modes: ['in_person', 'telehealth'],
      languages: ['English', 'Spanish'],
      tags: ['clinic', 'primary care'],
      accepting_status: 'accepting',
      accepting_as_of: '2026-02-15',
      sources: [
        { url: 'https://data.cms.gov/provider-data/dataset/4pq5-n9py', label: 'CMS Provider Data', seen: '2026-02-15' },
        { url: 'https://example.org/clinic-info', label: 'Clinic Info', seen: '' },
        { url: 'https://example.org/third', label: 'Third Source', seen: '2026-02-10' },
      ],
    });

    // Owner listing_patch cleanly overrides prefilled defaults
    const { listing: overridden } = await post(`discoveries/${second.id}/decision`, {
      action: 'approve',
      listing_patch: {
        hours: 'Tue-Thu 9 AM-3 PM',
        serves_counties: [c2],
        cost: ['Free'],
        visibility: 'Public',
      },
    });
    expect(overridden).toMatchObject({
      hours: 'Tue-Thu 9 AM-3 PM',
      serves_counties: [c2],
      cost: ['Free'],
      visibility: 'Public',
      age_groups: ['Adults', 'Seniors'],
      service_modes: ['in_person', 'telehealth'],
    });
  });

  it('blocks privilege escalation, disallowed fields, invalid plans, malformed JSON, and Rule 1/2 bypasses in discovery payload_json', async () => {
    const c1 = REGION.counties[0];
    // Insert a candidate directly with hostile payload_json fields that should never be honored
    const run = await ingest({
      discoveries: [
        {
          name: 'Hostile Payload Clinic',
          category: 'Dental',
          county: c1,
          external_id: 'sec-1',
          payload: {
            hours: 'Mon 9-5',
            medicaid_plans: ['Bogus Plan', 'Fidelis'],
            accepting_status: 'unknown',
            accepting_as_of: '2026-01-01',
            sources: [
              { url: 'javascript:alert(1)', label: 'XSS' },
              { url: 'http://example.org/plain', label: 'HTTP' },
              { url: 'https://user:pass@example.org/auth', label: 'Creds' },
            ],
          },
        },
        { name: 'Malformed Payload Clinic', category: 'Dental', county: c1, external_id: 'sec-2', payload: {} },
        { name: 'Office Address Clinic', category: 'Dental', county: c1, address: '12 Elm Street', external_id: 'sec-3', payload: {} },
      ],
    });
    expect(run.run.discovery_count).toBe(3);

    const { discoveries } = await get('discoveries');
    const hostile = discoveries.find((d) => d.external_id === 'sec-1');
    const malformed = discoveries.find((d) => d.external_id === 'sec-2');
    const dvAttempt = discoveries.find((d) => d.external_id === 'sec-3');

    // Tamper stored payload_json to attempt setting forbidden fields
    await env.DB.prepare('UPDATE discovery_candidates SET payload_json = ? WHERE id = ?')
      .bind(JSON.stringify({
        visibility: 'Public',
        status: 'Temporarily closed',
        retired: 1,
        is_sensitive: 1,
        private_notes: 'injected private notes',
        id: 'h-evil-id',
        public_id: 'h-evil-pub',
        confirm_office_address: true,
        confirm_warnings: true,
        last_verified: '2026-02-01',
        last_checked_online: '2026-02-01',
        hours: 'Mon 9-5',
        medicaid_plans: ['Bogus Plan', 'Fidelis'],
        accepting_status: 'unknown',
        accepting_as_of: '2026-01-01',
        sources: [
          { url: 'javascript:alert(1)', label: 'XSS' },
          { url: 'http://example.org/plain', label: 'HTTP' },
        ],
      }), hostile.id).run();

    const { listing: safeListing } = await post(`discoveries/${hostile.id}/decision`, { action: 'approve', listing_patch: {} });
    expect(safeListing).toMatchObject({
      visibility: 'Internal',
      status: 'Active',
      retired: false,
      is_sensitive: 0,
      public_id: null,
      private_notes: '',
      last_verified: '',
      last_checked_online: '',
      hours: 'Mon 9-5',
      medicaid_plans: ['Fidelis'],
      accepting_status: 'unknown',
      accepting_as_of: '',
      sources: [],
    });
    expect(safeListing.id).not.toBe('h-evil-id');

    // Malformed / non-object payload_json never breaks approval
    await env.DB.prepare('UPDATE discovery_candidates SET payload_json = ? WHERE id = ?')
      .bind('{not-valid-json', malformed.id).run();
    const { listing: fallbackListing } = await post(`discoveries/${malformed.id}/decision`, { action: 'approve', listing_patch: {} });
    expect(fallbackListing).toMatchObject({ name: 'Malformed Payload Clinic', visibility: 'Internal', serves_counties: [c1] });

    // Rule 2: payload_json cannot set confirm_office_address or sneak a DV description + street address past validateListing
    await env.DB.prepare('UPDATE discovery_candidates SET payload_json = ? WHERE id = ?')
      .bind(JSON.stringify({
        description: 'Domestic violence shelter support',
        confirm_office_address: true,
        confirm_warnings: true,
      }), dvAttempt.id).run();
    await post(`discoveries/${dvAttempt.id}/decision`, { action: 'approve', listing_patch: {} }, 422);

    // Rule 1: payload_json with client SSN cannot pass validateListing on approve
    await env.DB.prepare('UPDATE discovery_candidates SET payload_json = ? WHERE id = ?')
      .bind(JSON.stringify({ description: 'Client SSN 123-45-6789' }), dvAttempt.id).run();
    await post(`discoveries/${dvAttempt.id}/decision`, { action: 'approve', listing_patch: {} }, 422);
  });
});
