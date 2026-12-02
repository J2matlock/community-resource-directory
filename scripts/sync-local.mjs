// Load a SQL backup from backups/ into the LOCAL database (your computer only),
// keeping all local migrations applied. Never touches the live database.
//   npm run sync:local
//   npm run sync:local -- backups/2026-10-28-2001.sql

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { newestBackupPath } from './local-db-drift.mjs';

if (process.argv.includes('--remote')) {
  console.error('Refusing: sync:local only updates the LOCAL database, never --remote.');
  process.exit(1);
}

const file = process.argv.slice(2).find((a) => !a.startsWith('--')) || newestBackupPath();
if (!file || !existsSync(file)) {
  console.error('No backup file found in backups/. Run `npm run backup` first (with the owner\'s OK), or pass a backup path.');
  process.exit(1);
}

// Validate the backup in memory first so we can read every table cleanly
// regardless of which migration version the backup was exported from.
const mem = new DatabaseSync(':memory:');
mem.exec(readFileSync(file, 'utf8'));

const existingTables = new Set(
  mem.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
);
if (!existingTables.has('listings')) {
  console.error(`${file} does not look like a resource-directory backup (no listings table).`);
  process.exit(1);
}
const listingCount = mem.prepare('SELECT COUNT(*) AS n FROM listings').get().n;
if (!listingCount) {
  console.error(`${file} has 0 listings. Refusing to overwrite the local database.`);
  process.exit(1);
}

// Insert in foreign-key dependency order; delete in reverse order.
const INSERT_ORDER = [
  'categories', 'medicaid_plans', 'listings', 'listing_reports', 'listing_history',
  'provider_requests', 'barrier_reports', 'help_suggestions', 'review_items', 'site_notice',
];
const DELETE_ORDER = [
  'listing_reports', 'listing_history', 'provider_requests', 'barrier_reports',
  'help_suggestions', 'review_items', 'listings', 'categories', 'medicaid_plans',
];

const q = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const sql = [
  ...DELETE_ORDER.map((t) => `DELETE FROM ${t};`),
  'DELETE FROM sqlite_sequence;',
];

for (const t of INSERT_ORDER) {
  if (!existingTables.has(t)) continue;
  const rows = mem.prepare(`SELECT * FROM ${t}`).all();
  const verb = t === 'site_notice' ? 'INSERT OR REPLACE INTO' : 'INSERT INTO';
  for (const row of rows) {
    const cols = Object.keys(row);
    const quotedCols = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
    sql.push(`${verb} ${t} (${quotedCols}) VALUES (${cols.map((c) => q(row[c])).join(', ')});`);
  }
}
mem.close();

mkdirSync('.wrangler', { recursive: true });
const outFile = '.wrangler/sync-local.sql';
writeFileSync(outFile, sql.join('\n') + '\n');

const run = (args) => execFileSync('npx', ['wrangler', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
try {
  run(['d1', 'migrations', 'apply', 'DB', '--local']);
  run(['d1', 'execute', 'DB', '--local', '--file', outFile]);
} finally {
  rmSync(outFile, { force: true });
}

const raw = run(['d1', 'execute', 'DB', '--local', '--json', '--command',
  "SELECT COUNT(*) AS total, SUM(retired = 0 AND visibility = 'Public') AS pub, SUM(retired = 0 AND visibility = 'Internal') AS internal, SUM(retired = 1) AS retired FROM listings"]);
const stats = JSON.parse(raw.slice(raw.indexOf('[')))[0].results[0];
console.log(`Synced local database from ${file}: ${stats.total} listings (${stats.pub} public, ${stats.internal} internal, ${stats.retired} retired).`);
