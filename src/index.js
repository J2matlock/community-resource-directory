// Worker entry point: routes every request.
//
// - /admin/* and /api/admin/*: owner only, always (rule 3).
// - Everything else: public once SITE_PUBLIC is "true" (Phase 6). Until then
//   the whole site is owner only.
// - Public data comes only from src/db/public.js (rule 4).

import { getAdmin } from './auth.js';
import { getPublicDirectory } from './db/public.js';
import { handleAdminApi } from './routes/admin-api.js';
import { handleProviderRequest } from './routes/provider-form.js';
import { handleBarrierReport, barrierSummary, aggregateBarrierDays } from './routes/barriers.js';
import { handleListingReport } from './routes/listing-reports.js';
import { withSecurityHeaders, json, notAvailable, notFound, serverError, isSameOrigin, weakEtag, etagMatches } from './http.js';
import { decoratePage, sitemap, robots } from './routes/pages.js';
import { emailWeeklyBackup, runDailyMaintenance } from './backup.js';
import { getPublicState } from './db/notice.js';
import { pausedPage, pausedJson } from './routes/paused.js';
import { errorPage } from './routes/error-pages.js';

function isAdminPath(path) {
  try {
    for (let i = 0; i < 3 && path.includes('%'); i++) path = decodeURIComponent(path);
    if (path.includes('%')) return true;
    path = path.replace(/[\\/]+/g, '/');
    // Decoded separators can also introduce dot segments in an asset path.
    return /^\/(?:api\/)?admin(?:\/|$)/i.test(new URL(path, 'https://local.invalid').pathname);
  } catch {
    return true;
  }
}

function writeCache(ctx, cache, key, response) {
  if (!cache) return;
  const copy = response.clone();
  const write = Promise.resolve().then(() => cache.put(key, copy)).catch(() => console.error('ERR_INTERNAL'));
  ctx?.waitUntil(write);
}

async function route(request, env, url, admin, ctx) {
  const path = url.pathname;
  const method = request.method;

  if (method !== 'GET' && method !== 'HEAD' && !isSameOrigin(request)) {
    return json({ error: 'Not allowed.' }, 403);
  }

  if (path.startsWith('/api/admin/')) return handleAdminApi(request, env, url, admin);

  // Emergency pause: every public address shows only the crisis numbers and
  // 211; forms take nothing. The admin panel (above and isAdminPath) still works.
  // The pause page's own style and cleanup script always load.
  const pauseExempt = path === '/robots.txt' || path === '/css/site.css' || path === '/js/paused.js';
  const checkPause = !isAdminPath(path) && !pauseExempt;
  if (checkPause && !env.DB) return path.startsWith('/api/') ? pausedJson() : pausedPage(503);
  const state = checkPause ? await getPublicState(env.DB, env) : null;
  if (state?.paused) {
    if (path.startsWith('/api/')) return pausedJson();
    if (method !== 'GET' && method !== 'HEAD') return errorPage(405);
    return pausedPage();
  }

  const cache = typeof caches !== 'undefined' && env.SITE_PUBLIC === 'true' && env.PUBLIC_CACHE !== 'off' ? caches.default : null;
  const cacheKey = () => {
    const key = new URL(path, url.origin);
    key.searchParams.set('rev', state.public_revision);
    key.searchParams.set('cache_generation', state.cache_generation);
    return new Request(key);
  };

  if (path === '/api/listings') {
    if (method !== 'GET' && method !== 'HEAD') return json({ error: 'Not allowed.' }, 405);
    const key = cacheKey();
    // Browsers are told to check every time ("no-cache"): Cloudflare would
    // otherwise stretch a short browser time to 4 hours. Only Cloudflare's
    // own copy is kept, for 60 seconds. Each copy carries a fingerprint
    // (ETag); a browser that sends it back and already has this exact copy
    // gets a tiny "not changed" (304) reply instead of the whole list again.
    const forBrowser = (r) => {
      const etag = r.headers.get('ETag');
      if (etagMatches(request.headers.get('If-None-Match'), etag)) {
        return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-cache' } });
      }
      const out = new Response(r.body, r);
      out.headers.set('Cache-Control', 'no-cache');
      return out;
    };
    const hit = cache ? await cache.match(key) : null;
    if (hit) return forBrowser(hit);
    const directory = await getPublicDirectory(env.DB);
    const body = JSON.stringify(directory);
    const res = new Response(body, {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60', ETag: await weakEtag(body) },
    });
    // Expiry can change the response without a revision bump.
    if (!directory.events.length) writeCache(ctx, cache, key, res);
    return forBrowser(res);
  }

  if (path === '/api/requests') {
    if (method !== 'POST') return json({ error: 'Not allowed.' }, 405);
    return handleProviderRequest(request, env, url);
  }

  if (path === '/api/listing-reports') {
    if (method !== 'POST') return json({ error: 'Not allowed.' }, 405);
    return handleListingReport(request, env, url);
  }

  if (path === '/api/barriers') {
    if (method !== 'POST') return json({ error: 'Not allowed.' }, 405);
    return handleBarrierReport(request, env, url);
  }

  // The "Don't see the help you need?" form was removed (owner decision,
  // 2026-10-12). Old links go to the directory; the form address takes nothing.
  if (path === '/api/suggestions') return json({ error: 'This form has been removed.' }, 410);
  if (path === '/suggest') return Response.redirect(new URL('/', url).toString(), 302);

  if (path === '/api/barriers/summary') {
    if (method !== 'GET' && method !== 'HEAD') return json({ error: 'Not allowed.' }, 405);
    // Cached for an hour so heavy traffic can't use up the database's daily reads.
    const key = cacheKey();
    const hit = cache ? await cache.match(key) : null;
    if (hit) return hit;
    const res = json(await barrierSummary(env.DB));
    res.headers.set('Cache-Control', cache ? 'public, max-age=3600' : 'no-store');
    writeCache(ctx, cache, key, res);
    return res;
  }

  if (path.startsWith('/api/')) return notFound(path);

  // A page form sent without its script lands here: say plainly it wasn't sent.
  if (method !== 'GET' && method !== 'HEAD') return errorPage(405);

  if (path === '/sitemap.xml') {
    const key = cacheKey();
    const hit = cache ? await cache.match(key) : null;
    const res = hit || await sitemap(env, url);
    if (!hit) writeCache(ctx, cache, key, res);
    const browser = new Response(res.body, res);
    browser.headers.set('Cache-Control', 'no-cache');
    return browser;
  }
  if (path === '/robots.txt') return robots(url);

  // Pages are always fetched whole (no "not changed" replies), so the notice
  // and listing titles added below are never stale in a visitor's browser.
  if (!/\.[a-z0-9]+$/i.test(path) || path.endsWith('.html')) {
    const h = new Headers(request.headers);
    h.delete('If-None-Match');
    h.delete('If-Modified-Since');
    request = new Request(request, { headers: h });
  }

  let res;
  if (/^\/listing\/[a-z0-9-]{1,80}$/.test(path)) {
    // Each listing has its own link, served by the directory page.
    res = await env.ASSETS.fetch(new Request(new URL('/', url), request));
  } else if (path === '/request' || path === '/needs' || path === '/about' || path === '/terms') {
    // Pages with a form get the Turnstile site key, and the support address is filled in.
    const page = await env.ASSETS.fetch(request);
    const support = env.SUPPORT_EMAIL || '';
    res = new HTMLRewriter()
      .on('.cf-turnstile', { element: (e) => e.setAttribute('data-sitekey', env.TURNSTILE_SITE_KEY || '') })
      .on('.support-email', { element: (e) => { if (support) { e.setAttribute('href', `mailto:${support}`); e.setInnerContent(support); } } })
      .on('.support-line', { element: (e) => { if (support) e.removeAttribute('hidden'); } })
      .transform(page);
  } else {
    res = await env.ASSETS.fetch(request);
    if (res.status === 404) return notFound(path);
  }
  // Public pages: link previews, listing titles and the site notice.
  const isPage = (res.headers.get('Content-Type') || '').startsWith('text/html') && res.status === 200;
  return isPage && !isAdminPath(path) ? decoratePage(res, env, url, state?.public_revision, state?.cache_generation) : res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const sitePublic = env.SITE_PUBLIC === 'true';
    const ownerOnly = isAdminPath(path) || !sitePublic;

    let response;
    try {
      const admin = ownerOnly ? await getAdmin(request, env) : null;
      response = ownerOnly && !admin ? notAvailable(path) : await route(request, env, url, admin, ctx);
    } catch {
      console.error('ERR_INTERNAL');
      response = serverError(path);
    }
    return withSecurityHeaders(response, { privateResponse: ownerOnly, admin: isAdminPath(path) });
  },

  async scheduled(event, env) {
    if (event.cron === '0 11 * * 1') await emailWeeklyBackup(env);
    if (event.cron === '0 6 * * *') {
      const last = await env.DB.prepare("SELECT last_success_at FROM operational_health WHERE job_name = 'daily-maintenance'").first();
      await runDailyMaintenance(env);
      try {
        await aggregateBarrierDays(env.DB);
      } catch {
        await env.DB.prepare(`UPDATE operational_health SET status = 'failed', error_code = 'ERR_DB', last_success_at = ?
          WHERE job_name = 'daily-maintenance'`).bind(last?.last_success_at ?? '').run();
        throw new Error('ERR_DB');
      }
    }
  },
};
