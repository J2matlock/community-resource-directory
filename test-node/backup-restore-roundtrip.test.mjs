import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { BACKUP_FORMAT, BACKUP_TABLES, BACKUP_VERSION, SCHEMA_VERSION } from '../src/lib/backup-tables.js';
import { backupToSql } from '../scripts/backup-to-sql.mjs';
import { postImportBackfill } from '../scripts/sync-local.mjs';

const migrations = readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()
  .map(f => readFileSync('migrations/' + f, 'utf8'));

function database(t, version = migrations.length) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of migrations.slice(0, version)) db.exec(sql);
  return db;
}

function snapshot(db) {
  const tables = {};
  for (const name of BACKUP_TABLES) {
    if (db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', name)) {
      tables[name] = db.prepare('SELECT * FROM ' + name).all();
    }
  }
  return tables;
}

function convert(t, backup, gzip) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, gzip ? 'fixture.json.gz' : 'fixture.json');
  const content = JSON.stringify(backup);
  writeFileSync(path, gzip ? gzipSync(content) : content);
  const output = join(dir, 'restore.sql');
  const fd = openSync(output, 'wx');
  try {
    execFileSync(process.execPath, ['scripts/backup-to-sql.mjs', path], { stdio: ['ignore', fd, 'inherit'] });
  } finally { closeSync(fd); }
  return readFileSync(output, 'utf8');
}

const seed = `
  INSERT INTO categories (name) VALUES ('Domestic Violence');
  INSERT INTO listings (id,name,category) VALUES ('fixture','Example''s program','Domestic Violence');
  INSERT INTO listing_history (listing_id,field,changed_by,changed_at)
    VALUES ('fixture','last_verified','owner','2026-01-02T00:00:00Z');
  INSERT INTO listing_reports (id,listing_id,reason,created_at) VALUES (7,'fixture','closed','2026-01-01T00:00:00Z');
  INSERT INTO review_items (id,key,kind,title,status) VALUES (3,'sample','idea','Sample','later');
  UPDATE site_notice SET message = 'Practice notice' WHERE id = 1;
`;

for (const gzip of [false, true]) {
  test('0015 CLI round trip ' + (gzip ? '.json.gz' : '.json'), t => {
    const source = database(t);
    source.exec(seed + `
      UPDATE listings SET is_sensitive=1, public_id='h-abc', version=4;
      INSERT INTO listing_aliases (alias_id,listing_id) VALUES ('h-old','fixture');
      INSERT INTO verification_events (id,listing_id,method,outcome,actor) VALUES (9,'fixture','phone','changed','owner');
      UPDATE listing_reports SET disposition='confirmed_fixed', resolved_event_id=9;
      UPDATE review_items SET workflow_state='deferred';
      INSERT INTO review_item_history (review_item_id,old_status,new_status,old_workflow_state,new_workflow_state,old_note,new_note,actor)
        VALUES (3,'open','later','open','deferred','','','owner');
      INSERT INTO barrier_daily_meta VALUES ('2026-01-01',6,'2026-01-02');
      INSERT INTO barrier_daily_totals VALUES ('2026-01-01','Warren','food',6);
      INSERT INTO operational_health (job_name,status) VALUES ('fixture','success');
    `);
    const tables = snapshot(source);
    assert.deepEqual(Object.keys(tables), BACKUP_TABLES);
    const sql = convert(t, { format: BACKUP_FORMAT, version: BACKUP_VERSION, schema_version: SCHEMA_VERSION, tables }, gzip);
    const restored = database(t);
    restored.exec("INSERT INTO provider_requests (id,fields) VALUES (77,'{}'); DELETE FROM provider_requests;");
    restored.exec(sql);
    assert.deepEqual(snapshot(restored), tables);
    assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(restored.prepare("INSERT INTO provider_requests (fields) VALUES ('{}')").run().lastInsertRowid, 78);
  });
}

test('0011 JSON preserves rows through schema upgrade and identity backfill', t => {
  const legacy = database(t, 11);
  legacy.exec(seed);
  const tables = snapshot(legacy);
  const sql = convert(t, { format: 'resource-directory-backup', version: 1, tables }, false);
  assert.equal(sql, backupToSql({ format: BACKUP_FORMAT, version: 1, tables }));
  const restored = database(t, 11);
  restored.exec(sql);
  assert.deepEqual(snapshot(restored), tables);
  for (const migration of migrations.slice(11)) restored.exec(migration);
  restored.exec(postImportBackfill());
  const after = snapshot(restored);
  assert.equal(after.listing_reports[0].id, 7);
  assert.equal(after.listing_reports[0].disposition, 'confirmed_accurate');
  assert.equal(after.review_items[0].workflow_state, 'deferred');
  assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), []);

  // Local sync can also insert old rows into an already migrated database.
  const current = database(t);
  current.exec(sql + postImportBackfill());
  for (const db of [restored, current]) {
    const result = snapshot(db);
    db.exec(postImportBackfill());
    assert.deepEqual(snapshot(db), result);
    assert.equal(result.categories[0].slug, 'domestic-violence');
    assert.deepEqual(JSON.parse(result.categories[0].behavior_flags), ['sensitive', 'fast_recheck']);
    assert.equal(result.listing_reports[0].disposition, 'confirmed_accurate');
    assert.equal(result.listing_reports[0].resolved_at, '2026-01-02T00:00:00Z');
    assert.equal(result.review_items[0].workflow_state, 'deferred');
    assert.equal(result.listings[0].is_sensitive, 1);
    assert.match(result.listings[0].public_id, /^h-[a-z0-9]+$/);
    assert.equal(result.listings[0].version, 1);
    assert.ok(result.site_notice[0].public_revision >= 1);
    assert.equal(result.listing_reports[0].listing_id, 'fixture');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  }
});

test('bad identifiers and values fail conversion, unknown columns cannot import', t => {
  const backup = row => ({ format: BACKUP_FORMAT, version: BACKUP_VERSION, tables: { categories: [row], listings: [], site_notice: [{ id: 1, paused: 1 }] } });
  for (const bad of [{ 'bad"column': 'x' }, { name: {} }, { name: 'bad\0value' }, null, {}]) {
    assert.throws(() => backupToSql(backup(bad)), /column|SQL value|row/i);
  }
  const db = database(t);
  assert.throws(() => db.exec(backupToSql(backup({ name: 'Food', unknown_column: 1 }))), /column/i);
  assert.deepEqual(snapshot(db).categories, []);
});

test('v2 requires complete core tables and singleton pause state, and SQL uses UTF-8 byte limits', () => {
  const tables = { categories: [], listings: [], site_notice: [{ id: 1, paused: 1 }] };
  const sql = tables => backupToSql({ format: BACKUP_FORMAT, version: 2, tables });
  for (const table of Object.keys(tables)) {
    const partial = { ...tables };
    delete partial[table];
    assert.throws(() => sql(partial), new RegExp(table));
  }
  for (const rows of [[], [{ id: 2 }], [{ id: 1 }], [...tables.site_notice, ...tables.site_notice]]) {
    assert.throws(() => sql({ ...tables, site_notice: rows }), /singleton|site_notice/);
  }
  assert.throws(() => backupToSql({ format: 'resource-directory-backup', version: 2, tables }), /format/);
  assert.throws(() => sql({ ...tables, listings: [{ description: 'é'.repeat(47500) }] }), /95,000 UTF-8 bytes/);
  assert.match(sql({ ...tables, listings: [{ description: 'é'.repeat(47000) }] }), /INSERT INTO listings/);
});
