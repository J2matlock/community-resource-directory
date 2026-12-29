// Public directory core E2E assertions, static pages, handout & print DOM,
// unauthenticated admin refusal, and keyboard/focus management.
import assert from 'node:assert/strict';
import { newGuardedContext } from './helpers.mjs';

export async function runPublicCoreTests(browser, base) {
  const { context, page, collector } = await newGuardedContext(browser, base, {
    serviceWorkers: 'block',
  });
  try {
    async function visit(path, selector, expectedPath = path) {
      const res = await page.goto(path, { waitUntil: 'networkidle' });
      assert.equal(res?.status(), 200, path);
      assert.equal(new URL(page.url()).pathname, expectedPath);
      collector.assertClean(path);
      await page.locator(selector).first().waitFor();
    }

    await visit('/', '#h-pantry');

    // Keyboard Tab order: first Tab hits #skip-main ("Skip to search"), activating it moves focus to #q.
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'skip-main');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'q');

    const cards = page.locator('#results article');
    assert.equal(await cards.count(), 4);

    // "Ways to get help" access filters are removed; topic & hours filters + active chip focus restore work.
    assert.equal(await page.locator('.access-filters, [data-access]').count(), 0);

    const foodBtn = page.locator('.starting-choices button[data-start="food"]');
    assert.equal(await foodBtn.getAttribute('aria-pressed'), 'false');
    await foodBtn.click();
    await cards.nth(1).waitFor({ state: 'detached' });
    assert.equal(await foodBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await cards.count(), 1);
    assert.ok(await cards.locator('#h-pantry').isVisible());
    // Removing an active filter chip must move keyboard focus to #result-status.
    const chip = page.locator('#result-clear .active-chip[data-remove-filter="start"]');
    await chip.waitFor({ state: 'visible' });
    await chip.click();
    await cards.nth(3).waitFor();
    assert.equal(await foodBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'result-status');

    // Evening / 24-hour filter inside More filters filters to 24-hour crisis listings.
    await page.locator('#filters > summary').click();
    const afterHours = page.locator('#after-hours');
    await afterHours.click();
    await page.locator('#h-pantry').waitFor({ state: 'detached' });
    assert.equal(await afterHours.getAttribute('aria-pressed'), 'true');
    assert.ok(await cards.locator('#h-crisis').isVisible());
    await afterHours.click();
    await cards.nth(3).waitFor();
    assert.equal(await afterHours.getAttribute('aria-pressed'), 'false');

    // Search + crisis notes (supporting both #search-alert and #search-note).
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
      await page.waitForFunction(() => {
        const notes = [...document.querySelectorAll('#search-alert, #search-note')];
        return notes.length > 0 && notes.every((el) => el.hidden || el.textContent.trim() === '');
      });
      await search.fill(phrase);
      await page.locator('#search-alert, #search-note').filter({ hasText: /988/ }).first().waitFor({ state: 'visible' });
    }
    await search.fill('');
    await cards.nth(3).waitFor();

    // Handout review dialog: reorder, print DOM capture, remove, and focus management.
    await page.locator('#h-pantry').check();
    await page.locator('#h-dental').check();
    await page.locator('#handout-review').click();
    await page.locator('#review[open] #preview li h2').first().waitFor();
    assert.deepEqual(await page.locator('#preview li h2').allTextContents(), ['Sample Pantry', 'Sample Dental']);

    // Reorder first item down and verify focus lands on its heading inside #preview.
    await page.locator('#preview li').first().getByRole('button', { name: /Move down/ }).click();
    await page.waitForFunction(() => {
      const titles = [...document.querySelectorAll('#preview li h2')].map((el) => el.textContent);
      return titles[0] === 'Sample Dental' && titles[1] === 'Sample Pantry';
    });
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H2');

    // Remove second item inside dialog, then close dialog and verify focus restores to #handout-review.
    await page.locator('#preview li').nth(1).getByRole('button', { name: /Remove/ }).click();
    await page.waitForFunction(() => document.querySelectorAll('#preview li').length === 1);
    assert.deepEqual(await page.locator('#preview li h2').allTextContents(), ['Sample Dental']);
    await page.locator('#review-close').click();
    await page.locator('#review[open]').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'handout-review');

    // Re-add pantry and crisis, then verify trimmed preview, Share list, Print handout,
    // all four layouts, QR presence, and browser beforeprint from an open #review dialog.
    await page.locator('#h-pantry').check();
    await page.locator('#h-crisis').check();

    const expectedTrimmed = [
      [
        'Sample Dental',
        'Phone: (518) 555-0102',
        'Address: 202 Sample Ave, Hudson Falls, NY 12839',
        'Hours: Tue-Thu 8 AM-4 PM',
      ],
      [
        'Sample Pantry',
        'Phone: (518) 555-0101',
        'Address: 101 Sample St, Glens Falls, NY 12801',
        'Hours: Mon-Fri 9 AM-3 PM',
      ],
      [
        'Sample 988 Hotline',
        'Phone: 988',
        'Hours: 24 hours',
      ],
    ];
    const expectedDiscreet = [
      ['Contact 1', '(518) 555-0102'],
      ['Contact 2', '(518) 555-0101'],
      ['Contact 3', '988'],
    ];
    const forbiddenHandout = /Cost:|Who can get help:|Verified|Checked online|Not yet checked|example\.org/i;
    const forbiddenDiscreet = /Sample Dental|Sample Pantry|Sample 988|202 Sample Ave|101 Sample St|Tue-Thu|Mon-Fri|24 hours|Phone:|Address:|Hours:|Cost:|Who can get help:|Verified|Checked online|Not yet checked|example\.org|https?:|\?list=/i;

    async function readHandoutDom(selector) {
      return page.evaluate((sel) => {
        const root = document.querySelector(sel);
        const items = [...root.querySelectorAll('ol li')].map((li) => [
          li.querySelector('h2')?.textContent || '',
          ...[...li.querySelectorAll(':scope > p')].map((p) => p.textContent),
        ]);
        return {
          title: document.title,
          h1: root.querySelector('h1')?.textContent || '',
          text: root.innerText,
          items,
          svgs: root.querySelectorAll('svg').length,
          hasSub: Boolean(root.querySelector('.sub')),
          hasFoot: Boolean(root.querySelector('.foot')),
          hasFootQr: Boolean(root.querySelector('.foot-qr')),
        };
      }, selector);
    }

    await page.evaluate(() => {
      window.__savedShareDesc = Object.getOwnPropertyDescriptor(navigator, 'share');
      window.__savedClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      window.__savedPrint = window.print;
      window.__copied = [];
      window.__printCapture = null;
      Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: (text) => { window.__copied.push(String(text)); return Promise.resolve(); } },
        configurable: true,
      });
      window.print = () => {
        const el = document.getElementById('handout');
        const items = [...el.querySelectorAll('ol li')].map((li) => [
          li.querySelector('h2')?.textContent || '',
          ...[...li.querySelectorAll(':scope > p')].map((p) => p.textContent),
        ]);
        window.__printCapture = {
          title: document.title,
          h1: el.querySelector('h1')?.textContent || '',
          text: el.innerText,
          items,
          svgs: el.querySelectorAll('svg').length,
          hasSub: Boolean(el.querySelector('.sub')),
          hasFoot: Boolean(el.querySelector('.foot')),
          hasFootQr: Boolean(el.querySelector('.foot-qr')),
        };
        window.dispatchEvent(new Event('afterprint'));
      };
    });

    try {
      const expectedShareUrl = `${base}/?list=dental,pantry,crisis`;
      const expectedShareBody = expectedTrimmed.map((lines) => lines.join('\n')).join('\n\n');
      let shareCount = 0;

      for (const layout of ['standard', 'compact', 'large']) {
        await page.locator('#handout-review').click();
        await page.locator('#review[open] #preview li h2').nth(2).waitFor();
        await page.locator('#handout-layout').selectOption(layout);

        const previewDom = await readHandoutDom('#preview');
        assert.equal(previewDom.h1, 'Local resources', `${layout} preview h1`);
        assert.deepEqual(previewDom.items, expectedTrimmed, `${layout} preview items`);
        assert.doesNotMatch(previewDom.text, forbiddenHandout, `${layout} preview extra fields`);

        shareCount++;
        await page.locator('#handout-share').click();
        await page.waitForFunction((n) => window.__copied.length >= n, shareCount);
        const sharedText = await page.evaluate((i) => window.__copied[i], shareCount - 1);
        assert.equal(sharedText, `${expectedShareBody}\n${expectedShareUrl}`, `${layout} share text`);
        const shareBodyOnly = sharedText.slice(0, sharedText.lastIndexOf('\n'));
        assert.doesNotMatch(shareBodyOnly, forbiddenHandout, `${layout} share body extra fields`);

        if (layout === 'standard') {
          // Verify browser beforeprint from an open #review dialog builds trimmed print DOM with QR SVGs.
          await page.waitForFunction(() => Boolean(window.QR));
          await page.evaluate(() => { window.dispatchEvent(new Event('beforeprint')); });
          const hasPrintClass = await page.evaluate(() => document.body.classList.contains('print-handout'));
          assert.equal(hasPrintClass, true, 'beforeprint from open #review should add .print-handout');
          const beforePrintDom = await readHandoutDom('#handout');
          assert.equal(beforePrintDom.h1, 'Local resources', 'beforeprint h1');
          assert.deepEqual(beforePrintDom.items, expectedTrimmed, 'beforeprint items');
          assert.ok(beforePrintDom.svgs > 0, 'standard beforeprint should include QR SVGs');
          assert.doesNotMatch(beforePrintDom.text, forbiddenHandout, 'beforeprint extra fields');
          await page.evaluate(() => { window.dispatchEvent(new Event('afterprint')); });
          assert.equal(await page.evaluate(() => document.body.classList.contains('print-handout')), false);
          assert.equal(await page.locator('#handout li').count(), 0);
        }

        await page.evaluate(() => { window.__printCapture = null; });
        await page.locator('#handout-print').click();
        await page.waitForFunction(() => Boolean(window.__printCapture));
        const printed = await page.evaluate(() => window.__printCapture);
        assert.equal(printed.h1, 'Local resources', `${layout} print h1`);
        assert.deepEqual(printed.items, expectedTrimmed, `${layout} print items`);
        assert.doesNotMatch(printed.text, forbiddenHandout, `${layout} print extra fields`);
        assert.equal(printed.hasSub, true, `${layout} print .sub`);
        assert.equal(printed.hasFoot, true, `${layout} print .foot`);
        if (layout === 'compact') {
          assert.equal(printed.svgs, 0, 'compact print must omit QR SVGs');
          assert.equal(printed.hasFootQr, false, 'compact print must omit .foot-qr');
        } else {
          assert.ok(printed.svgs > 0, `${layout} print should include QR SVGs`);
          assert.equal(printed.hasFootQr, true, `${layout} print .foot-qr`);
        }
      }

      // Discreet layout on non-sensitive listings emits ONLY Contact N + phone.
      await page.locator('#handout-review').click();
      await page.locator('#review[open] #preview li h2').nth(2).waitFor();
      await page.locator('#handout-layout').selectOption('discreet');

      const discreetPreview = await readHandoutDom('#preview');
      assert.equal(discreetPreview.h1, 'Contacts', 'discreet preview h1');
      assert.deepEqual(discreetPreview.items, expectedDiscreet, 'discreet preview items');
      assert.equal(discreetPreview.svgs, 0, 'discreet preview svgs');
      assert.equal(discreetPreview.hasSub, false, 'discreet preview .sub');
      assert.equal(discreetPreview.hasFoot, false, 'discreet preview .foot');
      assert.equal(discreetPreview.hasFootQr, false, 'discreet preview .foot-qr');
      assert.doesNotMatch(discreetPreview.text, forbiddenDiscreet, 'discreet preview leaked fields');

      shareCount++;
      await page.locator('#handout-share').click();
      await page.waitForFunction((n) => window.__copied.length >= n, shareCount);
      const discreetShare = await page.evaluate((i) => window.__copied[i], shareCount - 1);
      assert.equal(
        discreetShare,
        'Contact 1\n(518) 555-0102\n\nContact 2\n(518) 555-0101\n\nContact 3\n988',
        'discreet share text',
      );
      assert.doesNotMatch(discreetShare, forbiddenDiscreet, 'discreet share leaked fields');

      const titleBeforeDiscreet = await page.title();
      await page.evaluate(() => { window.__printCapture = null; });
      await page.locator('#handout-print').click();
      await page.waitForFunction(() => Boolean(window.__printCapture));
      const discreetPrinted = await page.evaluate(() => window.__printCapture);
      assert.equal(discreetPrinted.title, 'Contacts', 'discreet print title');
      assert.equal(await page.title(), titleBeforeDiscreet, 'discreet afterprint must restore document.title');
      assert.equal(discreetPrinted.h1, 'Contacts', 'discreet print h1');
      assert.deepEqual(discreetPrinted.items, expectedDiscreet, 'discreet print items');
      assert.equal(discreetPrinted.svgs, 0, 'discreet print svgs');
      assert.equal(discreetPrinted.hasSub, false, 'discreet print .sub');
      assert.equal(discreetPrinted.hasFoot, false, 'discreet print .foot');
      assert.equal(discreetPrinted.hasFootQr, false, 'discreet print .foot-qr');
      assert.doesNotMatch(discreetPrinted.text, forbiddenDiscreet, 'discreet print leaked fields');
    } finally {
      await page.evaluate(() => {
        if (window.__savedShareDesc) Object.defineProperty(navigator, 'share', window.__savedShareDesc);
        else delete navigator.share;
        if (window.__savedClipboardDesc) Object.defineProperty(navigator, 'clipboard', window.__savedClipboardDesc);
        else delete navigator.clipboard;
        if (window.__savedPrint) window.print = window.__savedPrint;
        delete window.__savedShareDesc;
        delete window.__savedClipboardDesc;
        delete window.__savedPrint;
        delete window.__copied;
        delete window.__printCapture;
      });
    }

    // Removing the last remaining item(s) closes dialog and focuses #result-status cleanly.
    await page.locator('#handout-review').click();
    await page.locator('#review[open] #preview li').first().waitFor();
    await page.locator('#preview li').first().getByRole('button', { name: /Remove/ }).click();
    await page.waitForFunction(() => document.querySelectorAll('#preview li').length === 2);
    await page.locator('#preview li').first().getByRole('button', { name: /Remove/ }).click();
    await page.waitForFunction(() => document.querySelectorAll('#preview li').length === 1);
    await page.locator('#preview li').first().getByRole('button', { name: /Remove/ }).click();
    await page.locator('#review[open]').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'result-status');

    // Remaining public pages + Learn hash deep-link opening <details> and focusing <summary>.
    await visit('/flyer', '#print-flyer');
    await page.locator('[data-qr="main"] svg').waitFor();
    await visit('/learn', '#learn-list details');
    await visit('/needs', '#gaps-list .gap');
    await visit('/learn#medicaid-basics', 'details#medicaid-basics[open]', '/learn');
    assert.equal(
      await page.evaluate(() => document.activeElement === document.querySelector('#medicaid-basics > summary')),
      true,
      '/learn#medicaid-basics should focus the opened answer summary',
    );
    await visit('/help', '#help-list article');
    await visit('/about', 'main h1');
    await visit('/request', '#request-form');
    await visit('/emergency', '.crisis a[href="tel:988"]');

    // Unauthenticated admin API must be refused and never leak private or seeded records.
    const denied = await page.request.get('/api/admin/listings', { maxRedirects: 0 });
    assert.ok([401, 403].includes(denied.status()), 'Unauthenticated admin request was not refused');
    assert.doesNotMatch(await denied.text(), /"listings"|private_notes|Internal fixture|Sample Pantry/);

    // Public API must never leak Internal fixtures, private_notes, or raw sensitive slugs.
    const pubRes = await page.request.get('/api/listings');
    assert.equal(pubRes.status(), 200);
    const pubText = await pubRes.text();
    assert.doesNotMatch(pubText, /private_notes|Internal fixture|"hidden"|sample-dv-hotline/);

    collector.assertClean('public-core');
  } finally {
    await context.close();
  }
}
