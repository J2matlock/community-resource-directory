// Advisory check for local verification scripts: compares the local D1 copy's
// listing counts with the newest backup in backups/*.sql, and prints a one-line
// reminder to run `npm run sync:local` if they differ. Read-only; never reads
// or prints private_notes.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function newestBackupPath(dir = 'backups') {
  if (!existsSync(dir)) return '';
  const files = readdirSync(dir)
    .filter((n) => n.endsWith('.sql') && statSync(`${dir}/${n}`).size > 0)
    .sort();
  return files.length ? `${dir}/${files.at(-1)}` : '';
}

function backupCounts(file) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(file, 'utf8'));
    return db.prepare(
      "SELECT COUNT(*) AS total, SUM(retired = 0 AND visibility = 'Public') AS pub, SUM(retired = 1) AS retired FROM listings",
    ).get();
  } finally {
    db.close();
  }
}

function localCounts() {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command',
    "SELECT COUNT(*) AS total, SUM(retired = 0 AND visibility = 'Public') AS pub, SUM(retired = 1) AS retired FROM listings"],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results[0];
}

export function warnIfLocalDrifted() {
  const file = newestBackupPath();
  if (!file) return;
  try {
    const b = backupCounts(file);
    const l = localCounts();
    if (!b || !l) return;
    if (Number(b.total) !== Number(l.total) || Number(b.pub) !== Number(l.pub) || Number(b.retired) !== Number(l.retired)) {
      console.warn(
        `Note: your local database (${l.pub} public, ${l.retired} retired) differs from your newest backup ${file} (${b.pub} public, ${b.retired} retired). Run "npm run sync:local" first if you want them to match.`,
      );
    }
  } catch {
    // Advisory only: ignore if local D1 hasn't been initialized yet.
  }
}
