// "To review" (admin only): the owner answers decisions, checks and ideas.
// Items never reach public routes, and answers are checked like other input.

import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { call, token, resetDb } from './helpers.js';

async function seed() {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO review_items (key, kind, grp, title, detail) VALUES ('k1', 'decision', 'Decisions', 'Keep the footer line?', 'PRIVATE-REVIEW-MARKER')"),
    env.DB.prepare("INSERT INTO review_items (key, kind, grp, title, listing_id) VALUES ('k2', 'call', 'Call list', 'Call the pantry', 'sample-food-pantry')"),
  ]);
  const { results } = await env.DB.prepare('SELECT id, key FROM review_items ORDER BY id').all();
  return Object.fromEntries(results.map((r) => [r.key, r.id]));
}

describe('To review', () => {
  beforeEach(resetDb);

  it('lists items for the owner and saves an answer with a note', async () => {
    const ids = await seed();
    const t = await token();
    const list = await (await call('/api/admin/review', { as: t })).json();
    expect(list.items.map((i) => i.title)).toEqual(['Keep the footer line?', 'Call the pantry']);
    const res = await call(`/api/admin/review/${ids.k1}`, { method: 'POST', as: t, body: { status: 'yes', note: 'Keep it.' } });
    expect(res.status).toBe(200);
    expect((await res.json()).item).toMatchObject({ status: 'yes', owner_note: 'Keep it.' });
    const back = await call(`/api/admin/review/${ids.k1}`, { method: 'POST', as: t, body: { status: 'open', note: '' } });
    expect((await back.json()).item.status).toBe('open');
  });

  it('filters by workflow and linkage, audits changes and refuses stale answers', async () => {
    const { k1, k2 } = await seed();
    const as = await token();
    const post = (body) => call(`/api/admin/review/${k1}`, { method: 'POST', as, body });
    const ids = async (filter) => (await (await call('/api/admin/review?' + filter, { as })).json()).items.map((r) => r.id);
    expect(await ids('workflow=open&linked=yes')).toEqual([k2]);
    expect((await post({ status: 'later', deferred_until: '2026-02-30' })).status).toBe(422);
    const deferred = await (await post({ expected_version: 1, status: 'later', deferred_until: '2027-04-01' })).json();
    expect(deferred.item).toMatchObject({ workflow_state: 'deferred', deferred_until: '2027-04-01', version: 2 });
    expect(await ids('workflow=deferred&linked=no')).toEqual([k1]);
    expect((await post({ expected_version: 1, status: 'yes' })).status).toBe(409);
    await post({ expected_version: 2, status: 'yes', note: 'Keep.' });
    expect(await ids('workflow=answered')).toEqual([k1]);
    await post({ workflow_state: 'completed' });
    expect(await ids('workflow=completed')).toEqual([k1]);
    const reopened = await (await post({ reopen: true })).json();
    expect(reopened.item).toMatchObject({ workflow_state: 'open', status: 'open', version: 5, deferred_until: '' });
    const { results } = await env.DB.prepare('SELECT * FROM review_item_history ORDER BY id').all();
    expect(results).toHaveLength(4);
    expect(results[1]).toMatchObject({ old_status: 'later', new_status: 'yes', old_workflow_state: 'deferred',
      new_workflow_state: 'answered', new_note: 'Keep.', actor: 'owner@example.test' });
  });

  it('only accepts answers that fit the kind of item', async () => {
    const ids = await seed();
    const t = await token();
    expect((await call(`/api/admin/review/${ids.k1}`, { method: 'POST', as: t, body: { status: 'done' } })).status).toBe(422);
    expect((await call(`/api/admin/review/${ids.k2}`, { method: 'POST', as: t, body: { status: 'yes' } })).status).toBe(422);
    expect((await call(`/api/admin/review/${ids.k2}`, { method: 'POST', as: t, body: { status: 'done' } })).status).toBe(200);
    expect((await call('/api/admin/review/999999', { method: 'POST', as: t, body: { status: 'done' } })).status).toBe(404);
  });

  it('refuses client information in a note', async () => {
    const ids = await seed();
    const res = await call(`/api/admin/review/${ids.k1}`, { method: 'POST', as: await token(), body: { status: 'yes', note: 'Client DOB: 01/02/1990' } });
    expect(res.status).toBe(422);
  });

  it('refuses a shelter location in a note, and street addresses on DV items', async () => {
    const ids = await seed();
    const t = await token();
    const r1 = await call(`/api/admin/review/${ids.k2}`, { method: 'POST', as: t, body: { status: 'done', note: 'The shelter is located at 12 Elm Street.' } });
    expect(r1.status).toBe(422);
    await env.DB.prepare("INSERT INTO review_items (key, kind, grp, title) VALUES ('k3', 'call', 'Call list', 'Domestic violence hotline hours')").run();
    const id3 = (await env.DB.prepare("SELECT id FROM review_items WHERE key = 'k3'").first()).id;
    const r2 = await call(`/api/admin/review/${id3}`, { method: 'POST', as: t, body: { status: 'done', note: 'They moved to 12 Elm Street' } });
    expect(r2.status).toBe(422);
    const r3 = await call(`/api/admin/review/${id3}`, { method: 'POST', as: t, body: { status: 'done', note: 'Hotline hours confirmed.' } });
    expect(r3.status).toBe(200);
  });

  it('never shows review items on public routes', async () => {
    await seed();
    for (const path of ['/api/listings', '/', '/learn', '/sitemap.xml']) {
      const res = await call(path, { sitePublic: true });
      expect(await res.text()).not.toContain('PRIVATE-REVIEW-MARKER');
    }
  });

  it('tracks applied_at and clears it if the owner changes their answer', async () => {
    const ids = await seed();
    const t = await token();
    await call(`/api/admin/review/${ids.k1}`, { method: 'POST', as: t, body: { status: 'yes', note: 'First answer' } });
    await env.DB.prepare("UPDATE review_items SET applied_at = '2026-12-01T12:00:00.000Z' WHERE id = ?").bind(ids.k1).run();
    const before = await (await call('/api/admin/review', { as: t })).json();
    expect(before.items.find((i) => i.id === ids.k1).applied_at).toBe('2026-12-01T12:00:00.000Z');
    const same = await (await call(`/api/admin/review/${ids.k1}`, { method: 'POST', as: t, body: { status: 'yes', note: 'First answer' } })).json();
    expect(same.item.applied_at).toBe('2026-12-01T12:00:00.000Z');
    const updated = await (await call(`/api/admin/review/${ids.k1}`, { method: 'POST', as: t, body: { status: 'no', note: 'Changed my mind' } })).json();
    expect(updated.item.applied_at).toBe('');
  });

  it('includes open_questions counts on admin listings only, and clears them when answered', async () => {
    const ids = await seed();
    const t = await token();
    const before = await (await call('/api/admin/listings', { as: t })).json();
    expect(before.listings.find((l) => l.id === 'sample-food-pantry').open_questions).toBe(1);
    expect(before.listings.find((l) => l.id === 'sample-internal-contacts').open_questions).toBe(0);

    const pub = await (await call('/api/listings', { sitePublic: true })).json();
    expect(pub.listings.every((l) => !('open_questions' in l))).toBe(true);

    await call(`/api/admin/review/${ids.k2}`, { method: 'POST', as: t, body: { status: 'done', note: 'Called and verified.' } });
    const after = await (await call('/api/admin/listings', { as: t })).json();
    expect(after.listings.find((l) => l.id === 'sample-food-pantry').open_questions).toBe(0);
  });
});
