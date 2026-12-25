// Load a trusted SQL export into local D1 only, keeping local migrations.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { BACKUP_FORMAT, BACKUP_TABLES, RESTORE_DELETE_ORDER } from '../src/lib/backup-tables.js';
import { legacyNeutralId } from '../src/lib/neutral-id.js';
import { classifySensitiveListing } from '../src/lib/listing-rules.js';
import { backupToSql } from './backup-to-sql.mjs';
import { newestBackupPath } from './local-db-drift.mjs';

export function postImportBackfill({ legacyReports = true, legacyReviews = true } = {}) {
  // A migrated target supplies default open states for pre-0013 rows.
  const reports = legacyReports ? `
UPDATE listing_reports AS r SET disposition = 'confirmed_accurate', resolved_at = h.changed_at
FROM listing_history AS h
WHERE r.disposition = 'open' AND r.resolved_at = '' AND r.resolved_event_id IS NULL AND h.id = (
  SELECT v.id FROM listing_history v
  WHERE v.listing_id = r.listing_id AND v.field = 'last_verified'
    AND julianday(v.changed_at) > julianday(r.created_at)
  ORDER BY julianday(v.changed_at), v.id LIMIT 1
);` : '';
  const reviews = legacyReviews ? `
UPDATE review_items SET workflow_state = CASE WHEN applied_at != '' THEN 'completed'
  WHEN status = 'later' THEN 'deferred' ELSE 'answered' END
WHERE workflow_state = 'open' AND (applied_at != '' OR status != 'open');` : '';
  return `UPDATE listings SET is_sensitive = 1
    WHERE category = 'Domestic Violence' OR lower(category) LIKE '%domestic violence%'
       OR lower(tags) LIKE '%domestic violence%' OR lower(name) LIKE '%domestic violence%';
UPDATE listings SET public_id = 'h-' || lower(hex(randomblob(8)))
    WHERE is_sensitive = 1 AND COALESCE(public_id, '') = '';
UPDATE listings SET version = 1 WHERE version IS NULL OR version < 1;
UPDATE site_notice SET public_revision = 1 WHERE public_revision IS NULL OR public_revision < 1;${reports}${reviews}

-- Mirror 0015 only for categories missing their stable identity.
WITH RECURSIVE parts(id, rest, stem) AS (
  SELECT rowid, lower(replace(coalesce(name, ''), '&', ' and ')), '' FROM categories WHERE slug IS NULL OR slug = ''
  UNION ALL
  SELECT id, substr(rest, 2), stem || CASE
    WHEN substr(rest, 1, 1) GLOB '[a-z0-9]' THEN substr(rest, 1, 1)
    WHEN stem = '' OR substr(stem, -1) = '-' THEN ''
    ELSE '-' END
  FROM parts WHERE rest != ''
), names AS (
  SELECT id, rtrim(stem, '-') AS base FROM parts WHERE rest = ''
), ranked AS (
  SELECT id, base, row_number() OVER (PARTITION BY base ORDER BY
    lower(c.name) = replace(base, '-', ' ') DESC, c.name, id) AS n
  FROM names JOIN categories c ON c.rowid = id
)
UPDATE categories AS c SET
  slug = CASE
    WHEN c.name IS NULL THEN 'custom-0' || lower(hex(id))
    WHEN base = '' OR n > 1 OR EXISTS (SELECT 1 FROM categories WHERE slug = ranked.base)
      OR (base LIKE 'custom-%' AND substr(base, 8) NOT GLOB '*[^a-f0-9]*')
      THEN 'custom-' || lower(hex(c.name))
    ELSE base END,
  behavior_flags = CASE
    WHEN base = 'domestic-violence' THEN '["sensitive","fast_recheck"]'
    WHEN base IN ('crisis','crisis-help') THEN '["crisis","fast_recheck"]'
    WHEN base IN ('food','housing-and-shelter','rent-and-utilities','rent-utility-and-emergency-help')
      THEN '["fast_recheck"]'
    ELSE '[]' END
FROM ranked WHERE c.rowid = ranked.id;`;
}

export function buildSyncSql(source) {
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(source);
    const existing = new Set(mem.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    if (!existing.has('listings') || !mem.prepare('SELECT 1 FROM listings LIMIT 1').get()) {
      throw new Error('Missing or empty listings table. Refusing to overwrite local D1.');
    }
    const tables = Object.fromEntries(BACKUP_TABLES.filter((t) => existing.has(t)).map((t) => [t, mem.prepare(`SELECT * FROM ${t}`).all()]));
    const aliases = new Set((tables.listing_aliases ?? []).map((a) => a.alias_id));
    for (const listing of tables.listings) {
      if (!classifySensitiveListing(listing)) continue;
      listing.is_sensitive = 1;
      const alias_id = legacyNeutralId(listing.id);
      if (!aliases.has(alias_id)) {
        (tables.listing_aliases ??= []).push({ alias_id, listing_id: listing.id });
        aliases.add(alias_id);
      }
    }
    const inserts = backupToSql({ format: BACKUP_FORMAT, version: 1, tables });
    return [
      ...RESTORE_DELETE_ORDER.map((t) => `DELETE FROM ${t};`),
      inserts,
      tables.site_notice?.length ? '' : "INSERT INTO site_notice (id, message, level, ends_on, paused, updated_at) VALUES (1, '', 'info', '', 0, CURRENT_TIMESTAMP);",
      postImportBackfill({
        legacyReports: !tables.listing_reports?.[0]?.disposition,
        legacyReviews: !tables.review_items?.[0]?.workflow_state,
      }),
    ].join('\n');
  } finally { mem.close(); }
}

export function syncLocal(args) {
  if (args.some((a) => a.startsWith('--'))) throw new Error('sync:local accepts only a local backup path.');
  const file = args[0] || newestBackupPath();
  if (!file) throw new Error('No timestamped backup found. Pass a trusted SQL backup path.');
  const sql = buildSyncSql(readFileSync(file, 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'directory-sync-'));
  const path = join(dir, 'sync.sql');
  const run = (...params) => execFileSync('npx', ['wrangler', 'd1', ...params], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    writeFileSync(path, sql, { mode: 0o600 });
    run('migrations', 'apply', 'DB', '--local');
    run('execute', 'DB', '--local', '--file', path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const raw = run('execute', 'DB', '--local', '--json', '--command',
    "SELECT COUNT(*) AS total, SUM(retired = 0 AND visibility = 'Public') AS pub, SUM(retired = 0 AND visibility = 'Internal') AS internal, SUM(retired = 1) AS retired FROM listings");
  const stats = JSON.parse(raw.slice(raw.indexOf('[')))[0].results[0];
  console.log(`Synced local database from ${file}: ${stats.total} listings (${stats.pub} public, ${stats.internal} internal, ${stats.retired} retired).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) syncLocal(process.argv.slice(2));
