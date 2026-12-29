// Mobile viewport (320x568 and 390x844), zero horizontal overflow, first-screen
// search placement, >=44px tap targets, and non-overlapping #quick-exit & #handout-bar.
import assert from 'node:assert/strict';
import { newGuardedContext } from './helpers.mjs';

const VIEWPORTS = [
  { width: 320, height: 568, label: '320x568' },
  { width: 390, height: 844, label: '390x844' },
];

const PUBLIC_PAGES = [
  ['/', '#h-pantry'],
  ['/learn', '#learn-list details'],
  ['/needs', '#gaps-list .gap'],
  ['/help', '#help-list article'],
  ['/request', '#request-form'],
  ['/emergency', '.crisis a[href="tel:988"]'],
  ['/about', 'main h1'],
  ['/terms', 'main h1'],
];

const ADMIN_PAGES = [
  ['/admin/#/listings', '.badge.questions-link'],
  ['/admin/#/edit/pantry', 'form.listing-form button.save'],
  ['/admin/#/recheck', '.call-sheet-panel'],
  ['/admin/#/automation/discoveries', 'form.automation-card'],
];

async function assertNoHorizontalOverflow(page, label) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    scrollWidth <= innerWidth,
    `${label}: horizontal overflow detected (scrollWidth=${scrollWidth} > innerWidth=${innerWidth})`,
  );
}

async function assertMinTapHeight(page, selector, label, { required = true, minHeight = 44 } = {}) {
  const metrics = await page.evaluate(({ sel }) => {
    const out = [];
    for (const el of document.querySelectorAll(sel)) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      out.push({
        text: (el.textContent || '').trim().slice(0, 40),
        height: Math.round(rect.height * 10) / 10,
      });
    }
    return out;
  }, { sel: selector });
  if (required) {
    assert.ok(metrics.length > 0, `${label}: expected visible elements matching ${selector}`);
  }
  for (const m of metrics) {
    assert.ok(
      m.height >= minHeight - 0.5,
      `${label}: tap target "${m.text}" (${selector}) height ${m.height}px < ${minHeight}px`,
    );
  }
}

export async function runPublicMobileA11yTests(browser, base) {
  for (const vp of VIEWPORTS) {
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      viewport: { width: vp.width, height: vp.height },
      allowQuickExit: true,
    });
    try {
      for (const [path, selector] of PUBLIC_PAGES) {
        const res = await page.goto(path, { waitUntil: 'networkidle' });
        assert.equal(res?.status(), 200, `${vp.label} ${path}`);
        await page.locator(selector).first().waitFor({ state: 'visible' });
        await assertNoHorizontalOverflow(page, `${vp.label} ${path}`);
        if (path === '/emergency') {
          await assertMinTapHeight(page, '.emergency .card a, .emergency > p a', `${vp.label} /emergency`);
        }
      }

      // Directory interactive checks: #q above fold at 320px, tap targets, and non-overlapping bars.
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.locator('#h-pantry').waitFor({ state: 'visible' });

      if (vp.width === 320) {
        await page.evaluate(() => window.scrollTo(0, 0));
        const qTop = await page.evaluate(() => document.getElementById('q').getBoundingClientRect().top);
        assert.ok(qTop >= 0 && qTop < 568, `320x568: #q top edge (${qTop}px) must fit within first screen (< 568px)`);
      }

      await assertMinTapHeight(page, '.crisis a', `${vp.label} /`);
      await assertMinTapHeight(page, '.choice-btn', `${vp.label} /`);
      await assertMinTapHeight(page, '.card .actions button', `${vp.label} /`);

      // Activate a topic filter so .active-chip is rendered and measured.
      await page.locator('.starting-choices button[data-start="food"]').click();
      await page.locator('#result-clear .active-chip').first().waitFor({ state: 'visible' });
      await assertMinTapHeight(page, '.active-chip', `${vp.label} /`);
      await assertNoHorizontalOverflow(page, `${vp.label} / with active chip`);

      // Clear filter, check a listing so #handout-bar shows, and trigger #quick-exit via "beat me".
      await page.locator('#result-clear .active-chip').first().click();
      await page.locator('#h-pantry').check();
      await page.locator('#handout-bar').waitFor({ state: 'visible' });
      await assertMinTapHeight(page, '#handout-bar button', `${vp.label} /`);

      // Open #review with a checked listing and verify zero overflow and >=44px tap targets across layouts.
      await page.locator('#handout-review').click();
      await page.locator('#review[open] #preview li h2').first().waitFor({ state: 'visible' });
      for (const layout of ['standard', 'compact', 'large', 'discreet']) {
        await page.locator('#handout-layout').selectOption(layout);
        await assertNoHorizontalOverflow(page, `${vp.label} / #review (${layout})`);
      }
      await page.locator('#handout-layout').selectOption('standard');
      await assertMinTapHeight(page, '#review-close', `${vp.label} / #review`);
      await assertMinTapHeight(page, '#handout-layout', `${vp.label} / #review`);
      await assertMinTapHeight(page, '#preview .review-actions button', `${vp.label} / #review`);
      await assertMinTapHeight(page, '#handout-print', `${vp.label} / #review`);
      await assertMinTapHeight(page, '#handout-share', `${vp.label} / #review`);
      await page.locator('#review-close').click();
      await page.locator('#review[open]').waitFor({ state: 'detached' });

      await page.locator('#q').fill('beat me');
      await page.locator('#quick-exit').waitFor({ state: 'visible' });
      await page.locator('#search-alert a[href^="tel:"]').first().waitFor({ state: 'visible' });
      await assertMinTapHeight(page, '#search-alert a[href^="tel:"]', `${vp.label} / urgent hotlines`);
      await assertMinTapHeight(page, '#quick-exit', `${vp.label} /`);
      await assertNoHorizontalOverflow(page, `${vp.label} / with quick-exit + handout-bar`);

      // Verify #quick-exit and #handout-bar bounding boxes do not overlap when both visible.
      const boxes = await page.evaluate(() => {
        window.scrollTo(0, 0);
        const qe = document.getElementById('quick-exit').getBoundingClientRect();
        const hb = document.getElementById('handout-bar').getBoundingClientRect();
        return {
          qe: { top: qe.top, bottom: qe.bottom, left: qe.left, right: qe.right, height: qe.height },
          hb: { top: hb.top, bottom: hb.bottom, left: hb.left, right: hb.right, height: hb.height },
        };
      });
      assert.ok(boxes.qe.height > 0 && boxes.hb.height > 0, `${vp.label}: both #quick-exit and #handout-bar must be visible`);
      const overlaps = !(
        boxes.qe.right <= boxes.hb.left ||
        boxes.qe.left >= boxes.hb.right ||
        boxes.qe.bottom <= boxes.hb.top ||
        boxes.qe.top >= boxes.hb.bottom
      );
      assert.equal(
        overlaps,
        false,
        `${vp.label}: #quick-exit (${JSON.stringify(boxes.qe)}) overlaps #handout-bar (${JSON.stringify(boxes.hb)})`,
      );

      collector.assertClean(`mobile-a11y public ${vp.label}`);
    } finally {
      await context.close();
    }
  }
}

export async function runAdminMobileA11yTests(browser, base) {
  for (const vp of VIEWPORTS) {
    const { context, page, collector } = await newGuardedContext(browser, base, {
      serviceWorkers: 'block',
      viewport: { width: vp.width, height: vp.height },
      allowAdminWrites: true,
    });
    try {
      for (const [path, selector] of ADMIN_PAGES) {
        await page.goto(path, { waitUntil: 'networkidle' });
        await page.locator('#main .loading').waitFor({ state: 'detached' });
        await page.locator(selector).first().waitFor({ state: 'visible' });
        await page.locator('#health .health-summary').waitFor({ state: 'visible' });
        await assertNoHorizontalOverflow(page, `${vp.label} ${path}`);

        // Whole <main> container must never show a focus outline halo on route load.
        const mainOutline = await page.evaluate(() => {
          const s = getComputedStyle(document.getElementById('main'));
          return { outlineStyle: s.outlineStyle, boxShadow: s.boxShadow };
        });
        assert.equal(mainOutline.outlineStyle, 'none', `${vp.label} ${path}: <main> drew visible focus outline`);
        assert.equal(mainOutline.boxShadow, 'none', `${vp.label} ${path}: <main> drew visible focus halo`);

        // Collapsed #health keeps <main> visible above the fold on mobile, with >=44px summary & links.
        const mainTop = await page.evaluate(() => document.getElementById('main').getBoundingClientRect().top);
        assert.ok(mainTop < vp.height - 60, `${vp.label} ${path}: <main> top (${mainTop}px) pushed off first screen (${vp.height}px)`);
        await assertMinTapHeight(page, '#health .health-summary', `${vp.label} ${path}`);
        await page.locator('#health .health-summary').click();
        await page.locator('#health a').first().waitFor({ state: 'visible' });
        await assertMinTapHeight(page, '#health a', `${vp.label} ${path}`);
        await page.locator('#health .health-summary').click();

        await assertMinTapHeight(page, '.nav a, .nav-util a', `${vp.label} ${path}`);
        await assertMinTapHeight(page, 'main button, main a.button', `${vp.label} ${path}`);
        if (path === '/admin/#/listings') {
          await assertMinTapHeight(page, '.badge.questions-link', `${vp.label} ${path}`);
        }
        if (path === '/admin/#/edit/pantry') {
          await assertMinTapHeight(page, '.back-link a', `${vp.label} ${path}`);
        }
        if (path === '/admin/#/automation/discoveries') {
          await assertMinTapHeight(page, '.pills a', `${vp.label} ${path}`);
        }
      }

      collector.assertClean(`mobile-a11y admin ${vp.label}`);
    } finally {
      await context.close();
    }
  }
}
