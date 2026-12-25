// Rule 3: only the owner can edit. The Worker itself checks the Access token
// (signature, issuer, audience) and the email on every admin request.

import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { BACKUP_TABLES } from '../src/lib/backup-tables.js';
import { call, token, resetDb, validListing, OWNER } from './helpers.js';

const ADMIN_REQUESTS = [
  ['GET', '/api/admin/whoami'],
  ['GET', '/api/admin/listings'],
  ['POST', '/api/admin/listings', validListing()],
  ['GET', '/api/admin/listings/sample-food-pantry'],
  ['PATCH', '/api/admin/listings/sample-food-pantry', { hours: 'changed', expected_version: 1 }],
  ['PUT', '/api/admin/listings/sample-food-pantry', validListing({ name: 'Changed' })],
  ['POST', '/api/admin/listings/sample-food-pantry/verify'],
  ['POST', '/api/admin/listings/sample-food-pantry/retire'],
  ['POST', '/api/admin/listings/sample-retired-shelter/restore'],
  ['GET', '/api/admin/recheck'],
  ['GET', '/api/admin/health'],
  ['GET', '/api/admin/automation/overview'],
  ['POST', '/api/admin/automation/import', { idempotency_key: 'fake', source_kind: 'website' }],
  ['GET', '/api/admin/automation/proposals'],
  ['POST', '/api/admin/automation/proposals/1/approve', { override_owner_conflict: true }],
  ['POST', '/api/admin/automation/proposals/1/reject'],
  ['POST', '/api/admin/automation/proposals/1/undo'],
  ['GET', '/api/admin/automation/discoveries'],
  ['POST', '/api/admin/automation/discoveries/1/decision', { action: 'approve' }],
  ['GET', '/api/admin/automation/events'],
  ['POST', '/api/admin/automation/events', { title: 'Fake', starts_at: 1, ends_at: 2, expires_at: 3 }],
  ['POST', '/api/admin/automation/events/1/status', { action: 'publish' }],
  ['POST', '/api/admin/listings/sample-food-pantry/call-session', { expected_version: 1, outcome: 'confirmed' }],
  ['POST', '/api/admin/listings/sample-food-pantry/restore-field', { expected_version: 1, history_id: 1 }],
  ['POST', '/api/admin/reports/1/disposition', { disposition: 'confirmed_fixed' }],
  ['GET', '/api/admin/lists/categories'],
  ['POST', '/api/admin/lists/categories', { name: 'New Category' }],
  ['PUT', '/api/admin/lists/categories/Food', { name: 'Groceries' }],
  ['DELETE', '/api/admin/lists/plans/Fidelis'],
  ['GET', '/api/admin/export'],
  ['GET', '/api/admin/requests'],
  ['GET', '/api/admin/barriers'],
  ['GET', '/api/admin/suggestions'],
  ['GET', '/api/admin/notice'],
  ['PUT', '/api/admin/notice', { message: 'Hijacked notice', level: 'info', ends_on: '' }],
  ['GET', '/api/admin/region'],
  ['POST', '/api/admin/requests/1/handled', { note: 'x' }],
  ['GET', '/api/admin/review'],
  ['GET', '/api/admin/pause'],
  ['PUT', '/api/admin/pause', { paused: true }],
  ['POST', '/api/admin/review/1', { status: 'done', note: '' }],
  ['GET', '/admin/'],
];

async function snapshot() {
  const tables = await env.DB.batch(BACKUP_TABLES.map((table) => env.DB.prepare(`SELECT * FROM ${table}`)));
  return JSON.stringify(tables.map((r) => r.results));
}

describe('Rule 3: only the owner can edit', () => {
  beforeEach(async () => {
    await resetDb();
    await env.DB.prepare("INSERT INTO listing_reports (id, listing_id, reason) VALUES (1, 'sample-food-pantry', 'phone')").run();
    // A review item with id 1, so a refused POST /api/admin/review/1 has something it could have changed.
    await env.DB.prepare("INSERT INTO review_items (id, key, kind, grp, title) VALUES (1, 'rule3-test', 'check', 'Test', 'Test item')").run();
  });

  const badTokens = {
    'no login at all': async () => null,
    'a different email': async () => token('someone-else@example.test'),
    'the owner email with different capitals but a wrong key': async () => token(OWNER.toUpperCase(), { wrongKey: true }),
    'a token signed by the wrong key': async () => token(OWNER, { wrongKey: true }),
    'a token for a different Access app (audience)': async () => token(OWNER, { audience: 'some-other-app' }),
    'a token from a different team (issuer)': async () => token(OWNER, { issuer: 'https://evil.cloudflareaccess.com' }),
    'a token without exp': async () => token(OWNER, { omitExp: true }),
    'an expired token': async () => token(OWNER, { expires: '-1m' }),
    'an unsigned token': async () => {
      const b64 = (o) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
      return `${b64({ alg: 'none' })}.${b64({ email: OWNER, iss: env.TEAM_DOMAIN, aud: env.POLICY_AUD })}.`;
    },
    'garbage': async () => 'not-a-token',
  };

  for (const [label, make] of Object.entries(badTokens)) {
    it(`refuses every admin request with ${label}, and changes nothing`, async () => {
      const before = await snapshot();
      const t = await make();
      for (const [method, path, body] of ADMIN_REQUESTS) {
        for (const sitePublic of [false, true]) {
          const res = await call(path, { method, body, as: t, sitePublic });
          expect(res.status, `${method} ${path} (site public: ${sitePublic})`).toBe(403);
          const text = await res.text();
          expect(text).not.toContain('PRIVATE-MARKER');
        }
      }
      expect(await snapshot()).toBe(before);
    });
  }

  it('lets the owner in', async () => {
    const res = await call('/api/admin/whoami', { as: await token() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: OWNER });
  });

  it('accepts the owner email in any capitals', async () => {
    const res = await call('/api/admin/whoami', { as: await token('Owner@Example.TEST') });
    expect(res.status).toBe(200);
  });

  it('refuses all admin requests if the admin email setting is missing', async () => {
    const { default: worker } = await import('../src/index.js');
    const req = new Request('https://directory.example.test/api/admin/whoami', { headers: { 'Cf-Access-Jwt-Assertion': await token() } });
    const res = await worker.fetch(req, { ...env, ADMIN_EMAIL: '' });
    expect(res.status).toBe(403);
  });

  it('refuses all admin requests if the Access app settings are missing', async () => {
    const { default: worker } = await import('../src/index.js');
    for (const missing of [{ POLICY_AUD: '' }, { TEAM_DOMAIN: '' }]) {
      const req = new Request('https://directory.example.test/api/admin/whoami', { headers: { 'Cf-Access-Jwt-Assertion': await token() } });
      const res = await worker.fetch(req, { ...env, ...missing });
      expect(res.status).toBe(403);
    }
  });

  it('local test mode only works on localhost, never on a real address', async () => {
    const { default: worker } = await import('../src/index.js');
    const localEnv = { ...env, LOCAL_DEV_ADMIN: 'true' };
    const live = await worker.fetch(new Request('https://directory.example.test/api/admin/whoami'), localEnv);
    expect(live.status).toBe(403);
    const fakeHost = await worker.fetch(new Request('https://directory.example.test/api/admin/whoami', { headers: { Host: 'localhost' } }), localEnv);
    expect(fakeHost.status).toBe(403);
    const local = await worker.fetch(new Request('http://localhost:8787/api/admin/whoami'), localEnv);
    expect(local.status).toBe(200);
    const off = await worker.fetch(new Request('http://localhost:8787/api/admin/whoami'), env);
    expect(off.status).toBe(403);
  });

  it('refuses owner writes sent from another website', async () => {
    const before = await snapshot();
    const t = await token();
    for (const origin of ['https://evil.example', null]) {
      const res = await call('/api/admin/listings', { method: 'POST', body: validListing(), as: t, origin });
      expect(res.status).toBe(403);
    }
    expect(await snapshot()).toBe(before);
  });

  it('keeps the whole site owner-only before launch', async () => {
    for (const path of ['/', '/api/listings', '/listing/sample-food-pantry']) {
      const res = await call(path);
      expect(res.status, path).toBe(403);
    }
    const ok = await call('/api/listings', { as: await token() });
    expect(ok.status).toBe(200);
  });

  it('disallows Turnstile and referrers on admin pages', async () => {
    const res = await call('/admin/', { as: await token() });
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('Content-Security-Policy')).not.toContain('challenges.cloudflare.com');
  });

  it('marks admin responses as not cacheable', async () => {
    const res = await call('/api/admin/listings', { as: await token() });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});
