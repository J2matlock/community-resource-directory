// Offline copy of the PUBLIC directory, so it still opens and searches with a
// weak or no signal. Rules:
// - Only same-origin GET requests for public pages, scripts, styles, images,
//   the public listings data and the content files are ever stored.
// - Never the admin panel, admin data, or anything sent with a form (rule 4).
// - Fresh copies come first. The saved copy is used when the network fails,
//   when the server has a fault (429, 500, 502, 504; never the 503 "paused" reply),
//   or when a reply stalls (no answer, or no new data, for a few seconds) and
//   a saved copy exists. The page says so. The fresh copy keeps coming in the
//   background and is saved for next time.
// - The owner's emergency pause always wins: any reply marked X-Site-Paused
//   (even one that arrives after a saved copy was shown) deletes the saved
//   copy, removes this worker and reloads open pages, so the pause shows.
// - First visit: only the directory itself is saved, after the page has
//   loaded (nav.js waits), re-using what the browser already downloaded.
//   Other pages and their scripts are saved when someone opens them.

const CACHE = 'adk-help-v12';
const CORE = [
  '/emergency.html',
  '/', '/css/site.css', '/js/nav.js', '/js/directory.js',
  '/js/directory/dom.js', '/js/directory/format.js', '/js/directory/url-state.js',
  '/js/directory/search-ui.js', '/js/directory/cards.js', '/js/directory/handout.js',
  '/js/directory/events.js',
  '/js/search.js', '/js/safety.js',
  '/content/words.json', '/api/listings',
];
const OPTIONAL = ['/icons/hills.svg', '/favicon.svg', '/manifest.webmanifest', '/icons/icon-192.png'];
// How long a reply may stall (no answer, or no new data) before the saved copy
// is used. Once one reply has stalled, the connection is known to be poor, so
// the rest of that page load waits less.
const STALL_MS = 4000;
const STALL_MS_POOR = 1000;
let lastStallAt = 0;
function stallLimit() { return Date.now() - lastStallAt < 30000 ? STALL_MS_POOR : STALL_MS; }

function isCacheable(url, request) {
  if (request.method !== 'GET' || url.origin !== self.location.origin) return false;
  const p = url.pathname;
  if (p === '/admin' || p.startsWith('/admin/') || p.startsWith('/api/admin') || p.startsWith('/cdn-cgi/')) return false;
  if (p.startsWith('/api/') && p !== '/api/listings' && p !== '/api/barriers/summary') return false;
  return true;
}

// Stamp each saved copy with the time it was saved, so the page can say how old it is.
async function stamped(response) {
  const headers = new Headers(response.headers);
  headers.set('X-Saved-At', new Date().toISOString());
  return new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers });
}

function storable(res) {
  return res.ok && res.type === 'basic' && !/\bno-store\b/i.test(res.headers.get('Cache-Control') || '');
}

let disabled = false;
let pauseJob;
const BG_READ_MAX_MS = 60000;
const activeReaders = new Set();
function cancelActiveReaders() {
  for (const reader of activeReaders) {
    try { reader.cancel().catch(() => {}); } catch { /* already closed */ }
  }
  activeReaders.clear();
}
const paused = (res) => res.headers.get('X-Site-Paused') === '1';
async function dropCaches(keep) {
  const keys = await caches.keys();
  await Promise.all(keys.filter((key) => (key.startsWith('sadk-') || key.startsWith('adk-help-')) && key !== keep).map((key) => caches.delete(key)));
}

self.addEventListener('message', (event) => {
  if (event.data !== 'sadk-forget') return;
  disabled = true; // an unregistered worker can still control open tabs
  cancelActiveReaders();
  event.waitUntil(dropCaches());
});

function goPaused() {
  disabled = true;
  cancelActiveReaders();
  if (!pauseJob) pauseJob = (async () => {
    await Promise.allSettled([dropCaches(), self.registration.unregister()]);
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    await Promise.allSettled(clients.filter((c) => !new URL(c.url).pathname.startsWith('/admin'))
      .map((c) => c.navigate(c.url)));
  })();
  return pauseJob;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    async function installAsset(path) {
      const res = await fetch(path, { cache: 'no-cache' });
      if (paused(res)) await goPaused();
      if (disabled || res.status !== 200 || !storable(res)) throw new Error('Cannot save ' + path);
      const copy = await stamped(res);
      if (disabled) return;
      await cache.put(path, copy);
    }
    const coreJobs = CORE.map(installAsset);
    let optJobs = [];
    try {
      // Keep the current worker active if even one required download or write fails.
      await Promise.all(coreJobs);
      if (disabled) return;
      optJobs = OPTIONAL.map(installAsset);
      await Promise.allSettled(optJobs);
      if (!disabled) await self.skipWaiting();
    } finally {
      if (disabled) {
        await Promise.allSettled([...coreJobs, ...optJobs]);
        await dropCaches();
      }
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Never migrate old scripts, HTML or listings into the privacy-fixed cache.
    await dropCaches(CACHE);
    if (disabled) return;
    try {
      const res = await fetch('/', { cache: 'no-store' });
      if (paused(res)) return goPaused();
    } catch { /* offline */ }
    if (!disabled) await self.clients.claim();
  })());
});

// This cache-only key is excluded from fetch handling by isCacheable.
// Serialize changes so simultaneous removals cannot overwrite one another.
const REMOVED = '/api/offline-removed';
let directoryWrites = Promise.resolve();
let removalRevision = 0;
function updateDirectory(change) {
  const job = directoryWrites.then(change);
  directoryWrites = job.catch(() => {});
  return job;
}

async function removedIds(cache) {
  const saved = await cache.match(REMOVED);
  if (!saved) return new Set();
  try {
    const parsed = await saved.json();
    if (Array.isArray(parsed)) return new Set(parsed);
  } catch { /* fall through to fail-closed reset */ }
  await Promise.allSettled([cache.delete('/api/listings'), cache.delete(REMOVED)]);
  return null;
}

function invalidateListing(cache, id) {
  if (disabled) return Promise.resolve();
  removalRevision++;
  return updateDirectory(async () => {
    if (disabled) return;
    try {
      const ids = await removedIds(cache);
      if (disabled) return;
      if (!ids) return;
      ids.add(id);
      await cache.put(REMOVED, new Response(JSON.stringify([...ids])));
    } catch {
      // If the removal cannot be saved, discard the stale directory.
      if (!disabled) await cache.delete('/api/listings');
    }
  });
}

// The saved copy, marked so the page can say it is not fresh. A saved page
// may hold an old notice ("Code Blue open tonight"): it is dropped.
async function fromSaved(saved, key, cache) {
  let ids;
  if (key === '/api/listings') {
    // A different tab can replace the directory and clear its exclusions
    // while this request stalls. Read the matching pair at fallback time.
    [saved, ids] = await updateDirectory(() => Promise.all([cache.match(key), removedIds(cache)]));
    if (!saved || !ids || disabled) return Response.error();
  }
  const headers = new Headers(saved.headers);
  headers.set('X-From-Offline-Copy', '1');
  let body = saved.body;
  if (ids && ids.size) {
    let data;
    try {
      data = await saved.json();
    } catch {
      return Response.error();
    }
    if (!data || !Array.isArray(data.listings)) return Response.error();
    data.listings = data.listings.filter((l) => !ids.has(l.id) && !ids.has(l.public_id));
    if (Array.isArray(data.events)) data.events = data.events.filter((e) => !ids.has(e.listing_id));
    body = JSON.stringify(data);
    headers.delete('Content-Length');
    headers.delete('ETag');
  } else if ((saved.headers.get('Content-Type') || '').includes('text/html')) {
    body = (await saved.text()).replace(/<div class="site-notice[^"]*"[^>]*>[\s\S]*?<\/div>/, '');
    headers.delete('Content-Length');
  }
  return new Response(body, { status: saved.status, statusText: saved.statusText, headers });
}

// A server fault the saved copy can stand in for. 503 is the owner's
// emergency pause (or a deliberate "unavailable"), which must always show.
function serverFault(res) {
  return res.status === 429 || (res.status >= 500 && res.status !== 503);
}

// Reads a reply to the end, giving up if no new data arrives for `limit` ms.
// Resolves with the whole body, or rejects with "stall". The read keeps going
// after a stall (bounded to BG_READ_MAX_MS), and `done` finishes with the body
// for saving unless cancelled or disabled.
function readGuarded(res, limit) {
  let finish;
  const done = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  let timer;
  let bgTimer;
  const guard = new Promise((_, reject) => {
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => reject(new Error('stall')), limit); };
    arm();
    (async () => {
      let reader = null;
      let timedOut = false;
      const abortRead = () => {
        timedOut = true;
        clearTimeout(timer);
        clearTimeout(bgTimer);
        if (reader) reader.cancel().catch(() => {});
        finish.reject(new Error('timeout'));
      };
      try {
        if (disabled) {
          clearTimeout(timer);
          finish.reject(new Error('disabled'));
          return;
        }
        if (!res.body) { clearTimeout(timer); finish.resolve(new Uint8Array(0)); return; }
        reader = res.body.getReader();
        activeReaders.add(reader);
        bgTimer = setTimeout(abortRead, Math.max(limit, BG_READ_MAX_MS));
        const parts = [];
        let size = 0;
        for (;;) {
          if (disabled || timedOut) {
            await reader.cancel().catch(() => {});
            clearTimeout(timer);
            clearTimeout(bgTimer);
            finish.reject(new Error(disabled ? 'disabled' : 'timeout'));
            return;
          }
          const { done: end, value } = await reader.read();
          if (disabled || timedOut) {
            await reader.cancel().catch(() => {});
            clearTimeout(timer);
            clearTimeout(bgTimer);
            finish.reject(new Error(disabled ? 'disabled' : 'timeout'));
            return;
          }
          if (end) break;
          parts.push(value);
          size += value.byteLength;
          arm();
        }
        clearTimeout(timer);
        clearTimeout(bgTimer);
        const all = new Uint8Array(size);
        let at = 0;
        for (const part of parts) { all.set(part, at); at += part.byteLength; }
        finish.resolve(all);
      } catch (err) {
        clearTimeout(timer);
        clearTimeout(bgTimer);
        if (reader) reader.cancel().catch(() => {});
        finish.reject(err);
      } finally {
        if (reader) activeReaders.delete(reader);
      }
    })();
  });
  done.catch(() => {});
  return { body: Promise.race([done, guard]), done };
}

function withBody(res, body) {
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (disabled || !isCacheable(url, request)) return; // the browser handles it normally
  // Listing links are all served by the directory page: offline, use its copy.
  const isListing = /^\/listing\/[a-z0-9-]{1,80}$/.test(url.pathname);
  // Static hosting may redirect the .html URL to its extensionless path.
  const key = url.pathname === '/emergency' ? '/emergency.html' : url.pathname;
  const navigate = request.mode === 'navigate';

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const saved = (isListing ? null : await cache.match(key)) || (navigate && isListing ? await cache.match('/') : null);
    const revision = removalRevision;
    const store = async (response) => {
      const copy = await stamped(response);
      if (disabled) return;
      if (key !== '/api/listings') return cache.put(key, copy);
      return updateDirectory(async () => {
        // A request started before a 404 cannot clear that removal.
        if (revision !== removalRevision || disabled) return;
        await cache.put(key, copy);
        await cache.delete(REMOVED);
      });
    };
    const save = (res, body) => {
      if (disabled || isListing || !storable(res)) return;
      return store(withBody(res, body)).catch(() => {});
    };
    // A confirmed removal invalidates a saved asset. If a navigation
    // already fell back during the stall, replace that view as well.
    const missing = async (late) => {
      if (disabled) return;
      if (isListing) await invalidateListing(cache, key.slice('/listing/'.length));
      else await cache.delete(key);
      if (disabled) return;
      if (late && navigate && event.resultingClientId) {
        const client = await self.clients.get(event.resultingClientId);
        if (client && client.url === request.url) await client.navigate(client.url);
      }
    };

    // Nothing saved: the network as it comes (nothing better to offer).
    if (!saved) {
      try {
        const res = await fetch(request);
        if (paused(res)) { event.waitUntil(goPaused()); return res; }
        if (isListing && res.status === 404) event.waitUntil(missing(false));
        // Listing pages are never stored: the directory's copy stands in for
        // them, and a saved DV listing page would be a record of the visit.
        if (!isListing && storable(res)) event.waitUntil(store(res.clone()).catch(() => {}));
        return res;
      } catch {
        // A page never opened on this phone: go to the saved directory, which
        // says it is offline, rather than a browser error page.
        if (!disabled && navigate && (await cache.match('/'))) return Response.redirect('/#not-saved', 302);
        return Response.error();
      }
    }

    // A saved copy exists: the network gets a few seconds to answer and to
    // keep sending; if it stalls or fails, the saved copy is shown.
    const limit = stallLimit();
    const network = fetch(request);
    network.catch(() => {});
    let timer;
    try {
      const res = await Promise.race([network, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('stall')), limit); })]);
      clearTimeout(timer);
      if (paused(res)) { event.waitUntil(goPaused()); return res; }
      if (res.status === 404) { event.waitUntil(missing(false)); return res; }
      if (disabled) return res;
      if (serverFault(res)) return fromSaved(saved, key, cache);
      // Never pass a confirmed error (including a stalled 404/503 body)
      // through the body timeout that can select an offline copy.
      if (!res.ok || !res.body) return res;
      const { body, done } = readGuarded(res, limit);
      try {
        const all = await body;
        event.waitUntil(Promise.resolve(save(res, all)));
        return withBody(res, all);
      } catch (err) {
        if (err.message !== 'stall') throw err;
        lastStallAt = Date.now();
        event.waitUntil(done.then((all) => save(res, all)).catch(() => {}));
        return disabled ? Response.error() : fromSaved(saved, key, cache);
      }
    } catch (err) {
      clearTimeout(timer);
      if (err && err.message === 'stall') {
        lastStallAt = Date.now();
        // Keep the fresh copy coming, and still notice a pause when it answers.
        event.waitUntil(network.then((res) => {
          if (paused(res)) return goPaused();
          if (res.status === 404) return missing(true);
          if (disabled || !res.ok || isListing) return;
          return readGuarded(res, BG_READ_MAX_MS).done.then((all) => save(res, all));
        }).catch(() => {}));
      }
      return disabled ? Response.error() : fromSaved(saved, key, cache);
    }
  })());
});
