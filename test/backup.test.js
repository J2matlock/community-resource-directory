import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext, createScheduledController } from 'cloudflare:test';
import worker from '../src/index.js';
import { resetDb, fakeEmail } from './helpers.js';
import { BACKUP_TABLES } from '../src/lib/backup-tables.js';
import { buildBackup } from '../src/backup.js';
import { PRIVATE_MARKER } from './fixtures/sample-listings.js';

describe('Weekly backup', () => {
  beforeEach(resetDb);

  it('includes every table, private notes too', async () => {
    const b = await buildBackup(env.DB);
    expect(Object.keys(b.tables)).toEqual(BACKUP_TABLES);
    expect(b).toMatchObject({ format: 'southern-adk-help-backup', version: 2, schema_version: '0015' });
    expect(BACKUP_TABLES).toEqual(expect.arrayContaining([
      'monitor_sources', 'monitor_source_links', 'monitor_runs', 'monitor_observations',
      'resource_proposals', 'proposal_fields', 'discovery_candidates', 'external_resource_ids',
      'field_protections', 'resource_events',
      'review_item_history', 'verification_events', 'barrier_daily_totals', 'barrier_daily_meta',
    ]));
    for (const [child, ...parents] of [
      ['review_item_history', 'review_items'], ['monitor_source_links', 'monitor_sources', 'listings'],
      ['monitor_observations', 'monitor_runs', 'monitor_sources', 'listings'],
      ['resource_proposals', 'monitor_runs', 'listings'], ['proposal_fields', 'resource_proposals'],
      ['discovery_candidates', 'monitor_runs', 'listings'], ['external_resource_ids', 'listings'],
      ['field_protections', 'listings'], ['resource_events', 'listings'],
    ]) {
      for (const parent of parents) expect(BACKUP_TABLES.indexOf(child)).toBeGreaterThan(BACKUP_TABLES.indexOf(parent));
    }
    expect(b.tables.categories).toContainEqual({ name: 'Food', slug: 'food', behavior_flags: '["fast_recheck"]' });
    expect(b.tables.listings).toHaveLength(5);
    expect(b.tables.site_notice).toHaveLength(1); // the notice and pause switch
    expect(JSON.stringify(b)).toContain(PRIVATE_MARKER);
  });

  it('emails only recovery JSON on the weekly schedule', async () => {
    const email = fakeEmail();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: '0 11 * * 1' }), { ...env, SEND_EMAIL: email.binding }, ctx);
    await waitOnExecutionContext(ctx);
    expect(email.sent).toHaveLength(1);
    const msg = email.sent[0];
    expect(msg.to).toBe(env.FORWARD_TO); // the owner's address comes from a secret, never the code
    expect(msg.subject).toMatch(/^Weekly directory backup \d{4}-\d{2}-\d{2} \(5 listings\)$/);
    expect(msg.attachments.map((a) => a.filename.split('.').pop())).toEqual(['json']);
    const restored = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(msg.attachments[0].content), (c) => c.charCodeAt(0))));
    expect(restored.tables.listings).toHaveLength(5);
    const row = await env.DB.prepare("SELECT * FROM operational_health WHERE job_name = 'weekly-backup'").first();
    expect(row).toMatchObject({ status: 'success', processed_count: 5, error_code: '', schema_version: '0015' });
    expect(row.last_success_at).toBeTruthy();
    expect(row.output_bytes).toBeGreaterThan(0);
  });

  it('reports failures without losing the last success or leaking sender details', async () => {
    const event = createScheduledController({ cron: '0 11 * * 1' });
    await worker.scheduled(event, { ...env, SEND_EMAIL: fakeEmail().binding });
    for (const [extra, code] of [
      [{ SEND_EMAIL: fakeEmail({ fail: true }).binding }, 'ERR_EMAIL_SEND'],
      [{ FORWARD_TO: '' }, 'ERR_EMAIL_CONFIG'],
    ]) {
      await expect(worker.scheduled(event, { ...env, ...extra })).rejects.toThrow(code);
      const row = await env.DB.prepare("SELECT * FROM operational_health WHERE job_name = 'weekly-backup'").first();
      expect(row).toMatchObject({ status: 'failed', error_code: code });
      expect(row.last_success_at).toBeTruthy();
      expect(JSON.stringify(row)).not.toContain('send failed');
    }
  });

  it('flags a failed rollup without replacing the last successful maintenance time', async () => {
    const last = '2026-01-01T10:00:00Z';
    await env.DB.prepare("INSERT INTO operational_health (job_name, last_success_at) VALUES ('daily-maintenance', ?)").bind(last).run();
    const DB = {
      prepare(sql) {
        if (sql.includes('barrier_daily_meta')) throw new Error('rollup failed');
        return env.DB.prepare(sql);
      },
      batch: (statements) => env.DB.batch(statements),
    };
    await expect(worker.scheduled(createScheduledController({ cron: '0 6 * * *' }), { ...env, DB })).rejects.toThrow('ERR_DB');
    const job = await env.DB.prepare("SELECT * FROM operational_health WHERE job_name = 'daily-maintenance'").first();
    expect(job).toMatchObject({ status: 'failed', error_code: 'ERR_DB', last_success_at: last });
  });

  it('cleans all four rate tables daily, with no email', async () => {
    const email = fakeEmail();
    await env.DB.prepare("INSERT INTO barrier_reports (county, barriers, created_at) VALUES ('Warren', ?, '2020-01-01T12:00:00Z')")
      .bind('["food"]').run();
    const tables = ['request_rate', 'report_rate', 'barrier_rate', 'suggestion_rate'];
    for (const table of tables) {
      await env.DB.prepare(`INSERT INTO ${table} (ip_hash, created_at) VALUES ('expired', '2020-01-01'), ('recent', ?)`)
        .bind(new Date().toISOString()).run();
    }
    await worker.scheduled(createScheduledController({ cron: '0 6 * * *' }), { ...env, SEND_EMAIL: email.binding });
    for (const table of tables) {
      expect((await env.DB.prepare(`SELECT ip_hash FROM ${table}`).all()).results).toEqual([{ ip_hash: 'recent' }]);
    }
    const row = await env.DB.prepare("SELECT * FROM operational_health WHERE job_name = 'daily-maintenance'").first();
    expect(row).toMatchObject({ status: 'success', processed_count: 4 });
    expect(await env.DB.prepare('SELECT day, submission_count FROM barrier_daily_meta').first())
      .toEqual({ day: '2020-01-01', submission_count: 1 });
    expect(email.sent).toHaveLength(0);
  });
});
