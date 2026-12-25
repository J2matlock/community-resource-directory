// Owner-only review queue. Individual answers and call sessions share the
// same validation, optimistic update and audit trail.
import { UserError, validateReviewAnswer, isDvListing, isRealDate } from '../validate.js';
import { getListing } from './admin.js';

const STATES = ['open', 'answered', 'deferred', 'completed'];

export async function listReviewItems(db, { workflow = 'all', linked = 'all' } = {}) {
  if (![...STATES, 'all'].includes(workflow) || !['yes', 'no', 'all'].includes(linked)) {
    throw new UserError(400, 'Unknown review filter.');
  }
  const conditions = [];
  if (workflow !== 'all') conditions.push('workflow_state = ?');
  if (linked !== 'all') conditions.push(linked === 'yes' ? "listing_id != ''" : "listing_id = ''");
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const filtered = (sql) => workflow === 'all' ? db.prepare(sql) : db.prepare(sql).bind(workflow);
  const [items, history] = await db.batch([
    filtered(`SELECT * FROM review_items${where} ORDER BY sort, id`),
    filtered(`SELECT * FROM review_item_history WHERE review_item_id IN (SELECT id FROM review_items${where})
      ORDER BY id DESC LIMIT 25`),
  ]);
  return { items: items.results, history: history.results };
}

export async function listOpenReviewByListing(db) {
  const { results } = await db.prepare(
    `SELECT id, kind, grp, title, detail, listing_id, source, version, workflow_state FROM review_items
     WHERE workflow_state = 'open' AND kind != 'info' AND listing_id != ''
     ORDER BY sort, id`,
  ).all();
  return results;
}

export async function listOpenReviewForListing(db, listingId) {
  return (await db.prepare(`SELECT * FROM review_items
    WHERE listing_id = ? AND workflow_state = 'open' AND kind != 'info'
    ORDER BY sort, id`).bind(listingId).all()).results;
}

function conflict() {
  return new UserError(409, 'The review item changed. Reload it and try again.');
}

export function prepareAnswer(item, body, sensitive) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      (body.reopen !== undefined && typeof body.reopen !== 'boolean') ||
      (body.expected_version !== undefined && (!Number.isSafeInteger(body.expected_version) || body.expected_version < 1))) {
    throw new UserError(400, 'Invalid review answer or version.');
  }
  if (body.expected_version !== undefined && item.version !== body.expected_version) throw conflict();
  const dv = sensitive || /domestic violence|\bDV\b|shelter/i.test(`${item.title} ${item.grp}`);
  if (body.workflow_state !== undefined && !STATES.includes(body.workflow_state)) {
    throw new UserError(422, 'Unknown workflow state.');
  }
  const priorStatus = body.status === undefined && body.workflow_state ? item.status : body.status;
  const status = body.reopen ? 'open' : priorStatus;
  const note = body.note === undefined ? item.owner_note : body.note;
  const { value, error } = validateReviewAnswer(item.kind, { status, note }, { dv });
  if (!value || typeof note !== 'string') throw new UserError(422, error || 'Expected a text note.');
  const unchanged = status === item.status && value.note === item.owner_note;
  const inferred = status === 'open' ? 'open' : status === 'later' ? 'deferred' : 'answered';
  const state = body.reopen ? 'open' : body.workflow_state ??
    (unchanged ? (item.applied_at ? 'completed' : item.workflow_state) : inferred);
  const priorDate = state === 'deferred' ? item.deferred_until : '';
  const until = body.reopen || body.deferred_until === undefined ? priorDate : body.deferred_until;
  if (until !== '' && (!isRealDate(until) || state !== 'deferred')) {
    throw new UserError(422, 'Choose a valid workflow and deferral date.');
  }
  return { item, status, note: value.note, state, until, applied: unchanged ? item.applied_at : '' };
}

export function answerStatements(db, answer, who, t, chained = false) {
  const { item, status, note, state, until, applied } = answer;
  return [
    db.prepare(`UPDATE review_items SET status = ?, owner_note = ?, workflow_state = ?, deferred_until = ?,
      applied_at = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND version = ? AND listing_id = ?${chained ? ' AND changes() = 1' : ''}`)
      .bind(status, note, state, until, applied, t, item.id, item.version, item.listing_id),
    db.prepare(`INSERT INTO review_item_history
      (review_item_id, old_status, new_status, old_workflow_state, new_workflow_state, old_note, new_note, actor, changed_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`)
      .bind(item.id, item.status, status, item.workflow_state, state, item.owner_note, note, who, t),
  ];
}

export async function answerReviewItem(db, rawId, body, who) {
  if (!/^\d{1,10}$/.test(String(rawId))) throw new UserError(404, 'Item not found.');
  const item = await db.prepare('SELECT * FROM review_items WHERE id = ?').bind(Number(rawId)).first();
  if (!item) throw new UserError(404, 'Item not found.');
  const listing = item.listing_id && await getListing(db, item.listing_id);
  const answer = prepareAnswer(item, body, isDvListing(listing));
  const [update, , saved] = await db.batch([
    ...answerStatements(db, answer, who, new Date().toISOString()),
    db.prepare('SELECT * FROM review_items WHERE id = ?').bind(item.id),
  ]);
  if (update.meta.changes !== 1) throw conflict();
  return saved.results[0];
}
