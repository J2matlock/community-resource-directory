// Shared helpers for the standalone Playwright E2E suite.
// Disposable local Wrangler servers never run concurrently and never touch
// live databases, live forms, or external network origins.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const HOST = '127.0.0.1';
export const EXIT_URL = 'https://www.weather.gov/';
export const DEFAULT_ADMIN_EMAIL = 'owner@example.test';
const WRANGLER_CLI = resolve('node_modules/wrangler/bin/wrangler.js');

export async function freePort() {
  const server = createServer();
  server.listen(0, HOST);
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

export function todayInZone(timeZone = 'America/New_York') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

async function waitForReady(child, base, { expectedPublicIds, localDevAdmin, adminEmail } = {}) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) {
      throw new Error('Wrangler exited before becoming ready');
    }
    const response = await fetch(base + '/api/listings', {
      redirect: 'manual', signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (response?.status === 200) {
      const { listings } = await response.json();
      if (expectedPublicIds) {
        assert.deepEqual(listings.map((l) => l.id).sort(), [...expectedPublicIds].sort());
      }
      if (localDevAdmin) {
        const who = await fetch(base + '/api/admin/whoami', {
          redirect: 'manual', signal: AbortSignal.timeout(2000),
        });
        assert.equal(who.status, 200, 'Expected local dev admin bypass on /api/admin/whoami');
        const body = await who.json();
        assert.equal(body.email, adminEmail);
      }
      return;
    }
    await response?.body?.cancel();
    await delay(300);
  }
  throw new Error('Local /api/listings did not return 200 within 60 seconds');
}

async function stopChild(child) {
  if (!child?.pid) return;
  // Wrangler's bin wrapper spawns its own CLI and workerd in a process group.
  const send = (signal) => {
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  send('SIGTERM');
  if (child.exitCode === null && !child.signalCode) {
    await Promise.race([once(child, 'exit'), delay(4000, undefined, { ref: false })]);
  }
  send('SIGKILL');
}

export async function startServer({
  localDevAdmin = false,
  adminEmail = DEFAULT_ADMIN_EMAIL,
  seedSql,
  expectedPublicIds,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'directory-e2e-'));
  let child = null;
  let stopped = false;

  async function stop() {
    if (stopped) return;
    stopped = true;
    try {
      await stopChild(child);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  try {
    const port = await freePort();
    const base = `http://${HOST}:${port}`;
    const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, ''));
    cpSync('migrations', join(dir, 'migrations'), { recursive: true });
    const vars = {
      SITE_PUBLIC: 'true',
      LOCAL_DEV_ADMIN: localDevAdmin ? 'true' : 'false',
      PUBLIC_CACHE: 'off',
      TURNSTILE_SITE_KEY: 'fixture',
      ...(localDevAdmin ? { ADMIN_EMAIL: adminEmail } : {}),
    };
    writeFileSync(join(dir, 'wrangler.json'), JSON.stringify({
      name: localDevAdmin ? 'directory-e2e-admin' : 'directory-e2e-public',
      main: resolve(config.main),
      compatibility_date: config.compatibility_date,
      assets: { ...config.assets, directory: resolve(config.assets.directory) },
      vars,
      d1_databases: [{ binding: 'DB', database_name: 'fixture', database_id: '00000000-0000-4000-8000-000000000001' }],
    }));

    const args = ['--local', '--persist-to', join(dir, 'state')];
    const options = {
      cwd: dir,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(dir, 'wrangler.log') },
    };
    const d1 = (...cmd) => execFileSync(process.execPath, [WRANGLER_CLI, 'd1', ...cmd, ...args], { ...options, timeout: 120000 });
    d1('migrations', 'apply', 'DB');
    if (seedSql) {
      const seedFile = join(dir, 'seed.sql');
      writeFileSync(seedFile, seedSql + '\n');
      d1('execute', 'DB', '--file', seedFile);
    }

    child = spawn(process.execPath, [
      WRANGLER_CLI, 'dev', ...args, '--ip', HOST, '--port', String(port),
      '--inspector-port', '0', '--no-show-interactive-dev-session',
    ], { ...options, detached: true });
    await once(child, 'spawn');
    await waitForReady(child, base, { expectedPublicIds, localDevAdmin, adminEmail });
    return { base, port, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

// Strict route guard: allows loopback GET/HEAD, allows loopback non-GET strictly
// to /api/admin/* when enabled, mocks Turnstile and (optionally) weather.gov for
// Quick Exit tests, and aborts all other external or live-form traffic.
export async function installRouteGuard(target, base, errors, {
  allowAdminWrites = false,
  allowQuickExit = false,
  onQuickExit = null,
  override = null,
} = {}) {
  await target.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    if (override) {
      const handled = await override(route, url, req);
      if (handled) return;
    }
    if (url.origin === base) {
      if (method === 'GET' || method === 'HEAD') return route.continue();
      if (allowAdminWrites && url.pathname.startsWith('/api/admin/')) return route.continue();
      errors.push(`Blocked ${method} request to ${url.pathname}`);
      return route.abort();
    }
    if (url.origin === 'https://challenges.cloudflare.com' && url.pathname.startsWith('/turnstile/')) {
      return route.fulfill({ contentType: 'application/javascript', body: 'window.renderTurnstile?.();' });
    }
    if (allowQuickExit && url.origin === 'https://www.weather.gov') {
      if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
      onQuickExit?.(url.href);
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="en"><head><title>Weather</title></head><body><h1>Mock Weather</h1></body></html>',
      });
    }
    errors.push('Unexpected request to ' + url.origin + url.pathname);
    return route.abort();
  });
}

export function attachErrorCollectors(page, { allowConsole = null } = {}) {
  const pageErrors = [];
  const consoleErrors = [];
  const networkErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.stack || error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (allowConsole && allowConsole(text, page.url())) return;
    consoleErrors.push(page.url() + ' ' + text);
  });
  return {
    pageErrors,
    consoleErrors,
    networkErrors,
    allErrors: () => [...pageErrors, ...consoleErrors, ...networkErrors],
    assertClean(label = '') {
      const all = [...pageErrors, ...consoleErrors, ...networkErrors];
      assert.deepEqual(all, [], (label ? label + ' ' : '') + 'browser errors:\n' + all.join('\n'));
    },
    assertNoPageErrors(label = '') {
      const fatal = [...pageErrors, ...networkErrors];
      assert.deepEqual(fatal, [], (label ? label + ' ' : '') + 'fatal errors:\n' + fatal.join('\n'));
    },
  };
}

export async function newGuardedContext(browser, base, {
  serviceWorkers = 'block',
  viewport,
  allowAdminWrites = false,
  allowQuickExit = false,
  onQuickExit = null,
  override = null,
  allowConsole = null,
} = {}) {
  const context = await browser.newContext({ baseURL: base, serviceWorkers, ...(viewport ? { viewport } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const collector = attachErrorCollectors(page, { allowConsole });
  await installRouteGuard(context, base, collector.networkErrors, {
    allowAdminWrites, allowQuickExit, onQuickExit, override,
  });
  return { context, page, collector };
}

export async function adminFetch(base, path, { method = 'GET', body } = {}) {
  const res = await fetch(base + path, {
    method,
    redirect: 'manual',
    headers: {
      Origin: base,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, ok: res.ok, headers: res.headers, data, text };
}
