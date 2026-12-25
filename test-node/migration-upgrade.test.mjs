import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { SCHEMA_VERSION } from '../src/lib/backup-tables.js';

test('upgrade populated D1 schema through latest migration without losing reports or review state', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  const files = readdirSync('migrations').filter(f => f.endsWith('.sql')).sort();
  assert.equal(SCHEMA_VERSION, '0015');
  const count = Number(SCHEMA_VERSION);
  assert.deepEqual(files.map(f => f.slice(0, 4)), Array.from({ length: count }, (_, i) => String(i + 1).padStart(4, '0')));
  for (const file of files) {
    db.exec(readFileSync('migrations/' + file, 'utf8'));
    if (file.startsWith('0010')) db.exec(`
      INSERT INTO categories VALUES ('Food'), ('Domestic Violence');
      INSERT INTO listings (id,name,category) VALUES ('a','Practice A','Food'), ('b','Practice B','Domestic Violence');
      INSERT INTO listing_reports (id,listing_id,reason,created_at) VALUES
        (14,'a','phone','2026-01-01T00:00:00Z'),
        (15,'a','closed','2026-01-03T00:00:00Z'),
        (16,'b','full','2026-01-01T00:00:00Z');
      INSERT INTO review_items (key,kind,title,status) VALUES
        ('a','task','A','open'), ('b','idea','B','later'), ('c','task','C','done');
    `);
    if (file.startsWith('0011')) db.exec(`
      INSERT INTO review_items (key,kind,title,status,applied_at) VALUES ('d','idea','D','yes','2026-01-05');
      INSERT INTO listing_history (listing_id,field,changed_by,changed_at) VALUES
        ('a','last_verified','owner','2026-01-03T00:00:00Z'),
        ('a','name','owner','2026-01-01T00:00:00.001Z'),
        ('a','last_verified','owner','2026-01-01T00:00:00.500Z');
    `);
    if (file.startsWith('0014')) db.exec(`
      INSERT INTO categories (name) VALUES ('Crisis'), ('Crisis Help'), ('Housing & Shelter'),
        ('Rent & Utilities'), ('Rent, Utility and Emergency Help'), ('Mental Health'),
        ('!!!'), ('🎉'), ('A B'), ('A-B'), ('A-B-2'), ('custom-212121');
    `);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [], file);
  }
  const values = sql => db.prepare(sql).all().map(Object.values);
  assert.deepEqual(values('SELECT id,listing_id,reason,created_at,disposition,resolved_at FROM listing_reports ORDER BY id'), [
    [14, 'a', 'phone', '2026-01-01T00:00:00Z', 'confirmed_accurate', '2026-01-01T00:00:00.500Z'],
    [15, 'a', 'closed', '2026-01-03T00:00:00Z', 'open', ''],
    [16, 'b', 'full', '2026-01-01T00:00:00Z', 'open', ''],
  ]);
  assert.deepEqual(values('SELECT key,workflow_state,version FROM review_items ORDER BY key'), [
    ['a', 'open', 1], ['b', 'deferred', 1], ['c', 'answered', 1], ['d', 'completed', 1],
  ]);
  assert.deepEqual(values('SELECT id,is_sensitive,version FROM listings ORDER BY id'), [['a', 0, 1], ['b', 1, 1]]);
  const categories = values('SELECT name,slug,behavior_flags FROM categories');
  assert.equal(new Set(categories.map(([, slug]) => slug)).size, categories.length);
  for (const [, slug] of categories) assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  for (const [name, slug, flags] of [
    ['Domestic Violence', 'domestic-violence', ['sensitive', 'fast_recheck']],
    ['Crisis', 'crisis', ['crisis', 'fast_recheck']],
    ['Food', 'food', ['fast_recheck']],
    ['Housing & Shelter', 'housing-and-shelter', ['fast_recheck']],
    ['Rent & Utilities', 'rent-and-utilities', ['fast_recheck']],
    ['Rent, Utility and Emergency Help', 'rent-utility-and-emergency-help', ['fast_recheck']],
    ['Mental Health', 'mental-health', []],
  ]) assert.deepEqual(categories.find(row => row[0] === name), [name, slug, JSON.stringify(flags)]);
  assert.throws(() => db.exec("UPDATE categories SET slug = 'food' WHERE name = 'Crisis'"), /UNIQUE/);
  assert.throws(() => db.exec("UPDATE categories SET behavior_flags = '{}'"), /CHECK/);
  const schema = new Map(values('SELECT name,type FROM sqlite_schema'));
  for (const name of ['listing_aliases', 'operational_health', 'listing_reports', 'verification_events',
    'review_item_history', 'barrier_daily_totals', 'barrier_daily_meta',
    'monitor_sources', 'monitor_source_links', 'monitor_runs', 'monitor_observations',
    'resource_proposals', 'proposal_fields', 'discovery_candidates', 'external_resource_ids',
    'field_protections', 'resource_events']) assert.equal(schema.get(name), 'table', name);
  for (const name of ['idx_categories_slug', 'idx_listings_public_id', 'idx_listing_aliases_listing', 'idx_listings_public_nocase',
    'idx_history_listing_field_time', 'idx_listing_reports_listing', 'idx_reports_created_listing',
    'idx_verification_op_id', 'idx_verification_listing_time', 'idx_review_listing_status_sort',
    'idx_review_history_item']) assert.equal(schema.get(name), 'index', name);
  assert.throws(() => db.exec("INSERT INTO listing_reports (listing_id,reason) VALUES ('missing','phone')"), /FOREIGN KEY/);
  db.exec("INSERT INTO listing_reports (listing_id,reason) VALUES ('a','hours_wrong')");
  assert.equal(db.prepare('SELECT MAX(id) AS id FROM listing_reports').get().id, 17);
});

test('renaming a migrated category preserves flags, identity and public safeguards', async t => {
  const { renameListItem, addListItem, getListing } = await import('../src/db/admin.js');
  const { getPublicDirectory, getPublicListingByAnyId } = await import('../src/db/public.js');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
    if (file.startsWith('0015')) db.exec(`
      INSERT INTO categories (name) VALUES ('Domestic Violence');
      INSERT INTO listings (id,name,category,last_verified) VALUES ('practice','Practice','Domestic Violence','2026-01-31');
    `);
    db.exec(readFileSync('migrations/' + file, 'utf8'));
  }
  const d1 = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      let args = [];
      return {
        bind(...params) { args = params; return this; },
        first() { return stmt.get(...args); },
        all() { return { results: stmt.all(...args) }; },
      };
    },
    batch(stmts) {
      db.exec('BEGIN');
      try {
        const result = stmts.map(s => s.all());
        db.exec('COMMIT');
        return result;
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    },
  };
  await renameListItem(d1, 'categories', 'Domestic Violence', 'Safe Support', 'test');
  await addListItem(d1, 'categories', 'Domestic Violence');
  const rows = db.prepare('SELECT name,slug,behavior_flags FROM categories ORDER BY slug').all();
  assert.deepEqual(rows.map(Object.values), [
    ['Safe Support', 'domestic-violence', '["sensitive","fast_recheck"]'],
    ['Domestic Violence', 'domestic-violence-2', '["sensitive","fast_recheck"]'],
  ]);
  // Simulate a legacy listing without a persisted sensitivity bit.
  db.exec('UPDATE listings SET is_sensitive = 0');
  assert.equal((await getListing(d1, 'practice')).recheck_due, '2026-04-30');
  const { listings } = await getPublicDirectory(d1);
  assert.equal(listings[0].is_sensitive, true);
  assert.notEqual(listings[0].id, 'practice');
  assert.equal(await getPublicListingByAnyId(d1, 'practice'), null);
  assert.equal(Object.hasOwn(listings[0], 'behavior_flags'), false);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
