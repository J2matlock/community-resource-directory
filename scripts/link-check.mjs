// Broken-link check for everything the public sees. Reads only PUBLIC data from
// the live site (never the database), checks each web link once, and writes a
// plain-language report to data/ (local only, kept out of git).
//   node scripts/link-check.mjs [--base https://address]
//                               [--out data/link-check-YYYY-MM-DD.md] [--json data/report.json]
//                               [--only listings|content] [--allow-browser] [--with-me]
//                               [--from-report data/link-check-YYYY-MM-DD.md]
//
// Where links come from:
//   listings  every `website` and every `sources[].url` in <base>/api/listings
//   content   every source `url` and every donate/volunteer/wishlist link in
//             <base>/content/learn.json, needs.json, help.json and facts.json
//   internal  checks that help.json listing_ids and learn.json
//             related_categories still match active public listings/categories
//
// How each link is checked (politely: 4 at a time, serialized per host, an
// honest identity naming this link checker, 15 seconds each): HEAD first, then GET if HEAD is
// refused or doesn't come back OK; redirects followed up to 5. Server errors
// (5xx) and dropped connections get one retry 30 seconds later.
//
// Groups in the report:
//   Broken         404/410, the website's name no longer exists, connection
//                  refused, an expired or wrong security certificate, or a
//                  server error twice in a row. Fix or remove these.
//   Moved          permanently redirected to a different site or page. The
//                  report shows the new address so the link can be updated.
//   Check by hand  blocked by bot protection (403/429/503, "Just a moment",
//                  captcha), too slow, or something unusual. Open these in a
//                  browser; most work fine for people.
//   OK             counted in Markdown and included in the optional JSON.
//
// Second look in a real browser: eligible blocked, timed-out or unusual links (and
// any server error) are opened once more in headless Chromium through
// scripts/page-text.mjs, one page at a time with a pause between. Links that
// open fine for the browser count as working ("opened in a real browser");
// a page-not-found becomes Broken; a different website becomes Moved. A bot
// check that doesn't clear by itself is left alone and stays Check by hand,
// and the rest of that website's links are not tried again in the browser.
// Never retry HTTP 429 in a browser. Skipped unless --allow-browser is set, or if Chromium isn't installed. With --with-me
// the browser is a visible window and the owner completes any human check
// themselves (see scripts/page-text.mjs); the owner needs to be at the computer.
//
// It's a report, not a test: it always exits 0 once the report is written.
// The only network traffic is fetching the public data, the plain HEAD/GET
// to each link, and the browser's page loads. Nothing is sent anywhere else.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isHttpUrl, isRestrictedListing } from '../src/lib/listing-rules.js';
import { activeListing, helpOrganizations, helpResolver } from './monitor/content-inventory.mjs';
import { safeRecord } from './monitor/dedup-and-score.mjs';
import { REGION } from '../src/region.js';
import { MAX_REDIRECTS, assertSafeUrl, safeFetch } from './monitor/safe-fetch.mjs';
import { findChromium, looksLikeChallenge, openReader } from './page-text.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONCURRENCY = 4;
const PER_HOST = 2;
const TIMEOUT_MS = 15_000;
const RETRY_AFTER_MS = 30_000;
const HEADERS = {
  // Says plainly what it is (owner's choice 2026-10-28: no disguise as a person's browser).
  'User-Agent': 'Mozilla/5.0 (compatible; ' + REGION.domain + '-link-check; +' + REGION.siteUrl + ')',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

// ---- 1. Collect links and where each one is used ----
function priorUrls(file) {
  const text = readFileSync(resolve(ROOT, file), 'utf8');
  const urls = new Set();
  const add = url => { if (/^https?:\/\//i.test(url)) urls.add(url.split('#')[0]); };
  if (text.trimStart().startsWith('{')) {
    const report = JSON.parse(text);
    for (const group of ['broken', 'moved', 'hand']) for (const row of report[group] || []) add(row.url);
  } else {
    let review = false;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('## ')) review = /^## (Broken|Moved|Check by hand)/.test(line);
      if (review && line.startsWith('| http')) add(line.split('|')[1].trim());
    }
  }
  return urls;
}

async function inventory(base, only, fromReport, options) {
  const uses = new Map(), staleRefs = [], restricted = new Set();
  const protectedNames = new Set();
  const protect = url => {
    restricted.add(url);
    if (URL.canParse(url)) restricted.add(new URL(url).href);
  };
  function addUse(rawUrl, text, href = '', sensitive = false) {
    const url = String(rawUrl || '').trim().split('#')[0];
    if (!url || /^(mailto|tel|sms):/i.test(url)) return;
    if (sensitive || !safeRecord({ url }) || (URL.canParse(url) && !isHttpUrl(url))) protect(url);
    if (!uses.has(url)) uses.set(url, []);
    const list = uses.get(url);
    if (!list.some(u => u.text === text)) list.push({ text, href });
  }
  async function getJson(path) {
    const url = new URL(base + path);
    const res = await safeFetch(url, { ...options, maxBytes: 16 * 1024 * 1024, hashContent: false,
      headers: { Accept: 'application/json' }, allowUrl: target => target.origin === url.origin &&
        target.pathname === url.pathname && (!options.allowUrl || options.allowUrl(target)) });
    if (!res.ok) throw new Error('Public data unavailable');
    return JSON.parse(res.body);
  }

  // Read identities even for a content-only report so a help card can be
  // matched and masked without checking the listing's own links.
  const data = await getJson('/api/listings');
  const listings = (data.listings || []).filter(activeListing);
  const resolveHelp = helpResolver(listings);
  const categories = new Set(data.categories || []);
  for (const l of listings) {
    const sensitive = isRestrictedListing(l);
    if (sensitive && l.name) protectedNames.add(l.name.toLowerCase());
    const href = sensitive ? '' : base + '/admin/#/edit/' + encodeURIComponent(l.id);
    for (const [url, label] of [[l.website, 'Listing'], ...(l.sources || []).map(src => [src?.url, 'Listing source'])]) {
      if (only !== 'content') addUse(url, sensitive ? 'Restricted listing' : label + ': ' + l.name, href, sensitive);
      else if (url && sensitive) protect(url.trim().split('#')[0]);
    }
  }
  if (only !== 'listings') {
    const learn = await getJson('/content/learn.json');
    for (const section of learn.sections || []) for (const entry of section.entries || []) {
      for (const src of entry.sources || []) addUse(src.url, 'Learn: ' + entry.q);
      for (const category of entry.related_categories || []) {
        if (!categories.has(category)) staleRefs.push({ kind: 'Learn category', where: 'Learn: ' + entry.q, ref: category });
      }
    }
    const needs = await getJson('/content/needs.json');
    for (const src of needs.intro_sources || []) addUse(src.url, 'Community needs: introduction');
    for (const gap of needs.gaps || []) for (const src of gap.sources || []) addUse(src.url, 'Community needs: ' + gap.title);

    const help = await getJson('/content/help.json');
    for (const org of helpOrganizations(help)) {
      const { ref, listing, restricted: sensitive } = resolveHelp(org);
      if (sensitive && org.name) protectedNames.add(org.name.toLowerCase());
      if (ref && !listing) staleRefs.push({ kind: 'Ways to help listing',
        where: sensitive ? 'Restricted listing' : 'Ways to help: ' + org.name, ref: sensitive ? '[restricted]' : ref });
      for (const [key, url] of Object.entries(org)) {
        if (!/(^|_)url$/.test(key) || typeof url !== 'string') continue;
        const kind = key.replace(/_?url$/, '') || 'link';
        addUse(url, sensitive ? 'Restricted listing' : 'Ways to help: ' + org.name + ' (' +
          (kind === 'wishlist' ? 'items they need' : kind) + ' link)', '', sensitive);
      }
    }
    const facts = await getJson('/content/facts.json');
    for (const fact of facts.facts || []) addUse(fact.source_url, 'Fact: ' + (fact.label || fact.id), '', isRestrictedListing(fact));
  }
  if (fromReport) {
    const prior = priorUrls(fromReport);
    for (const url of uses.keys()) if (!prior.has(url)) uses.delete(url);
  }
  const containsName = text => [...protectedNames].some(name => String(text).toLowerCase().includes(name));
  for (const ref of staleRefs) {
    if (containsName(ref.where) || !safeRecord(ref)) Object.assign(ref, { where: 'Restricted listing', ref: '[restricted]' });
  }
  for (const [url, list] of uses) {
    if (list.some(use => containsName(use.text) || !safeRecord(use))) protect(url);
  }
  for (const url of uses.keys()) {
    if (URL.canParse(url) && restricted.has(new URL(url).href)) restricted.add(url);
  }
  return { uses, staleRefs, restricted };
}

// ---- 2. Check each link ----
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
const BOT_TEXT = /just a moment|checking your browser|cf-browser-verification|challenge-platform|captcha|attention required|verify you are human|are you a robot|access denied|incapsula|datadome|perimeterx|sucuri|ddos protection|request unsuccessful|bot detection/i;
const BROKEN_TLS = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_REVOKED']);
const INCOMPLETE_TLS = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']);
const DROPPED = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);
const SHORT_LINKS = new Set(['a.co', 'amzn.to', 'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'buff.ly', 'rebrand.ly']);
const TIMEOUTS = new Set(['TimeoutError', 'AbortError', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT']);

// Keep the link checker's short error-page preview and classification contract.
async function follow(url, method, options) {
  try {
    return await safeFetch(url, { ...options, method, hashContent: false, headers: HEADERS, timeoutMs: TIMEOUT_MS, maxBytes: 65536, preview: true });
  } catch (err) {
    const code = err.name === 'TimeoutError' ? err.name : err.cause?.code || err.code || err.name;
    return { error: code, tooManyRedirects: code === 'REDIRECT_LIMIT', chain: err.chain, finalUrl: err.finalUrl };
  }
}

// Returns { group, reason, finalUrl?, retry? }.
async function check(url, options) {
  let parsed;
  try { parsed = new URL(url); } catch { return { group: 'broken', reason: 'Not a valid web address' }; }
  if (!/^https?:$/.test(parsed.protocol)) return { group: 'broken', reason: 'Not a web address' };

  let r = await follow(url, 'HEAD', options);
  const headOk = r.status >= 200 && r.status < 300;
  const definite = r.error && (r.error === 'UNSAFE_URL' || r.error === 'ENOTFOUND' || r.error === 'ECONNREFUSED' || BROKEN_TLS.has(r.error) || INCOMPLETE_TLS.has(r.error));
  if (r.status !== 429 && !headOk && !definite && !r.tooManyRedirects) r = await follow(url, 'GET', options);
  const result = await classify(url, r, options);
  if (Number.isInteger(r.status)) result.status = r.status;
  return result;
}

async function classify(url, r, options) {
  const via = r.chain?.length ? ' (after a redirect)' : '';
  if (r.error === 'UNSAFE_URL') return { group: 'hand', skipBrowser: true, reason: 'Unsafe web address or redirect' };
  if (r.tooManyRedirects) return { group: 'hand', reason: `More than ${MAX_REDIRECTS} redirects` };
  if (r.error) {
    const e = r.error;
    if (TIMEOUTS.has(e)) return { group: 'timeout', reason: `No answer in ${TIMEOUT_MS / 1000} seconds${via}` };
    if (e === 'ENOTFOUND') {
      // Double-check with the computer's own lookup before calling it gone.
      try { await assertSafeUrl(r.finalUrl, options); return { retry: true, group: 'hand', reason: 'Website name lookup failed once, then worked' }; }
      catch (error) {
        if (error.code === 'UNSAFE_URL') return { group: 'hand', skipBrowser: true, reason: 'Unsafe web address or redirect' };
        return { group: 'broken', reason: 'Website name not found (DNS)' + via + '. If it opens in your browser, your network is filtering it' };
      }
    }
    if (e === 'EAI_AGAIN') return { retry: true, group: 'hand', reason: 'Website name lookup failed (temporary)' };
    if (e === 'ECONNREFUSED') return { group: 'broken', reason: `Connection refused${via}` };
    if (BROKEN_TLS.has(e)) return { group: 'broken', reason: `Security certificate problem: ${e === 'CERT_HAS_EXPIRED' ? 'expired' : e === 'ERR_TLS_CERT_ALTNAME_INVALID' ? 'issued for a different website' : e}${via}` };
    if (DROPPED.has(e)) return { retry: true, group: 'blocked', reason: 'Connection dropped (usually bot protection)' };
    if (INCOMPLETE_TLS.has(e)) return { group: 'hand', reason: 'Security certificate set up incompletely (most browsers still open it)' };
    return { retry: true, group: 'hand', reason: `Connection problem (${e})${via}` };
  }

  const s = r.status;
  const server = r.headers.get('server') || '';
  const botHeader = r.headers.get('cf-mitigated') || r.headers.get('x-datadome') || r.headers.get('x-sucuri-id') || r.headers.get('x-iinfo');
  if (s === 429) return { group: 'blocked', skipBrowser: true, reason: 'Rate limited (429)' };
  if (looksLikeChallenge('', r.body, r.headers)) return { group: 'blocked', reason: 'Bot protection (' + s + ')' };
  if (s >= 200 && s < 300) {
    const permanent = r.chain.some((h) => h.status === 301 || h.status === 308);
    // Short links (a.co, bit.ly) always redirect, and a home page sending you to
    // /en/home on the same site is still the right address. Neither is "moved".
    const shortLink = SHORT_LINKS.has(hostOf(url));
    const homeOnSameSite = new URL(url).pathname.replace(/\/+$/, '') === '' && hostOf(url) === hostOf(r.finalUrl);
    if (permanent && !shortLink && !homeOnSameSite && !sameish(url, r.finalUrl)) {
      const toHome = new URL(r.finalUrl).pathname.replace(/\/+$/, '') === '' && new URL(url).pathname.replace(/\/+$/, '') !== '';
      return { group: 'moved', finalUrl: r.finalUrl, reason: toHome ? 'Sent to the home page; the page may be gone' : hostOf(url) !== hostOf(r.finalUrl) ? 'Now on a different website' : 'Moved to a new page' };
    }
    return { group: 'ok' };
  }
  if (s === 404 || s === 410) return { group: 'broken', reason: `Page not found (${s})${via}` };
  if ([403, 503].includes(s) && (botHeader || BOT_TEXT.test(r.body) || /cloudflare|akamai/i.test(server))) {
    return { group: 'blocked', reason: `Bot protection (${s}${/cloudflare/i.test(server) ? ', Cloudflare' : /akamai/i.test(server) ? ', Akamai' : ''})` };
  }
  if (s === 403 || s === 401) return { group: 'blocked', reason: `Refused the automated check (${s})` };
  if (s >= 500) return { retry: true, group: 'broken', reason: `Server error (${s}) twice in a row${via}` };
  return { group: 'hand', reason: `Unusual answer (${s})${via}` };
}

// Same place, ignoring http/https, "www.", a trailing slash, index pages and letter case.
function sameish(a, b) {
  const n = (u) => {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/index\.(html?|php|aspx?)$/i, '').replace(/\/+$/, '') + x.search).toLowerCase();
  };
  return n(a) === n(b);
}

async function schedule(uses, options) {
  // Small scheduler: 4 at a time overall, 2 per website, retries wait 30 seconds.
  const results = new Map();
  const total = uses.size;
  const queue = [...uses.keys()].map((url) => ({ url, notBefore: 0, attempt: 1 }));
  let active = 0;
  let done = 0;
  const perHost = new Map();
  let timer = null;

  function progress() {
    if (options.quiet) return;
    if (process.stdout.isTTY) process.stdout.write(`\r  Checked ${done} of ${total}...`);
    else if (done % 100 === 0) console.log(`  Checked ${done} of ${total}...`);
  }

  await new Promise((finish) => {
    function pump() {
      if (!queue.length && !active) return finish();
      const now = Date.now();
      for (let i = 0; i < queue.length && active < CONCURRENCY; i++) {
        const job = queue[i];
        const host = hostOf(job.url);
        if (job.notBefore > now || (perHost.get(host) || 0) >= PER_HOST) continue;
        queue.splice(i--, 1);
        active++;
        perHost.set(host, (perHost.get(host) || 0) + 1);
        check(job.url, options)
          .catch(() => ({ group: 'hand', skipBrowser: true, reason: 'Checker error' }))
          .then((res) => {
            if (res.retry && job.attempt === 1) {
              queue.push({ url: job.url, notBefore: Date.now() + (options.retryAfterMs ?? RETRY_AFTER_MS), attempt: 2 });
            } else {
              results.set(job.url, res);
              done++;
              progress();
            }
          })
          .finally(() => {
            active--;
            perHost.set(host, perHost.get(host) - 1);
            pump();
          });
      }
      const waiting = queue.filter((j) => j.notBefore > now).map((j) => j.notBefore);
      if (waiting.length && !timer) {
        timer = setTimeout(() => { timer = null; pump(); }, Math.max(50, Math.min(...waiting) - now));
      }
    }
    pump();
  });
  if (!options.quiet && process.stdout.isTTY) process.stdout.write('\n');
  return results;
}

async function browserChecks(results, restricted, values, options) {
  // ---- 2b. Second look in a real browser ----
  const BROWSER_PAUSE_MS = 2_000;
  const withMe = values['with-me'];
  const limited = new Set([...results].filter(([, result]) => result.status === 429).map(([url]) => hostOf(url)));
  const secondLook = [...results].filter(([url, r]) => !r.skipBrowser && !restricted.has(url) &&
    !limited.has(hostOf(url)) && isHttpUrl(url) && (['blocked', 'timeout', 'hand'].includes(r.group) ||
      (r.group === 'broken' && /^Server error/.test(r.reason))));
  // In --with-me mode, group by website domain so passing one human check on a
  // state agency site reuses that browser session for the rest of its pages.
  if (withMe) secondLook.sort(([a], [b]) => hostOf(a).localeCompare(hostOf(b)) || a.localeCompare(b));
  let browserOpened = 0;
  let browserNote = '';
  // SSRF warning: Chromium redirects and subresources bypass safeFetch DNS pinning.
  // Only opt in on a network isolated from internal services.
  if (!values['allow-browser'] || values['no-browser']) browserNote = 'Real-browser second look disabled.';
  else if (!secondLook.length) browserNote = '';
  else if (!options.openReader && !findChromium()) browserNote = 'Real-browser second look skipped: Chromium is not installed (see scripts/page-text.mjs).';
  else {
    if (!options.quiet) console.log(`Opening ${secondLook.length} blocked or slow links in a real browser, one at a time...`);
    const reader = await (options.openReader || openReader)({ withMe });
    const challengedHosts = new Set();
    try {
      for (const [i, [url, prev]] of secondLook.entries()) {
        if (!options.quiet && process.stdout.isTTY) process.stdout.write(`\r  Browser: ${i + 1} of ${secondLook.length}...`);
        else if (!options.quiet && i && i % 25 === 0) console.log(`  Browser: ${i} of ${secondLook.length}...`);
        if (challengedHosts.has(hostOf(url))) {
          results.set(url, { ...prev, reason: `${prev.reason}; a real browser got a bot check on this website, not tried again` });
          continue;
        }
        if (i) await new Promise((r) => setTimeout(r, options.browserPauseMs ?? BROWSER_PAUSE_MS));
        const b = await reader.read(url);
        if (b.challenged || b.status === 429) challengedHosts.add(hostOf(url));
        const opened = b.ok && !b.challenged && b.status >= 200 && b.status < 400;
        if (opened && hostOf(b.finalUrl) !== hostOf(url) && !SHORT_LINKS.has(hostOf(url))) {
          results.set(url, { group: 'moved', finalUrl: b.finalUrl, reason: 'Now on a different website (seen in a real browser)' });
        } else if (opened) {
          results.set(url, { group: 'ok', browser: true });
          browserOpened++;
        } else if (b.status === 404 || b.status === 410) {
          results.set(url, { group: 'broken', reason: `Page not found (${b.status}, seen in a real browser)` });
        } else {
          const why = b.challenged ? 'a real browser also got a bot check' : b.error === 'timeout' ? 'a real browser also timed out' : `a real browser also failed (${b.status})`;
          results.set(url, { ...prev, reason: `${prev.reason}; ${why}` });
        }
      }
    } finally {
      await reader.close();
    }
    if (!options.quiet && process.stdout.isTTY) process.stdout.write('\n');
    browserNote = `${secondLook.length} blocked or slow links got a second look in a real browser: ${browserOpened} opened fine (counted as working).`;
  }

  return browserNote;
}

function report({ uses, staleRefs, restricted }, results, { base, ymd, outPath, jsonPath, browserNote, started, options }) {
  const total = uses.size;
  // ---- 3 and 4. Sort and write the report ----
  const seconds = Math.round((Date.now() - started) / 1000);
  const by = { broken: [], moved: [], blocked: [], timeout: [], hand: [], ok: [] };
  for (const [url, res] of results) {
    const mask = restricted.has(url) || (res.finalUrl && (restricted.has(res.finalUrl.split('#')[0]) ||
      !isHttpUrl(res.finalUrl) || !safeRecord({ url: res.finalUrl })));
    if (mask) {
      by[res.group].push({ url: '[restricted]', group: res.group, status: res.status,
        ...(res.finalUrl && { finalUrl: '[restricted]' }), reason: 'Restricted link. Details hidden.',
        used: [{ text: 'Restricted listing', href: '' }] });
    } else by[res.group].push({ url, ...res, used: uses.get(url) });
  }
  const handCount = by.blocked.length + by.timeout.length + by.hand.length;

  const summary = [
    `Checked ${total} web links on ${base.replace(/^https?:\/\//, '')}: ${by.ok.length} work, ${by.broken.length} are broken, ${by.moved.length} have moved, and ${handCount} need a quick check by hand.`,
    'Broken links should be fixed or removed. Moved links can usually be updated to the new address shown.',
    'Check-by-hand links were blocked or slow for this automatic check. Open them in a browser; most work fine for people.',
  ];

  const cell = (t) => String(t).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
  const usedOn = (list) => list.map((u) => (u.href ? `[${cell(u.text).replace(/[[\]]/g, '')}](${u.href})` : cell(u.text))).join('<br>');
  const order = (rows) => rows.sort((a, b) => b.used.length - a.used.length || a.url.localeCompare(b.url));

  const md = [`# Link check, ${ymd}`, '', ...summary.map((l) => `${l}  `), '',
    `Run time: ${Math.floor(seconds / 60)} min ${seconds % 60} s. OK links are not listed (${by.ok.length}).`, ...(browserNote ? [browserNote] : []), ''];

  md.push(`## Broken (${by.broken.length})`, '');
  if (by.broken.length) {
    md.push('| Link | Problem | Used on |', '| --- | --- | --- |');
    for (const r of order(by.broken)) md.push(`| ${cell(r.url)} | ${cell(r.reason)} | ${usedOn(r.used)} |`);
  } else md.push('None.');
  md.push('', `## Moved (${by.moved.length})`, '');
  if (by.moved.length) {
    md.push('| Link | Now goes to | Note | Used on |', '| --- | --- | --- | --- |');
    for (const r of order(by.moved)) md.push(`| ${cell(r.url)} | ${cell(r.finalUrl)} | ${cell(r.reason)} | ${usedOn(r.used)} |`);
  } else md.push('None.');
  const hand = [...order(by.blocked).map((r) => ({ ...r, kind: 'Blocked' })), ...order(by.timeout).map((r) => ({ ...r, kind: 'Timeout' })), ...order(by.hand).map((r) => ({ ...r, kind: 'Other' }))];
  md.push('', `## Check by hand: blocked ${by.blocked.length}, timed out ${by.timeout.length}, other ${by.hand.length}`, '');
  if (hand.length) {
    md.push('| Link | Kind | Why | Used on |', '| --- | --- | --- | --- |');
    for (const r of hand) md.push(`| ${cell(r.url)} | ${r.kind} | ${cell(r.reason)} | ${usedOn(r.used)} |`);
  } else md.push('None.');
  if (staleRefs.length) {
    md.push('', `## Stale internal references (${staleRefs.length})`, '');
    md.push('| Kind | Where | Missing id or category |', '| --- | --- | --- |');
    for (const s of staleRefs) md.push(`| ${cell(s.kind)} | ${cell(s.where)} | ${cell(s.ref)} |`);
  }
  md.push('');

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, md.join('\n'));
  const output = { ok: order(by.ok), broken: by.broken, moved: by.moved, hand, stale_refs: staleRefs };
  if (jsonPath) {
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, JSON.stringify(output, null, 2) + '\n');
  }
  if (options.quiet) return output;

  // ---- 5. Console summary ----
  console.log('');
  for (const l of summary) console.log(l);
  if (browserNote) console.log(browserNote);
  if (staleRefs.length) console.log(`Stale internal references: ${staleRefs.length} (check the report).`);
  console.log(`\nBroken ${by.broken.length} | Moved ${by.moved.length} | Blocked ${by.blocked.length} | Timeout ${by.timeout.length} | Other ${by.hand.length} | OK ${by.ok.length}${staleRefs.length ? ` | Stale refs ${staleRefs.length}` : ''}`);
  console.log(`Run time: ${Math.floor(seconds / 60)} min ${seconds % 60} s`);
  console.log(`Report: ${outPath}`);
  return output;
}

export async function runLinkCheck(args, options = {}) {
  const string = { type: 'string' }, flag = { type: 'boolean' };
  const { values } = parseArgs({ args, options: {
    base: string, out: string, json: string, only: string, 'from-report': string,
    'allow-browser': flag, 'no-browser': flag, 'with-me': flag,
  } });
  const base = (values.base || REGION.siteUrl).replace(/\/+$/, '');
  if (!isHttpUrl(base) || (values.only && !['listings', 'content'].includes(values.only))) {
    throw new Error('Invalid link check options');
  }
  const ymd = new Date().toLocaleDateString('en-CA', { timeZone: REGION.timezone });
  const outPath = resolve(ROOT, values.out || 'data/link-check-' + ymd + '.md');
  const jsonPath = values.json && resolve(ROOT, values.json);
  if (jsonPath === outPath) throw new Error('Use separate report paths');
  const links = await inventory(base, values.only, values['from-report'], options);
  const started = Date.now();
  if (!options.quiet) console.log('Checking ' + links.uses.size + ' active links...');
  const results = await schedule(links.uses, options);
  const browserNote = await browserChecks(results, links.restricted, values, options);
  return report(links, results, { base, ymd, outPath, jsonPath, browserNote, started, options });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLinkCheck(process.argv.slice(2)).catch(() => {
    console.error('Link check failed. Check the public data, report paths and browser options.');
    process.exitCode = 1;
  });
}
