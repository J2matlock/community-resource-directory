// Emergency pause (owner decision, 2026-10-12): every public address shows
// only the crisis numbers and 211, forms take nothing, the admin panel keeps
// working, and only the owner can switch it.

import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { call, token, resetDb, countRows, validRequest, fakeEmail } from './helpers.js';

async function pause(on) {
  return call('/api/admin/pause', { method: 'PUT', as: await token(), body: { paused: on } });
}

describe('Emergency pause', () => {
  beforeEach(resetDb);

  it('shows only the crisis numbers and 211 on public pages, and stops the forms', async () => {
    expect((await pause(true)).status).toBe(200);
    for (const path of ['/', '/learn', '/listing/sample-food-pantry', '/request']) {
      const res = await call(path, { sitePublic: true });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('is paused for now');
      expect(text).toContain('tel:988');
      expect(text).toContain('211');
      expect(text).not.toContain('id="results"');
      expect(res.headers.get('Cache-Control')).toContain('no-store');
    }
    const data = await call('/api/listings', { sitePublic: true });
    expect(data.status).toBe(503);
    expect(await data.text()).not.toContain('sample-food-pantry');
    const form = await call('/api/requests', { method: 'POST', sitePublic: true, body: validRequest() });
    expect(form.status).toBe(503);
    expect(await countRows('provider_requests')).toBe(0);
  });

  it('returns a non-cacheable paused 503 when the DB binding is absent', async () => {
    for (const path of ['/', '/sitemap.xml', '/api/listings']) {
      const res = await call(path, { sitePublic: true, envExtra: { DB: undefined } });
      expect(res.status).toBe(503);
      expect(res.headers.get('X-Site-Paused')).toBe('1');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      if (path.startsWith('/api/')) expect((await res.json()).paused).toBe(true);
    }
  });

  it('checks the pause switch again after the rate limit and before storing or sending forms', async () => {
    const email = fakeEmail();
    for (const [path, table, body] of [
      ['/api/requests', 'provider_requests', validRequest()],
      ['/api/barriers', 'barrier_reports', { county: 'Warren', barriers: ['food'], turnstile_token: 'pass-token:barrier' }],
      ['/api/listing-reports', 'listing_reports', { listing_id: 'sample-food-pantry', reason: 'phone', turnstile_token: 'pass-token:report' }],
    ]) {
      await pause(false);
      let first = true;
      const DB = {
        prepare: (sql) => env.DB.prepare(sql),
        async batch(statements) {
          const result = await env.DB.batch(statements);
          if (first) {
            first = false;
            await env.DB.prepare('UPDATE site_notice SET paused=1').run();
          }
          return result;
        },
      };
      const res = await call(path, { method: 'POST', sitePublic: true, body, envExtra: { DB, SEND_EMAIL: email.binding } });
      expect(res.status, path).toBe(503);
      expect(res.headers.get('X-Site-Paused')).toBe('1');
      expect(await countRows(table)).toBe(0);
    }
    expect(email.sent).toHaveLength(0);
  });

  it('keeps the admin panel working while paused, and turns back on', async () => {
    await pause(true);
    const t = await token();
    expect((await call('/api/admin/listings', { as: t })).status).toBe(200);
    expect((await (await call('/api/admin/pause', { as: t })).json()).paused).toBe(true);
    await pause(false);
    expect(await (await call('/', { sitePublic: true })).text()).not.toContain('is paused for now');
  });

  it('the pause page\'s style and cleanup script still load while paused', async () => {
    await pause(true);
    const js = await call('/js/paused.js', { sitePublic: true });
    expect(await js.text()).toContain('serviceWorker');
    const css = await call('/css/site.css', { sitePublic: true });
    expect(await css.text()).toContain('.paused-page');
  });

  it('the SITE_PAUSED setting is a backup switch', async () => {
    const res = await call('/', { sitePublic: true, envExtra: { SITE_PAUSED: 'true' } });
    expect(await res.text()).toContain('is paused for now');
  });

  it('only the owner can switch it, and the value must be true or false', async () => {
    expect((await call('/api/admin/pause', { method: 'PUT', body: { paused: true } })).status).not.toBe(200);
    expect((await call('/', { sitePublic: true })).status).toBe(200);
    expect(await (await call('/', { sitePublic: true })).text()).not.toContain('is paused for now');
    expect((await call('/api/admin/pause', { method: 'PUT', as: await token(), body: { paused: 'yes' } })).status).toBe(422);
  });

  it('fails closed on cold or warm read failures and a missing row', async () => {
    const broken = { prepare() { throw new Error('unavailable'); } };
    const as = await token();
    const read = async (DB) => (await call('/api/admin/pause', { as, envExtra: { DB } })).json();
    const unknown = { paused: true, state: 'unknown' };
    expect(await read(broken)).toMatchObject(unknown);
    expect(await read(env.DB)).toMatchObject({ paused: false, state: 'open' });
    const on = { sitePublic: true, envExtra: { PUBLIC_CACHE: 'on' } };
    await (await call('/api/listings', on)).text();
    expect(await read(broken)).toMatchObject(unknown);
    expect((await call('/api/listings', { sitePublic: true, envExtra: { ...on.envExtra, DB: broken } })).status).toBe(503);
    expect(await (await pause(true)).json()).toMatchObject({ paused: true, state: 'paused' });
    await env.DB.prepare('DELETE FROM site_notice').run();
    expect(await read(env.DB)).toMatchObject(unknown);
    expect((await call('/api/listings', on)).status).toBe(503);
  });
});
