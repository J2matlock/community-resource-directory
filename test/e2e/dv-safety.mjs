// Domestic violence safety, neutral aliases, URL/storage scrubbing, Quick Exit
// (button & Escape x2 from search and open Review dialog), discreet copy/share/print,
// /emergency auto-activation, and /learn#use-this-site-safely data removal.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { EXIT_URL, newGuardedContext } from './helpers.mjs';

const DV_RAW_SLUG = 'sample-dv-hotline';
const DV_PUBLIC_ID = 'h-dvtest1';
const DV_NAME = 'Sample Safe Support Line';
const DV_PHONE = '(518) 555-0199';

async function assertSessionFreeOfDv(page, label) {
  const dump = await page.evaluate(() => {
    const entries = {};
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      entries[k] = sessionStorage.getItem(k);
    }
    return JSON.stringify(entries);
  });
  assert.doesNotMatch(
    dump,
    /Domestic Violence|sample-dv-hotline|Sample Safe Support|beat me|#local-help/i,
    `${label}: sessionStorage leaked sensitive terms: ${dump}`,
  );
}

async function readPublicStorage(page) {
  return page.evaluate(() => ({
    handout: sessionStorage.getItem('handout-ids'),
    lastList: sessionStorage.getItem('last-list'),
    fromList: sessionStorage.getItem('from-list'),
  }));
}

export async function runDvSafetyTests(browser, base) {
  // 1. Public API check: sensitive listing exposed only under neutral public_id, zero address/maps.
  {
    const res = await fetch(base + '/api/listings');
    assert.equal(res.status, 200);
    const { listings } = await res.json();
    assert.equal(listings.some((l) => l.id === DV_RAW_SLUG), false, 'Raw DV slug leaked in /api/listings');
    const dv = listings.find((l) => l.id === DV_PUBLIC_ID);
    assert.ok(dv, 'Neutral DV listing missing from /api/listings');
    assert.equal(dv.public_id, DV_PUBLIC_ID);
    assert.equal(dv.is_sensitive, true);
    assert.equal(dv.phone, DV_PHONE);
    assert.equal(dv.address, '');
    assert.doesNotMatch(JSON.stringify(dv), /google\.com\/maps/i);
  }

  // 2. Named DV slug 404 + neutral /listing/h-dvtest1 + /#local-help + "beat me" scrubbing
  //    + discreet Copy / Share / Print handout.
  {
    let allow404 = false;
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      allowQuickExit: true,
      allowConsole: (text) => allow404 && /status of 404\b/i.test(text),
    });
    try {
      // Raw named DV slug must answer 404 neutral "Listing not found".
      allow404 = true;
      const missingRes = await page.goto(`/listing/${DV_RAW_SLUG}`, { waitUntil: 'networkidle' });
      assert.equal(missingRes?.status(), 404);
      assert.match(await page.title(), /^Listing not found/);
      assert.doesNotMatch(await page.title(), /Safe Support|Domestic Violence/i);
      assert.equal(await page.locator('#page-title').textContent(), 'Listing not found');
      assert.match(await page.locator('#result-status').textContent(), /not found/i);
      assert.equal(await page.locator('#results article').count(), 0);
      allow404 = false;

      // Neutral DV listing page shows #quick-exit, neutral title, phone, zero address/Maps link.
      const dvRes = await page.goto(`/listing/${DV_PUBLIC_ID}`, { waitUntil: 'networkidle' });
      assert.equal(dvRes?.status(), 200);
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      assert.match(await page.title(), /^Local help:/);
      assert.doesNotMatch(await page.title(), /Safe Support|Domestic Violence/i);
      const cardText = await page.locator('#results article').innerText();
      assert.match(cardText, /\(518\) 555-0199/);
      assert.equal(await page.locator('#results article a[href*="maps"]').count(), 0);
      assert.equal(await page.locator('#results article dt', { hasText: /^Address$/ }).count(), 0);
      await assertSessionFreeOfDv(page, '/listing/' + DV_PUBLIC_ID);

      // /#local-help scrubs hash from URL, shows #quick-exit, masks category label, keeps storage clean.
      await page.goto('/#local-help', { waitUntil: 'networkidle' });
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      await page.locator(`#h-${DV_PUBLIC_ID}`).waitFor({ state: 'visible' });
      assert.equal(new URL(page.url()).hash, '');
      assert.equal(new URL(page.url()).search, '');
      assert.doesNotMatch(await page.title(), /Domestic Violence|Safe Support/i);
      assert.equal(await page.locator('#browse-current').textContent(), 'Showing: Local help');
      await assertSessionFreeOfDv(page, '/#local-help');

      // Direct query with sensitive params must scrub both q and category=Domestic Violence from URL.
      await page.goto('/?q=beat+me&category=Domestic+Violence', { waitUntil: 'networkidle' });
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      const scrubbed = new URL(page.url());
      assert.equal(scrubbed.searchParams.get('q'), null);
      assert.equal(scrubbed.searchParams.get('category'), null);
      await assertSessionFreeOfDv(page, 'scrubbed query params');

      // Typing "beat me" into #q shows #quick-exit + DV alert, keeps URL/storage scrubbed, omits Maps/address.
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.locator('#q').fill('beat me');
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      await page.locator('#search-alert, #search-note').filter({ hasText: /911/ }).first().waitFor({ state: 'visible' });
      // Wait past the 200ms search debounce so writeUrl() and filtered render complete.
      await page.locator('#h-pantry').waitFor({ state: 'detached' });
      await page.locator(`#h-${DV_PUBLIC_ID}`).waitFor({ state: 'visible' });
      assert.equal(new URL(page.url()).searchParams.get('q'), null);
      assert.equal(await page.locator(`article:has(#h-${DV_PUBLIC_ID}) a[href*="maps"]`).count(), 0);
      assert.equal(await page.locator(`article:has(#h-${DV_PUBLIC_ID}) dt`, { hasText: /^Address$/ }).count(), 0);
      await assertSessionFreeOfDv(page, 'typing beat me');

      // Sensitive Copy details, Share list, and Print handout: ONLY "Number to call:" / "Contact 1",
      // zero organization/program name, zero URL, zero QR SVG.
      await page.evaluate(() => {
        window.__copied = [];
        Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: (text) => { window.__copied.push(String(text)); return Promise.resolve(); } },
          configurable: true,
        });
      });
      const dvCard = page.locator(`article:has(#h-${DV_PUBLIC_ID})`);
      await dvCard.getByRole('button', { name: /^Copy details/ }).click();
      await page.waitForFunction(() => window.__copied.length >= 1);
      const copiedDetails = await page.evaluate(() => window.__copied[0]);
      assert.equal(copiedDetails, `Number to call: ${DV_PHONE}`);
      assert.doesNotMatch(copiedDetails, new RegExp(`${DV_NAME}|Domestic Violence|http`, 'i'));

      // Add sensitive listing to handout and inspect Review preview, Share text, and Print DOM.
      const dvForbidden = /24 hours|Cost:|Call for cost|eligibility|Anyone needing confidential support|Verified|Checked online|Not yet checked|Sample Safe Support Line|Domestic Violence|example\.org|https?:|\?list=/i;
      await page.locator(`#h-${DV_PUBLIC_ID}`).check();
      await page.locator('#handout-review').click();
      await page.locator('#review[open] #preview li h2').first().waitFor();
      await page.locator('#review-exit').waitFor({ state: 'visible' });
      const previewDom = await page.evaluate(() => {
        const el = document.getElementById('preview');
        return {
          h1: el.querySelector('h1')?.textContent || '',
          text: el.innerText,
          items: [...el.querySelectorAll('ol li')].map((li) => [
            li.querySelector('h2')?.textContent || '',
            ...[...li.querySelectorAll(':scope > p')].map((p) => p.textContent),
          ]),
          svgs: el.querySelectorAll('svg').length,
          hasSub: Boolean(el.querySelector('.sub')),
          hasFoot: Boolean(el.querySelector('.foot')),
          hasFootQr: Boolean(el.querySelector('.foot-qr')),
        };
      });
      assert.equal(previewDom.h1, 'Contacts');
      assert.deepEqual(previewDom.items, [['Contact 1', '(518) 555-0199']]);
      assert.equal(previewDom.svgs, 0);
      assert.equal(previewDom.hasSub, false);
      assert.equal(previewDom.hasFoot, false);
      assert.equal(previewDom.hasFootQr, false);
      assert.doesNotMatch(previewDom.text, dvForbidden);

      await page.locator('#handout-share').click();
      await page.waitForFunction(() => window.__copied.length >= 2);
      const sharedText = await page.evaluate(() => window.__copied[1]);
      assert.equal(sharedText, 'Contact 1\n(518) 555-0199');
      assert.doesNotMatch(sharedText, dvForbidden);

      await page.evaluate(() => {
        window.__printCapture = null;
        window.print = () => {
          const el = document.getElementById('handout');
          window.__printCapture = {
            title: document.title,
            h1: el.querySelector('h1')?.textContent || '',
            text: el.innerText,
            items: [...el.querySelectorAll('ol li')].map((li) => [
              li.querySelector('h2')?.textContent || '',
              ...[...li.querySelectorAll(':scope > p')].map((p) => p.textContent),
            ]),
            svgs: el.querySelectorAll('svg').length,
            hasSub: Boolean(el.querySelector('.sub')),
            hasFoot: Boolean(el.querySelector('.foot')),
            hasFootQr: Boolean(el.querySelector('.foot-qr')),
          };
          window.dispatchEvent(new Event('afterprint'));
        };
      });
      const titleBeforeSensitivePrint = await page.title();
      await page.locator('#handout-print').click();
      await page.waitForFunction(() => Boolean(window.__printCapture));
      const printed = await page.evaluate(() => window.__printCapture);
      assert.equal(printed.title, 'Contacts');
      assert.equal(await page.title(), titleBeforeSensitivePrint, 'sensitive afterprint must restore document.title');
      assert.equal(printed.h1, 'Contacts');
      assert.deepEqual(printed.items, [['Contact 1', '(518) 555-0199']]);
      assert.equal(printed.svgs, 0, 'Sensitive handout must never include QR SVGs');
      assert.equal(printed.hasSub, false);
      assert.equal(printed.hasFoot, false);
      assert.equal(printed.hasFootQr, false);
      assert.doesNotMatch(printed.text, dvForbidden);
      const qrLoaded = await page.evaluate(() =>
        performance.getEntriesByType('resource').some((r) => /\/js\/qr\.js\b/.test(r.name))
      );
      assert.equal(qrLoaded, false, 'Sensitive handout must never fetch /js/qr.js');

      collector.assertClean('dv-safety core');
    } finally {
      await context.close();
    }
  }

  // 2b. Sensitive search ("beat me") active while a non-sensitive listing (pantry) is
  //     selected: Share list gets neutral title/no URL/no QR, and browser beforeprint
  //     forces discreet Contact N + phone output.
  {
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      allowQuickExit: true,
    });
    try {
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.locator('#h-pantry').check();
      await page.locator('#q').fill('beat me');
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      await page.locator('#h-pantry').waitFor({ state: 'detached' });

      await page.evaluate(() => {
        window.__copied = [];
        Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: (text) => { window.__copied.push(String(text)); return Promise.resolve(); } },
          configurable: true,
        });
      });

      await page.locator('#handout-review').click();
      await page.locator('#review[open] #preview li h2').first().waitFor();
      const mixedPreview = await page.evaluate(() => {
        const el = document.getElementById('preview');
        return {
          h1: el.querySelector('h1')?.textContent || '',
          text: el.innerText,
          items: [...el.querySelectorAll('ol li')].map((li) => [
            li.querySelector('h2')?.textContent || '',
            ...[...li.querySelectorAll(':scope > p')].map((p) => p.textContent),
          ]),
          svgs: el.querySelectorAll('svg').length,
          hasSub: Boolean(el.querySelector('.sub')),
          hasFoot: Boolean(el.querySelector('.foot')),
          hasFootQr: Boolean(el.querySelector('.foot-qr')),
        };
      });
      assert.equal(mixedPreview.h1, 'Contacts');
      assert.deepEqual(mixedPreview.items, [[
        'Sample Pantry',
        'Phone: (518) 555-0101',
        'Address: 101 Sample St, Glens Falls, NY 12801',
        'Hours: Mon-Fri 9 AM-3 PM',
      ]]);
      assert.equal(mixedPreview.svgs, 0);
      assert.equal(mixedPreview.hasSub, false);
      assert.equal(mixedPreview.hasFoot, false);
      assert.equal(mixedPreview.hasFootQr, false);
      assert.doesNotMatch(mixedPreview.text, /Cost:|Who can get help:|Verified|Checked online|Not yet checked|example\.org|https?:|\?list=/i);

      await page.locator('#handout-share').click();
      await page.waitForFunction(() => window.__copied.length >= 1);
      const mixedShare = await page.evaluate(() => window.__copied[0]);
      assert.equal(
        mixedShare,
        'Sample Pantry\nPhone: (518) 555-0101\nAddress: 101 Sample St, Glens Falls, NY 12801\nHours: Mon-Fri 9 AM-3 PM',
      );
      assert.doesNotMatch(mixedShare, /Cost:|Who can get help:|Verified|Checked online|Not yet checked|example\.org|https?:|\?list=/i);

      // Browser beforeprint while #review is OPEN under sensitive search must also force discreet Contact N + phone.
      const titleBeforeOpenBp = await page.title();
      await page.evaluate(() => { window.dispatchEvent(new Event('beforeprint')); });
      const openBp = await page.evaluate(() => {
        const el = document.getElementById('handout');
        return {
          printClass: document.body.classList.contains('print-handout'),
          title: document.title,
          h1: el.querySelector('h1')?.textContent || '',
          items: [...el.querySelectorAll('ol li')].map((li) => [
            li.querySelector('h2')?.textContent || '',
            ...[...li.querySelectorAll(':scope > p')].map((p) => p.textContent),
          ]),
          svgs: el.querySelectorAll('svg').length,
        };
      });
      assert.equal(openBp.printClass, true);
      assert.equal(openBp.title, 'Contacts');
      assert.equal(openBp.h1, 'Contacts');
      assert.equal(openBp.svgs, 0);
      assert.deepEqual(openBp.items, [['Contact 1', '(518) 555-0101']]);
      await page.evaluate(() => { window.dispatchEvent(new Event('afterprint')); });
      assert.equal(await page.title(), titleBeforeOpenBp, 'open-dialog afterprint must restore document.title');
      assert.equal(await page.evaluate(() => document.body.classList.contains('print-handout')), false);

      await page.locator('#review-close').click();
      await page.locator('#review[open]').waitFor({ state: 'detached' });

      const titleBeforeClosedBp = await page.title();
      await page.evaluate(() => { window.dispatchEvent(new Event('beforeprint')); });
      const bp = await page.evaluate(() => {
        const el = document.getElementById('handout');
        return {
          printClass: document.body.classList.contains('print-handout'),
          title: document.title,
          h1: el.querySelector('h1')?.textContent || '',
          text: el.innerText,
          items: [...el.querySelectorAll('ol li')].map((li) => [
            li.querySelector('h2')?.textContent || '',
            ...[...li.querySelectorAll(':scope > p')].map((p) => p.textContent),
          ]),
          svgs: el.querySelectorAll('svg').length,
          hasSub: Boolean(el.querySelector('.sub')),
          hasFoot: Boolean(el.querySelector('.foot')),
          hasFootQr: Boolean(el.querySelector('.foot-qr')),
        };
      });
      assert.equal(bp.printClass, true);
      assert.equal(bp.title, 'Contacts');
      assert.equal(bp.h1, 'Contacts');
      assert.equal(bp.svgs, 0);
      assert.equal(bp.hasSub, false);
      assert.equal(bp.hasFoot, false);
      assert.equal(bp.hasFootQr, false);
      assert.deepEqual(bp.items, [['Contact 1', DV_PHONE], ['Contact 2', '988']]);
      assert.doesNotMatch(
        bp.text,
        /24 hours|Mon-Fri|101 Sample St|Sample Pantry|Sample 988 Hotline|Cost:|Call for cost|eligibility|Verified|Checked online|Not yet checked|Sample Safe Support Line|Domestic Violence|Crisis Help|example\.org|https?:|\?list=/i,
      );
      await page.evaluate(() => { window.dispatchEvent(new Event('afterprint')); });
      assert.equal(await page.title(), titleBeforeClosedBp, 'closed-dialog afterprint must restore document.title');
      assert.equal(await page.evaluate(() => document.body.classList.contains('print-handout')), false);
      const mixedQrLoaded = await page.evaluate(() =>
        performance.getEntriesByType('resource').some((r) => /\/js\/qr\.js\b/.test(r.name))
      );
      assert.equal(mixedQrLoaded, false, 'Sensitive-search handout flow must never fetch /js/qr.js');

      collector.assertClean('dv-safety sensitive search with non-sensitive handout');
    } finally {
      await context.close();
    }
  }

  // 3. Quick Exit button click -> intercepted weather.gov + clears public sessionStorage.
  {
    let exitHits = 0;
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      allowQuickExit: true,
      onQuickExit: () => { exitHits++; },
    });
    try {
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.locator('#h-pantry').check();
      await page.evaluate(() => {
        sessionStorage.setItem('last-list', '/?county=Warren');
        sessionStorage.setItem('from-list', '/?county=Warren');
      });
      await page.locator('#q').fill('beat me');
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      await page.locator('#quick-exit').click();
      await page.waitForURL(EXIT_URL);
      assert.ok(exitHits >= 1, 'Quick Exit button did not navigate to intercepted weather.gov');
      // Return to a neutral static page on base in the same tab to verify base sessionStorage was cleared.
      await page.goto('/about', { waitUntil: 'networkidle' });
      assert.deepEqual(await readPublicStorage(page), { handout: null, lastList: null, fromList: null });
      collector.assertClean('dv-safety quick-exit click');
    } finally {
      await context.close();
    }
  }

  // 4. Escape x2 from #q -> intercepted weather.gov + clears public sessionStorage.
  {
    let exitHits = 0;
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      allowQuickExit: true,
      onQuickExit: () => { exitHits++; },
    });
    try {
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.locator('#h-pantry').check();
      await page.evaluate(() => {
        sessionStorage.setItem('last-list', '/?county=Warren');
        sessionStorage.setItem('from-list', '/?county=Warren');
      });
      await page.locator('#q').fill('beat me');
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      await page.locator('#q').focus();
      await page.keyboard.press('Escape');
      await delay(100);
      await page.keyboard.press('Escape');
      await page.waitForURL(EXIT_URL);
      assert.ok(exitHits >= 1, 'Escape x2 from #q did not trigger Quick Exit');
      await page.goto('/about', { waitUntil: 'networkidle' });
      assert.deepEqual(await readPublicStorage(page), { handout: null, lastList: null, fromList: null });
      collector.assertClean('dv-safety escape from #q');
    } finally {
      await context.close();
    }
  }

  // 5. Escape x2 inside open <dialog id="review"> -> intercepted weather.gov + clears public sessionStorage.
  {
    let exitHits = 0;
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      allowQuickExit: true,
      onQuickExit: () => { exitHits++; },
    });
    try {
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.locator(`#h-${DV_PUBLIC_ID}`).check();
      await page.evaluate(() => {
        sessionStorage.setItem('last-list', '/');
        sessionStorage.setItem('from-list', '/');
      });
      await page.locator('#handout-review').click();
      await page.locator('#review[open] #review-exit').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await delay(100);
      await page.keyboard.press('Escape');
      await page.waitForURL(EXIT_URL);
      assert.ok(exitHits >= 1, 'Escape x2 inside open Review dialog did not trigger Quick Exit');
      await page.goto('/about', { waitUntil: 'networkidle' });
      assert.deepEqual(await readPublicStorage(page), { handout: null, lastList: null, fromList: null });
      collector.assertClean('dv-safety escape from review dialog');
    } finally {
      await context.close();
    }
  }

  // 6. /emergency auto-activates #quick-exit, and "Remove saved directory data" on
  //    /learn#use-this-site-safely keeps confirmation status visible without collapsing the answer.
  {
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      allowQuickExit: true,
    });
    try {
      await page.goto('/emergency', { waitUntil: 'networkidle' });
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#quick-exit').getAttribute('href'), EXIT_URL);

      // Seed handout storage on /, then clear via /learn#use-this-site-safely.
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.locator('#h-pantry').check();
      await page.goto('/learn#use-this-site-safely', { waitUntil: 'networkidle' });
      await page.locator('details#use-this-site-safely[open]').waitFor({ state: 'visible' });
      const forgetBtn = page.locator('#use-this-site-safely .forget-device button');
      await forgetBtn.click();
      const status = page.locator('#use-this-site-safely .forget-device p[role="status"]');
      await status.filter({ hasText: /Finished removing saved directory data/ }).waitFor({ state: 'visible' });
      assert.equal(
        await page.locator('details#use-this-site-safely[open]').count(),
        1,
        '#use-this-site-safely collapsed while displaying its confirmation status',
      );
      assert.equal(await status.isVisible(), true);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('handout-ids')), null);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('sadk-skip-sw')), '1');
      collector.assertClean('dv-safety emergency and forget-device');
    } finally {
      await context.close();
    }
  }
}
