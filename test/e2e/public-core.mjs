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

    // Re-add pantry and verify Print handout builds the selected cards cleanly.
    await page.locator('#h-pantry').check();
    await page.locator('#handout-review').click();
    await page.locator('#review[open] #preview li h2').nth(1).waitFor();
    await page.evaluate(() => {
      window.printed = null;
      window.print = () => {
        window.printed = [...document.querySelectorAll('#handout li h2')].map((el) => el.textContent);
        window.dispatchEvent(new Event('afterprint'));
      };
    });
    await page.locator('#handout-print').click();
    await page.waitForFunction(() => Array.isArray(window.printed));
    assert.deepEqual((await page.evaluate(() => window.printed)).sort(), ['Sample Dental', 'Sample Pantry']);

    // Removing the last remaining item(s) closes dialog and focuses #result-status cleanly.
    await page.locator('#handout-review').click();
    await page.locator('#review[open] #preview li').first().waitFor();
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
