// Standalone Playwright smoke test. The disposable project has no live
// database binding, routes, email binding, cron triggers or local admin bypass.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { findChromium } from '../../scripts/page-text.mjs';

const executablePath = findChromium();
assert.ok(executablePath, 'No cached Playwright Chromium headless shell found');
const host = '127.0.0.1';
const cli = resolve('node_modules/wrangler/bin/wrangler.js');
const seed = [
  `INSERT INTO categories (name, slug, behavior_flags) VALUES
    ('Food','food','["fast_recheck"]'), ('Dental','dental','[]'), ('Crisis Help','crisis-help','["crisis","fast_recheck"]');`,
  "INSERT INTO listings (id,name,category) VALUES ('pantry','Sample Pantry','Food'),",
  "('dental','Sample Dental','Dental'), ('crisis','Sample 988 Hotline','Crisis Help');",
  `UPDATE listings SET intake_method = '["walk_in"]' WHERE id = 'pantry';`,
  `UPDATE listings SET service_modes = '["telehealth"]' WHERE id = 'dental';`,
  "UPDATE listings SET accepting_status = 'accepting', accepting_as_of = date('now','-1 day') WHERE id = 'crisis';",
  "INSERT INTO listings (id,name,category,visibility) VALUES ('hidden','Internal fixture','Food','Internal');",
].join('\n');

async function freePort() {
  const server = createServer();
  server.listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

async function ready(child, base) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) throw new Error('Wrangler exited before becoming ready');
    const response = await fetch(base + '/api/listings', {
      redirect: 'manual', signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (response?.status === 200) {
      const { listings } = await response.json();
      assert.deepEqual(listings.map(l => l.id).sort(), ['crisis', 'dental', 'pantry']);
      return;
    }
    await response?.body?.cancel();
    await delay(300);
  }
  throw new Error('Local /api/listings did not return 200 within 60 seconds');
}

async function smoke(browser, base) {
  const page = await browser.newPage({ baseURL: base, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.stack || error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(page.url() + ' ' + message.text());
  });
  // No external network traffic. Form rendering is in scope, submission isn't.
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base && route.request().method() === 'GET') return route.continue();
    if (url.origin === 'https://challenges.cloudflare.com' && url.pathname.startsWith('/turnstile/')) {
      return route.fulfill({ contentType: 'application/javascript', body: 'window.renderTurnstile?.();' });
    }
    errors.push('Unexpected request to ' + url.origin + url.pathname);
    return route.abort();
  });
  async function visit(path, selector) {
    const res = await page.goto(path, { waitUntil: 'networkidle' });
    assert.equal(res?.status(), 200, path);
    assert.equal(new URL(page.url()).pathname, path);
    assert.deepEqual(errors, [], path + ' browser errors: ' + errors.join('\n'));
    await page.locator(selector).first().waitFor();
  }

  await visit('/', '#h-pantry');
  const cards = page.locator('#results article');
  assert.equal(await cards.count(), 3);
  for (const [key, id] of [['walkIn', 'pantry'], ['phoneOnline', 'dental'], ['accepting', 'crisis']]) {
    const button = page.locator('.access-filters button[data-access="' + key + '"]');
    assert.equal(await button.getAttribute('aria-pressed'), 'false');
    await button.click();
    await cards.nth(1).waitFor({ state: 'detached' });
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
    assert.equal(await cards.count(), 1);
    assert.ok(await cards.locator('#h-' + id).isVisible());
    await button.click();
    await cards.nth(2).waitFor();
    assert.equal(await button.getAttribute('aria-pressed'), 'false');
  }
  const search = page.locator('#q');
  await search.fill('pantry');
  await page.locator('#h-dental').waitFor({ state: 'detached' });
  assert.equal(await cards.count(), 1);
  assert.match(await cards.innerText(), /Sample Pantry/);
  await search.fill('988');
  await page.locator('#h-crisis').waitFor();
  await page.locator('.crisis a[href="tel:988"]').first().waitFor();
  for (const phrase of ['suicidal', 'quiero morir']) {
    await search.fill('');
    await page.locator('#search-note').waitFor({ state: 'hidden' });
    await search.fill(phrase);
    await page.locator('#search-note').filter({ hasText: /988/ }).waitFor();
  }
  await search.fill('');
  await page.locator('#h-pantry').check();
  await page.locator('#h-dental').check();
  await page.locator('#handout-review').click();
  await page.locator('#review[open] #preview li h2').first().waitFor();
  assert.deepEqual(await page.locator('#preview li h2').allTextContents(), ['Sample Pantry', 'Sample Dental']);
  // Print handout builds the selected cards on the directory page. Capture
  // the print DOM before the browser's afterprint handler clears it.
  await page.evaluate(() => {
    window.print = () => { window.printed = [...document.querySelectorAll('#handout li h2')].map(el => el.textContent); };
  });
  await page.locator('#handout-print').click();
  await page.waitForFunction(() => Array.isArray(window.printed));
  assert.deepEqual((await page.evaluate(() => window.printed)).sort(), ['Sample Dental', 'Sample Pantry']);
  await visit('/flyer', '#print-flyer');
  await page.locator('[data-qr="main"] svg').waitFor();
  await visit('/learn', '#learn-list details');
  await visit('/needs', '#gaps-list .gap');
  await visit('/help', '#help-list article');
  await visit('/about', 'main h1');
  await visit('/request', '#request-form');
  await visit('/emergency', '.crisis a[href="tel:988"]');
  const denied = await page.request.get('/api/admin/listings', { maxRedirects: 0 });
  assert.ok([401, 403].includes(denied.status()), 'Unauthenticated admin request was not refused');
  assert.doesNotMatch(await denied.text(), /"listings"|private_notes|Internal fixture|Sample Pantry/);
  assert.deepEqual(errors, []);
}

const dir = mkdtempSync(join(tmpdir(), 'directory-e2e-'));
let child, browser;
try {
  const port = await freePort();
  const base = 'http://' + host + ':' + port;
  const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  cpSync('migrations', join(dir, 'migrations'), { recursive: true });
  writeFileSync(join(dir, 'wrangler.json'), JSON.stringify({
    name: 'directory-smoke', main: resolve(config.main), compatibility_date: config.compatibility_date,
    assets: { ...config.assets, directory: resolve(config.assets.directory) },
    vars: { SITE_PUBLIC: 'true', LOCAL_DEV_ADMIN: 'false', PUBLIC_CACHE: 'off', TURNSTILE_SITE_KEY: 'fixture' },
    d1_databases: [{ binding: 'DB', database_name: 'fixture', database_id: '00000000-0000-4000-8000-000000000001' }],
  }));
  const args = ['--local', '--persist-to', join(dir, 'state')];
  const options = {
    cwd: dir, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(dir, 'wrangler.log') },
  };
  const d1 = (...cmd) => execFileSync(process.execPath, [cli, 'd1', ...cmd, ...args], { ...options, timeout: 120000 });
  d1('migrations', 'apply', 'DB');
  d1('execute', 'DB', '--command', seed);
  child = spawn(process.execPath, [cli, 'dev', ...args, '--ip', host, '--port', String(port),
    '--inspector-port', '0', '--no-show-interactive-dev-session'], { ...options, detached: true });
  await once(child, 'spawn');
  await ready(child, base);
  browser = await chromium.launch({ headless: true, executablePath });
  await smoke(browser, base);
  console.log('Browser smoke checks passed.');
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      if (child?.pid) {
        // Wrangler's bin wrapper spawns its own CLI and workerd.
        const stop = signal => {
          try { process.kill(-child.pid, signal); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        };
        stop('SIGTERM');
        if (child.exitCode === null && !child.signalCode) {
          await Promise.race([once(child, 'exit'), delay(4000, undefined, { ref: false })]);
        }
        stop('SIGKILL');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
