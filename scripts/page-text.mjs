// Browser reader: opens a page in a real (headless) Chromium browser and returns
// what a person would see. For websites that refuse plain automated requests
// (403, "verify you are human", pages built by JavaScript).
//   node scripts/page-text.mjs <url> [--find 'hours|Monday|closed'] [--wait 3] [--with-me]
// Used by /refresh-info and by `npm run link-check` (second look at blocked links).
//
// Polite by design: the browser's own honest identity (owner's choice
// 2026-10-28: no disguise as a regular desktop Chrome), one page at a time
// (callers pause between pages), and it never tries to get past a login,
// paywall or bot check. If a "checking your browser" page doesn't clear by
// itself within a few seconds, it reports `challenged` and stops there.
//
// --with-me ("check with me", owner's choice 2026-10-28): opens a visible
// browser window on the owner's computer instead. When a site shows its human
// check, the script waits (up to 2 minutes) for the OWNER to complete it in the
// window, then reads the page. The browser keeps its cookies in
// data/browser-profile/ (local only), so one pass usually covers that site's
// other pages for a while. The script itself never clicks or solves a check.
// Uses Playwright's Chromium (already installed for pnds:check); if it's
// missing: `npx playwright install chromium` (free, about 150 MB, ask first).

import { existsSync, readdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { looksLikeChallenge } from './monitor/classify-page.mjs';
import { assertSafeUrl, isBlockedIp } from './monitor/safe-fetch.mjs';

export { looksLikeChallenge };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function readablePage(status, text, challenged) {
  return status >= 200 && status < 400 && !challenged && Boolean(text?.trim());
}

function isSafeBrowserUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || /(^|\.)(localhost|local|internal)\.?$/i.test(host)) return false;
  if (isIP(host) && isBlockedIp(host)) return false;
  return true;
}

// Path to Playwright's Chromium, or null if it isn't installed.
export function findChromium() {
  const root = `${homedir()}/.cache/ms-playwright`;
  const dirs = existsSync(root) ? readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse() : [];
  for (const d of dirs) {
    const sub = readdirSync(`${root}/${d}`).find((n) => n.startsWith('chrome-headless-shell'));
    if (sub && existsSync(`${root}/${d}/${sub}/chrome-headless-shell`)) return `${root}/${d}/${sub}/chrome-headless-shell`;
  }
  return null;
}

// Path to Playwright's full Chromium (used for the visible window), or null.
export function findFullChromium() {
  const root = `${homedir()}/.cache/ms-playwright`;
  const dirs = existsSync(root) ? readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
  for (const d of dirs) {
    const sub = readdirSync(`${root}/${d}`).find((n) => n.startsWith('chrome-linux'));
    if (sub && existsSync(`${root}/${d}/${sub}/chrome`)) return `${root}/${d}/${sub}/chrome`;
  }
  return null;
}

// Opens one browser for many reads. read(url) returns
// { ok, status, finalUrl, title, text, challenged, error }.
export async function openReader(options = {}) {
  const { withMe = false } = options;
  const executablePath = withMe ? findFullChromium() : findChromium();
  if (!executablePath) throw new Error('No Chromium browser installed (npx playwright install chromium, about 150 MB; ask the owner first).');
  if (withMe && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new Error('--with-me needs a desktop screen to show the browser window.');
  const { chromium } = await import('playwright-core');
  let browser, context;
  if (withMe) {
    // A plain visible browser, as the owner would use it (its own identity, no disguise).
    context = await chromium.launchPersistentContext(`${ROOT}/data/browser-profile`, { headless: false, executablePath, locale: 'en-US', viewport: null });
  } else {
    browser = await chromium.launch({ headless: true, executablePath });
    context = await browser.newContext({ locale: 'en-US', viewport: { width: 1366, height: 900 }, serviceWorkers: 'block' });
  }
  return { read: readerForContext(context, { ...options, strictDns: true }), close: () => (browser ?? context).close() };
}

// Keep navigation separate from starting Chromium so an existing browser
// context can be used, including an offline test double.
export function readerForContext(context, {
  timeoutMs = 25_000, settleMs = 3_000, challengeWaitMs = 8_000, withMe = false, ownerWaitMs = 120_000,
  lookupImpl, strictDns = false,
} = {}) {
  const readNow = async (page) => [await page.title().catch(() => ''), await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')];

  return async function read(url) {
    try {
      if (!isSafeBrowserUrl(url)) throw new Error('Blocked unsafe URL or IP address');
      if (lookupImpl || strictDns) await assertSafeUrl(url, { lookupImpl });
    } catch (err) {
      return { ok: false, status: 0, finalUrl: String(url), title: '', text: '', challenged: false, error: err.message.split('\n')[0] };
    }
    const page = await context.newPage();
    try {
      const checkDns = Boolean(lookupImpl || strictDns || typeof page.context === 'function');
      if (checkDns && !lookupImpl && !strictDns) await assertSafeUrl(url);
      if (typeof page.route === 'function') {
        await page.route('**/*', async (route) => {
          const reqUrl = route.request().url();
          if (!isSafeBrowserUrl(reqUrl)) return route.abort();
          if (checkDns) {
            try { await assertSafeUrl(reqUrl, { lookupImpl }); }
            catch { return route.abort(); }
          }
          return route.continue();
        });
      }
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      await page.waitForTimeout(settleMs);
      let [title, text] = await readNow(page);
      // Some bot checks clear by themselves after a few seconds, as they do for a person.
      if (looksLikeChallenge(title, text)) {
        await page.waitForTimeout(challengeWaitMs);
        [title, text] = await readNow(page);
      }
      // Check with me: the owner completes the human check in the window; we only wait.
      if (withMe && looksLikeChallenge(title, text)) {
        await page.bringToFront().catch(() => {});
        console.error(`\n  >> ${new URL(url).hostname} is showing a human check in the browser window. Please complete it there; waiting up to ${ownerWaitMs / 60_000} minutes...`);
        const until = Date.now() + ownerWaitMs;
        while (Date.now() < until && looksLikeChallenge(title, text)) {
          await page.waitForTimeout(2_000);
          [title, text] = await readNow(page);
        }
        if (!looksLikeChallenge(title, text)) {
          await page.waitForTimeout(settleMs);
          [title, text] = await readNow(page);
          console.error('  >> Thanks, got it. Carrying on.');
        } else console.error('  >> No luck in time; leaving this site for checking by hand.');
      }
      const challenged = looksLikeChallenge(title, text, res?.headers?.());
      const status = res?.status() ?? 0;
      return { ok: readablePage(status, text, challenged), status, finalUrl: page.url(), title, text, challenged };
    } catch (err) {
      return { ok: false, status: 0, finalUrl: url, title: '', text: '', challenged: false, error: /Timeout/i.test(err.message) ? 'timeout' : err.message.split('\n')[0] };
    } finally {
      await page.close().catch(() => {});
    }
  };
}

// ---- Command line ----
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i > -1 ? args[i + 1] : undefined; };
  const url = args.find((a, i) => !a.startsWith('--') && !['--find', '--wait'].includes(args[i - 1]));
  if (!url || !/^https?:\/\//.test(url)) {
    console.error("Usage: node scripts/page-text.mjs <url> [--find 'word|other'] [--wait seconds] [--with-me]");
    process.exit(1);
  }
  try { await assertSafeUrl(url); } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const reader = await openReader({ settleMs: (Number(opt('--wait')) || 3) * 1000, withMe: args.includes('--with-me') });
  try {
    const r = await reader.read(url);
    console.log(`Status ${r.status || '-'}${r.error ? ` (${r.error})` : ''}${r.challenged ? ' - still a bot check after waiting; not going further' : ''}`);
    console.log(`Address: ${r.finalUrl}\nTitle: ${r.title}\n`);
    const find = opt('--find');
    if (find) {
      const re = new RegExp(find, 'i');
      const lines = r.text.split('\n').map((l) => l.trim()).filter((l) => l && re.test(l));
      console.log(lines.length ? lines.join('\n') : `(no lines matching ${find})`);
    } else console.log(r.text.trim());
  } finally {
    await reader.close();
  }
}
