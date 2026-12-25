// Advisory only. Fingerprint non-private listing fields in deterministic order.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function newestBackupPath(dir = 'backups') {
  if (!existsSync(dir)) return '';
  const files = readdirSync(dir).filter((n) => {
    if (!/^\d{4}-\d{2}-\d{2}-\d{4}.*\.sql$/.test(n)) return false;
    const info = lstatSync(`${dir}/${n}`);
    return info.isFile() && info.size > 0;
  }).sort();
  return files.length ? `${dir}/${files.at(-1)}` : '';
}

const counts = `SELECT COUNT(*) AS total, SUM(retired = 0 AND visibility = 'Public') AS pub,
  SUM(retired = 1) AS retired, MAX(updated_at) AS latest FROM listings`;

const EXCLUDED_DRIFT_COLUMNS = new Set(['private_notes', 'created_at', 'last_monitored_at']);

export function fingerprint(query) {
  const [stats] = query(counts);
  const cols = query('PRAGMA table_info(listings)')
    .map((c) => c.name)
    .filter((name) => !EXCLUDED_DRIFT_COLUMNS.has(name))
    .sort();
  if (!cols.length) throw new Error('Missing listings table.');
  const rows = query(`SELECT ${cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(', ')} FROM listings ORDER BY id`);
  if (!stats || rows.length !== stats.total) throw new Error('Incomplete listing results.');
  const hash = createHash('sha256');
  for (const row of rows) hash.update(JSON.stringify(row, Object.keys(row).sort()));
  return { ...stats, checksum: hash.digest('hex') };
}

export function backupCounts(file) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(file, 'utf8'));
    return fingerprint((sql) => db.prepare(sql).all());
  } finally { db.close(); }
}

function localCounts() {
  return fingerprint((sql) => {
    const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(out.slice(out.indexOf('[')))[0].results;
  });
}

export function warnIfLocalDrifted() {
  try {
    const file = newestBackupPath();
    if (!file) { console.warn('Local drift check skipped. No timestamped SQL backup found.'); return; }
    const b = backupCounts(file);
    const l = localCounts();
    const differences = ['total', 'pub', 'retired', 'latest', 'checksum'].filter((key) => b[key] !== l[key]);
    if (differences.length) console.warn(`Local database differs from ${file} (${differences.join(', ')}). Run npm run sync:local to refresh it.`);
  } catch (err) {
    console.warn(`Local drift check failed (${err.code ?? err.name}). Check backup integrity and local D1 initialization.`);
  }
}
