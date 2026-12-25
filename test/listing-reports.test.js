// One-tap "This didn't work" reports (owner decision, 2026-10-12): anonymous,
// tap-only, spam-checked, never shown publicly, never change a listing, and
// only the owner sees them (on the re-check page).

import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { call, token, resetDb, countRows } from './helpers.js';

let ipCounter = 0;
function report(body, opts = {}) {
  return call('/api/listing-reports', {
    method: 'POST', sitePublic: true,
    headers: { 'CF-Connecting-IP': opts.ip ?? `198.51.100.${++ipCounter}` },
    body: { listing_id: 'sample-food-pantry', reason: 'phone', nickname: '', turnstile_token: 'pass-token:report', ...body },
  });
}

describe('One-tap listing reports', () => {
  beforeEach(resetDb);

  it('saves only the listing and the reason, and never changes the listing', async () => {
    const before = await env.DB.prepare("SELECT * FROM listings WHERE id = 'sample-food-pantry'").first();
    const res = await report({ reason: 'closed', comment: 'my client John Smith', email: 'x@example.org' });
    expect(res.status).toBe(201);
    const row = await env.DB.prepare('SELECT * FROM listing_reports').first();
    expect(Object.keys(row).sort()).toEqual(['created_at', 'disposition', 'id', 'listing_id', 'reason', 'resolved_at', 'resolved_event_id']);
    expect(row).toMatchObject({ listing_id: 'sample-food-pantry', reason: 'closed' });
    expect(await env.DB.prepare("SELECT * FROM listings WHERE id = 'sample-food-pantry'").first()).toEqual(before);
  });

  it('accepts all eight fixed reasons, and exposes individual open reports only to the owner', async () => {
    const reasons = ['phone', 'closed', 'full', 'hours_wrong', 'appointment_required', 'insurance_wrong', 'cost_wrong', 'website_broken'];
    for (const reason of reasons) {
      // Age earlier reports out of the per-listing throttle.
      await env.DB.prepare("UPDATE listing_reports SET created_at = '2025-01-01T00:00:00Z'").run();
      expect((await report({ reason })).status).toBe(201);
    }
    const as = await token();
    const detail = async () => (await call('/api/admin/listings/sample-food-pantry', { as })).json();
    const { open_reports, reports } = await detail();
    expect(open_reports.map((r) => r.reason).sort()).toEqual([...reasons].sort());
    expect(reports).toMatchObject({ total: 8, website_broken: 1, insurance_wrong: 1 });
    expect(Object.keys(open_reports[0]).sort()).toEqual(['created_at', 'disposition', 'id', 'reason']);
    const resolve = (disposition) => call(`/api/admin/reports/${open_reports[0].id}/disposition`, { method: 'POST', as, body: { disposition } });
    expect((await resolve('bad')).status).toBe(422);
    expect((await resolve('duplicate')).status).toBe(200);
    expect((await resolve('confirmed_fixed')).status).toBe(409);
    expect((await detail()).reports.total).toBe(7);
  });

  it('editing or clearing last_verified leaves reports open', async () => {
    await report({});
    const as = await token();
    const path = '/api/admin/listings/sample-food-pantry';
    for (const [expected_version, last_verified] of [[1, '2025-01-01'], [2, '']]) {
      expect((await call(path, { method: 'PATCH', as, body: { expected_version, last_verified } })).status).toBe(200);
      expect((await (await call(path, { as })).json()).open_reports).toHaveLength(1);
    }
  });

  it('refuses unknown reasons, bad ids and a failed human check', async () => {
    expect((await report({ reason: 'other' })).status).toBe(422);
    expect((await report({ listing_id: '<script>' })).status).toBe(422);
    expect((await report({ turnstile_token: 'fail' })).status).toBe(403);
    expect((await report({ turnstile_token: 'pass-token:request' })).status).toBe(403);
    expect(await countRows('listing_reports')).toBe(0);
  });

  it('takes nothing for hidden or retired listings, without saying so', async () => {
    const res = await report({ listing_id: 'sample-retired-shelter' });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true });
    const missing = await report({ listing_id: 'no-such-listing' });
    expect(missing.status).toBe(201);
    expect(await missing.json()).toEqual({ ok: true });
    expect(await countRows('listing_reports')).toBe(0);
  });

  it('consumes rate-limit slots for missing, hidden and retired listings so status cannot be probed', async () => {
    const ip = '203.0.113.61';
    for (const listing_id of ['no-such-a', 'sample-retired-shelter', 'sample-internal-contacts', 'no-such-b', 'no-such-c']) {
      const res = await report({ listing_id }, { ip });
      expect(res.status, listing_id).toBe(201);
      expect(await res.json()).toEqual({ ok: true });
    }
    expect((await report({ listing_id: 'sample-food-pantry' }, { ip })).status).toBe(429);
    expect(await countRows('listing_reports')).toBe(0);
  });

  it('limits each sender per hour', async () => {
    for (let i = 0; i < 5; i++) expect((await report({}, { ip: '203.0.113.60' })).status).toBe(201);
    expect((await report({}, { ip: '203.0.113.60' })).status).toBe(429);
  });

  it('stores at most 3 reports per listing per hour', async () => {
    for (let i = 0; i < 5; i++) expect([200, 201]).toContain((await report({})).status);
    expect(await countRows('listing_reports')).toBe(3);
  });

  it('only the owner sees reports, on the re-check page; nothing public shows them', async () => {
    await report({ reason: 'phone' });
    await report({ reason: 'phone' });
    const pub = await (await call('/api/listings', { sitePublic: true })).text();
    expect(pub).not.toContain('listing_reports');
    expect(pub).not.toMatch(/"reported"|"reports"/);
    expect((await call('/api/admin/recheck', { sitePublic: true })).status).not.toBe(200);
    const { reported } = await (await call('/api/admin/recheck', { as: await token() })).json();
    expect(reported[0]).toMatchObject({ id: 'sample-food-pantry', total: 2, phone: 2 });
  });

  it('reports from before the owner confirmed the listing ("Verified today") count as dealt with', async () => {
    await report({ reason: 'phone' });
    const t = await token();
    expect((await (await call('/api/admin/recheck', { as: t })).json()).reported).toHaveLength(1);
    await call('/api/admin/listings/sample-food-pantry/verify', { method: 'POST', as: t });
    expect((await (await call('/api/admin/recheck', { as: t })).json()).reported).toHaveLength(0);
    // A new report later the same day shows again.
    await report({ reason: 'closed' });
    expect((await (await call('/api/admin/recheck', { as: t })).json()).reported).toMatchObject([{ id: 'sample-food-pantry', total: 1, closed: 1 }]);
    await call('/api/admin/listings/sample-food-pantry/verify', { method: 'POST', as: t });
    expect((await (await call('/api/admin/recheck', { as: t })).json()).reported).toEqual([]);
    expect(await countRows('verification_events')).toBe(2);
    expect(await countRows('listing_history')).toBe(1);
  });

  it('keeps the listing\'s own phone number next to the counts (the count must not overwrite it)', async () => {
    await report({ reason: 'phone' });
    const { reported } = await (await call('/api/admin/recheck', { as: await token() })).json();
    expect(reported[0].listing_phone).toBe('(518) 555-0101');
    expect(reported[0].phone).toBe(1); // how many "phone didn't work" taps
    expect(reported[0]).toMatchObject({ id: 'sample-food-pantry', total: 1, closed: 0, full: 0 });
  });
});
