// Public page extras, added on the way out (no client-side scripts needed):
// - link previews (Open Graph) and a canonical address on every public page;
// - each listing page gets its own title and description, so a shared link
//   or a search result shows the listing's name instead of the home page;
// - the owner's site notice, under the crisis bar;
// - sitemap.xml and robots.txt for search engines.
// Listing details come only from src/db/public.js (rule 4), and every value
// written into a page is escaped as text (rule 5).

import { classifySensitiveListing as isSensitiveListing, PHONE_PATTERN } from '../lib/listing-rules.js';
import { REGION } from '../region.js';
import { getPublicListingByAnyId, getPublicListingIds } from '../db/public.js';
import { getActiveNotice } from '../db/notice.js';
import { todayLocal } from '../db/admin.js';
const STATIC_PAGES = ['/', '/learn', '/needs', '/help', '/about', '/terms', '/request', '/flyer'];

export function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Text taken from the page itself is already written as HTML (&amp; etc.):
// turn it back into plain text before it is escaped again.
function decodeEntities(s) {
  return String(s ?? '').replace(/&(amp|lt|gt|quot|#39|#x27);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" })[e]);
}

function shorten(text, max = 160) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 80 ? cut.lastIndexOf(' ') : cut.length)}…`;
}

function listingDescription(l) {
  const where = [l.category, l.town].filter(Boolean).join(' in ');
  const phone = l.phone ? ` Call ${l.phone}.` : '';
  return shorten(`${where ? `${where}. ` : ''}${l.description || l.eligibility || ''}`.trim(), 170) + phone;
}

function metaTags({ title, description, url, image, noindex }) {
  const tags = [
    ['og:type', 'website'], ['og:site_name', REGION.siteName], ['og:title', title], ['og:description', description],
    ['og:url', url], ['og:image', image], ['og:image:width', '1200'], ['og:image:height', '630'],
    ['og:image:alt', `${REGION.siteName}: ${REGION.tagline}`],
  ].map(([p, v]) => `<meta property="${p}" content="${escapeHtml(v)}">`);
  tags.push('<meta name="twitter:card" content="summary_large_image">');
  tags.push(`<link rel="canonical" href="${escapeHtml(url)}">`);
  tags.push('<link rel="manifest" href="/manifest.webmanifest">');
  tags.push('<meta name="theme-color" content="#1d3f29">');
  tags.push('<link rel="apple-touch-icon" href="/icons/icon-192.png">');
  if (noindex) tags.push('<meta name="robots" content="noindex">');
  return `\n  ${tags.join('\n  ')}\n`;
}

// JSON inside a non-running script tag; "<" is escaped so the text can never
// close the tag early (rule 5).
function listingDataHtml(l) {
  const json = JSON.stringify(l).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<script type="application/json" id="listing-data">${json}</script>`;
}

// Only called for a non-sensitive public row. No street addresses here.
function listingCard(l) {
  const field = (label, text, href) => {
    if (!text) return '';
    const value = href ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(text)}</a>` : escapeHtml(text);
    return `<dt>${label}</dt><dd>${value}</dd>`;
  };
  const rawPhone = PHONE_PATTERN.test(l.phone) ? l.phone.replace(/[^0-9x]/g, '').replace('x', ',') : '';
  const phone = rawPhone ? 'tel:' + (/^\d{10}(?:,|$)/.test(rawPhone) ? `+1${rawPhone}` : rawPhone) : '';
  let web;
  try {
    const url = new URL(l.website);
    if (!url.username && !url.password && ['https:', 'http:'].includes(url.protocol)) web = url.href;
  } catch { /* An empty or malformed address is not a link. */ }
  const counties = l.serves_counties.map(c => c === 'Regional' ? 'Whole region' : `${c} ${REGION.countyLabel}`);
  return `<li><article class="card" id="listing-card" tabindex="-1" aria-labelledby="listing-name">
    <h2 id="listing-name">${escapeHtml(l.name)}</h2>
    <p class="meta">${escapeHtml([l.category, l.town].filter(Boolean).join(' · '))}</p>
    ${l.status !== 'Active' ? `<strong>${escapeHtml(l.status)}</strong>` : ''}
    <p class="desc">${escapeHtml(l.description)}</p>
    <dl class="details">${field('Phone', l.phone, phone)}
      ${field('Serves', counties.join(', '))}
      ${field('Hours', l.hours)}
      ${field('Cost', l.cost.join(', '))}
      ${field('Who can get help', l.eligibility)}
      ${field('Insurance', l.medicaid_plans.join(', '))}
      ${field('Website', web, web)}
    </dl></article></li>`;
}

function noticeHtml(n) {
  const cls = n.level === 'urgent' ? 'site-notice urgent' : 'site-notice';
  const label = n.level === 'urgent' ? 'Important notice' : 'Notice';
  return `<div class="${cls}" role="region" aria-label="${label}"><p><strong>${label}:</strong> ${escapeHtml(n.message)}</p></div>`;
}

// Adds the extras to a public HTML page. `path` is the page's own address.
export async function decoratePage(response, env, url, revision, generation) {
  const path = url.pathname;
  const listingId = (path.match(/^\/listing\/([a-z0-9-]{1,80})$/) || [])[1];
  const [notice, listing] = await Promise.all([
    getActiveNotice(env.DB, todayLocal(), `${generation}:${revision}`),
    listingId ? getPublicListingByAnyId(env.DB, listingId) : null,
  ]);
  const sensitive = Boolean(listing?.is_sensitive || isSensitiveListing(listing));
  const origin = url.origin;
  const image = `${origin}/og-image.png`;
  let title = '';
  let description = '';
  const rw = new HTMLRewriter();
  rw.on('a[href]', { element(e) {
    try {
      const target = new URL(decodeEntities(e.getAttribute('href')), url);
      if (target.username || target.password) e.removeAttribute('href');
      else if (['http:', 'https:'].includes(target.protocol) && target.origin !== origin) {
        e.setAttribute('rel', 'noopener noreferrer');
      }
    } catch { e.removeAttribute('href'); }
  } });
  // The "Did something not work?" buttons need the Turnstile site key.
  rw.on('#turnstile-key', { element: (e) => e.setAttribute('data-sitekey', env.TURNSTILE_SITE_KEY || '') });
  if (listingId) {
    // Domestic violence listings get a neutral title and preview: a shared
    // link's preview, and the browser history, may be seen by an abuser.
    title = !listing ? `Listing not found: ${REGION.siteName}` : sensitive ? `Local help: ${REGION.siteName}` : `${listing.name}: ${REGION.siteName}`;
    description = !listing ? '' : sensitive ? 'Free local help. Open the link for the phone number and details.' : listingDescription(listing);
    rw.on('title', { element: (e) => e.setInnerContent(title) });
    if (listing) rw.on('meta[name="description"]', { element: (e) => e.setAttribute('content', description) });
  } else {
    rw.on('title', { text: (t) => { title += decodeEntities(t.text); } });
  }
  rw.on('meta[name="description"]', { element: (e) => { if (!description) description = decodeEntities(e.getAttribute('content') || ''); } });
  rw.on('head', {
    element: (e) => e.onEndTag((end) => {
      const pagePath = listing ? `/listing/${listing.id}` : listingId ? '/' : path;
      end.before(metaTags({ title: title.trim(), description, url: `${origin}${pagePath}`, image, noindex: listingId && !listing }), { html: true });
    }),
  });
  if (notice) rw.on('aside.crisis', { element: (e) => e.after(noticeHtml(notice), { html: true }) });
  // The listing itself (public columns only, rule 4) rides along with its own
  // page, so a texted link shows the card at once instead of waiting for the
  // whole directory on a weak signal. Not for sensitive listings: their page
  // carries only neutral text.
  if (listingId) {
    const state = JSON.stringify({
      state: listing ? 'found' : 'missing',
      id: listing?.id ?? null,
      public_id: listing?.id ?? null,
      is_sensitive: sensitive,
      revision,
    }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    rw.on('body', { element: (e) => e.append(`<script id="listing-state" type="application/json">${state}</script>`, { html: true }) });
  }
  if (listing) {
    rw.on('#finder', { element: e => e.setAttribute('hidden', '') });
    rw.on('#back-link', { element: e => e.removeAttribute('hidden') });
    rw.on('#skip-main', { element: e => {
      e.setAttribute('href', sensitive ? '#result-status' : '#listing-card');
      e.setInnerContent('Skip to listing');
    } });
  }
  if (listing && !sensitive) {
    rw.on('#page-title', { element: e => e.setInnerContent(listing.name) });
    rw.on('#result-status', { element: e => e.setInnerContent('') });
    rw.on('#results', { element: e => e.setInnerContent(listingCard(listing), { html: true }) });
    rw.on('body', { element: (e) => e.append(listingDataHtml(listing), { html: true }) });
  }
  const out = rw.transform(response);
  const headers = new Headers(out.headers);
  if (listingId && (!listing || sensitive)) headers.set('Referrer-Policy', 'no-referrer');
  headers.delete('ETag');
  headers.delete('Last-Modified');
  headers.set('Cache-Control', 'no-cache');
  // A listing link that goes nowhere (unknown, hidden or retired) answers 404:
  // the page still shows "not found", but search engines and the offline
  // copy on a visitor's phone don't keep it.
  const missing = Boolean(listingId) && !listing;
  return new Response(out.body, { status: missing ? 404 : out.status, statusText: missing ? 'Not Found' : out.statusText, headers });
}

export async function sitemap(env, url) {
  const ids = await getPublicListingIds(env.DB);
  const loc = (p) => `  <url><loc>${escapeHtml(`${url.origin}${p}`)}</loc></url>`;
  const body = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...STATIC_PAGES.map(loc),
    ...ids.map((r) => loc(`/listing/${r.id}`)),
    '</urlset>', ''].join('\n');
  return new Response(body, { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=60' } });
}

export function robots(url) {
  const body = ['User-agent: *', 'Allow: /', 'Disallow: /admin/', 'Disallow: /api/', 'Disallow: /request-thanks', '',
    `Sitemap: ${url.origin}/sitemap.xml`, ''].join('\n');
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
}
