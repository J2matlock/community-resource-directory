import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { openSync, closeSync, mkdtempSync, cpSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateRegion } from '../scripts/validate-region.mjs';
import { startOfDay } from '../src/routes/barriers.js';

const config = {
  siteName: 'Pine Valley Help', siteUrl: 'https://pine.example.test',
  timezone: 'America/Los_Angeles', stateCode: 'CS', stateName: 'Cascadia', countyLabel: 'Parish',
  tagline: 'Free and low-cost help in Cedar and Maple Parishes, Cascadia',
  counties: ['Cedar', 'Maple'], townCounty: { Pineville: 'Cedar', Fern: 'Maple' },
  crisis: [{ title: 'In crisis?', items: [
    { label: 'Pine line', number: '(555) 555-0100', href: 'tel:+15555550100' },
    { label: 'Text', number: '55501', href: 'sms:55501' },
  ] }],
  mobileCrisis: { number: '(555) 555-0101', href: 'tel:+15555550101' },
  fallback24h: { label: 'Pine referrals', phone: '5555550102', url: 'https://help.example.test/' },
};
const cli = (name, ...args) => execFileSync(process.execPath, ['scripts/' + name + '-region.mjs', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'pine-region-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a two-parish community can initialize, apply and validate its own crisis information', async t => {
  const root = temp(t);
  const file = join(root, 'src/region.js');
  const json = join(root, 'pine.json');
  writeFileSync(json, JSON.stringify(config));
  cli('init', '--config', json, '--out-dir', root);
  cli('validate', '--file', file);
  const { REGION } = await import(pathToFileURL(file));
  assert.deepEqual(REGION.towns, ['Pineville', 'Fern']);
  assert.equal(REGION.countyLabel, 'Parish');
  assert.match(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'), /pine\.example\.test/);
  const pages = join(root, 'public');
  for (const name of readdirSync('public').filter(f => f.endsWith('.html') || f === 'manifest.webmanifest')) {
    cpSync(join('public', name), join(pages, name));
  }
  assert.throws(() => cli('validate', '--file', file));
  cli('apply', '--file', file);
  cli('validate', '--file', file);
  const first = readdirSync(pages).map(name => readFileSync(join(pages, name), 'utf8'));
  cli('apply', '--file', file);
  assert.deepEqual(readdirSync(pages).map(name => readFileSync(join(pages, name), 'utf8')), first);
  for (const name of readdirSync(pages)) {
    const text = readFileSync(join(pages, name), 'utf8');
    assert.doesNotMatch(text, /Southern ADK|Warren|Washington|Saratoga|211neny|NY HOPEline/i, name);
    assert.match(text, /Pine Valley Help/);
  }
  const flyer = join(pages, 'flyer.html');
  writeFileSync(flyer, readFileSync(flyer, 'utf8').replace('class="flyer-url">pine.example.test', 'class="flyer-url">bad.example.test'));
  assert.throws(() => cli('validate', '--file', file));
  cli('apply', '--file', file);
  const emergency = join(pages, 'emergency.html');
  const page = readFileSync(emergency, 'utf8');
  assert.match(page, /Cedar and Maple<\/span> Parishes/);
  assert.match(page, /Pine referrals/);
  assert.match(page, /tel:\+15555550101/);
  writeFileSync(emergency, page.replace('tel:+15555550101', 'tel:000'));
  assert.throws(() => cli('validate', '--file', file));
  assert.equal(startOfDay('2026-03-08', REGION.timezone), '2026-03-08T08:00:00.000Z');
  assert.equal(startOfDay('2026-03-09', REGION.timezone), '2026-03-09T07:00:00.000Z');
});

test('invalid input cannot overwrite a region or inject a template', t => {
  const root = temp(t);
  for (const patch of [
    { siteUrl: 'http://bad.example' }, { timezone: 'Nowhere/Invalid' }, { counties: [] }, { crisis: [] },
    { siteName: '${process.exit()}' }, { siteName: 'YOUR_SITE' }, { siteName: '<script>' },
    { crisis: [{ label: 'bad', href: 'javascript:alert(1)', number: '123' }] },
    { mobileCrisis: { href: 'tel:123', number: '456' } },
    { fallback24h: { ...config.fallback24h, url: 'https://user:pass@example.org' } },
  ]) assert.throws(() => cli('init', '--config', JSON.stringify({ ...config, ...patch }), '--out-dir', root));
  assert.deepEqual(readdirSync(root), []);
});

test('interactive setup keeps formatted phone labels and rejects conflicting call and text targets', async t => {
  const root = temp(t);
  const input = [config.siteName, config.siteUrl, config.timezone, 'CA', 'County', 'Cedar, ', 'Pineville,',
    'Pine line', '(555) 555-0100', '+1 (555) 555-0101', '555-555-0102', config.fallback24h.url, ''].join('\n');
  const path = join(root, 'answers.txt');
  writeFileSync(path, input);
  const fd = openSync(path, 'r');
  try {
    execFileSync(process.execPath, ['scripts/init-region.mjs', '--out-dir', root], { stdio: [fd, 'pipe', 'pipe'] });
  } finally { closeSync(fd); }
  const file = join(root, 'src/region.js');
  cli('validate', '--file', file);
  const { REGION } = await import(pathToFileURL(file));
  assert.deepEqual(REGION.crisis[0].items[0], { label: 'Pine line', number: '(555) 555-0100', href: 'tel:5555550100' });
  assert.deepEqual(REGION.mobileCrisis, { number: '+1 (555) 555-0101', href: 'tel:+15555550101' });
  assert.equal(REGION.fallback24h.phone, '5555550102');
  for (const [label, href] of [['Call 555', 'tel:999'], ['Text HELP to 555', 'sms:999?body=HELP']]) {
    REGION.crisis[0].items[0] = { label, href, number: '999' };
    assert.throws(() => validateRegion(REGION), /phone mismatch/);
  }
});
