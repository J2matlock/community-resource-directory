// Service worker E2E checks using a dedicated context with serviceWorkers: 'allow'
// and context.route(...) (never page.route()). Verifies adk-help-v13 precache of
// all directory modules, v12->v13 cleanup, offline mode, 500/429/stall fallbacks,
// /listing/pantry 404 invalidation, and Phase-B pause-wins via real PUT /api/admin/pause.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { adminFetch, installRouteGuard, newGuardedContext } from './helpers.mjs';

const SW_CACHE = 'adk-help-v13';
const EXPECTED_CORE_PATHS = [
  '/',
  '/emergency.html',
  '/css/site.css',
  '/js/nav.js',
  '/js/directory.js',
  '/js/directory/dom.js',
  '/js/directory/format.js',
  '/js/directory/url-state.js',
  '/js/directory/search-ui.js',
  '/js/directory/cards.js',
  '/js/directory/handout.js',
  '/js/directory/events.js',
  '/js/search.js',
  '/js/safety.js',
  '/content/words.json',
  '/api/listings',
];

async function waitForSwCache(page, { requirePrevDropped = false } = {}) {
  const deadline = Date.now() + 15000;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await page.evaluate(async ({ cacheName, expectedPaths, checkOld }) => {
      if (!navigator.serviceWorker) return { ok: false, reason: 'no sw api' };
      const reg = await navigator.serviceWorker.getRegistration('/');
      const keys = await caches.keys();
      if (!reg || !reg.active || !navigator.serviceWorker.controller) {
        return { ok: false, reason: 'not active/controlled', hasReg: !!reg, active: !!reg?.active, controlled: !!navigator.serviceWorker.controller, keys };
      }
      if (!keys.includes(cacheName)) return { ok: false, reason: 'missing cache', keys };
      if (checkOld && keys.includes('adk-help-v12')) return { ok: false, reason: 'v12 still present', keys };
      const cache = await caches.open(cacheName);
      const paths = (await cache.keys()).map((req) => new URL(req.url).pathname);
      const missing = expectedPaths.filter((p) => !paths.includes(p));
      return { ok: missing.length === 0, missing, keys };
    }, { cacheName: SW_CACHE, expectedPaths: EXPECTED_CORE_PATHS, checkOld: requirePrevDropped });
    if (lastState?.ok) return;
    await delay(150);
  }
  throw new Error('Timed out waiting for SW cache ' + SW_CACHE + ': ' + JSON.stringify(lastState));
}

export async function runServiceWorkerTests(browser, base) {
  let activeOverride = null;
  let expectFaultConsole = false;

  const routeOpts = {
    override: async (route, url, req) => (activeOverride ? activeOverride(route, url, req) : false),
  };

  const { context, page, collector } = await newGuardedContext(browser, base, {
    serviceWorkers: 'allow',
    ...routeOpts,
    allowConsole: (text) => expectFaultConsole && /status of (404|429|500|503)\b|ERR_INTERNET_DISCONNECTED|ERR_FAILED/i.test(text),
  });

  // Playwright's Fetch-domain route interception + setOffline(true) short-circuits
  // navigations before Chromium invokes the Service Worker; unroute while offline
  // (Chromium itself blocks all network traffic while offline) and restore after.
  async function setOfflineClean(offline) {
    if (offline) {
      await context.unroute('**/*');
      await context.setOffline(true);
    } else {
      await context.setOffline(false);
      await installRouteGuard(context, base, collector.networkErrors, routeOpts);
    }
  }

  try {
    // 1. Seed dummy adk-help-v12 on a scriptless same-origin page before visiting /,
    //    then verify v12 -> v13 upgrade, full modular precache, and zero SyntaxErrors.
    await page.goto('/robots.txt', { waitUntil: 'domcontentloaded' });
    await page.evaluate(async () => {
      const legacy = await caches.open('adk-help-v12');
      await legacy.put('/api/listings', new Response(JSON.stringify({ listings: [] }), {
        headers: { 'Content-Type': 'application/json' },
      }));
    });
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.locator('#h-pantry').waitFor({ state: 'visible' });
    await waitForSwCache(page, { requirePrevDropped: true });
    collector.assertClean('sw precache and v12->v13 upgrade');

    // 2. Offline reload renders cached listings with #offline-note visible and working search.
    expectFaultConsole = true;
    await setOfflineClean(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#offline-note').waitFor({ state: 'visible' });
    await page.locator('#h-pantry').waitFor({ state: 'visible' });
    await page.locator('#q').fill('dental');
    await page.locator('#h-pantry').waitFor({ state: 'detached' });
    await page.locator('#h-dental').waitFor({ state: 'visible' });
    await setOfflineClean(false);

    // 3. 500 and 429 on SW outgoing /api/listings fall back to cached offline copy.
    for (const status of [500, 429]) {
      let interceptedBySw = false;
      activeOverride = async (route, url, req) => {
        if (req.serviceWorker() && url.origin === base && url.pathname === '/api/listings') {
          interceptedBySw = true;
          await route.fulfill({
            status,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'simulated fault ' + status }),
          });
          return true;
        }
        return false;
      };
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await page.locator('#offline-note').waitFor({ state: 'visible' });
      await page.locator('#h-pantry').waitFor({ state: 'visible' });
      assert.equal(interceptedBySw, true, `Expected SW fetch for simulated ${status} on /api/listings`);
    }
    // 3b. 503 WITHOUT X-Site-Paused must NOT fall back to cached offline copy
    //     (preserves maintenance/overload transparency rather than serving stale data).
    {
      let saw503 = false;
      activeOverride = async (route, url, req) => {
        if (req.serviceWorker() && url.origin === base && url.pathname === '/api/listings') {
          saw503 = true;
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'temporary overload' }),
          });
          return true;
        }
        return false;
      };
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await page.locator('#result-status').filter({ hasText: /could not load|try again|unavailable/i }).waitFor({ state: 'visible' });
      assert.equal(saw503, true, 'Expected SW fetch for simulated 503 on /api/listings');
      assert.equal(await page.locator('#h-pantry').count(), 0, '503 without X-Site-Paused must not fall back to cached listings');
      assert.equal(await page.locator('#offline-note').isVisible(), false, '503 must not show offline cached copy notice');
    }
    activeOverride = null;

    // 4. Network stall (>4.2s) on SW outgoing /api/listings falls back to cached offline copy
    //    while the stalled network fetch is still held open.
    let stallReleased = false;
    let releaseStall;
    let stallSettled = Promise.resolve();
    const stallGate = new Promise((resolve) => {
      const timer = setTimeout(resolve, 12000);
      releaseStall = () => {
        if (stallReleased) return;
        stallReleased = true;
        clearTimeout(timer);
        resolve();
      };
    });
    activeOverride = async (route, url, req) => {
      if (req.serviceWorker() && url.origin === base && url.pathname === '/api/listings') {
        let done;
        stallSettled = new Promise((resolve) => { done = resolve; });
        await stallGate;
        await route.abort().catch(() => {});
        done();
        return true;
      }
      return false;
    };
    try {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await page.locator('#offline-note').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#h-pantry').waitFor({ state: 'visible' });
      assert.equal(stallReleased, false, 'Fallback should trigger from SW stall timer before stall releases');
    } finally {
      activeOverride = null;
      releaseStall();
      await Promise.race([stallSettled, delay(500)]);
    }

    // 5. /listing/pantry 404 invalidation: wait until /api/offline-removed contains 'pantry',
    //    then go offline and reload / -> pantry is excluded while dental remains visible.
    activeOverride = async (route, url, req) => {
      if (req.serviceWorker() && url.origin === base && url.pathname === '/listing/pantry') {
        await route.fulfill({
          status: 404,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html lang="en"><head><title>Listing not found</title></head><body><h1>Listing not found</h1></body></html>',
        });
        return true;
      }
      return false;
    };
    const missing = await page.goto('/listing/pantry', { waitUntil: 'domcontentloaded' });
    assert.equal(missing?.status(), 404);
    const removedDeadline = Date.now() + 10000;
    let removedOk = false;
    while (Date.now() < removedDeadline) {
      removedOk = await page.evaluate(async (cacheName) => {
        const cache = await caches.open(cacheName);
        const saved = await cache.match('/api/offline-removed');
        if (!saved) return false;
        const ids = await saved.json();
        return Array.isArray(ids) && ids.includes('pantry');
      }, SW_CACHE);
      if (removedOk) break;
      await delay(150);
    }
    assert.equal(removedOk, true, 'Expected /api/offline-removed to contain pantry within 10s');
    activeOverride = null;

    await setOfflineClean(true);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.locator('#offline-note').waitFor({ state: 'visible' });
    await page.locator('#h-dental').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#h-pantry').count(), 0, '404-invalidated listing must be omitted offline');
    await setOfflineClean(false);

    collector.assertNoPageErrors('service-worker');
  } finally {
    activeOverride = null;
    await context.setOffline(false).catch(() => {});
    await context.close();
  }
}

// Phase B test: pause-wins using the real PUT /api/admin/pause endpoint (with Origin header).
export async function runPauseWinsTest(browser, base) {
  let expectPausedConsole = false;
  const { context, page, collector } = await newGuardedContext(browser, base, {
    serviceWorkers: 'allow',
    allowConsole: (text) => expectPausedConsole && /status of 503\b/i.test(text),
  });
  let paused = false;
  try {
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.locator('#h-pantry').waitFor({ state: 'visible' });
    await waitForSwCache(page);
    collector.assertClean('sw pause-wins setup');

    expectPausedConsole = true;
    const pauseRes = await adminFetch(base, '/api/admin/pause', { method: 'PUT', body: { paused: true } });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.data?.paused, true);
    paused = true;

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('main.paused-page h1').waitFor({ state: 'visible' });

    // goPaused() deletes caches, unregisters the SW, and navigates open non-admin
    // clients once cleanup completes; poll across that navigation cleanly.
    const cleanupDeadline = Date.now() + 10000;
    let cleaned = false;
    while (Date.now() < cleanupDeadline) {
      const state = await page.evaluate(async (cacheName) => {
        const keys = await caches.keys();
        const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : [];
        return { hasCache: keys.includes(cacheName), regs: regs.length };
      }, SW_CACHE).catch(() => null);
      if (state && !state.hasCache && state.regs === 0) {
        cleaned = true;
        break;
      }
      await delay(150);
    }
    assert.equal(cleaned, true, 'Pause did not delete adk-help-v13 cache and unregister SW within 10s');
    await page.locator('main.paused-page h1').waitFor({ state: 'visible' });
    assert.match(await page.locator('main.paused-page h1').textContent(), /paused for now/i);
    assert.equal(await page.locator('#h-pantry').count(), 0, 'Stale cached listings must never render while paused');

    const resumeRes = await adminFetch(base, '/api/admin/pause', { method: 'PUT', body: { paused: false } });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.data?.paused, false);
    paused = false;

    expectPausedConsole = false;
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.locator('#h-pantry').waitFor({ state: 'visible' });
    collector.assertNoPageErrors('sw pause-wins');
  } finally {
    if (paused) {
      await adminFetch(base, '/api/admin/pause', { method: 'PUT', body: { paused: false } }).catch(() => {});
    }
    await context.close();
  }
}
