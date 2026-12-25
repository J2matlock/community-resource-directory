import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { openSync, closeSync, mkdtempSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const read = path => readFileSync(path, 'utf8');
const jsonc = path => JSON.parse(read(path).replace(/^\s*\/\/.*$/gm, ''));
const publish = (...args) => execFileSync(process.execPath, ['scripts/publish-public.mjs', ...args], { stdio: 'inherit' });

test('public stage is complete, importable and free of deployment settings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'check-publisher-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'export');
  publish('--dry-run', '--out', out);
  assert.equal(existsSync(out), false);
  publish('--out', out);
  for (const file of [
    'src/lib/category-registry.js', 'src/db/automation.js', 'scripts/content-check.mjs',
    'scripts/init-region.mjs', 'scripts/validate-region.mjs', 'scripts/apply-region.mjs',
    'test/e2e/smoke.mjs', 'test/fixtures/sample-listings.js', 'public/emergency.html', 'public/icons/hills.svg',
    'README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'SETUP.md', 'OPERATIONS.md', 'LICENSE',
    'open-source/ci.yml', '.github/workflows/ci.yml',
  ]) assert.ok(existsSync(join(out, file)), file);
  for (const dir of ['src', 'public/js/directory', 'public/admin/modules', 'test-node', 'test/e2e', 'scripts/monitor', 'open-source']) {
    for (const file of readdirSync(dir, { recursive: true }).filter(f => /\.(?:m?js|jsonc|md|ya?ml)$/.test(f))) {
      assert.ok(existsSync(join(out, dir, file)), file);
    }
  }
  const ci = read(join(out, '.github/workflows/ci.yml'));
  assert.equal(ci, read(join(out, 'open-source/ci.yml')));
  assert.match(ci, /^permissions:\s*\n\s+contents:\s*read\s*$/m);
  assert.match(ci, /persist-credentials:\s*false/);
  assert.match(ci, /package-manager-cache:\s*false/);
  assert.match(ci, /run:\s*npm ci\b/);
  assert.match(ci, /run:\s*npm run check\b/);
  assert.doesNotMatch(ci, /\bsecrets\s*\.|\bwrangler\s+deploy\b|\bwrite\b/i);
  const { REGION } = await import('../src/region.js');
  for (const term of [REGION.domain, ...(REGION.counties || [])].filter(Boolean)) {
    assert.ok(!ci.toLowerCase().includes(term.toLowerCase()), 'Region value leaked into ci.yml');
  }
  const versions = readdirSync(join(out, 'migrations')).sort().map(name => Number(name.slice(0, 4)));
  assert.deepEqual(versions, Array.from({ length: 15 }, (_, i) => i + 1));
  const config = jsonc(join(out, 'wrangler.jsonc'));
  assert.equal(config.d1_databases[0].database_id, '00000000-0000-0000-0000-000000000000');
  assert.equal(config.vars.SITE_PUBLIC, 'false');
  assert.equal(config.vars.POLICY_AUD, '');
  assert.equal(config.workers_dev || config.preview_urls, false);
  for (const exclusion of ['!/emergency', '!/emergency.html']) assert.ok(config.assets.run_worker_first.includes(exclusion));
  const local = jsonc('wrangler.jsonc');
  assert.deepEqual(config.triggers.crons, local.triggers.crons);
  const secrets = [local.account_id, ...local.d1_databases.map(d => d.database_id), local.vars.POLICY_AUD,
    local.vars.TEAM_DOMAIN, local.vars.TURNSTILE_SITE_KEY].filter(v => v && !/^0+-|your-team/.test(v));
  if (existsSync('.dev.vars')) {
    for (const [, v] of read('.dev.vars').matchAll(/^(?:ADMIN_EMAIL|FORWARD_TO)\s*=\s*["']?([^"'\s]+)/gm)) secrets.push(v);
  }
  for (const path of readdirSync(out, { recursive: true, withFileTypes: true })) {
    const file = join(path.parentPath, path.name);
    assert.doesNotMatch(file.slice(out.length), /\/(?:data|backups|\.claude|\.dev\.vars|LIVE-REMEDIATION-PLAYBOOK\.md)(?:\/|$)/);
    if (path.isDirectory()) continue;
    assert.ok(path.isFile());
    if (/\.(png|jpe?g|gif|webp|ico|woff2?|xlsx|zip|pdf)$/i.test(path.name)) continue;
    const text = read(file);
    for (const secret of secrets) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), 'Private setting in ' + path.name);
    if (/\.m?js$/.test(file)) {
      for (const [, spec] of text.matchAll(/import\(new URL\(['"](\.[^'"]+)['"]/g)) {
        assert.ok(existsSync(resolve(dirname(file), spec)), file + ' imports missing ' + spec);
      }
      for (const [, spec] of text.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/g)) {
        assert.ok(existsSync(resolve(dirname(file), spec)), file + ' imports missing ' + spec);
      }
    }
  }
  const pkg = JSON.parse(read(join(out, 'package.json')));
  const lock = JSON.parse(read(join(out, 'package-lock.json')));
  assert.equal(pkg.name, 'community-resource-directory');
  assert.equal(lock.name, 'community-resource-directory');
  assert.equal(lock.packages?.['']?.name, 'community-resource-directory');
  for (const cmd of Object.values(pkg.scripts)) {
    for (const [, file] of cmd.matchAll(/node (scripts\/[^ ]+)/g)) assert.ok(existsSync(join(out, file)), file);
  }
  execFileSync(process.execPath, ['scripts/privacy-check.mjs'], { cwd: out, stdio: 'inherit' });
  rmSync(join(out, '.public-export-marker'));
  writeFileSync(join(out, '.dev.vars'), 'ADMIN_EMAIL=maintainer@your-community.example');
  execFileSync(process.execPath, ['scripts/privacy-check.mjs'], { cwd: out, stdio: 'inherit' });
  rmSync(join(out, '.dev.vars'));
  writeFileSync(join(out, '.public-export-marker'), 'fixture');
  writeFileSync(join(out, 'scratch'), 'temporary');
  publish('--out', out);
  assert.equal(existsSync(join(out, 'scratch')), false);
});

test('publisher finds nested JSONC settings with whitespace, comments and trailing commas', t => {
  const root = mkdtempSync(join(tmpdir(), 'publisher-jsonc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'export');
  publish('--out', out);
  const value = 'secret-' + 'aud';
  writeFileSync(join(out, 'wrangler.jsonc'), `{
    "url": "https://test.example/x,}", // keep string contents
    "vars": { "ACCESS_AUD": "" },
    "env": { "preview": { /* nested binding */ "vars": { "ACCESS_AUD" : "${value}", }, }, },
  }`);
  const cli = ['scripts/publish-public.mjs', '--dry-run'];
  execFileSync(process.execPath, cli, { cwd: out, stdio: 'inherit' });
  writeFileSync(join(out, 'open-source/SETUP.md'), value);
  const log = join(root, 'errors');
  const fd = openSync(log, 'w');
  try {
    assert.throws(() => execFileSync(process.execPath, cli, { cwd: out, stdio: ['ignore', 'ignore', fd] }));
  } finally { closeSync(fd); }
  assert.match(read(log), /SETUP.md: contains a private setting/);
});
