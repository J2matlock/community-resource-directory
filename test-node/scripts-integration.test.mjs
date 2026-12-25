import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { asOwner, ownerSetFields } from '../scripts/owner-edits-lib.mjs';
import { backupCounts, newestBackupPath } from '../scripts/local-db-drift.mjs';

function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), 'script-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('privacy and content CLI checks exit cleanly', async t => {
  // Exclude personal, untracked skills from Git discovery. Tracked files
  // remain in the scanner's --cached output regardless of ignore patterns.
  const exclude = join(temporary(t), 'exclude');
  writeFileSync(exclude, '/.claude/skills/*/\n');
  const options = { stdio: ['ignore', 'inherit', 'inherit'] };
  for (const name of ['privacy-check', 'content-check', 'owner-edits-lib', 'local-db-drift']) {
    execFileSync(process.execPath, ['--check', 'scripts/' + name + '.mjs'], options);
  }
  execFileSync(process.execPath, ['scripts/content-check.mjs'], options);

  // The scanner runs at module load. Keep the real Git command and its
  // result, but avoid opening a stdin pipe in restricted environments.
  const run = childProcess.execFileSync;
  const git = t.mock.method(childProcess, 'execFileSync', (cmd, args, opts) => {
    assert.equal(cmd, 'git');
    return run(cmd, ['-c', 'core.excludesFile=' + exclude, ...args], { ...opts, stdio: ['ignore', 'pipe', 'inherit'] });
  });
  syncBuiltinESMExports();
  try {
    await import('../scripts/privacy-check.mjs');
    assert.equal(git.mock.callCount() > 0, existsSync('.git'));
  } finally {
    git.mock.restore();
    syncBuiltinESMExports();
  }
});

test('operator flag controls attribution, newer changes supersede old protections', () => {
  assert.equal(asOwner(['--local', 'owner approved']), false);
  assert.equal(asOwner(['--local', '--as-owner']), true);
  const row = { listing_id: 'fixture', changed_at: '2026-01-01', changed_by: 'owner via Claude' };
  const owned = ownerSetFields([
    { ...row, field: 'hours', id: 3, changed_by: 'research update', new_value: 'Monday' },
    { ...row, field: 'hours', id: 2, new_value: 'Tuesday' },
    { ...row, field: 'name', id: 1, new_value: 'Example' },
  ]);
  assert.deepEqual([...owned.get('fixture').keys()], ['name']);
  assert.equal(owned.get('fixture').get('name').value, 'Example');
});

test('drift helper picks the newest complete file and fingerprints public changes', t => {
  const dir = temporary(t);
  const schema = ['0001_initial', '0006_checked_online', '0007_sources']
    .map(name => readFileSync('migrations/' + name + '.sql', 'utf8')).join('\n');
  const sql = schema + "\nINSERT INTO categories VALUES ('Food');\n" +
    "INSERT INTO listings (id,name,category,updated_at) VALUES ('a','Fixture','Food','2026-01-01');";
  const first = join(dir, '2026-01-01-1234.sql');
  const latest = join(dir, '2026-01-02-1234.sql');
  writeFileSync(first, sql);
  writeFileSync(latest, sql + "UPDATE listings SET private_notes='hidden';");
  writeFileSync(join(dir, '2026-01-03-1234.sql'), '');
  assert.equal(newestBackupPath(dir), latest);
  const before = backupCounts(first);
  assert.equal(before.pub, 1);
  assert.deepEqual(before, backupCounts(latest));
  writeFileSync(latest, sql + "UPDATE listings SET name='Changed';");
  assert.notEqual(before.checksum, backupCounts(latest).checksum);
});

test('live probes only GET known paths without credentials, bodies or redirects', async t => {
  const paths = ['/', '/learn', '/needs', '/help', '/flyer', '/about', '/request', '/emergency',
    '/api/listings', '/admin/', '/api/admin/listings', '/api/admin/health', '/api/admin/automation/overview'];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    calls.push([pathname, options]);
    const admin = pathname.includes('/admin/');
    return new Response(admin ? '{}' : pathname === '/api/listings' ? '{"listings":[]}' : '988', {
      status: admin ? 403 : 200,
      headers: {
        'Content-Type': pathname.startsWith('/api/') ? 'application/json' : 'text/html',
        'Cache-Control': admin ? 'no-store' : 'no-cache', ETag: '"fixture"',
        'Content-Security-Policy': "frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY', 'Strict-Transport-Security': 'max-age=31536000', 'Referrer-Policy': 'no-referrer',
      },
    });
  });
  const original = process.argv;
  process.argv = [process.execPath, 'scripts/live-check.mjs', 'https://example.test', '--launched'];
  try { await import('../scripts/live-check.mjs'); }
  finally { process.argv = original; }
  assert.deepEqual(calls.map(([path]) => path), paths);
  for (const [, options] of calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.body, undefined);
    assert.equal(options.headers, undefined);
  }
});

// Execute real script SQL against a fresh, fully migrated database. Only the
// Wrangler process boundary is mocked, including the local-only assertion.
function localD1(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of readdirSync('migrations').filter(n => n.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join('migrations', name), 'utf8'));
  }
  const mock = t.mock.method(childProcess, 'execFileSync', (cmd, args) => {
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
  const dir = temporary(t);
  t.after(() => {
    process.argv = argv;
    process.chdir(cwd);
    mock.mock.restore();
    syncBuiltinESMExports();
    db.close();
  });
  process.chdir(dir);
  process.argv = [process.execPath, 'fixture'];
  return db;
}

test('update-live preserves 0015 access arrays, explicit protections and renamed sensitive categories', async t => {
  const db = localD1(t);
  db.exec(`INSERT INTO categories (name,slug,behavior_flags) VALUES
      ('Clinic','clinic','[]'), ('Support','support','["sensitive"]');
    INSERT INTO listings (id,name,category,hours,languages) VALUES
      ('one','Test Clinic','Clinic','Tuesday','["English"]'), ('two','Test Support','Support','','[]');
    INSERT INTO field_protections (listing_id,field,protected_by) VALUES ('one','hours','owner');`);
  const fields = { intake_method: ['walk_in'], service_modes: ['telehealth'], languages: ['Spanish', 'English'] };
  writeFileSync('updates.json', JSON.stringify({ updates: {
    one: { ...fields, hours: 'Wednesday' }, two: { hours: 'Monday' },
  } }));
  process.argv.push('updates.json', '--local');
  await import('../scripts/update-live.mjs');
  const saved = db.prepare("SELECT * FROM listings WHERE id='one'").get();
  assert.equal(saved.hours, 'Tuesday');
  for (const [key, values] of Object.entries(fields)) {
    assert.deepEqual(JSON.parse(saved[key]), values);
    const history = db.prepare("SELECT new_json FROM listing_history WHERE listing_id='one' AND field=?").get(key);
    assert.deepEqual(JSON.parse(history.new_json), values);
  }
  assert.equal(db.prepare("SELECT is_sensitive FROM listings WHERE id='two'").get().is_sensitive, 1);
});

test('local category creation and repeated sample seeding respect 0015 and child foreign keys', async t => {
  const db = localD1(t);
  writeFileSync('add.json', JSON.stringify({ new_categories: ['Crisis Help', 'Crisis-Help'],
    listings: [{ id: 'line', name: 'Test Line', category: 'Crisis Help' }] }));
  process.argv.push('add.json', '--local');
  await import('../scripts/add-live.mjs');
  const created = db.prepare("SELECT * FROM categories WHERE name='Crisis Help'").get();
  assert.equal(created.slug, 'crisis-help');
  assert.equal(db.prepare("SELECT slug FROM categories WHERE name='Crisis-Help'").get().slug, 'crisis-help-2');
  assert.deepEqual(JSON.parse(created.behavior_flags), ['crisis', 'fast_recheck']);
  process.argv = process.argv.slice(0, 2);
  await import('../scripts/seed-local.mjs');
  db.exec(`INSERT INTO field_protections (listing_id,field,protected_by)
      VALUES ('sample-food-pantry','hours','owner');
    INSERT INTO listing_reports (listing_id,reason) VALUES ('sample-food-pantry','closed');`);
  await import(new URL('../scripts/seed-local.mjs', import.meta.url).href + '?repeat');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM site_notice').get().n, 1);
  assert.equal(db.prepare("SELECT behavior_flags FROM categories WHERE slug='food'").get().behavior_flags, '["fast_recheck"]');
});
