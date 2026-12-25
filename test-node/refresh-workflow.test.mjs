import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { BACKUP_TABLES } from '../src/lib/backup-tables.js';
import {
  buildSiblingGraph, DEFAULT_LOCAL_D1_DIR, loadOwnerProtections, openSnapshot, sqliteAsD1,
} from '../scripts/lib/refresh-snapshot.mjs';
import { activeSeasonalWindows, runTriage } from '../scripts/lib/refresh-triage.mjs';
import {
  EXIT_BLOCKED, EXIT_HOLD, EXIT_INPUT_ERROR, EXIT_READY, verifyRefreshBatch,
} from '../scripts/lib/refresh-verify.mjs';
import { runWrap } from '../scripts/refresh-wrap.mjs';
import { backupCounts, newestBackupPath } from '../scripts/local-db-drift.mjs';
import { getRecheckData, todayLocal } from '../src/db/admin.js';
import { legacyNeutralId } from '../src/lib/neutral-id.js';

const importFresh = (rel, tag) => import(new URL(rel, import.meta.url).href + '?' + tag);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'refresh-wf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMigratedDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join('migrations', name), 'utf8'));
  }
  return db;
}

function dumpSqlFromDb(db) {
  const existing = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name),
  );
  const ordered = [
    ...BACKUP_TABLES.filter((t) => existing.has(t)),
    ...[...existing].filter((t) => !BACKUP_TABLES.includes(t)).sort(),
  ];
  const schema = db.prepare(
    "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid",
  ).all().map((r) => `${r.sql};`);
  const q = (v) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
  const inserts = [];
  for (const t of ordered) {
    for (const row of db.prepare(`SELECT * FROM "${t}"`).all()) {
      const cols = Object.keys(row);
      inserts.push(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c) => q(row[c])).join(', ')});`);
    }
  }
  return ['PRAGMA foreign_keys = ON;', ...schema, ...inserts].join('\n') + '\n';
}

function seedFixtureDb(db) {
  db.exec(`
    INSERT INTO categories (name, slug, behavior_flags) VALUES
      ('Food', 'food', '["fast_recheck"]'),
      ('Medical', 'medical', '[]'),
      ('Domestic Violence', 'domestic-violence', '["sensitive","fast_recheck"]'),
      ('Housing and Shelter', 'housing-and-shelter', '["fast_recheck"]');
    INSERT INTO medicaid_plans (name) VALUES ('Fidelis Care'), ('CDPHP');
    INSERT INTO listings (
      id, name, organization, organization_key, category, phone, website, address, town,
      serves_counties, hours, description, private_notes, status, review_by, visibility,
      last_verified, last_checked_online, sources, accepting_status, accepting_as_of,
      retired, version, is_sensitive, public_id, updated_at
    ) VALUES
      (
        'sample-pantry', 'Sample Food Pantry', 'Sample Care Org', 'sample-org', 'Food',
        '(518) 555-0100', 'https://example.org/pantry', '100 Maple St, Suite 1', 'Glens Falls',
        '["Warren"]', 'Mon 9-12', 'Free groceries.', 'Internal contact note', 'Active', '', 'Public',
        '2026-01-01', '2026-01-01', '[{"url":"https://example.org/pantry","label":"Sample Org: Pantry (2026)","seen":"2026-01-01"}]',
        'accepting', '2026-01-01', 0, 1, 0, NULL, '2026-10-01T10:00:00.000Z'
      ),
      (
        'sample-clinic', 'Sample Health Clinic', 'Sample Care Org', 'sample-org', 'Medical',
        '(518) 555-0100', 'https://example.org/clinic', '100 Maple St, Suite 1', 'Glens Falls',
        '["Warren"]', 'Mon-Fri 9-5', 'Primary care clinic.', '', 'Active', '', 'Public',
        '2026-12-01', '2026-12-01', '[{"url":"https://example.org/clinic","label":"Sample Org: Clinic (2026)","seen":"2026-12-01"}]',
        'unknown', '', 0, 1, 0, NULL, '2026-12-01T10:00:00.000Z'
      ),
      (
        'sample-suite-two', 'Sample Suite Two Clinic', 'Other Independent Org', '', 'Medical',
        '(518) 555-0122', 'https://example.org/suite2', '100 Maple St, Suite 2', 'Glens Falls',
        '["Warren"]', 'Tue 9-4', 'Separate suite.', '', 'Active', '', 'Public',
        '2026-12-01', '2026-12-01', '[{"url":"https://example.org/suite2","label":"Other Org: Suite 2 (2026)","seen":"2026-12-01"}]',
        'unknown', '', 0, 1, 0, NULL, '2026-12-01T10:00:00.000Z'
      ),
      (
        'sample-shelter', 'Sample Safe Shelter', 'Sample DV Agency', 'dv-org', 'Domestic Violence',
        '(518) 555-0199', 'https://dv.example.org', '', '',
        '["Warren"]', '24/7 hotline', 'Confidential support.', 'Do not share internal staff line', 'Active', '', 'Public',
        '2026-06-01', '2026-06-01', '[{"url":"https://dv.example.org","label":"DV Agency: Hotline (2026)","seen":"2026-06-01"}]',
        'unknown', '', 0, 1, 1, 'h-dv00000000000001', '2026-06-01T10:00:00.000Z'
      ),
      (
        'sample-internal', 'Sample Internal Resource', 'Hospital Internal', '', 'Medical',
        '(518) 555-0155', 'https://internal.example.org', '200 Pine St', 'Glens Falls',
        '["Warren"]', 'Mon-Fri 8-4', 'Internal only.', 'Private hospital contract', 'Active', '2026-11-01', 'Internal',
        '', '', '[]', 'unknown', '', 0, 1, 0, NULL, '2026-10-01T10:00:00.000Z'
      ),
      (
        'sample-homeless-shelter', 'Sample Homeless Shelter', 'Sample Shelter Org', '', 'Housing and Shelter',
        '(518) 555-0177', 'https://shelter.example.org', '300 Oak St', 'Glens Falls',
        '["Warren"]', 'Daily 24 hours', 'Public emergency shelter.', '', 'Seasonal', '2026-11-15', 'Public',
        '2026-11-01', '2026-11-01', '[{"url":"https://shelter.example.org","label":"Shelter Org: Info (2026)","seen":"2026-11-01"}]',
        'unknown', '', 0, 1, 0, NULL, '2026-11-01T10:00:00.000Z'
      );

    INSERT INTO listing_history (id, listing_id, field, old_value, new_value, old_json, new_json, changed_by, changed_at) VALUES
      (1, 'sample-clinic', 'created', '', 'Sample Health Clinic', 'null', '{"name":"Sample Health Clinic","phone":"(518) 555-0100"}', 'owner via Claude 2026-10-12', '2026-10-12T10:00:00Z'),
      (2, 'sample-pantry', 'hours', 'Tue 9-12', 'Mon 9-12', '"Tue 9-12"', '"Mon 9-12"', 'research update 2026-10-01', '2026-10-01T10:00:00Z');
    INSERT INTO field_protections (listing_id, field, protected_by, reason, protected_at) VALUES
      ('sample-pantry', 'hours', 'owner@example.org', 'owner_edit', '2026-10-15T10:00:00Z');

    INSERT INTO listing_reports (listing_id, reason, disposition, created_at) VALUES
      ('sample-pantry', 'hours_wrong', 'open', '2026-12-10T10:00:00Z'),
      ('sample-pantry', 'website_broken', 'open', '2026-12-11T10:00:00Z');

    INSERT INTO verification_events (listing_id, operation_id, method, outcome, callback_on, note, actor, created_at) VALUES
      ('sample-clinic', 'op-cb-1', 'phone', 'callback', '2026-12-15', 'Call back next week', 'owner', '2026-12-08T10:00:00Z');

    INSERT INTO provider_requests (fields, status, listing_id, created_at) VALUES
      ('{"organization":"Sample","correction":"Hours changed","submitter_email":"secret@person.example"}', 'New', 'sample-pantry', '2026-12-12T10:00:00Z');

    INSERT INTO review_items (key, kind, grp, title, detail, listing_id, source, status, owner_note, sort, applied_at, workflow_state, deferred_until, updated_at) VALUES
      ('rev-ans-1', 'call', 'Call list', 'Confirm pantry hours', 'Ask hours', 'sample-pantry', 'Call list', 'done', 'Mon 9-12 confirmed', 1, '', 'answered', '', '2026-12-12T10:00:00Z'),
      ('rev-def-1', 'task', 'Deferred', 'Follow up clinic', 'Check later', 'sample-clinic', 'Call list', 'later', 'Check Dec 16', 2, '', 'deferred', '2026-12-16', '2026-12-01T10:00:00Z'),
      ('rev-done-1', 'call', 'Call list', 'Already done question', 'Old question', 'sample-clinic', 'Call list', 'done', 'Handled', 3, '2026-12-05T10:00:00Z', 'completed', '', '2026-12-05T10:00:00Z');

    INSERT INTO monitor_sources (id, source_key, kind, name, url, domain, enabled, consecutive_failures, last_http_status) VALUES
      (1, 'https://example.org/pantry', 'website', 'Sample Pantry', 'https://example.org/pantry', 'example.org', 1, 3, 503);
    INSERT INTO monitor_source_links (source_id, listing_id, link_role) VALUES (1, 'sample-pantry', 'primary');
  `);
}

function writeFixtureContent(publicRoot) {
  const dir = join(publicRoot, 'content');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'facts.json'), JSON.stringify({
    updated: '2026-12-01',
    facts: [
      {
        id: 'overdue-fact',
        label: 'Overdue sample threshold',
        value: '$500',
        as_of: '2026-06-01',
        review_cycle_days: 90,
        calendar_trigger: 'jan-1',
        source_name: 'NY Sample Agency',
        source_url: 'https://www.ny.gov/sample-overdue',
        learn_ids: ['sample-answer'],
      },
      {
        id: 'soon-fact',
        label: 'Due soon sample limit',
        value: '$999',
        as_of: '2026-10-01',
        review_cycle_days: 90,
        calendar_trigger: 'feb-gis',
        source_name: 'NY Sample Agency',
        source_url: 'https://www.ny.gov/sample-soon',
        learn_ids: ['sample-answer'],
      },
    ],
  }));
  writeFileSync(join(dir, 'learn.json'), JSON.stringify({
    updated: '2026-12-01',
    sections: [
      {
        id: 'old-section',
        title: 'Old Section',
        entries: [{ id: 'sample-answer', q: 'Sample?', a: ['Answer'], keywords: 'sample', sources: [{ label: 'Gov', url: 'https://www.ny.gov/sample-learn' }], related_categories: ['Food'], related_answers: [], review: { as_of: '2026-05-01', granularity: 'batch' } }],
      },
      {
        id: 'new-section',
        title: 'New Section',
        entries: [{ id: 'sample-answer-2', q: 'Sample 2?', a: ['Answer'], keywords: 'sample', sources: [{ label: 'Gov', url: 'https://www.ny.gov/sample-learn-2' }], related_categories: ['Food'], related_answers: [], review: { as_of: '2026-12-01', granularity: 'batch' } }],
      },
    ],
  }));
  writeFileSync(join(dir, 'needs.json'), JSON.stringify({
    updated: '2026-12-01',
    as_of: '2026-09-01',
    disclaimer: 'Sample',
    intro: 'Sample',
    intro_sources: [],
    barriers: {},
    gaps: [{ id: 'sample-gap', title: 'Sample Gap', summary: 'Summary', paragraphs: ['Text'], what_would_help: ['Item'], related_categories: ['Food'], related_learn: 'sample-answer', sources: [{ label: 'Gov', url: 'https://www.ny.gov/sample-gap' }] }],
  }));
  writeFileSync(join(dir, 'help.json'), JSON.stringify({
    updated: '2026-12-01',
    orgs: [
      { id: 'help-pantry', name: 'Sample Org', listing_id: 'sample-pantry', what_it_funds: 'Food', donate_url: 'https://example.org/donate-2024', towns: ['Glens Falls'], county: ['Warren'], topics: ['Food'] },
      { id: 'help-dv', name: 'Sample DV', listing_id: 'h-dv00000000000001', what_it_funds: 'Safety', donate_url: 'https://dv.example.org/give', towns: [], county: ['Warren'], topics: ['Safety'] },
    ],
    no_online_page: [],
  }));
  writeFileSync(join(dir, 'words.json'), JSON.stringify({
    about: 'Sample',
    filler: [],
    weak_words: [],
    not_typos: [],
    cost_words: [],
    specialist_words: [],
    entries: [{ match: ['groceries'], categories: ['Food'] }],
  }));
}

function mockWrangler(t, db) {
  const realExecFileSync = childProcess.execFileSync;
  const mock = t.mock.method(childProcess, 'execFileSync', (cmd, args, opts) => {
    if (cmd === process.execPath) return realExecFileSync(cmd, args, opts);
    assert.equal(cmd, 'npx');
    assert.deepEqual(args.slice(0, 2), ['wrangler', 'd1']);
    assert.ok(args.includes('--local'));
    if (args[2] === 'migrations') return '';
    assert.equal(args[2], 'execute');
    if (args.includes('--command')) {
      const results = db.prepare(args[args.indexOf('--command') + 1]).all();
      return JSON.stringify([{ results }]);
    }
    db.exec(readFileSync(args[args.indexOf('--file') + 1], 'utf8'));
    return '';
  });
  syncBuiltinESMExports();
  const argv = process.argv;
  const cwd = process.cwd();
  const dir = tempDir(t);
  t.after(() => {
    process.argv = argv;
    process.chdir(cwd);
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  process.chdir(dir);
  process.argv = [process.execPath, 'fixture'];
  return dir;
}

test('refresh-snapshot opens backup and local sqlite read-only, computes sha256, adapts D1, loads owner protections and uncapped sibling graph', async (t) => {
  const dir = tempDir(t);
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);

  // Add 8 more siblings via organization_key to verify uncapped (>6) connected components
  for (let i = 1; i <= 8; i++) {
    db.exec(`INSERT INTO listings (id, name, organization_key, category, visibility, retired)
      VALUES ('sib-${i}', 'Sibling ${i}', 'sample-org', 'Food', 'Public', 0)`);
  }
  // PO box and generic addresses must NOT group unrelated listings
  db.exec(`
    INSERT INTO listings (id, name, address, town, category, visibility, retired) VALUES
      ('po-1', 'PO Box One', 'PO Box 10', 'Glens Falls', 'Food', 'Public', 0),
      ('po-2', 'PO Box Two', 'P.O. Box 10', 'Glens Falls', 'Food', 'Public', 0),
      ('gen-1', 'Generic One', 'Various locations', 'Glens Falls', 'Food', 'Public', 0),
      ('gen-2', 'Generic Two', 'Various locations', 'Glens Falls', 'Food', 'Public', 0);
  `);

  const sqlPath = join(dir, 'backup.sql');
  writeFileSync(sqlPath, dumpSqlFromDb(db));

  const snap1 = openSnapshot({ backup: sqlPath });
  const snap2 = openSnapshot({ backup: sqlPath });
  t.after(() => { snap1.close(); snap2.close(); });
  assert.equal(snap1.snapshot_sha256, snap2.snapshot_sha256);
  assert.equal(snap1.schemaWarnings.length, 0);

  // Local SQLite auto-discovery ignoring metadata.sqlite
  const localDir = join(dir, 'miniflare');
  mkdirSync(localDir);
  const metaDb = new DatabaseSync(join(localDir, 'metadata.sqlite'));
  metaDb.exec('CREATE TABLE meta (x INT);');
  metaDb.close();
  const realSqlite = join(localDir, 'newest.sqlite');
  const fileDb = new DatabaseSync(realSqlite);
  fileDb.exec(readFileSync(sqlPath, 'utf8'));
  fileDb.close();

  const localSnap = openSnapshot({ local: true, localDir });
  t.after(() => localSnap.close());
  assert.equal(localSnap.sourceType, 'local');
  assert.equal(localSnap.sourcePath, resolve(realSqlite));
  assert.throws(() => localSnap.db.exec('DELETE FROM categories'), /readonly|attempt to write/i);

  // sqliteAsD1 parity with getRecheckData
  const recheck = await getRecheckData(sqliteAsD1(localSnap.db), '2026-12-18', 30);
  assert.ok(recheck.due.some((l) => l.id === 'sample-pantry'));
  assert.ok(recheck.callbacks_due.some((l) => l.id === 'sample-clinic'));
  assert.equal(recheck.reported[0].id, 'sample-pantry');
  assert.equal(recheck.reported[0].total, 2);

  // loadOwnerProtections parity (listing_history new_json + created + field_protections)
  const owned = loadOwnerProtections(localSnap.db);
  assert.ok(owned.get('sample-pantry').has('hours'));
  assert.ok(owned.get('sample-clinic').has('name'));
  assert.ok(owned.get('sample-clinic').has('phone'));

  // Legacy pre-0014 schema note in allowLegacySchema mode
  const legacySql = join(dir, 'legacy.sql');
  writeFileSync(legacySql, `
    ${readFileSync('migrations/0001_initial.sql', 'utf8')}
    INSERT INTO categories VALUES ('Food');
    INSERT INTO listings (id, name, category) VALUES ('a', 'Legacy Listing', 'Food');
    INSERT INTO listing_history (listing_id, field, new_value, changed_by, changed_at) VALUES ('a', 'hours', 'Mon 9-5', 'owner via Claude', '2026-10-01');
  `);
  assert.throws(() => openSnapshot({ backup: legacySql }), /0015/);
  const legacySnap = openSnapshot({ backup: legacySql }, { allowLegacySchema: true });
  t.after(() => legacySnap.close());
  assert.ok(legacySnap.schemaWarnings.length > 0);
  assert.ok(loadOwnerProtections(legacySnap.db).get('a').has('hours'));

  // Uncapped sibling graph (>6 siblings, suites separated, PO boxes excluded, restricted excluded)
  const allListings = localSnap.db.prepare(
    'SELECT *, (SELECT behavior_flags FROM categories WHERE name = listings.category) AS behavior_flags FROM listings',
  ).all().map((r) => ({ ...r }));
  const graph = buildSiblingGraph(allListings);
  const orgGroup = graph.groupOf('sample-pantry');
  assert.equal(orgGroup.memberIds.length, 10); // sample-pantry + sample-clinic + sib-1..8
  assert.equal(graph.groupOf('sample-suite-two').memberIds.length, 1);
  assert.equal(graph.groupOf('po-1').memberIds.length, 1);
  assert.equal(graph.groupOf('gen-1').memberIds.length, 1);
  assert.equal(graph.groupOf('sample-shelter'), null);
  assert.equal(graph.groupOf('sample-internal'), null);
});

test('refresh-triage aggregates signals, filters links/questions, enforces NY seasonal windows, isolates restricted lane, and refuses remote flags', async (t) => {
  const dir = tempDir(t);
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);

  const sqlPath = join(dir, 'backup.sql');
  writeFileSync(sqlPath, dumpSqlFromDb(db));
  const publicRoot = join(dir, 'public');
  writeFixtureContent(publicRoot);

  // Links file containing 1 currently referenced broken URL and 1 unreferenced/stale URL
  const linksPath = join(dir, 'links.json');
  writeFileSync(linksPath, JSON.stringify({
    broken: [
      { url: 'https://example.org/pantry', reason: 'Page not found (404)' },
      { url: 'https://stale-removed-site.example.org/gone', reason: 'Page not found (404)' },
    ],
    moved: [{ url: 'https://example.org/clinic', finalUrl: 'https://example.org/clinic-new', reason: 'Moved' }],
  }));

  // Duplicate monitor bundles sharing idempotency_key + 1 unique bundle
  const mon1 = join(dir, 'mon1.json');
  const mon2 = join(dir, 'mon2.json');
  const bundle = {
    idempotency_key: 'monitor-abc',
    observations: [{ listing_id: 'sample-clinic', verified_live: false, http_status: 500 }],
    proposals: [{ listing_id: 'sample-pantry', proposal_type: 'field_change' }],
    discoveries: [{ name: 'New Discovered Org' }],
    events: [],
  };
  writeFileSync(mon1, JSON.stringify(bundle));
  writeFileSync(mon2, JSON.stringify(bundle));

  const mcoPath = join(dir, 'mco.json');
  writeFileSync(mcoPath, JSON.stringify({
    date: '2026-12-01',
    calls: [{ id: 'sample-clinic', name: 'Sample Health Clinic', why: ['CDPHP conflict'], plans: [{ plan: 'CDPHP', answer: 'conflict', action: 'Call to settle' }] }],
  }));

  const questionsPath = join(dir, 'questions.md');
  writeFileSync(questionsPath, [
    '## Call list (2)',
    '1. **Sample Food Pantry** ((518) 555-0100): Unanswered question on pantry hours.',
    '2. **Already done question**: Old question.',
  ].join('\n'));
  // Ensure rev-done-1's hash key skips if matched, and test explicit key match too
  const { createHash } = await import('node:crypto');
  const doneKey = createHash('sha1').update(['call', 'Call list', '2', 'Already done question'].join('|')).digest('hex').slice(0, 16);
  db.exec(`UPDATE review_items SET key = '${doneKey}' WHERE key = 'rev-done-1'`);
  writeFileSync(sqlPath, dumpSqlFromDb(db));

  const outDir = join(dir, 'triage-out');
  const { report } = await runTriage({
    backup: sqlPath,
    asOf: '2026-12-18',
    days: 30,
    linksFile: linksPath,
    monitorFiles: [mon1, mon2],
    mcoFile: mcoPath,
    questionsFile: questionsPath,
    publicRoot,
    outDir,
  });

  // Permissions 0o700 dir / 0o600 files
  assert.equal(statSync(outDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(outDir, 'packets')).mode & 0o777, 0o700);
  assert.equal(statSync(join(outDir, 'queue.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(outDir, 'queue.md')).mode & 0o777, 0o600);

  // Links filtered to currently referenced URLs only
  assert.equal(report.links.total_loaded, 3);
  assert.equal(report.links.referenced_matched, 2);
  // Monitor bundles deduped by idempotency_key
  assert.equal(report.monitor.bundle_count, 1);
  // Provider request PII stripped
  assert.equal(report.provider_requests.open_count, 1);
  assert.equal(JSON.stringify(report.provider_requests).includes('secret@person.example'), false);
  // Questions reconciled against completed D1 review_items
  assert.equal(report.questions.reconciled_skipped, 1);
  assert.equal(report.questions.unreconciled.length, 1);
  // Seasonal windows: Dec 15 - Jan 15 active on 2026-12-18
  assert.equal(report.seasonal_windows.length, 1);
  assert.equal(report.seasonal_windows[0].id, 'jan_1_cliff');
  // Mar 31 2027 1115 Waiver check active in Jan 15 - Mar 31 2027
  const spring2027 = activeSeasonalWindows('2027-02-01');
  assert.ok(spring2027.some((w) => w.id === 'fpl_gis_waiver' && w.milestones.some((m) => m.includes('1115'))));
  assert.ok(activeSeasonalWindows('2027-10-15').some((w) => w.id === 'fall_cliff' && w.milestones.some((m) => m.includes('Clean Slate'))));

  // Complete sibling group pulled in and priority-ordered
  const topGroup = report.groups[0];
  assert.equal(topGroup.members.length, 2);
  assert.ok(topGroup.priority >= 1000);
  assert.ok(topGroup.members.every((m) => m._base_updated_at && typeof m._base_version === 'number'));
  assert.ok(topGroup.members.find((m) => m.id === 'sample-pantry').protected.includes('hours'));

  // Restricted isolation: DV & Internal rows never leak into group-*.json packets or expose private_notes
  const packetsText = readdirSync(join(outDir, 'packets')).map((f) => readFileSync(join(outDir, 'packets', f), 'utf8')).join('\n');
  assert.equal(packetsText.includes('Internal contact note'), false);
  assert.equal(packetsText.includes('Private hospital contract'), false);
  assert.equal(packetsText.includes('sample-shelter'), false);
  assert.equal(packetsText.includes('sample-internal'), false);
  assert.equal(report.restricted.length, 2);
  assert.ok(report.restricted.every((r) => r.lane === 'restricted' && !Object.hasOwn(r, 'private_notes')));

  // CLI refuses --remote, --owner-approved, --as-owner
  for (const badFlag of ['--remote', '--owner-approved', '--as-owner']) {
    const res = spawnSync(process.execPath, ['scripts/refresh-triage.mjs', '--backup', sqlPath, badFlag], { encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Refusing/);
  }
});

test('refresh-verify Gates A-G catch all errors, hold owner conflicts and sibling divergences, and enforce exit codes 0/1/2/3', async (t) => {
  const dir = tempDir(t);
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  const sqlPath = join(dir, 'backup.sql');
  writeFileSync(sqlPath, dumpSqlFromDb(db));

  // 1. INPUT_ERROR (3) on invalid JSON syntax
  const badJsonPath = join(dir, 'bad.json');
  writeFileSync(badJsonPath, '{broken');
  const cliErr = spawnSync(process.execPath, ['scripts/verify-refresh-batch.mjs', '--backup', sqlPath, '--batch', badJsonPath], { encoding: 'utf8' });
  assert.equal(cliErr.status, EXIT_INPUT_ERROR);

  // 2. BLOCKED (1) collecting ALL errors across Gates A, C, D, F, G without aborting on first
  const blockedRaw = `{
    "updates": {
      "sample-clinic": {
        "_base_updated_at": "wrong-timestamp",
        "last_checked_online": "2026-12-18",
        "phone": "(518) 555-0111",
        "phone": "(518) 555-0112",
        "accepting_status": "accepting",
        "description": "Ask for Jane Doe on her direct line.",
        "sources": [{ "url": "http://insecure.example.org", "label": "Best recommended clinic", "seen": "2099-01-01" }]
      },
      "sample-shelter": {
        "_base_updated_at": "2026-06-01T10:00:00.000Z",
        "_src": "Checked shelter",
        "address": "12 Elm Street, Glens Falls",
        "sources": [{ "url": "https://maps.google.com/?q=12+Elm+St", "label": "Map link", "seen": "2026-12-18" }]
      }
    },
    "no_change": [
      { "id": "sample-internal", "_base_updated_at": "2026-10-01T10:00:00.000Z" }
    ]
  }`;
  const blockedRes = await verifyRefreshBatch({ backup: sqlPath, batchRaw: blockedRaw, asOf: '2026-12-18' });
  assert.equal(blockedRes.report.exit_code, EXIT_BLOCKED);
  const codes = new Set(blockedRes.report.errors.map((e) => e.code));
  assert.ok(codes.has('duplicate_json_key'));
  assert.ok(codes.has('stale_base_updated_at'));
  assert.ok(codes.has('disallowed_field'));
  assert.ok(codes.has('missing_accepting_as_of'));
  assert.ok(codes.has('private_text_in_public'));
  assert.ok(codes.has('sourceless_no_change'));
  assert.ok(codes.has('missing_src'));
  // Restricted listing reference and rejected DV/PII values must be redacted in JSON & MD reports
  const blockedJson = JSON.stringify(blockedRes.report);
  assert.equal(blockedJson.includes('sample-shelter'), false);
  assert.equal(blockedRes.markdown.includes('sample-shelter'), false);
  assert.equal(blockedJson.includes('12 Elm Street'), false);
  assert.equal(blockedRes.markdown.includes('12 Elm Street'), false);
  assert.equal(blockedJson.includes('maps.google.com'), false);
  assert.equal(blockedJson.includes('Ask for Jane Doe'), false);
  assert.equal(blockedRes.markdown.includes('Ask for Jane Doe'), false);

  // 3. HOLD (2) on Gate B owner conflict + Gate E sibling phone/address divergence + conflicts-out export
  const holdBatch = join(dir, 'hold.json');
  const conflictsOut = join(dir, 'conflicts.json');
  const outDir = join(dir, 'verify-out');
  writeFileSync(holdBatch, JSON.stringify({
    updates: {
      'sample-pantry': {
        _base_updated_at: '2026-10-01T10:00:00.000Z',
        _src: 'Website checked 2026-12-18',
        hours: 'Tue 9-12', // owner-protected
        phone: '(518) 555-0188', // shared with sample-clinic sibling, no _sibling_reason
        sources: [{ url: 'https://example.org/pantry', label: 'Sample Org: Pantry (Dec 2026)', seen: '2026-12-18' }],
      },
    },
  }));
  const holdCli = spawnSync(process.execPath, [
    'scripts/verify-refresh-batch.mjs', '--backup', sqlPath, '--batch', holdBatch,
    '--as-of', '2026-12-18', '--out', outDir, '--conflicts-out', conflictsOut,
  ], { encoding: 'utf8' });
  assert.equal(holdCli.status, EXIT_HOLD);
  const holdReport = JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8'));
  assert.ok(holdReport.holds.some((h) => h.gate === 'B' && h.field === 'hours'));
  assert.ok(holdReport.holds.some((h) => h.gate === 'E' && h.code === 'sibling_phone_divergence'));
  assert.ok(holdReport.tier_a.some((x) => x.listing === 'sample-pantry'));
  const conflicts = JSON.parse(readFileSync(conflictsOut, 'utf8'));
  assert.equal(conflicts.items.length, 1);
  assert.equal(conflicts.items[0].field, 'hours');

  // 4. READY (0) when sibling updates match or _sibling_reason is supplied, Tier A fields have _evidence, and non-DV homeless shelter address is allowed
  const readyBatch = join(dir, 'ready.json');
  writeFileSync(readyBatch, JSON.stringify({
    updates: {
      'sample-pantry': {
        _base_updated_at: '2026-10-01T10:00:00.000Z',
        _src: 'Website checked 2026-12-18',
        _sibling_reason: 'Pantry added dedicated intake line while clinic kept main line',
        phone: '(518) 555-0188',
        sources: [{ url: 'https://example.org/pantry', label: 'Sample Org: Pantry (Dec 2026)', seen: '2026-12-18' }],
        _evidence: {
          phone: {
            verbatim_quote: 'Food Pantry Phone: (518) 555-0188',
            source_url: 'https://example.org/pantry',
            seen: '2026-12-18',
          },
        },
      },
      'sample-homeless-shelter': {
        _base_updated_at: '2026-11-01T10:00:00.000Z',
        _src: 'Shelter website confirmed winter reopening',
        status: 'Active',
        address: '305 Oak St',
        sources: [{ url: 'https://shelter.example.org', label: 'Shelter Org: Winter Hours (Dec 2026)', seen: '2026-12-18' }],
        _evidence: {
          status: {
            verbatim_quote: 'Winter shelter is currently OPEN nightly.',
            source_url: 'https://shelter.example.org',
            seen: '2026-12-18',
          },
          address: {
            verbatim_quote: 'Located at 305 Oak St, Glens Falls',
            source_url: 'https://shelter.example.org',
            seen: '2026-12-18',
          },
        },
      },
    },
    no_change: [
      {
        id: 'sample-clinic',
        _base_updated_at: '2026-12-01T10:00:00.000Z',
        _src: 'Clinic website confirmed unchanged',
      },
    ],
  }));
  const readyCli = spawnSync(process.execPath, [
    'scripts/verify-refresh-batch.mjs', '--backup', sqlPath, '--batch', readyBatch, '--as-of', '2026-12-18',
  ], { encoding: 'utf8' });
  assert.equal(readyCli.status, EXIT_READY);
});

test('refresh-wrap produces screened sources, masked changelog, progress line, and blocks unsafe text', (t) => {
  const dir = tempDir(t);
  const updates = join(dir, 'updates.json');
  writeFileSync(updates, JSON.stringify({
    updates: {
      'sample-pantry': {
        name: 'Sample Food Pantry',
        _src: 'Website verified',
        hours: 'Mon 9-1',
        sources: [{ url: 'https://example.org/pantry', label: 'Sample Org: Pantry (Dec 2026)', seen: '2026-12-18' }],
      },
      'sample-dv-program': {
        name: 'Sample Domestic Violence Shelter',
        category: 'Domestic Violence',
        is_sensitive: 1,
        public_id: 'h-9999999999999999',
        _src: 'Hotline verified on agency site',
        sources: [{ url: 'https://dv.example.org', label: 'DV Agency (Dec 2026)', seen: '2026-12-18' }],
      },
    },
    no_change: [{ id: 'sample-clinic', _src: 'Unchanged' }],
  }));
  const sourcesOut = join(dir, 'sources.json');
  const changelogOut = join(dir, 'changelog.md');
  const res = runWrap({
    date: '2026-12-18',
    scope: 'due refresh',
    updatesPath: updates,
    sourcesOut,
    changelogOut,
  });
  assert.equal(statSync(sourcesOut).mode & 0o777, 0o600);
  assert.equal(statSync(changelogOut).mode & 0o777, 0o600);
  const sourcesJson = JSON.parse(readFileSync(sourcesOut, 'utf8'));
  assert.ok(sourcesJson.listings['sample-pantry']);
  assert.ok(sourcesJson.listings['h-9999999999999999']);
  assert.equal(Object.hasOwn(sourcesJson.listings, 'sample-dv-program'), false);
  const md = readFileSync(changelogOut, 'utf8');
  assert.equal(md.includes('sample-dv-program'), false);
  assert.ok(res.progressLine.startsWith('| 2026-12-18 | '));

  // Blocks Rule 1 SSN in _src
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ updates: { a: { _src: 'Client 123-45-6789 called' } } }));
  assert.throws(() => runWrap({ date: '2026-12-18', scope: 'test', updatesPath: bad, sourcesOut, changelogOut }), /Client information/);
});

test('update-live enforces RESEARCH_FIELDS, sourceless no_change, dry-run, conflicts-out, verification_events, field_protections, proposal superseding, and accepting_as_of', async (t) => {
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  db.exec(`
    INSERT INTO resource_proposals (id, listing_id, proposal_type, tier, status, summary)
      VALUES (10, 'sample-clinic', 'field_change', 'tier2_review', 'pending', 'Update hours');
    INSERT INTO proposal_fields (proposal_id, field, old_json, new_json) VALUES (10, 'hours', '"Mon-Fri 9-5"', '"Mon-Fri 8-4"');
  `);

  mockWrangler(t, db);

  // 1. Collects multiple errors and rejects RESEARCH_FIELDS violations + sourceless no_change
  writeFileSync('bad.json', JSON.stringify({
    updates: { 'sample-clinic': { last_checked_online: '2026-12-18', organization_key: 'hack' } },
    no_change: [{ id: 'sample-pantry' }],
  }));
  process.argv = [process.execPath, 'scripts/update-live.mjs', 'bad.json', '--local'];
  await assert.rejects(() => importFresh('../scripts/update-live.mjs', 'err1'), (err) => {
    assert.match(err.message, /last_checked_online/);
    assert.match(err.message, /organization_key/);
    assert.match(err.message, /no_change requires non-empty _src/);
    return true;
  });

  // 2. --dry-run does not mutate DB, emits --conflicts-out & --report-out
  writeFileSync('research.json', JSON.stringify({
    updates: {
      'sample-pantry': { hours: 'Fri 9-1', accepting_status: 'waitlist', _src: 'Pantry site checked' },
      'sample-clinic': { hours: 'Mon-Fri 8-4', accepting_status: 'accepting', _src: 'Clinic site checked' },
    },
  }));
  process.argv = [
    process.execPath, 'scripts/update-live.mjs', 'research.json', '--local', '--dry-run',
    '--conflicts-out', 'conflicts.json', '--report-out', 'report.json',
  ];
  await importFresh('../scripts/update-live.mjs', 'dry1');
  assert.equal(db.prepare("SELECT hours FROM listings WHERE id = 'sample-clinic'").get().hours, 'Mon-Fri 9-5');
  assert.equal(JSON.parse(readFileSync('conflicts.json', 'utf8')).items.length, 1);
  assert.equal(JSON.parse(readFileSync('report.json', 'utf8')).dry_run, true);

  // 3. Real local apply: verification_events written, accepting_as_of stamped, pending proposal superseded, owner field held back
  process.argv = [process.execPath, 'scripts/update-live.mjs', 'research.json', '--local', '--report-out', 'applied.json'];
  await importFresh('../scripts/update-live.mjs', 'apply1');
  const clinic = db.prepare("SELECT * FROM listings WHERE id = 'sample-clinic'").get();
  assert.equal(clinic.hours, 'Mon-Fri 8-4');
  assert.equal(clinic.accepting_status, 'accepting');
  assert.equal(clinic.accepting_as_of, todayLocal());
  const verEvent = db.prepare("SELECT * FROM verification_events WHERE listing_id = 'sample-clinic' AND method = 'online'").get();
  assert.equal(verEvent.outcome, 'changed');
  assert.equal(verEvent.note, 'Clinic site checked');
  assert.equal(db.prepare('SELECT status FROM resource_proposals WHERE id = 10').get().status, 'superseded');
  assert.equal(db.prepare("SELECT hours FROM listings WHERE id = 'sample-pantry'").get().hours, 'Mon 9-12');

  // 4. --as-owner upserts field_protections ('owner via Claude', 'owner_edit') and supports confirm_office_address: true
  writeFileSync('owner.json', JSON.stringify({
    updates: {
      'sample-pantry': { hours: 'Sat 10-1' },
      'sample-shelter': { address: '400 Main Office Plaza', confirm_office_address: true },
    },
  }));
  process.argv = [process.execPath, 'scripts/update-live.mjs', 'owner.json', '--local', '--as-owner'];
  await importFresh('../scripts/update-live.mjs', 'owner1');
  assert.equal(db.prepare("SELECT hours FROM listings WHERE id = 'sample-pantry'").get().hours, 'Sat 10-1');
  assert.equal(db.prepare("SELECT address FROM listings WHERE id = 'sample-shelter'").get().address, '400 Main Office Plaza');
  const fp = db.prepare("SELECT * FROM field_protections WHERE listing_id = 'sample-pantry' AND field = 'hours'").get();
  assert.equal(fp.protected_by, 'owner via Claude');
  assert.equal(fp.reason, 'owner_edit');
});

test('add-live, prepare-additions, seed-review, seed-mco-review, and review-answers enforce safety, permissions, and atomic history', async (t) => {
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  mockWrangler(t, db);

  // 1. prepare-additions rejects .mjs, passes 0014 access fields + organization_key, supports --dry-run
  const mjsRes = spawnSync(process.execPath, ['scripts/prepare-additions.mjs', 'additions.mjs'], { encoding: 'utf8' });
  assert.notEqual(mjsRes.status, 0);
  assert.match(mjsRes.stderr, /\.mjs/i);

  writeFileSync('additions.json', JSON.stringify({
    additions: [{
      name: 'New Sample Clinic',
      organization: 'Sample Care Org',
      organization_key: 'sample-org',
      category: 'Medical',
      phone: '5185550133',
      website: 'https://clinic.example.org',
      address: '50 Oak St, Glens Falls, NY 12801',
      intake_method: ['walk_in', 'phone'],
      service_modes: ['in_person', 'telehealth'],
      accepting_status: 'accepting',
      accepting_as_of: '2026-12-18',
      languages: ['English', 'Spanish'],
      accessibility: 'Step-free entrance',
      transit_access: 'Bus stop nearby',
      what_to_bring: 'Photo ID',
      location_type: 'Clinic',
      description: 'Low-cost primary care.',
      sources: [{ url: 'https://clinic.example.org', label: 'Clinic Home (2026)', seen: '2026-12-18' }],
      src: 'Clinic website',
    }],
  }));
  writeFileSync('prepare-backup.sql', dumpSqlFromDb(db));
  const prepScript = resolve(import.meta.dirname, '../scripts/prepare-additions.mjs');
  const blockedPrep = spawnSync(process.execPath, [prepScript, 'additions.json', '--backup', 'prepare-backup.sql'], { encoding: 'utf8' });
  assert.notEqual(blockedPrep.status, 0);
  assert.match(blockedPrep.stderr, /organization_key.*--as-owner/i);
  execFileSync(process.execPath, [prepScript, 'additions.json', '--backup', 'prepare-backup.sql', '--as-owner', '--dry-run']);
  assert.equal(existsSync('additions.prepared.json'), false);
  execFileSync(process.execPath, [prepScript, 'additions.json', '--backup', 'prepare-backup.sql', '--as-owner']);
  const prepared = JSON.parse(readFileSync('additions.prepared.json', 'utf8'));
  assert.equal(prepared.listings[0].organization_key, 'sample-org');
  assert.deepEqual(prepared.listings[0].intake_method, ['walk_in', 'phone']);
  assert.equal(prepared.listings[0].location_type, 'Clinic');

  // 2. add-live blocks privileged fields when not --as-owner, and writes field_protections ('owner_create') with --as-owner
  process.argv = [process.execPath, 'scripts/add-live.mjs', 'additions.prepared.json', '--local'];
  await assert.rejects(() => importFresh('../scripts/add-live.mjs', 'no_owner'), /organization_key/);

  process.argv = [process.execPath, 'scripts/add-live.mjs', 'additions.prepared.json', '--local', '--as-owner'];
  await importFresh('../scripts/add-live.mjs', 'as_owner');
  const createdFp = db.prepare("SELECT reason, protected_by FROM field_protections WHERE listing_id = 'new-sample-clinic' AND field = 'name'").get();
  assert.equal(createdFp.reason, 'owner_create');
  assert.equal(createdFp.protected_by, 'owner via Claude');

  // 3. seed-review --from: priority-sorted, idempotent, Rule 2 DV screening via D1 isRestrictedListing lookup
  writeFileSync('bad-dv-q.json', JSON.stringify({
    items: [{ kind: 'call', title: 'Confirm office hours', detail: 'Check 12 Elm St, Glens Falls', listing_id: 'sample-shelter' }],
  }));
  const exitReal = process.exit;
  let exitCode = 0;
  process.exit = (code) => { exitCode = code; throw new Error(`EXIT_${code}`); };
  try {
    process.argv = [process.execPath, 'scripts/seed-review.mjs', '--local', '--from', 'bad-dv-q.json'];
    await assert.rejects(() => importFresh('../scripts/seed-review.mjs', 'bad_dv'), /EXIT_1/);
    assert.equal(exitCode, 1);
  } finally {
    process.exit = exitReal;
  }

  writeFileSync('questions.json', JSON.stringify({
    items: [
      { key: 'q-low', kind: 'call', title: 'Low priority', detail: 'Ask A', listing_id: 'sample-clinic', priority: 100 },
      { key: 'q-high', kind: 'call', title: 'High priority', detail: 'Ask B', listing_id: 'sample-pantry', priority: 900 },
    ],
  }));
  process.argv = [process.execPath, 'scripts/seed-review.mjs', '--local', '--from', 'questions.json'];
  await importFresh('../scripts/seed-review.mjs', 'seed1');
  assert.equal(db.prepare("SELECT sort FROM review_items WHERE key = 'q-high'").get().sort, 0);
  assert.equal(db.prepare("SELECT sort FROM review_items WHERE key = 'q-low'").get().sort, 1);

  // Re-seeding never overwrites owner answer
  db.exec("UPDATE review_items SET status = 'done', owner_note = 'Owner answered', workflow_state = 'answered' WHERE key = 'q-high'");
  await importFresh('../scripts/seed-review.mjs', 'seed2');
  assert.equal(db.prepare("SELECT owner_note FROM review_items WHERE key = 'q-high'").get().owner_note, 'Owner answered');

  // 4. seed-mco-review dynamic label + workflow_state='open' count
  writeFileSync('mco-calls.json', JSON.stringify({
    date: '2027-03-15',
    calls: [{
      id: 'sample-clinic',
      name: 'Sample Health Clinic',
      why: ['CDPHP conflict'],
      plans: [{ plan: 'CDPHP', ours: 'names it', answer: 'conflict', level: 2, basis: 'Site differs', action: 'Call to settle', sold: 'yes' }],
    }],
  }));
  process.argv = [process.execPath, 'scripts/seed-mco-review.mjs', '--local', '--from', 'mco-calls.json'];
  await importFresh('../scripts/seed-mco-review.mjs', 'mco1');
  const mcoRow = db.prepare("SELECT grp FROM review_items WHERE listing_id = 'sample-clinic' AND source LIKE 'Medicaid plan%'").get();
  assert.equal(mcoRow.grp, 'Medicaid plans: dental and eye care (Mar 2027)');

  // 5. review-answers --json, --include-deferred, and atomic --mark-applied history
  const logs = [];
  const origLog = console.log;
  const exitOrig = process.exit;
  process.exit = (c) => { if (c) throw new Error(`EXIT_${c}`); };
  console.log = (s) => logs.push(String(s));
  try {
    process.argv = [process.execPath, 'scripts/review-answers.mjs', '--local', '--include-deferred', '--json'];
    await importFresh('../scripts/review-answers.mjs', 'read1');
  } finally {
    console.log = origLog;
    process.exit = exitOrig;
  }
  const ansJson = JSON.parse(logs.at(-1));
  assert.ok(ansJson.items.some((r) => r.key === 'rev-ans-1' && r.detail === 'Ask hours' && r.workflow_state === 'answered'));
  assert.ok(ansJson.items.some((r) => r.key === 'rev-def-1' && r.deferred_until === '2026-12-16'));

  const markId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-ans-1'").get().id;
  process.exit = (c) => { if (c) throw new Error(`EXIT_${c}`); };
  try {
    process.argv = [process.execPath, 'scripts/review-answers.mjs', '--local', '--mark-applied', String(markId)];
    await importFresh('../scripts/review-answers.mjs', 'mark1');
  } finally {
    process.exit = exitOrig;
  }
  const markedRow = db.prepare('SELECT workflow_state, applied_at FROM review_items WHERE id = ?').get(markId);
  assert.equal(markedRow.workflow_state, 'completed');
  assert.ok(markedRow.applied_at);
  const histRow = db.prepare('SELECT old_workflow_state, new_workflow_state FROM review_item_history WHERE review_item_id = ?').get(markId);
  assert.deepEqual({ ...histRow }, { old_workflow_state: 'answered', new_workflow_state: 'completed' });
});

test('local-db-drift detects 0014 access field edits while ignoring private_notes', (t) => {
  const dir = tempDir(t);
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  const a = join(dir, '2026-12-01-0000.sql');
  const b = join(dir, '2026-12-02-0000.sql');
  const baseSql = dumpSqlFromDb(db);
  writeFileSync(a, baseSql);
  writeFileSync(b, baseSql + "\nUPDATE listings SET private_notes = 'changed secret' WHERE id = 'sample-pantry';\n");
  assert.deepEqual(backupCounts(a), backupCounts(b));

  writeFileSync(b, baseSql + "\nUPDATE listings SET intake_method = '[\"walk_in\"]' WHERE id = 'sample-pantry';\n");
  assert.notEqual(backupCounts(a).checksum, backupCounts(b).checksum);
});

test('search-check --backup and --local run cleanly offline without an HTTP server', (t) => {
  const hasLocalD1 = existsSync(DEFAULT_LOCAL_D1_DIR)
    && readdirSync(DEFAULT_LOCAL_D1_DIR).some((n) => n.endsWith('.sqlite'));
  if (hasLocalD1) {
    const localRes = spawnSync(process.execPath, ['scripts/search-check.mjs', '--local'], { encoding: 'utf8' });
    assert.equal(localRes.status, 0);
    assert.match(localRes.stdout, /112 of 112/);
  }

  const backup = newestBackupPath();
  if (backup) {
    const backupRes = spawnSync(process.execPath, ['scripts/search-check.mjs', '--backup', backup], { encoding: 'utf8' });
    assert.equal(backupRes.status, 0);
    assert.match(backupRes.stdout, /112 of 112/);
  }

  // Always verify offline --backup execution in a fresh checkout without real backups or .wrangler state.
  const dir = tempDir(t);
  const db = createMigratedDb();
  try {
    seedFixtureDb(db);
    const sqlPath = join(dir, 'fixture.sql');
    writeFileSync(sqlPath, dumpSqlFromDb(db));
    const offlineRes = spawnSync(process.execPath, ['scripts/search-check.mjs', '--backup', sqlPath], { encoding: 'utf8' });
    assert.ok(offlineRes.status === 0 || offlineRes.status === 1, `unexpected exit status ${offlineRes.status}`);
    assert.match(offlineRes.stdout + offlineRes.stderr, /Search check:/);
    assert.doesNotMatch(offlineRes.stderr, /fetch failed|ECONNREFUSED/i);
  } finally {
    db.close();
  }

  const badRes = spawnSync(process.execPath, ['scripts/search-check.mjs', '--local', '--base', 'https://example.test'], { encoding: 'utf8' });
  assert.notEqual(badRes.status, 0);
});

test('live-check verifies /api/admin/health and /api/admin/automation/overview', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    seen.push(pathname);
    const admin = pathname.includes('/admin/');
    return new Response(admin ? '{}' : pathname === '/api/listings' ? '{"listings":[]}' : '988', {
      status: admin ? 403 : 200,
      headers: {
        'Content-Type': pathname.startsWith('/api/') ? 'application/json' : 'text/html',
        'Cache-Control': admin ? 'no-store' : 'no-cache',
        ETag: '"fixture"',
        'Content-Security-Policy': "frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Strict-Transport-Security': 'max-age=31536000',
        'Referrer-Policy': 'no-referrer',
      },
    });
  });
  const orig = process.argv;
  process.argv = [process.execPath, 'scripts/live-check.mjs', 'https://example.test', '--launched'];
  try {
    await importFresh('../scripts/live-check.mjs', 'refresh_test');
  } finally {
    process.argv = orig;
  }
  assert.ok(seen.includes('/api/admin/health'));
  assert.ok(seen.includes('/api/admin/automation/overview'));
});

test('owner-edits CLI, triage modes, no_change verification_events, and masked stale/missing IDs', async (t) => {
  const dir = tempDir(t);
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  const sqlPath = join(dir, 'backup.sql');
  writeFileSync(sqlPath, dumpSqlFromDb(db));
  const publicRoot = join(dir, 'public');
  writeFixtureContent(publicRoot);

  // owner-edits CLI on backup SQL and --local sqlite
  const jsonOut = join(dir, 'owner.json');
  const oeBackup = spawnSync(process.execPath, ['scripts/owner-edits.mjs', sqlPath, '--json', jsonOut], { encoding: 'utf8' });
  assert.equal(oeBackup.status, 0);
  const oeData = JSON.parse(readFileSync(jsonOut, 'utf8'));
  assert.ok(oeData['sample-pantry'].hours);
  assert.ok(oeData['sample-clinic'].name);

  const sqlitePath = join(dir, 'local.sqlite');
  const sdb = new DatabaseSync(sqlitePath);
  sdb.exec(readFileSync(sqlPath, 'utf8'));
  sdb.close();
  const oeLocal = spawnSync(process.execPath, ['scripts/owner-edits.mjs', '--local', sqlitePath], { encoding: 'utf8' });
  assert.equal(oeLocal.status, 0);
  assert.match(oeLocal.stdout, /listings have/);

  // Triage modes: urgent, answers, category, page, full
  const urgent = await runTriage({ backup: sqlPath, mode: 'urgent', asOf: '2026-12-18', publicRoot });
  assert.ok(urgent.report.groups.some((g) => g.member_ids.includes('sample-pantry')));
  const answers = await runTriage({ backup: sqlPath, mode: 'answers', asOf: '2026-12-18', publicRoot });
  assert.ok(answers.report.groups.some((g) => g.member_ids.includes('sample-clinic')));
  const cat = await runTriage({ backup: sqlPath, mode: 'category', category: 'Food', asOf: '2026-12-18', publicRoot });
  assert.ok(cat.report.groups[0].member_ids.includes('sample-clinic')); // cross-category sibling pulled in!
  const page = await runTriage({ backup: sqlPath, mode: 'page', page: 'help', asOf: '2026-12-18', publicRoot });
  assert.equal(page.report.groups.length, 0);
  const full = await runTriage({ backup: sqlPath, mode: 'full', asOf: '2026-12-18', publicRoot });
  assert.ok(full.report.summary.standard_listings >= 4);

  // update-live no_change advances last_checked_online, logs verification_events, and masks restricted stale/missing IDs
  mockWrangler(t, db);
  writeFileSync('check.json', JSON.stringify({
    updates: {
      'sample-shelter': { _base_updated_at: 'stale-stamp', hours: '24/7' },
      'h-missingid': { _base_updated_at: 'x', hours: '24/7' },
    },
    no_change: [
      { id: 'sample-clinic', _src: 'Clinic website confirmed unchanged 2026-12-18' },
    ],
  }));
  process.argv = [process.execPath, 'scripts/update-live.mjs', 'check.json', '--local', '--report-out', 'check-report.json'];
  await importFresh('../scripts/update-live.mjs', 'check1');
  const checkReport = JSON.parse(readFileSync('check-report.json', 'utf8'));
  assert.equal(checkReport.checked, 1);
  assert.equal(checkReport.stale, 1);
  assert.equal(checkReport.missing, 1);
  assert.equal(checkReport.stale_ids[0], 'h-dv00000000000001');
  assert.equal(checkReport.missing_ids[0], '[restricted listing]');
  const ev = db.prepare("SELECT outcome, note FROM verification_events WHERE listing_id = 'sample-clinic' AND outcome = 'online_checked'").get();
  assert.equal(ev.note, 'Clinic website confirmed unchanged 2026-12-18');
});

test('Track B regression guards: verify evidence/redaction, additions owner/ID/sensitivity, seed-review metadata, update-live retire/sources, triage orgkey/monitor, and wrap masking', async (t) => {
  const dir = tempDir(t);
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  db.exec(`
    INSERT INTO listings (
      id, name, organization, category, phone, website, address, town,
      serves_counties, hours, description, status, visibility,
      last_verified, last_checked_online, sources, retired, version, is_sensitive, updated_at
    ) VALUES (
      'sample-sourceless', 'Sample Sourceless Org', 'No Source Org', 'Food',
      '(518) 555-0144', '', '400 River St', 'Glens Falls',
      '["Warren"]', 'Mon 10-2', 'Neighborhood pantry.', 'Active', 'Public',
      '', '', '[]', 0, 1, 0, '2026-10-01T10:00:00.000Z'
    );
  `);
  const sqlPath = join(dir, 'backup.sql');
  writeFileSync(sqlPath, dumpSqlFromDb(db));
  const publicRoot = join(dir, 'public');
  writeFixtureContent(publicRoot);

  // (a1) refresh-verify holds Tier A phone change lacking _evidence (EXIT_HOLD, TIER_A_EVIDENCE_REQUIRED)
  const noEvRes = await verifyRefreshBatch({
    backup: sqlPath,
    asOf: '2026-12-18',
    batchRaw: JSON.stringify({
      updates: {
        'sample-pantry': {
          _base_updated_at: '2026-10-01T10:00:00.000Z',
          _src: 'Website checked 2026-12-18',
          _sibling_reason: 'Separate intake line',
          phone: '(518) 555-0188',
          sources: [{ url: 'https://example.org/pantry', label: 'Sample Org: Pantry (Dec 2026)', seen: '2026-12-18' }],
        },
      },
    }),
  });
  assert.equal(noEvRes.report.exit_code, EXIT_HOLD);
  assert.ok(noEvRes.report.holds.some((h) => h.code === 'TIER_A_EVIDENCE_REQUIRED' && h.field === 'phone'));

  // (a2) refresh-verify redacts rejected DV/PII values from JSON, MD, and --conflicts-out
  const verifyOut = join(dir, 'verify-redact');
  const redactConflicts = join(dir, 'redact-conflicts.json');
  const redactRes = await verifyRefreshBatch({
    backup: sqlPath,
    asOf: '2026-12-18',
    outDir: verifyOut,
    conflictsOut: redactConflicts,
    batchRaw: JSON.stringify({
      updates: {
        'sample-pantry': {
          _base_updated_at: '2026-10-01T10:00:00.000Z',
          _src: 'Client 123-45-6789 note',
          hours: 'Client 123-45-6789',
          description: 'Ask for Jane Doe on her direct line.',
          sources: [{ url: 'https://example.org/pantry', label: 'Sample Org: Pantry (Dec 2026)', seen: '2026-12-18' }],
        },
        'sample-shelter': {
          _base_updated_at: '2026-06-01T10:00:00.000Z',
          _src: 'Shelter hotline update',
          hours: 'Daily 9-5',
          address: '77 Secret Shelter Way, Glens Falls',
        },
      },
    }),
  });
  assert.equal(redactRes.report.exit_code, EXIT_BLOCKED);
  const reportJsonText = readFileSync(join(verifyOut, 'report.json'), 'utf8');
  const reportMdText = readFileSync(join(verifyOut, 'report.md'), 'utf8');
  const conflictJsonText = readFileSync(redactConflicts, 'utf8');
  for (const forbidden of ['123-45-6789', 'Ask for Jane Doe', '77 Secret Shelter Way', 'sample-shelter']) {
    assert.equal(reportJsonText.includes(forbidden), false, `report.json leaked ${forbidden}`);
    assert.equal(reportMdText.includes(forbidden), false, `report.md leaked ${forbidden}`);
    assert.equal(conflictJsonText.includes(forbidden), false, `conflicts.json leaked ${forbidden}`);
  }
  assert.ok(reportJsonText.includes('[redacted]'));
  assert.ok(reportMdText.includes('[redacted]'));

  // (a3) refresh-verify accepts canonical _-prefixed retire schema (READY), holds retire missing quote, and warns on legacy retire keys
  const canonRetire = await verifyRefreshBatch({
    backup: sqlPath,
    asOf: '2026-12-18',
    batchRaw: JSON.stringify({
      retire: [{
        id: 'sample-sourceless',
        _base_updated_at: '2026-10-01T10:00:00.000Z',
        _src: 'Agency notice checked 2026-12-18',
        _reason: 'Program permanently closed',
        _source_url: 'https://example.org/closed',
        _verbatim_quote: 'Our food pantry permanently closed on Dec 1, 2026.',
      }],
    }),
  });
  assert.equal(canonRetire.report.exit_code, EXIT_READY);
  assert.equal(canonRetire.report.warnings.length, 0);

  const legacyRetire = await verifyRefreshBatch({
    backup: sqlPath,
    asOf: '2026-12-18',
    batchRaw: JSON.stringify({
      retire: [{
        id: 'sample-sourceless',
        _base_updated_at: '2026-10-01T10:00:00.000Z',
        _src: 'Agency notice checked 2026-12-18',
        reason: 'Program permanently closed',
        source_url: 'https://example.org/closed',
        verbatim_quote: 'Our food pantry permanently closed on Dec 1, 2026.',
      }],
    }),
  });
  assert.equal(legacyRetire.report.exit_code, EXIT_READY);
  assert.ok(legacyRetire.report.warnings.some((w) => w.code === 'legacy_retire_keys'));

  const unquotedRetire = await verifyRefreshBatch({
    backup: sqlPath,
    asOf: '2026-12-18',
    batchRaw: JSON.stringify({
      retire: [{
        id: 'sample-sourceless',
        _base_updated_at: '2026-10-01T10:00:00.000Z',
        _src: 'Agency notice checked 2026-12-18',
        _reason: 'Closed',
        _source_url: 'https://example.org/closed',
      }],
    }),
  });
  assert.equal(unquotedRetire.report.exit_code, EXIT_HOLD);
  assert.ok(unquotedRetire.report.holds.some((h) => h.code === 'TIER_A_EVIDENCE_REQUIRED'));

  // (e) refresh-triage omits raw organization_key from match_keys and screens --monitor bundle strings
  const monInject = join(dir, 'mon-inject.json');
  writeFileSync(monInject, JSON.stringify({
    idempotency_key: 'mon-sec-1',
    observations: [{
      listing_id: 'sample-clinic',
      verified_live: false,
      http_status: 500,
      summary: 'Client 123-45-6789 error',
      signal: 'Down\n## Injected\n[click](https://evil.test)',
      url: 'https://example.org/shelter-12-elm-st',
    }],
    proposals: [{
      listing_id: 'sample-pantry',
      proposal_type: 'field_change\n# EvilHeading',
      summary: 'Shelter at 12 Elm St',
      signal: 'Hours **changed** [here](https://bad.test)',
      url: 'https://example.org/pantry',
    }],
  }));
  const triageDir = join(dir, 'triage-sec');
  const { report: triageReport, markdown: triageMd } = await runTriage({
    backup: sqlPath,
    asOf: '2026-12-18',
    monitorFiles: [monInject],
    publicRoot,
    outDir: triageDir,
  });
  const orgGroup = triageReport.groups.find((g) => g.member_ids.includes('sample-pantry'));
  assert.ok(orgGroup.match_keys.some((k) => /^orgkey:[0-9a-f]{8}$/.test(k)));
  assert.equal(orgGroup.match_keys.includes('orgkey:sample-org'), false);
  const allPackets = readdirSync(join(triageDir, 'packets'))
    .map((f) => readFileSync(join(triageDir, 'packets', f), 'utf8')).join('\n');
  assert.equal(allPackets.includes('orgkey:sample-org'), false);
  for (const leaked of ['123-45-6789', 'Shelter at 12 Elm St', 'shelter-12-elm-st', '## Injected', '# EvilHeading', '[click](https://evil.test)']) {
    assert.equal(allPackets.includes(leaked), false, `packet leaked ${leaked}`);
    assert.equal(triageMd.includes(leaked), false, `queue.md leaked ${leaked}`);
  }

  // (b) prepare-additions & add-live: reject client-info IDs, reject owner-only fields without --as-owner, preserve is_sensitive: 1
  const prepScript = resolve(import.meta.dirname, '../scripts/prepare-additions.mjs');
  for (const badField of [
    { organization_key: 'org-1' },
    { private_notes: 'Internal note' },
    { visibility: 'Internal' },
    { last_verified: '2026-12-18' },
    { last_checked_online: '2026-12-18' },
    { confirm_office: true },
    { confirm_office_address: true },
    { is_sensitive: 1 },
  ]) {
    const f = join(dir, 'owner-field.json');
    writeFileSync(f, JSON.stringify({
      additions: [{
        name: 'Clean Pantry',
        category: 'Food',
        description: 'Free meals.',
        sources: [{ url: 'https://example.org/clean', label: 'Clean Pantry (2026)', seen: '2026-12-18' }],
        ...badField,
      }],
    }));
    const r = spawnSync(process.execPath, [prepScript, f, '--backup', sqlPath], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--as-owner/);
  }

  // Supplied and generated client-info IDs rejected without echoing ID
  for (const badAdd of [
    { id: '123-45-6789', name: 'Safe Name' },
    { name: '123-45-6789 Pantry' },
  ]) {
    const f = join(dir, 'bad-id.json');
    writeFileSync(f, JSON.stringify({
      additions: [{
        ...badAdd,
        category: 'Food',
        description: 'Free meals.',
        sources: [{ url: 'https://example.org/clean', label: 'Clean Pantry (2026)', seen: '2026-12-18' }],
      }],
    }));
    const r = spawnSync(process.execPath, [prepScript, f, '--backup', sqlPath], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.equal(r.stderr.includes('123-45-6789'), false);
  }

  // preserve is_sensitive: 1 when --as-owner is passed (even in non-DV category or with classifySensitiveListing)
  const sensFile = join(dir, 'sens.json');
  const sensOut = join(dir, 'sens.prepared.json');
  writeFileSync(sensFile, JSON.stringify({
    additions: [
      {
        name: 'Confidential Support Program',
        category: 'Medical',
        is_sensitive: 1,
        phone: '(518) 555-0166',
        description: 'Confidential support line.',
        sources: [{ url: 'https://www.ny.gov/support', label: 'NY Support (2026)', seen: '2026-12-18' }],
      },
      {
        name: 'Survivor Support Hotline',
        category: 'Medical',
        is_sensitive: 0,
        phone: '(518) 555-0167',
        description: 'Intimate partner abuse helpline.',
        sources: [{ url: 'https://www.ny.gov/dv', label: 'NY DV (2026)', seen: '2026-12-18' }],
      },
    ],
  }));
  execFileSync(process.execPath, [prepScript, sensFile, '--backup', sqlPath, '--as-owner', '--out', sensOut]);
  const sensPrepared = JSON.parse(readFileSync(sensOut, 'utf8'));
  assert.equal(sensPrepared.listings[0].is_sensitive, 1);
  assert.equal(sensPrepared.listings[1].is_sensitive, 1);

  // clean research addition without owner-only fields prepares and inserts without --as-owner
  const resAddFile = join(dir, 'research-add.json');
  const resAddOut = join(dir, 'research-add.prepared.json');
  writeFileSync(resAddFile, JSON.stringify({
    additions: [{
      name: 'Research Clean Pantry',
      category: 'Food',
      phone: '(518) 555-0168',
      description: 'Weekly groceries.',
      sources: [{ url: 'https://example.org/research-pantry', label: 'Pantry (2026)', seen: '2026-12-18' }],
      _src: 'Website checked 2026-12-18',
    }],
  }));
  execFileSync(process.execPath, [prepScript, resAddFile, '--backup', sqlPath, '--out', resAddOut]);
  const resPrepared = JSON.parse(readFileSync(resAddOut, 'utf8'));
  assert.equal(resPrepared.listings[0].id, 'research-clean-pantry');
  assert.equal(Object.hasOwn(resPrepared.listings[0], 'is_sensitive'), false);

  mockWrangler(t, db);
  // add-live accepts clean research output from prepare-additions without --as-owner
  process.argv = [process.execPath, 'scripts/add-live.mjs', resAddOut, '--local'];
  await importFresh('../scripts/add-live.mjs', 'clean_res_live');
  const insertedRes = db.prepare("SELECT id, last_checked_online FROM listings WHERE id = 'research-clean-pantry'").get();
  assert.equal(insertedRes.id, 'research-clean-pantry');
  assert.equal(insertedRes.last_checked_online, todayLocal());

  // add-live rejects client-info ID without echoing it
  writeFileSync('bad-add-live.json', JSON.stringify({
    listings: [{
      id: '123-45-6789',
      name: 'Clean Clinic',
      category: 'Food',
      sources: [{ url: 'https://example.org/clean', label: 'Clean (2026)', seen: '2026-12-18' }],
    }],
  }));
  process.argv = [process.execPath, 'scripts/add-live.mjs', 'bad-add-live.json', '--local'];
  await assert.rejects(() => importFresh('../scripts/add-live.mjs', 'bad_id_live'), (err) => {
    assert.match(err.message, /safety screening/i);
    assert.equal(err.message.includes('123-45-6789'), false);
    return true;
  });

  // (c) seed-review rejects unsafe key, grp, and source before writing SQL
  const exitReal = process.exit;
  process.exit = (code) => { if (code) throw new Error(`EXIT_${code}`); };
  try {
    const beforeSeedCount = db.prepare('SELECT COUNT(*) AS n FROM review_items').get().n;
    for (const badReview of [
      { key: '123-45-6789', kind: 'call', grp: 'Safe group', title: 'Safe title', detail: 'Ask hours', source: 'Web' },
      { key: 'safe-k1', kind: 'call', grp: 'Shelter at 12 Elm St', title: 'Safe title', detail: 'Ask hours', source: 'Web' },
      { key: 'safe-k2', kind: 'call', grp: 'Safe group', title: 'Safe title', detail: 'Ask hours', source: 'Ask for Jane Doe' },
      { key: 'safe-k3', kind: 'call', grp: 'direct line group', title: 'Safe title', detail: 'Ask hours', source: 'Web' },
    ]) {
      writeFileSync('bad-rev.json', JSON.stringify({ items: [badReview] }));
      process.argv = [process.execPath, 'scripts/seed-review.mjs', '--local', '--from', 'bad-rev.json'];
      await assert.rejects(() => importFresh('../scripts/seed-review.mjs', 'bad_meta_' + badReview.key), /EXIT_1/);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_items').get().n, beforeSeedCount);
  } finally {
    process.exit = exitReal;
  }

  // (d) update-live: holds protected-status retirement, requires _src + (_reason|_source_url) on research retire,
  // and does NOT stamp last_checked_online on sourceless updates
  writeFileSync('bad-retire.json', JSON.stringify({
    retire: [
      { id: 'sample-sourceless', _base_updated_at: '2026-10-01T10:00:00.000Z', _reason: 'Closed' },
      { id: 'sample-clinic', _base_updated_at: '2026-12-01T10:00:00.000Z', _src: 'Checked' },
    ],
  }));
  process.argv = [process.execPath, 'scripts/update-live.mjs', 'bad-retire.json', '--local'];
  await assert.rejects(() => importFresh('../scripts/update-live.mjs', 'bad_retire'), (err) => {
    assert.match(err.message, /_src/);
    assert.match(err.message, /_reason or https:\/\/ _source_url/);
    return true;
  });

  // Owner-protected status holds back retirement + sourceless update does not stamp last_checked_online
  db.exec("INSERT OR IGNORE INTO field_protections (listing_id, field, protected_by) VALUES ('sample-clinic', 'status', 'owner')");
  writeFileSync('retire-and-sourceless.json', JSON.stringify({
    updates: {
      'sample-sourceless': {
        _base_updated_at: '2026-10-01T10:00:00.000Z',
        _src: 'Checked note without sources',
        hours: 'Tue 10-2',
      },
    },
    retire: [
      {
        id: 'sample-clinic',
        _base_updated_at: '2026-12-01T10:00:00.000Z',
        _src: 'Closure notice',
        _reason: 'Closed on site',
        _source_url: 'https://example.org/clinic-closed',
      },
      {
        id: 'sample-suite-two',
        _base_updated_at: '2026-12-01T10:00:00.000Z',
        _src: 'Closure notice',
        _reason: 'Closed on site',
        _source_url: 'https://example.org/suite2-closed',
      },
    ],
  }));
  process.argv = [
    process.execPath, 'scripts/update-live.mjs', 'retire-and-sourceless.json', '--local',
    '--report-out', 'ul-report.json', '--conflicts-out', 'ul-conflicts.json',
  ];
  await importFresh('../scripts/update-live.mjs', 'retire_hold');
  const ulRep = JSON.parse(readFileSync('ul-report.json', 'utf8'));
  assert.ok(ulRep.held.includes('sample-clinic.status'));
  assert.equal(db.prepare("SELECT retired FROM listings WHERE id = 'sample-clinic'").get().retired, 0);
  assert.equal(db.prepare("SELECT retired FROM listings WHERE id = 'sample-suite-two'").get().retired, 1);
  const sourcelessRow = db.prepare("SELECT hours, last_checked_online FROM listings WHERE id = 'sample-sourceless'").get();
  assert.equal(sourcelessRow.hours, 'Tue 10-2');
  assert.equal(sourcelessRow.last_checked_online, '');

  // (f) refresh-wrap detects restricted listings across updates, owner-updates, additions, and apply-report without leaking raw IDs
  const wrapUpdates = join(dir, 'wrap-updates.json');
  const wrapOwner = join(dir, 'wrap-owner.json');
  const wrapAdds = join(dir, 'wrap-adds.json');
  const wrapApply = join(dir, 'wrap-apply.json');
  const wrapSources = join(dir, 'wrap-sources.json');
  const wrapLog = join(dir, 'wrap-log.md');
  writeFileSync(wrapUpdates, JSON.stringify({
    updates: {
      'sample-pantry': { _src: 'Website checked', hours: 'Mon 9-1', sources: [{ url: 'https://example.org/pantry', label: 'Pantry', seen: '2026-12-18' }] },
      'h-dv00000000000001': { _src: 'Hotline checked', hours: '24/7' },
    },
    retire: [
      { id: 'secret-dv-retire-id', category: 'Domestic Violence', _src: 'Closed', _reason: 'Merged', _source_url: 'https://www.ny.gov/dv' },
    ],
  }));
  writeFileSync(wrapOwner, JSON.stringify({
    updates: {
      'internal-partner-program': { visibility: 'Internal', private_notes: 'Staff only', hours: 'Mon-Fri' },
    },
  }));
  writeFileSync(wrapAdds, JSON.stringify({
    listings: [
      { id: 'new-dv-advocacy', name: 'New Domestic Violence Advocacy', category: 'Social Services', _src: 'Agency site', sources: [] },
    ],
  }));
  writeFileSync(wrapApply, JSON.stringify({
    updated: 3,
    checked: 1,
    held: ['h-dv00000000000001.hours'],
    updated_ids: ['sample-pantry', 'h-dv00000000000001', '[restricted listing]', 'raw-apply-dv-id'],
    checked_ids: ['sample-clinic'],
    restricted_ids: ['h-dv00000000000001', 'raw-apply-dv-id'],
  }));
  runWrap({
    date: '2026-12-18',
    scope: 'restricted wrap check',
    updatesPath: wrapUpdates,
    ownerUpdatesPath: wrapOwner,
    additionsPath: wrapAdds,
    applyReportPath: wrapApply,
    sourcesOut: wrapSources,
    changelogOut: wrapLog,
  });
  const wrapSourcesText = readFileSync(wrapSources, 'utf8');
  const wrapLogText = readFileSync(wrapLog, 'utf8');
  for (const rawSecretId of ['secret-dv-retire-id', 'internal-partner-program', 'new-dv-advocacy', 'New Domestic Violence Advocacy', 'raw-apply-dv-id']) {
    assert.equal(wrapSourcesText.includes(rawSecretId), false, `listing-sources leaked ${rawSecretId}`);
    assert.equal(wrapLogText.includes(rawSecretId), false, `change-log leaked ${rawSecretId}`);
  }
  const wrapSourcesObj = JSON.parse(wrapSourcesText);
  assert.ok(wrapSourcesObj.listings['h-dv00000000000001']);
  assert.ok(wrapSourcesObj.listings['[restricted listing]']);
  assert.ok(wrapSourcesObj.listings[legacyNeutralId('raw-apply-dv-id')]);
});

test('review-answers --resolve-file dry-run, local resolve with history, status/Rule 1/Rule 2 guards, and --remote refusal', async (t) => {
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  db.exec(`
    INSERT INTO review_items (key, kind, grp, title, detail, listing_id, source, status, owner_note, sort, applied_at, workflow_state, deferred_until, updated_at) VALUES
      ('rev-open-call', 'call', 'Call list', 'Confirm pantry hours', 'Ask hours', 'sample-pantry', 'Call list', 'open', '', 10, '', 'open', '', '2026-12-18T10:00:00Z'),
      ('rev-open-dec', 'decision', 'Decisions', 'Keep winter rule?', 'Confirm rule', '', 'Review', 'open', '', 11, '', 'open', '', '2026-12-18T10:00:00Z'),
      ('rev-open-dv', 'call', 'Call list', 'Verify hotline schedule', 'Ask hotline hours', 'sample-shelter', 'Call list', 'open', '', 12, '', 'open', '', '2026-12-18T10:00:00Z');
  `);
  const callId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-open-call'").get().id;
  const decId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-open-dec'").get().id;
  const dvId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-open-dv'").get().id;
  const doneId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-done-1'").get().id;

  const reviewScript = resolve(import.meta.dirname, '../scripts/review-answers.mjs');
  mockWrangler(t, db);

  const resolveOk = [
    { review_id: callId, expected_version: 1, status: 'done', note: 'Confirmed Mon 9-12 on website' },
    { review_id: decId, expected_version: 1, status: 'yes', note: 'Keep winter rule' },
    { review_id: doneId, expected_version: 1, status: 'done', note: 'Already closed' },
  ];
  writeFileSync('resolve-ok.json', JSON.stringify({ closures: resolveOk }));

  // 1. Refuses --remote without --owner-approved
  const remoteRefused = spawnSync(process.execPath, [reviewScript, '--remote', '--resolve-file', 'resolve-ok.json'], { encoding: 'utf8' });
  assert.notEqual(remoteRefused.status, 0);
  assert.match(remoteRefused.stderr, /Refusing: --remote/);

  const runCli = async (args, tag) => {
    const outLogs = [];
    const errLogs = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExit = process.exit;
    console.log = (s) => outLogs.push(String(s));
    console.error = (s) => errLogs.push(String(s));
    process.exit = (c) => { if (c) throw new Error(`EXIT_${c}`); };
    try {
      process.argv = [process.execPath, 'scripts/review-answers.mjs', ...args];
      await importFresh('../scripts/review-answers.mjs', tag);
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exit = origExit;
    }
    return { outLogs, errLogs };
  };

  // 2. --dry-run reports planned_ids separately from resolved_ids: [] and does not mutate DB or write review_item_history
  const dry = await runCli(['--local', '--resolve-file', 'resolve-ok.json', '--dry-run', '--json'], 'res_dry');
  const dryJson = JSON.parse(dry.outLogs.at(-1));
  assert.equal(dryJson.dry_run, true);
  assert.equal(dryJson.planned_count, 2);
  assert.deepEqual(dryJson.planned_ids, [callId, decId]);
  assert.equal(dryJson.resolved_count, 0);
  assert.deepEqual(dryJson.resolved_ids, []);
  assert.deepEqual(dryJson.conflict_ids, []);
  assert.deepEqual(dryJson.skipped_ids, [doneId]);
  assert.deepEqual(dryJson.skipped_reasons, [{ id: doneId, workflow_state: 'completed', status: 'done' }]);
  assert.deepEqual(dryJson.missing_ids, []);
  assert.deepEqual(dryJson.unsupported_ids, []);
  assert.deepEqual(dryJson.version_mismatch_ids, []);
  assert.equal(db.prepare('SELECT workflow_state FROM review_items WHERE id = ?').get(callId).workflow_state, 'open');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_item_history WHERE review_item_id IN (?, ?)').get(callId, decId).n, 0);

  // 3. Rejects invalid status, Rule 1 PII note, and Rule 2 DV location note
  for (const [label, item, pattern] of [
    ['bad_status', { review_id: callId, expected_version: 1, status: 'yes', note: 'Wrong status for call' }, /Choose one of the buttons/],
    ['open_status', { review_id: callId, expected_version: 1, status: 'open', note: 'Still open' }, /status must close the open item/],
    ['rule1_ssn', { review_id: callId, expected_version: 1, status: 'done', note: 'Client SSN 123-45-6789' }, /Social Security number/],
    ['rule2_dv', { review_id: dvId, expected_version: 1, status: 'done', note: 'Office at 12 Elm Street, Glens Falls' }, /domestic violence shelter's location/],
  ]) {
    writeFileSync(`resolve-${label}.json`, JSON.stringify([item]));
    const errs = [];
    const origErr = console.error;
    const origExit = process.exit;
    console.error = (s) => errs.push(String(s));
    process.exit = (c) => { if (c) throw new Error(`EXIT_${c}`); };
    try {
      process.argv = [process.execPath, 'scripts/review-answers.mjs', '--local', '--resolve-file', `resolve-${label}.json`];
      await assert.rejects(() => importFresh('../scripts/review-answers.mjs', `res_${label}`), /EXIT_1/);
    } finally {
      console.error = origErr;
      process.exit = origExit;
    }
    assert.match(errs.join('\n'), pattern, label);
    assert.equal(db.prepare('SELECT workflow_state FROM review_items WHERE id = ?').get(item.review_id).workflow_state, 'open');
  }

  // 4. Local resolve writes workflow_state='completed', applied_at, owner_note, and review_item_history
  const applied = await runCli(['--local', '--resolve-file', 'resolve-ok.json', '--json'], 'res_apply');
  const appliedJson = JSON.parse(applied.outLogs.at(-1));
  assert.equal(appliedJson.dry_run, false);
  assert.equal(appliedJson.planned_count, 2);
  assert.deepEqual(appliedJson.planned_ids, [callId, decId]);
  assert.equal(appliedJson.resolved_count, 2);
  assert.deepEqual(appliedJson.resolved_ids, [callId, decId]);
  assert.deepEqual(appliedJson.conflict_ids, []);
  assert.deepEqual(appliedJson.skipped_ids, [doneId]);
  assert.deepEqual(appliedJson.skipped_reasons, [{ id: doneId, workflow_state: 'completed', status: 'done' }]);

  const callRow = db.prepare('SELECT status, workflow_state, owner_note, applied_at, version FROM review_items WHERE id = ?').get(callId);
  assert.equal(callRow.status, 'done');
  assert.equal(callRow.workflow_state, 'completed');
  assert.equal(callRow.owner_note, 'Confirmed Mon 9-12 on website');
  assert.ok(callRow.applied_at);
  assert.equal(callRow.version, 2);

  const histRows = db.prepare('SELECT review_item_id, old_status, new_status, old_workflow_state, new_workflow_state, actor FROM review_item_history WHERE review_item_id IN (?, ?) ORDER BY review_item_id').all(callId, decId);
  assert.equal(histRows.length, 2);
  assert.deepEqual({ ...histRows[0] }, {
    review_item_id: callId,
    old_status: 'open',
    new_status: 'done',
    old_workflow_state: 'open',
    new_workflow_state: 'completed',
    actor: 'owner via Claude',
  });
  assert.deepEqual({ ...histRows[1] }, {
    review_item_id: decId,
    old_status: 'open',
    new_status: 'yes',
    old_workflow_state: 'open',
    new_workflow_state: 'completed',
    actor: 'owner via Claude',
  });
});

test('review-answers Astra regressions: dry-run mark-applied, DV detail/behavior_flags screening, strict validation, note preservation, and skipped states', async (t) => {
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  db.exec(`
    INSERT INTO categories (name, slug, behavior_flags) VALUES
      ('Confidential Support', 'confidential-support', '["sensitive"]');
    INSERT INTO listings (
      id, name, organization, category, phone, website, address, town,
      serves_counties, hours, description, status, visibility, retired, version, is_sensitive, updated_at
    ) VALUES (
      'neutral-cat-flag-id', 'Neutral Help Program', 'Neutral Org', 'Confidential Support',
      '(518) 555-0188', 'https://example.org/neutral', '', '',
      '["Warren"]', 'Mon-Fri 9-5', 'Confidential support.', 'Active', 'Public', 0, 1, 0, '2026-12-18T10:00:00Z'
    );
    INSERT INTO review_items (key, kind, grp, title, detail, listing_id, source, status, owner_note, sort, applied_at, workflow_state, deferred_until, updated_at) VALUES
      ('rev-unlinked-ipv', 'call', 'Call list', 'Confirm program details', 'Ask IPV shelter intake schedule', '', 'Call list', 'open', '', 20, '', 'open', '', '2026-12-18T10:00:00Z'),
      ('rev-cat-flag', 'call', 'Call list', 'Verify office schedule', 'Ask hours', 'neutral-cat-flag-id', 'Call list', 'open', '', 21, '', 'open', '', '2026-12-18T10:00:00Z'),
      ('rev-preserve-note', 'call', 'Call list', 'Confirm food hours', 'Ask winter hours', 'sample-pantry', 'Call list', 'open', 'Keep this existing owner note', 22, '', 'open', '', '2026-12-18T10:00:00Z'),
      ('rev-open-dec-later', 'decision', 'Decisions', 'Keep seasonal rule?', 'Confirm rule', '', 'Review', 'open', '', 23, '', 'open', '', '2026-12-18T10:00:00Z'),
      ('rev-info-only', 'info', 'Summary', 'Refresh report summary', 'Reference only', '', 'Report', 'open', '', 24, '', 'open', '', '2026-12-18T10:00:00Z');
  `);
  const ansId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-ans-1'").get().id;
  const defId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-def-1'").get().id;
  const doneId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-done-1'").get().id;
  const ipvDetailId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-unlinked-ipv'").get().id;
  const catFlagId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-cat-flag'").get().id;
  const preserveId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-preserve-note'").get().id;
  const decLaterId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-open-dec-later'").get().id;
  const infoId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-info-only'").get().id;

  mockWrangler(t, db);

  const runCli = async (args, tag) => {
    const outLogs = [];
    const errLogs = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExit = process.exit;
    console.log = (s) => outLogs.push(String(s));
    console.error = (s) => errLogs.push(String(s));
    process.exit = (c) => { if (c) throw new Error(`EXIT_${c}`); };
    try {
      process.argv = [process.execPath, 'scripts/review-answers.mjs', ...args];
      await importFresh('../scripts/review-answers.mjs', tag);
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exit = origExit;
    }
    return { outLogs, errLogs };
  };

  // 1. --mark-applied <id> --dry-run and --mark-applied-before <date> --dry-run leave DB completely untouched
  const beforeAns = db.prepare('SELECT status, workflow_state, version, updated_at, applied_at FROM review_items WHERE id = ?').get(ansId);
  const beforeHistCount = db.prepare('SELECT COUNT(*) AS n FROM review_item_history').get().n;

  const markDry = await runCli(['--local', '--mark-applied', String(ansId), '--dry-run', '--json'], 'mark_dry_id');
  const markDryJson = JSON.parse(markDry.outLogs.at(-1));
  assert.equal(markDryJson.dry_run, true);
  assert.equal(markDryJson.planned_count, 1);
  assert.deepEqual(markDryJson.planned_ids, [ansId]);
  assert.equal(markDryJson.marked_count, 0);
  assert.deepEqual(markDryJson.marked_ids, []);
  assert.deepEqual(markDryJson.conflict_ids, []);

  const markBeforeDry = await runCli(['--local', '--mark-applied-before', '2026-12-18', '--dry-run', '--json'], 'mark_dry_before');
  const markBeforeDryJson = JSON.parse(markBeforeDry.outLogs.at(-1));
  assert.equal(markBeforeDryJson.dry_run, true);
  assert.equal(markBeforeDryJson.planned_count, 1);
  assert.deepEqual(markBeforeDryJson.planned_ids, [ansId]);
  assert.equal(markBeforeDryJson.marked_count, 0);
  assert.deepEqual(markBeforeDryJson.marked_ids, []);
  assert.deepEqual(markBeforeDryJson.conflict_ids, []);

  assert.deepEqual(db.prepare('SELECT status, workflow_state, version, updated_at, applied_at FROM review_items WHERE id = ?').get(ansId), beforeAns);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_item_history').get().n, beforeHistCount);

  // 2. Unlinked review item with neutral title/grp whose detail mentions IPV shelter rejects street-address note
  //    AND linked listing whose category has behavior_flags: ["sensitive"] rejects street-address note
  for (const [label, targetId] of [['ipv_detail', ipvDetailId], ['cat_behavior_flag', catFlagId]]) {
    writeFileSync(`res-${label}.json`, JSON.stringify([
      { review_id: targetId, expected_version: 1, status: 'done', note: 'Moved to 12 Elm Street' },
    ]));
    await assert.rejects(
      () => runCli(['--local', '--resolve-file', `res-${label}.json`], `fail_${label}`),
      /EXIT_1/,
    );
    assert.equal(db.prepare('SELECT workflow_state FROM review_items WHERE id = ?').get(targetId).workflow_state, 'open');
  }

  // 3. Invalid JSON, null element, boolean review_id, duplicate IDs, missing/stale expected_version,
  //    nonexistent ID, kind='info' ID, and status='later' ALL fail BEFORE mutating D1, with sanitized stderr
  const badFiles = [
    ['bad_json', '{ "raw-secret-snippet": broken', /not valid JSON/, ['raw-secret-snippet']],
    ['null_elem', JSON.stringify([null]), /Entry #1: expected a JSON object/, []],
    ['bool_id', JSON.stringify([{ review_id: true, expected_version: 1, status: 'done', note: 'ok' }]), /invalid review_id/, ['true']],
    ['dup_id', JSON.stringify([
      { review_id: preserveId, expected_version: 1, status: 'done', note: 'first' },
      { review_id: preserveId, expected_version: 1, status: 'done', note: 'second' },
    ]), /duplicate review_id/, []],
    ['missing_ver', JSON.stringify([
      { review_id: preserveId, status: 'done', note: 'ok' },
    ]), /expected_version must be a positive integer/, []],
    ['stale_ver', JSON.stringify([
      { review_id: preserveId, expected_version: 99, status: 'done', note: 'ok' },
    ]), /stale expected_version/, []],
    ['missing_id_mixed', JSON.stringify([
      { review_id: preserveId, expected_version: 1, status: 'done', note: 'valid item in mixed batch' },
      { review_id: 999999, expected_version: 1, status: 'done', note: 'missing item' },
    ]), /missing review ID/, []],
    ['info_id_mixed', JSON.stringify([
      { review_id: preserveId, expected_version: 1, status: 'done', note: 'valid item in mixed batch' },
      { review_id: infoId, expected_version: 1, status: 'done', note: 'info item' },
    ]), /unsupported kind "info"/, []],
    ['later_status', JSON.stringify([
      { review_id: decLaterId, expected_version: 1, status: 'later', note: 'defer later' },
    ]), /cannot close it as completed/, []],
  ];
  for (const [label, content, pattern, forbiddenEchoes] of badFiles) {
    const file = `bad-${label}.json`;
    writeFileSync(file, content);
    const errLogs = [];
    const origErr = console.error;
    const origExit = process.exit;
    console.error = (s) => errLogs.push(String(s));
    process.exit = (c) => { if (c) throw new Error(`EXIT_${c}`); };
    try {
      process.argv = [process.execPath, 'scripts/review-answers.mjs', '--local', '--resolve-file', file];
      await assert.rejects(() => importFresh('../scripts/review-answers.mjs', `bad_${label}`), /EXIT_1/);
    } finally {
      console.error = origErr;
      process.exit = origExit;
    }
    const errText = errLogs.join('\n');
    assert.match(errText, pattern, label);
    for (const secret of forbiddenEchoes) {
      assert.equal(errText.includes(secret), false, `${label} echoed raw input ${secret}`);
    }
    assert.equal(db.prepare('SELECT workflow_state, version FROM review_items WHERE id = ?').get(preserveId).workflow_state, 'open');
    assert.equal(db.prepare('SELECT workflow_state, version FROM review_items WHERE id = ?').get(decLaterId).workflow_state, 'open');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_item_history').get().n, beforeHistCount);
  }

  // 4. Omitted note preserves existing owner_note, and non-open skipped items (completed, answered, deferred)
  //    are accurately distinguished in both JSON and human output
  writeFileSync('resolve-preserve-and-skip.json', JSON.stringify([
    { review_id: preserveId, expected_version: 1, status: 'done' },
    { review_id: doneId, expected_version: 1, status: 'done', note: 'ignored' },
    { review_id: ansId, expected_version: 1, status: 'done', note: 'ignored' },
    { review_id: defId, expected_version: 1, status: 'done', note: 'ignored' },
  ]));
  const drySkippedHuman = await runCli(['--local', '--resolve-file', 'resolve-preserve-and-skip.json', '--dry-run'], 'skip_human_dry');
  const humanOut = drySkippedHuman.outLogs.join('\n');
  assert.match(humanOut, /1 completed/);
  assert.match(humanOut, /1 answered/);
  assert.match(humanOut, /1 deferred/);
  assert.equal(humanOut.includes('already closed'), false);

  const resolvedPreserve = await runCli(['--local', '--resolve-file', 'resolve-preserve-and-skip.json', '--json'], 'apply_preserve');
  const preserveJson = JSON.parse(resolvedPreserve.outLogs.at(-1));
  assert.deepEqual(preserveJson.resolved_ids, [preserveId]);
  assert.deepEqual(preserveJson.skipped_ids, [doneId, ansId, defId].sort((a, b) => a - b));
  assert.deepEqual(preserveJson.skipped_reasons, [
    { id: ansId, workflow_state: 'answered', status: 'done' },
    { id: defId, workflow_state: 'deferred', status: 'later' },
    { id: doneId, workflow_state: 'completed', status: 'done' },
  ].sort((a, b) => a.id - b.id));
  assert.equal(db.prepare('SELECT owner_note FROM review_items WHERE id = ?').get(preserveId).owner_note, 'Keep this existing owner note');
  const preserveHist = db.prepare('SELECT new_note FROM review_item_history WHERE review_item_id = ?').get(preserveId);
  assert.equal(preserveHist.new_note, 'Keep this existing owner note');
});

test('review-answers detects concurrent version conflicts on --resolve-file and --mark-applied and exits nonzero', async (t) => {
  const db = createMigratedDb();
  t.after(() => db.close());
  seedFixtureDb(db);
  db.exec(`
    INSERT INTO review_items (key, kind, grp, title, detail, listing_id, source, status, owner_note, sort, applied_at, workflow_state, deferred_until, updated_at) VALUES
      ('rev-race-1', 'call', 'Call list', 'Confirm hours A', 'Ask A', 'sample-pantry', 'Call list', 'open', '', 30, '', 'open', '', '2026-12-18T10:00:00Z'),
      ('rev-race-2', 'call', 'Call list', 'Confirm hours B', 'Ask B', 'sample-clinic', 'Call list', 'open', '', 31, '', 'open', '', '2026-12-18T10:00:00Z');
  `);
  const race1 = db.prepare("SELECT id FROM review_items WHERE key = 'rev-race-1'").get().id;
  const race2 = db.prepare("SELECT id FROM review_items WHERE key = 'rev-race-2'").get().id;
  const ansId = db.prepare("SELECT id FROM review_items WHERE key = 'rev-ans-1'").get().id;

  let bumpTarget = null;
  const realExecFileSync = childProcess.execFileSync;
  const mock = t.mock.method(childProcess, 'execFileSync', (cmd, args, opts) => {
    if (cmd === process.execPath) return realExecFileSync(cmd, args, opts);
    if (args.includes('--command')) {
      const results = db.prepare(args[args.indexOf('--command') + 1]).all();
      return JSON.stringify([{ results }]);
    }
    if (bumpTarget !== null) {
      db.prepare('UPDATE review_items SET version = version + 1 WHERE id = ?').run(bumpTarget);
      bumpTarget = null;
    }
    db.exec(readFileSync(args[args.indexOf('--file') + 1], 'utf8'));
    return '';
  });
  syncBuiltinESMExports();
  const argv = process.argv;
  const cwd = process.cwd();
  const dir = tempDir(t);
  t.after(() => {
    process.argv = argv;
    process.chdir(cwd);
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  process.chdir(dir);

  const runCliExpectConflict = async (args, tag) => {
    const outLogs = [];
    const errLogs = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExit = process.exit;
    console.log = (s) => outLogs.push(String(s));
    console.error = (s) => errLogs.push(String(s));
    process.exit = (c) => { if (c) throw new Error(`EXIT_${c}`); };
    try {
      process.argv = [process.execPath, 'scripts/review-answers.mjs', ...args];
      await assert.rejects(() => importFresh('../scripts/review-answers.mjs', tag), /EXIT_1/);
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exit = origExit;
    }
    return { outLogs, errLogs };
  };

  // 1. Concurrent modification of race2 between SELECT and UPDATE in --resolve-file
  writeFileSync('race-resolve.json', JSON.stringify([
    { review_id: race1, expected_version: 1, status: 'done', note: 'Clean' },
    { review_id: race2, expected_version: 1, status: 'done', note: 'Raced' },
  ]));
  bumpTarget = race2;
  const resRace = await runCliExpectConflict(['--local', '--resolve-file', 'race-resolve.json', '--json'], 'race_res');
  const resRaceJson = JSON.parse(resRace.outLogs.at(-1));
  assert.deepEqual(resRaceJson.planned_ids, [race1, race2]);
  assert.deepEqual(resRaceJson.resolved_ids, [race1]);
  assert.deepEqual(resRaceJson.conflict_ids, [race2]);
  assert.match(resRace.errLogs.join('\n'), /Concurrent conflict/);
  assert.equal(db.prepare('SELECT workflow_state, version FROM review_items WHERE id = ?').get(race2).workflow_state, 'open');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_item_history WHERE review_item_id = ?').get(race2).n, 0);

  // 2. Concurrent modification of ansId between SELECT and UPDATE in --mark-applied
  bumpTarget = ansId;
  const markRace = await runCliExpectConflict(['--local', '--mark-applied', String(ansId), '--json'], 'race_mark');
  const markRaceJson = JSON.parse(markRace.outLogs.at(-1));
  assert.deepEqual(markRaceJson.planned_ids, [ansId]);
  assert.deepEqual(markRaceJson.marked_ids, []);
  assert.deepEqual(markRaceJson.conflict_ids, [ansId]);
  assert.match(markRace.errLogs.join('\n'), /Concurrent conflict/);
  assert.equal(db.prepare('SELECT workflow_state FROM review_items WHERE id = ?').get(ansId).workflow_state, 'answered');
});

test('refresh-wrap enforces strict shelter screening while allowing affirmatively non-DV fictional public shelters', (t) => {
  const dir = tempDir(t);
  const sourcesOut = join(dir, 'sources.json');
  const changelogOut = join(dir, 'changelog.md');

  const okFile = join(dir, 'warming-shelter.json');
  writeFileSync(okFile, JSON.stringify({
    updates: {
      'example-winter-warming-shelter': {
        name: 'Example Winter Warming Shelter',
        category: 'Housing and Shelter',
        address: '100 Example Ave, Exampletown, NY 12801',
        hours: 'Nightly 5 PM–8 AM during winter alerts',
        _src: 'Shelter open at 100 Example Ave in Exampletown',
        sources: [{ url: 'https://shelter.example.org/warming', label: 'Example winter warming shelter info', seen: '2026-12-18' }],
      },
    },
  }));
  const okRes = runWrap({
    date: '2026-12-18',
    scope: 'winter warming refresh',
    updatesPath: okFile,
    sourcesOut,
    changelogOut,
  });
  assert.equal(okRes.sourcesCount, 1);
  const sourcesJson = JSON.parse(readFileSync(sourcesOut, 'utf8'));
  assert.equal(sourcesJson.listings['example-winter-warming-shelter'].name, 'Example Winter Warming Shelter');
  assert.match(readFileSync(changelogOut, 'utf8'), /`example-winter-warming-shelter`/);

  // Partial update with neutral ID and NO category containing shelter-location wording in _src is REJECTED
  const partialSourcesOut = join(dir, 'partial-sources.json');
  const partialChangelogOut = join(dir, 'partial-changelog.md');
  const partialFile = join(dir, 'partial-neutral-shelter.json');
  writeFileSync(partialFile, JSON.stringify({
    updates: {
      'neutral-shelter-partial': {
        _src: 'Shelter open at 100 Example Ave in Exampletown',
      },
    },
  }));
  assert.throws(
    () => runWrap({
      date: '2026-12-18',
      scope: 'partial check',
      updatesPath: partialFile,
      sourcesOut: partialSourcesOut,
      changelogOut: partialChangelogOut,
    }),
    /domestic violence shelter's location/,
  );
  assert.equal(existsSync(partialSourcesOut), false);
  assert.equal(existsSync(partialChangelogOut), false);

  // Split-field attack (non-DV Housing and Shelter category, location in _src, DV/survivor wording in sources[0].label) is REJECTED
  const splitSourcesOut = join(dir, 'split-sources.json');
  const splitChangelogOut = join(dir, 'split-changelog.md');
  const splitFile = join(dir, 'split-field-dv.json');
  writeFileSync(splitFile, JSON.stringify({
    updates: {
      'neutral-housing-program': {
        category: 'Housing and Shelter',
        _src: 'Located at 100 Example Ave, Exampletown, NY 12801',
        sources: [{ url: 'https://example.org/support', label: 'Survivor support program details', seen: '2026-12-18' }],
      },
    },
  }));
  assert.throws(
    () => runWrap({
      date: '2026-12-18',
      scope: 'split-field check',
      updatesPath: splitFile,
      sourcesOut: splitSourcesOut,
      changelogOut: splitChangelogOut,
    }),
    /domestic violence shelter's location/,
  );
  assert.equal(existsSync(splitSourcesOut), false);
  assert.equal(existsSync(splitChangelogOut), false);

  // DV location with dv: true (sensitive category / flag) is still blocked
  const dvFile = join(dir, 'dv-bad.json');
  writeFileSync(dvFile, JSON.stringify({
    updates: {
      'h-dv00000000000009': {
        category: 'Domestic Violence',
        is_sensitive: 1,
        _src: 'Shelter at 12 Elm Street, Glens Falls',
      },
    },
  }));
  assert.throws(
    () => runWrap({ date: '2026-12-18', scope: 'dv check', updatesPath: dvFile, sourcesOut, changelogOut }),
    /domestic violence shelter's location/,
  );

  // Abuse/survivor wording with location on a non-DV ID is still blocked
  const abuseFile = join(dir, 'abuse-bad.json');
  writeFileSync(abuseFile, JSON.stringify({
    updates: {
      'support-program': {
        _src: 'Abuse survivor shelter at 12 Elm Street, Glens Falls',
      },
    },
  }));
  assert.throws(
    () => runWrap({ date: '2026-12-18', scope: 'abuse check', updatesPath: abuseFile, sourcesOut, changelogOut }),
    /domestic violence shelter's location/,
  );

  // Rule 1 SSN is still blocked
  const ssnFile = join(dir, 'ssn-bad.json');
  writeFileSync(ssnFile, JSON.stringify({
    updates: {
      'example-winter-warming-shelter': {
        _src: 'Client 123-45-6789 confirmed intake',
      },
    },
  }));
  assert.throws(
    () => runWrap({ date: '2026-12-18', scope: 'ssn check', updatesPath: ssnFile, sourcesOut, changelogOut }),
    /Client information/,
  );
});
