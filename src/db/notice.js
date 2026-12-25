// The site notice: one short plain-text message the owner can switch on for
// every public page, with an optional last day. Stored as a single row.

export const NOTICE_LEVELS = ['info', 'urgent'];
export const NOTICE_MAX = 280;

export async function getNotice(db) {
  const row = await db.prepare('SELECT message, level, ends_on, updated_at FROM site_notice WHERE id = 1').first();
  return row ?? { message: '', level: 'info', ends_on: '', updated_at: '' };
}

// The notice to show today, or null. `today` is YYYY-MM-DD in New York time.
// Cache only the message for up to 30 seconds, scoped to the current
// generation and revision. The pause switch is always read independently.
let noticeMemo = { value: null, at: 0 };
/** Forget the remembered notice (tests, and the pause switch). */
export function forgetNoticeMemo() { noticeMemo = { value: null, at: 0 }; }
export async function getActiveNotice(db, today, revision) {
  if (revision !== noticeMemo.revision || Date.now() - noticeMemo.at >= 30_000) {
    try {
      noticeMemo = { revision, value: await getNotice(db), at: Date.now() };
    } catch {
      return null;
    }
  }
  const n = noticeMemo.value;
  if (!n || !n.message) return null;
  if (n.ends_on && n.ends_on < today) return null;
  return n;
}

export async function saveNotice(db, { message, level, ends_on }) {
  // An unrelated notice edit must never recreate a missing pause row as open.
  const result = await db.prepare(`UPDATE site_notice SET message = ?, level = ?, ends_on = ?,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), public_revision = public_revision + 1 WHERE id = 1`)
    .bind(message, level, ends_on).run();
  if (result.meta.changes !== 1) throw new Error('ERR_DB');
  forgetNoticeMemo();
  return getNotice(db);
}

// Read both switches and the cache namespace together. An outage must
// never reuse a previously open switch, including on edge-cache hits.
export async function getPublicRevision(db) {
  return db.prepare('SELECT paused, public_revision, cache_generation FROM site_notice WHERE id = 1').first();
}

export function pauseStateFromRow(row, env) {
  if (env?.SITE_PAUSED === 'true' || row?.paused === 1) return { paused: true, state: 'paused' };
  if (row?.paused === 0 && Number.isInteger(row.public_revision) && row.cache_generation) {
    return { paused: false, state: 'open' };
  }
  return { paused: true, state: 'unknown' };
}

export async function getPublicState(db, env) {
  if (env?.SITE_PAUSED === 'true') return { paused: true, state: 'paused' };
  try {
    const row = await getPublicRevision(db);
    const pause = pauseStateFromRow(row, env);
    return pause.paused ? pause : { ...row, ...pause };
  } catch {
    console.error('ERR_DB');
  }
  return { paused: true, state: 'unknown' };
}

export async function getPauseState(db, env) {
  const { paused, state } = await getPublicState(db, env);
  return { paused, state };
}

export async function isPaused(db, env) {
  return (await getPauseState(db, env)).state !== 'open';
}

// Include the statement in the same D1 transaction as the mutation.
export function revisionStatement(db, conditional = false) {
  return db.prepare('UPDATE site_notice SET public_revision = public_revision + 1 WHERE id = 1' +
    (conditional ? ' AND changes() = 1' : ''));
}

export async function bumpPublicRevision(db) {
  await revisionStatement(db).run();
  return getPublicRevision(db);
}

export async function setPaused(db, paused) {
  await db.prepare(`INSERT INTO site_notice (id, paused, cache_generation, updated_at) VALUES (1, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(id) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at,
    public_revision = public_revision + 1`).bind(paused ? 1 : 0, crypto.randomUUID()).run();
  forgetNoticeMemo();
  return paused;
}
