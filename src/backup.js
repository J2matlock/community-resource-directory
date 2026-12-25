// Recovery data is read in one D1 batch. Excel remains an on-demand admin export.
import { todayLocal } from './db/admin.js';
import { BACKUP_FORMAT, BACKUP_VERSION, SCHEMA_VERSION, BACKUP_TABLES } from './lib/backup-tables.js';

export async function buildBackup(db) {
  const results = await db.batch(BACKUP_TABLES.map((table) => db.prepare(`SELECT * FROM ${table}`)));
  const tables = Object.fromEntries(BACKUP_TABLES.map((table, i) => [table, results[i].results]));
  return {
    format: BACKUP_FORMAT, version: BACKUP_VERSION, schema_version: SCHEMA_VERSION,
    exported_at: new Date().toISOString(), tables,
  };
}

async function runJob(db, name, job) {
  const started = new Date().toISOString();
  const stats = { count: 0, bytes: 0, error: 'ERR_DB' };
  async function record(status) {
    const t = new Date().toISOString();
    await db.prepare(`INSERT INTO operational_health
      (job_name, last_started_at, last_success_at, status, error_code, processed_count, output_bytes, schema_version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_name) DO UPDATE SET last_started_at = excluded.last_started_at,
        last_success_at = CASE WHEN excluded.status = 'success' THEN excluded.last_success_at ELSE last_success_at END,
        status = excluded.status, error_code = excluded.error_code, processed_count = excluded.processed_count,
        output_bytes = excluded.output_bytes, schema_version = excluded.schema_version, updated_at = excluded.updated_at`)
      .bind(name, started, status === 'success' ? t : '', status, status === 'failed' ? stats.error : '',
        stats.count, stats.bytes, SCHEMA_VERSION, t).run();
  }
  try {
    await record('running');
    const result = await job(stats);
    stats.error = 'ERR_DB';
    await record('success');
    return result;
  } catch {
    try { await record('failed'); } catch { console.error('ERR_DB'); }
    // Scheduled failures are visible to Cloudflare. Never propagate sender or D1 details.
    throw new Error(stats.error);
  }
}

function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function emailWeeklyBackup(env) {
  return runJob(env.DB, 'weekly-backup', async (stats) => {
    if (!env.SEND_EMAIL || !env.EMAIL_FROM || !env.FORWARD_TO) {
      stats.error = 'ERR_EMAIL_CONFIG';
      throw new Error(stats.error);
    }
    const backup = await buildBackup(env.DB);
    const day = todayLocal();
    stats.count = backup.tables.listings.length;
    const bytes = new TextEncoder().encode(JSON.stringify(backup));
    stats.bytes = bytes.length;
    // Reserve space for base64 expansion, MIME line breaks, body and headers.
    if (Math.ceil(bytes.length / 57) * 78 + 65536 > 25 * 1024 * 1024) {
      stats.error = 'ERR_EMAIL_SIZE';
      throw new Error(stats.error);
    }
    stats.error = 'ERR_EMAIL_SEND';
    await env.SEND_EMAIL.send({
      from: env.EMAIL_FROM, to: env.FORWARD_TO,
      subject: `Weekly directory backup ${day} (${stats.count} listings)`,
      text: 'The attached JSON file contains the full recovery backup, including private notes. Keep it private.',
      attachments: [{
        content: toBase64(bytes), filename: `directory-backup-${day}.json`, type: 'application/json', disposition: 'attachment',
      }],
    });
    return { sent: true, listings: stats.count };
  });
}

export async function runDailyMaintenance(env) {
  return runJob(env.DB, 'daily-maintenance', async (stats) => {
    const cutoff = new Date(Date.now() - 86_400_000).toISOString();
    const tables = ['request_rate', 'barrier_rate', 'suggestion_rate', 'report_rate'];
    const results = await env.DB.batch(tables.map((table) =>
      env.DB.prepare(`DELETE FROM ${table} WHERE created_at < ?`).bind(cutoff)));
    stats.count = results.reduce((n, result) => n + result.meta.changes, 0);
    return stats.count;
  });
}
