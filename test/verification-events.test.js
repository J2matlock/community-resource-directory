import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { call, countRows, interceptListingWrite, OWNER, resetDb, token } from './helpers.js';
import { todayLocal, addListItem, renameListItem, getListing } from '../src/db/admin.js';
import { SCHEMA_VERSION } from '../src/lib/backup-tables.js';

const pantry = 'sample-food-pantry';
const dental = 'sample-dental-clinic';
const path = (id) => '/api/admin/listings/' + id;
let as;
const get = async (url) => (await call(url, { as })).json();
const session = (body, id = pantry, DB = env.DB) =>
  call(path(id) + '/call-session', { method: 'POST', as, body, envExtra: { DB } });

async function children(id) {
  const insert = async (sql) => (await env.DB.prepare(sql + ' RETURNING id').bind(id).first()).id;
  const report = await insert("INSERT INTO listing_reports (listing_id, reason) VALUES (?, 'hours_wrong')");
  const request = await insert("INSERT INTO provider_requests (listing_id, fields) VALUES (?, '{}')");
  const review = await insert("INSERT INTO review_items (listing_id, key, title, kind) VALUES (?, lower(hex(randomblob(8))), 'Hours?', 'call')");
  return { report, request, review };
}

function payload({ report, request, review }) {
  return {
    operation_id: 'op-1', expected_version: 1, method: 'phone', outcome: 'changed', note: 'Front desk confirmed.',
    changes: { hours: 'Fridays' }, clear_review_by: true,
    review_answers: [{ id: review, expected_version: 1, status: 'done', note: 'Called.' }],
    resolve_report_ids: [report], report_disposition: 'confirmed_fixed',
    handle_request_id: request, handle_note: 'Confirmed hours.',
  };
}

describe('Verification events', () => {
  beforeEach(async () => {
    await resetDb();
    as = await token();
  });

  it('copies only linked reports from the legacy table during migration 0013', async () => {
    const queries = env.TEST_MIGRATIONS.find((m) => m.name.includes('0013_verification')).queries;
    const create = queries.find((q) => q.includes('CREATE TABLE listing_reports_new'));
    const copy = queries.find((q) => q.includes('INSERT INTO listing_reports_new'));
    const [, , , , linked] = await env.DB.batch([
      env.DB.prepare('CREATE TABLE legacy_reports (id INTEGER PRIMARY KEY, listing_id TEXT, reason TEXT, created_at TEXT)'),
      env.DB.prepare(`INSERT INTO legacy_reports VALUES (1, 'missing', 'phone', '2025-01-01'), (2, ?, 'full', '2025-01-01')`).bind(pantry),
      env.DB.prepare(create),
      env.DB.prepare(copy.replace('FROM listing_reports r', 'FROM legacy_reports r')),
      env.DB.prepare('SELECT listing_id FROM listing_reports_new'),
      env.DB.prepare('DROP TABLE listing_reports_new'),
      env.DB.prepare('DROP TABLE legacy_reports'),
    ]);
    expect(linked.results).toEqual([{ listing_id: pantry }]);
  });

  it('never lets online checks advance the verified date', async () => {
    for (const outcome of ['confirmed', 'changed', 'closed']) {
      expect((await session({ method: 'online', outcome, expected_version: 1 })).status).toBe(422);
    }
    const res = await session({ method: 'online', outcome: 'online_checked', expected_version: 1 });
    expect((await res.json()).listing).toMatchObject({ last_verified: '2026-01-15', last_checked_online: todayLocal() });
    expect(await countRows('verification_events')).toBe(1);
  });

  it('uses category flags on standalone review answers after a rename', async () => {
    await env.DB.prepare(`UPDATE categories SET behavior_flags='["sensitive"]' WHERE name='Food'`).run();
    await renameListItem(env.DB, 'categories', 'Food', 'Support', OWNER);
    await env.DB.prepare('UPDATE listings SET is_sensitive=0 WHERE id=?').bind(pantry).run();
    const { review } = await children(pantry);
    const res = await call('/api/admin/review/' + review, {
      as, method: 'POST', body: { status: 'done', note: '5 1st Rd' },
    });
    expect(res.status).toBe(422);
    expect(await countRows('review_item_history')).toBe(0);
  });

  it('preserves stable category IDs, flags and recheck dates across a rename', async () => {
    expect(SCHEMA_VERSION).toBe('0015');
    const db = env.DB;
    await renameListItem(db, 'categories', 'Food', 'Groceries', OWNER);
    await addListItem(db, 'categories', 'Food');
    const { results } = await db.prepare("SELECT name,slug,behavior_flags FROM categories WHERE slug LIKE 'food%' ORDER BY slug").all();
    expect(results).toEqual([
      { name: 'Groceries', slug: 'food', behavior_flags: '["fast_recheck"]' },
      { name: 'Food', slug: 'food-2', behavior_flags: '["fast_recheck"]' },
    ]);
    expect(await getListing(db, pantry)).toMatchObject({ category: 'Groceries', recheck_due: '2026-04-15' });
  });

  it('commits the listing, event, selected reports, review, request, histories and revision once', async () => {
    const ids = await children(dental);
    const other = await children(dental);
    const body = payload(ids);
    body.resolve_report_ids.push(other.report);
    await env.DB.prepare("INSERT INTO listing_reports (listing_id, reason) VALUES (?, 'closed')").bind(dental).run();
    const response = await session(body, dental);
    expect(response.status).toBe(200);
    const { listing, event } = await response.json();
    expect(listing).toMatchObject({ hours: 'Fridays', last_verified: todayLocal(), version: 2, review_by: '' });
    expect(event).toMatchObject({ listing_id: dental, operation_id: 'op-1', outcome: 'changed', method: 'phone',
      actor: OWNER, resolved_reports: 2, note: body.note });
    const retry = await (await session(body, dental)).json();
    expect(retry).toMatchObject({ ok: true, idempotent: true, event, listing });
    expect((await session(body)).status).toBe(409);
    const { history, open_reports } = await get(path(dental));
    expect(history.map((h) => h.field).sort()).toEqual(['hours', 'last_verified', 'review_by']);
    expect(history.every((h) => h.operation_id === 'op-1')).toBe(true);
    expect(open_reports).toHaveLength(1);
    expect(open_reports[0].reason).toBe('closed');
    const resolved = await env.DB.prepare('SELECT * FROM listing_reports WHERE resolved_event_id = ?').bind(event.id).all();
    expect(resolved.results).toHaveLength(2);
    expect(resolved.results[0]).toMatchObject({ disposition: 'confirmed_fixed', resolved_at: event.created_at });
    expect(await env.DB.prepare('SELECT * FROM review_items WHERE id = ?').bind(ids.review).first())
      .toMatchObject({ version: 2, workflow_state: 'answered', owner_note: 'Called.' });
    expect(await env.DB.prepare('SELECT * FROM review_item_history').first()).toMatchObject({ review_item_id: ids.review, actor: OWNER });
    expect(await env.DB.prepare('SELECT * FROM provider_requests WHERE id = ?').bind(ids.request).first())
      .toMatchObject({ status: 'Handled', handled_note: 'Confirmed hours.' });
    expect(await countRows('verification_events')).toBe(1);
    expect(await countRows('review_item_history')).toBe(1);
    expect((await get('/api/admin/health')).public_revision).toBe(2);
    expect(await (await call('/api/listings', { sitePublic: true })).text()).not.toContain(body.note);
  });

  it('deduplicates simultaneous submissions with the same operation ID', async () => {
    const body = payload(await children(pantry));
    const results = await Promise.all([session(body), session(body)]);
    const replies = await Promise.all(results.map((r) => r.json()));
    expect(replies.filter((r) => r.idempotent)).toHaveLength(1);
    expect(replies[0].event).toEqual(replies[1].event);
    expect(await countRows('verification_events')).toBe(1);
    expect(await countRows('review_item_history')).toBe(1);
  });

  it('distinguishes attempts, scheduled callbacks, online checks, and confirmations', async () => {
    const post = async (expected_version, outcome, extra = {}) =>
      (await session({ expected_version, outcome, ...extra })).json();
    for (const [version, outcome] of [[1, 'no_answer'], [2, 'left_message'], [3, 'online_checked']]) {
      const { listing } = await post(version, outcome);
      expect(listing.last_verified).toBe('2026-01-15');
      if (outcome === 'online_checked') expect(listing.last_checked_online).toBe(todayLocal());
    }
    const future = await post(4, 'callback', { callback_on: '2999-01-01' });
    expect(future.event.callback_on).toBe('2999-01-01');
    expect((await get('/api/admin/recheck')).callbacks_upcoming[0].id).toBe(pantry);
    const callback = await post(5, 'callback', { callback_on: todayLocal() });
    expect(callback.listing.last_verified).toBe('2026-01-15');
    expect((await get('/api/admin/recheck')).callbacks_due[0].id).toBe(pantry);
    expect((await get('/api/admin/health')).counts.callbacks_due).toBe(1);
    const confirmed = await post(6, 'confirmed');
    expect(confirmed.listing.last_verified).toBe(todayLocal());
    expect((await get('/api/admin/recheck')).callbacks_due).toEqual([]);
    const closed = await post(7, 'closed');
    expect(closed.listing).toMatchObject({ status: 'Temporarily closed', retired: false });
    expect((await post(8, 'closed', { confirm_retire: true })).listing.retired).toBe(true);
  });

  it('rejects unsafe or malformed sessions before writing anything', async () => {
    for (const extra of [
      { outcome: 'maybe' }, { method: 'bad' }, { note: 5 }, { note: 'x'.repeat(501) },
      { note: 'Client SSN 123-45-6789' }, { outcome: 'callback', callback_on: '2027-02-29' },
      { changes: { last_verified: todayLocal() } }, { changes: { retired: true } }, { changes: { phone: 988 } },
      { changes: { category: 'Missing' } }, { review_answers: [null] }, { resolve_report_ids: [1, 1] },
      { handle_note: 'Shelter is located at 12 Elm Street.', handle_request_id: 1 }, { report_disposition: 'open' },
    ]) {
      expect([400, 422]).toContain((await session({ expected_version: 1, outcome: 'no_answer', ...extra })).status);
    }
    expect((await session({ outcome: 'confirmed' })).status).toBe(400);
    expect(await countRows('verification_events')).toBe(0);
    expect((await get(path(pantry))).listing.version).toBe(1);
  });

  it('rejects each foreign or stale child without claiming any of the others', async () => {
    const own = await children(pantry);
    const foreign = await children(dental);
    const body = payload(own);
    for (const extra of [
      { handle_request_id: foreign.request }, { resolve_report_ids: [own.report, foreign.report] },
      { review_answers: [{ id: foreign.review, status: 'done' }] },
      { review_answers: [{ id: own.review, status: 'done', expected_version: 2 }] },
      { expected_version: 2 },
    ]) expect((await session({ ...body, ...extra })).status).toBe(409);
    await env.DB.prepare("UPDATE listing_reports SET disposition = 'duplicate' WHERE id = ?").bind(own.report).run();
    expect((await session(body)).status).toBe(409);
    expect(await countRows('verification_events')).toBe(0);
    expect(await countRows('listing_history')).toBe(0);
    expect(await countRows('review_item_history')).toBe(0);
    expect((await get('/api/admin/health')).counts.open_requests).toBe(2);
    expect((await get(path(pantry))).listing.version).toBe(1);
  });

  it('checks the review version again inside the transaction', async () => {
    const ids = await children(pantry);
    const DB = interceptListingWrite(async (statements) => {
      await env.DB.prepare('UPDATE review_items SET version = version + 1').run();
      return env.DB.batch(statements);
    });
    expect((await session(payload(ids), pantry, DB)).status).toBe(409);
    expect(await countRows('verification_events')).toBe(0);
    expect(await countRows('listing_history')).toBe(0);
    expect(await countRows('review_item_history')).toBe(0);
    expect(await get('/api/admin/health')).toMatchObject({ public_revision: 1, counts: { open_requests: 1, open_reports: 1 } });
  });

  it('does not overwrite a report or request resolved while the session was being saved', async () => {
    for (const child of ['request', 'report']) {
      const ids = await children(pantry);
      const DB = interceptListingWrite(async (statements) => {
        const sql = child === 'request' ? "UPDATE provider_requests SET status = 'Handled' WHERE id = ?"
          : "UPDATE listing_reports SET disposition = 'duplicate' WHERE id = ?";
        await env.DB.prepare(sql).bind(ids[child]).run();
        return env.DB.batch(statements);
      });
      expect((await session(payload(ids), pantry, DB)).status).toBe(409);
      expect((await env.DB.prepare('SELECT disposition FROM listing_reports WHERE id = ?').bind(ids.report).first()).disposition)
        .toBe(child === 'report' ? 'duplicate' : 'open');
      expect((await env.DB.prepare('SELECT status FROM provider_requests WHERE id = ?').bind(ids.request).first()).status)
        .toBe(child === 'request' ? 'Handled' : 'New');
    }
    expect(await countRows('verification_events')).toBe(0);
    expect(await countRows('review_item_history')).toBe(0);
    expect((await get(path(pantry))).listing.version).toBe(1);
  });

  it('rolls back the listing and children when the final statement fails', async () => {
    const ids = await children(pantry);
    const DB = interceptListingWrite((statements) => {
      const fail = env.DB.prepare('UPDATE listings SET version = 0 WHERE id = ?').bind(pantry);
      return env.DB.batch([...statements, fail]);
    });
    expect((await session(payload(ids), pantry, DB)).status).toBe(500);
    expect(await countRows('verification_events')).toBe(0);
    expect(await countRows('listing_history')).toBe(0);
    expect(await countRows('review_item_history')).toBe(0);
    expect((await get(path(pantry))).listing.version).toBe(1);
    expect(await get('/api/admin/health')).toMatchObject({ public_revision: 1,
      counts: { open_requests: 1, open_reports: 1, open_questions: 1 } });
  });

  it('handles a website correction with PATCH and no call event, rejecting stale requests', async () => {
    const { request } = await children(pantry);
    const patch = (body) => call(path(pantry), { method: 'PATCH', as, body: { handle_request_id: request, hours: 'Online', ...body } });
    expect((await patch({ expected_updated_at: '2025-01-01T00:00:00.000Z' })).status).toBe(200);
    expect((await patch({ expected_version: 2, hours: 'Stale' })).status).toBe(409);
    expect((await get(path(pantry))).listing).toMatchObject({ version: 2, hours: 'Online' });
    expect(await countRows('verification_events')).toBe(0);
    expect((await get('/api/admin/health')).counts.open_requests).toBe(0);
  });

  it('returns operational counts without visitor data or private content', async () => {
    await children(pantry);
    await env.DB.prepare("INSERT INTO review_items (key, title, kind) VALUES ('q', 'Unlinked', 'check')").run();
    const health = await get('/api/admin/health');
    const queues = await get('/api/admin/recheck');
    expect(health).toMatchObject({ schema_version: SCHEMA_VERSION, public_revision: 1, pause: { state: 'open', paused: false },
      backup: { status: 'unknown' }, daily_maintenance: { status: 'unknown' } });
    expect(health.counts).toMatchObject({
      total_public: 3, total_internal: 1, total_retired: 1, open_requests: 1, unsent_request_emails: 1,
      open_reports: 1, open_questions: 2, unlinked_open_questions: 1, answered_unapplied: 0,
      due_now: queues.listings.length, due_soon: queues.due_soon.length, callbacks_due: 0,
      pending_proposals: 0, pending_discoveries: 0, failing_sources: 0,
    });
    expect(JSON.stringify(health)).not.toMatch(/PRIVATE-MARKER|ip_hash|visitor|Unlinked/);
  });
});
