// Convert a weekly backup to SQL for a new, migrated database. Output is private.
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { BACKUP_FORMAT, BACKUP_VERSION, BACKUP_TABLES, SINGLETON_TABLES } from '../src/lib/backup-tables.js';

const LIMIT = 50 * 1024 * 1024;
export function readBackup(file) {
  if (!/\.json(?:\.gz)?$/.test(file)) throw new Error('Expected .json or .json.gz');
  if (statSync(file).size > LIMIT) throw new Error('Backup exceeds 50 MiB.');
  const input = readFileSync(file);
  const bytes = file.endsWith('.gz') ? gunzipSync(input, { maxOutputLength: LIMIT }) : input;
  if (bytes.length > LIMIT) throw new Error('Backup exceeds 50 MiB.');
  return validateBackup(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
}

function literal(v) {
  if (v === null) return 'NULL';
  if (Number.isFinite(v)) return String(v);
  if (typeof v !== 'string' || v.includes('\0')) throw new Error('Invalid SQL value.');
  return `'${v.replace(/'/g, "''")}'`;
}

export function validateBackup(backup) {
  if (backup?.format !== BACKUP_FORMAT && !(backup?.format === 'resource-directory-backup' && backup.version === 1)) throw new Error('Invalid backup format.');
  if (![1, BACKUP_VERSION].includes(backup.version)) throw new Error('Unsupported backup version.');
  const tables = backup.tables;
  if (!tables || typeof tables !== 'object' || Array.isArray(tables) || !Object.keys(tables).length) throw new Error('Missing tables.');
  for (const [table, rows] of Object.entries(tables)) {
    if (!BACKUP_TABLES.includes(table) || !Array.isArray(rows)) throw new Error('Invalid backup table.');
    if (SINGLETON_TABLES.has(table) && (rows.length > 1 || (rows.length && rows[0]?.id !== 1))) throw new Error('Invalid singleton row.');
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.keys(row).length) throw new Error('Invalid backup row.');
      for (const key of Object.keys(row)) {
        if (!/^[a-z_][a-z0-9_]*$/.test(key)) throw new Error('Invalid column identifier.');
        literal(row[key]);
      }
    }
  }
  if (backup.version === 2) {
    for (const table of ['categories', 'listings', 'site_notice']) {
      if (!Object.hasOwn(tables, table)) throw new Error('Missing required backup table ' + table);
    }
    if (tables.site_notice.length !== 1 || ![0, 1].includes(tables.site_notice[0].paused)) {
      throw new Error('Expected one site_notice row with id 1 and a valid paused setting.');
    }
  }
  return backup;
}

export function backupToSql(backup) {
  const { tables } = validateBackup(backup);
  const sql = [];
  for (const table of BACKUP_TABLES) {
    const verb = SINGLETON_TABLES.has(table) ? 'INSERT OR REPLACE' : 'INSERT';
    for (const row of tables[table] ?? []) {
      const keys = Object.keys(row);
      const columns = keys.map((key) => `"${key}"`).join(', ');
      const statement = `${verb} INTO ${table} (${columns}) VALUES (${keys.map((key) => literal(row[key])).join(', ')});`;
      if (Buffer.byteLength(statement, 'utf8') > 95000) {
        throw new Error('A row in ' + table + ' exceeds 95,000 UTF-8 bytes of SQL. Restore this row separately using bound parameters.');
      }
      sql.push(statement);
    }
  }
  return sql.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/backup-to-sql.mjs <backup.json[.gz]>');
  process.stdout.write(backupToSql(readBackup(process.argv[2])));
}
