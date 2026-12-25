// Admin E2E workflows against the disposable local-dev admin server (Phase B).
// Covers: (1) 409 conflict & draft recovery + history diff, (2) reload draft recovery,
// discard & Rule-1 SSN 422 keeping drafts paused, (3) Call Session Mode with office
// grouping, report disposition, review answer, skip/return & callback, (4) Review queue
// filters/answer/defer/reopen/409/inline Keep open, (5) Automation bundle import,
// idempotent re-import, owner-conflict override & rich Discovery pre-fill, (6) Site
// Notice & Emergency Pause toggle with focus restore and 503/200 verification.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { adminFetch, newGuardedContext, todayInZone } from './helpers.mjs';

async function goAdmin(page, hash, readyLocator) {
  await page.goto(`/admin/${hash}`);
  await page.locator('#main .loading').waitFor({ state: 'detached' });
  if (readyLocator) await readyLocator.first().waitFor({ state: 'visible' });
}

export async function runAdminWorkflowTests(browser, base) {
  let expectHttpError = false;
  const { context, page, collector } = await newGuardedContext(browser, base, {
    serviceWorkers: 'block',
    allowAdminWrites: true,
    allowConsole: (text) => expectHttpError && /status of (409|422)\b/i.test(text),
  });

  let pausedByTest = false;
  try {
    const region = await adminFetch(base, '/api/admin/region');
    assert.equal(region.status, 200);
    const counties = region.data.counties || ['Regional'];
    const today = todayInZone(region.data.timezone || 'America/New_York');
    const nonRegional = counties.filter((c) => c !== 'Regional');
    const primaryCounty = nonRegional[0] || 'Regional';
    const multiCounties = nonRegional.length >= 2 ? nonRegional.slice(0, 2) : [primaryCounty];

    // -----------------------------------------------------------------------
    // 1. Edit + out-of-band PATCH (Origin: base) -> 409 -> Load latest ->
    //    draft recovery (section.draft-offer) -> re-save & history diff
    // -----------------------------------------------------------------------
    await goAdmin(page, '#/edit/pantry', page.locator('form.listing-form'));
    const pantryBefore = await adminFetch(base, '/api/admin/listings/pantry');
    assert.equal(pantryBefore.status, 200);

    await page.locator('#f-description').fill('Updated pantry description from browser tab.');
    await page.waitForFunction(() => Boolean(sessionStorage.getItem('draft:pantry')));

    const oobPatch = await adminFetch(base, '/api/admin/listings/pantry', {
      method: 'PATCH',
      body: {
        expected_version: pantryBefore.data.listing.version,
        expected_updated_at: pantryBefore.data.listing.updated_at,
        eligibility: 'Updated out of band in another tab.',
      },
    });
    assert.equal(oobPatch.status, 200);

    expectHttpError = true;
    await page.locator('form.listing-form button.save').click();
    const conflictSummary = page.locator('form.listing-form .summary[role="alert"]');
    await conflictSummary.filter({ hasText: /saved somewhere else/i }).waitFor({ state: 'visible' });
    expectHttpError = false;

    await conflictSummary.getByRole('button', { name: 'Load the latest version' }).click();
    const draftOffer = page.locator('section.draft-offer');
    await draftOffer.waitFor({ state: 'visible' });
    assert.equal(await page.locator('#f-eligibility').inputValue(), 'Updated out of band in another tab.');

    await draftOffer.getByRole('button', { name: 'Put my changes back' }).click();
    await draftOffer.waitFor({ state: 'detached' });
    assert.equal(await page.locator('#f-description').inputValue(), 'Updated pantry description from browser tab.');
    assert.equal(await page.locator('#f-eligibility').inputValue(), 'Updated out of band in another tab.');

    await page.locator('form.listing-form button.save').click();
    await page.locator('ol.history-list').filter({ hasText: 'Updated pantry description from browser tab.' }).waitFor({ state: 'visible' });
    const historyText = await page.locator('ol.history-list').innerText();
    assert.match(historyText, /Description \(public\)/);
    assert.match(historyText, /Updated pantry description from browser tab\./);

    // -----------------------------------------------------------------------
    // 2. Draft recovery across reload + Discard + Rule-1 SSN 422 clearing
    //    sessionStorage draft and staying paused on unrelated edits
    // -----------------------------------------------------------------------
    await goAdmin(page, '#/edit/dental', page.locator('form.listing-form'));
    await page.locator('#f-hours').fill('Tue-Thu 9 AM-5 PM (draft test)');
    await page.waitForFunction(() => Boolean(sessionStorage.getItem('draft:dental')));

    page.once('dialog', (dialog) => dialog.accept());
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('form.listing-form').waitFor({ state: 'visible' });
    const reloadOffer = page.locator('section.draft-offer');
    await reloadOffer.waitFor({ state: 'visible' });
    assert.match(await reloadOffer.innerText(), /Hours/);

    await reloadOffer.getByRole('button', { name: 'Discard them' }).click();
    await reloadOffer.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => sessionStorage.getItem('draft:dental')), null);
    assert.equal(await page.locator('#f-hours').inputValue(), 'Tue-Thu 8 AM-4 PM');

    // Trigger Rule-1 SSN 422 rejection and verify draft clears and stays paused on unrelated edits.
    const syntheticSsn = ['123', '45', '6789'].join('-');
    await page.locator('#f-private_notes').fill(`Synthetic client check ${syntheticSsn}`);
    await page.waitForFunction(() => Boolean(sessionStorage.getItem('draft:dental')));

    expectHttpError = true;
    await page.locator('form.listing-form button.save').click();
    const ssnSummary = page.locator('form.listing-form .summary[role="alert"]');
    await ssnSummary.filter({ hasText: /Social Security number/i }).waitFor({ state: 'visible' });
    expectHttpError = false;
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('draft:dental')),
      null,
      'Rule-1 422 must immediately clear sessionStorage draft',
    );

    // Unrelated edit must NOT resume draft writing while Rule-1 rejection is unresolved.
    await page.locator('#f-hours').fill('Tue-Thu 9 AM-4:30 PM');
    await delay(650);
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('draft:dental')),
      null,
      'Rule-1 422 must keep draftsPaused locked across unrelated field edits',
    );

    // Clean the rejected field and save so the form returns to a clean state.
    await page.locator('#f-private_notes').fill('');
    await page.locator('form.listing-form button.save').click();
    await page.locator('ol.history-list').filter({ hasText: 'Tue-Thu 9 AM-4:30 PM' }).waitFor({ state: 'visible' });

    // -----------------------------------------------------------------------
    // 3. Call Session Mode: office grouping -> changed + report disposition +
    //    review answer -> skip -> return to skipped -> callback -> verify
    // -----------------------------------------------------------------------
    await goAdmin(page, '#/recheck', page.locator('h1', { hasText: 'Due for re-check' }));
    await page.locator('.page-head').getByRole('button', { name: 'Start Call Session' }).click();
    await page.locator('.call-form').waitFor({ state: 'visible' });

    // Listing 1 of 3: Sample Pantry (grouped with Sample Pantry Annex via Shared Org).
    await page.locator('.call-head h2', { hasText: 'Sample Pantry' }).waitFor({ state: 'visible' });
    const progress1 = await page.locator('.call-progress').innerText();
    assert.match(progress1, /1 of 3/);
    assert.match(progress1, /Same organization or phone · 1 of 2 programs/);

    await page.locator('.call-edits #f-eligibility').fill('Open to all local residents');
    await page.locator('.report-checks input[type="checkbox"]').first().check();
    await page.locator('select[aria-label="Disposition for selected reports"]').selectOption('confirmed_fixed');
    await page.locator('select[aria-label="Answer for Confirm pantry evening hours"]').selectOption('done');
    await page.locator('textarea[aria-label="Note for Confirm pantry evening hours"]').fill('Confirmed Tuesday evening hours.');
    await page.locator('#call-note').fill('Spoke with coordinator; report fixed.');
    await page.locator('input[name="outcome"][value="changed"]').check();
    await page.locator('.call-form button.save').click();

    // Listing 2 of 3: Sample Pantry Annex (second program in Shared Org group) -> Skip.
    await page.locator('.call-head h2', { hasText: 'Sample Pantry Annex' }).waitFor({ state: 'visible' });
    const progress2 = await page.locator('.call-progress').innerText();
    assert.match(progress2, /2 of 3/);
    assert.match(progress2, /Same organization or phone · 2 of 2 programs/);
    await page.locator('.call-form').getByRole('button', { name: 'Skip' }).click();

    // Listing 3 of 3: Sample Dental Clinic -> Confirmed no changes.
    await page.locator('.call-head h2', { hasText: 'Sample Dental Clinic' }).waitFor({ state: 'visible' });
    assert.match(await page.locator('.call-progress').innerText(), /3 of 3/);
    await page.locator('input[name="outcome"][value="confirmed"]').check();
    await page.locator('.call-form button.save').click();

    // Summary -> Return to skipped listings (1) -> Callback due today.
    await page.locator('h1', { hasText: 'Call session summary' }).waitFor({ state: 'visible' });
    assert.match(await page.locator('#main [role="status"]').innerText(), /2 saved · 1 skipped/);
    await page.getByRole('button', { name: /Return to skipped listings \(1\)/ }).click();

    await page.locator('.call-head h2', { hasText: 'Sample Pantry Annex' }).waitFor({ state: 'visible' });
    assert.match(await page.locator('.call-progress').innerText(), /1 of 1/);
    await page.locator('input[name="outcome"][value="callback"]').check();
    await page.locator('input[name="callback_on"]').fill(today);
    await page.locator('#call-note').fill('Call back next shift.');
    await page.locator('.call-form button.save').click();

    await page.locator('h1', { hasText: 'Call session summary' }).waitFor({ state: 'visible' });
    assert.match(await page.locator('#main [role="status"]').innerText(), /1 saved · 0 skipped/);

    // Verify callback appears and resolved report disappeared on #/recheck.
    await page.getByRole('link', { name: 'Back to re-checks' }).click();
    await page.locator('section.callbacks').waitFor({ state: 'visible' });
    assert.match(await page.locator('#callbacks-h').innerText(), /Callbacks due \(1\)/);
    const cbText = await page.locator('section.callbacks').innerText();
    assert.match(cbText, /Sample Pantry Annex/);
    assert.match(cbText, /Call back next shift\./);
    assert.equal(await page.locator('section.reported').count(), 0);

    // -----------------------------------------------------------------------
    // 4. Review items: filter, answer, defer, reopen, 409 reload, inline edit
    //    card on #/edit/pantry including "Keep open" preserving controls
    // -----------------------------------------------------------------------
    await goAdmin(page, '#/review', page.locator('h1', { hasText: 'Review queue' }));
    await page.locator('.review-card', { hasText: 'Add seasonal market guide?' }).waitFor({ state: 'visible' });

    // Unlinked filter toggle & kind filter pill.
    const unlinkedCheck = page.locator('nav[aria-label="Review filters"] input[type="checkbox"]');
    await unlinkedCheck.check();
    await page.waitForFunction(() => location.hash.includes('linked=no'));
    await page.locator('.review-card', { hasText: 'Add seasonal market guide?' }).waitFor({ state: 'visible' });
    await page.locator('nav[aria-label="Review filters"] input[type="checkbox"]').uncheck();
    await page.waitForFunction(() => location.hash.includes('linked=all'));

    await page.locator('nav[aria-label="Kind filters"]').getByRole('link', { name: 'Decisions' }).click();
    await page.locator('.review-card', { hasText: 'Add seasonal market guide?' }).waitFor({ state: 'visible' });

    // Answered (unapplied) view contains both seeded check and call answered in Workflow 3.
    await goAdmin(
      page,
      '#/review?workflow=answered&linked=all',
      page.locator('.review-card', { hasText: 'Confirm sliding scale fee' }),
    );
    const answeredCallCard = page.locator('.review-card', { hasText: 'Confirm pantry evening hours' });
    await answeredCallCard.waitFor({ state: 'visible' });
    // Reopen pantry's call item so it appears inline on #/edit/pantry and in Phase-B mobile-a11y.
    await answeredCallCard.getByRole('button', { name: 'Reopen' }).click();
    await answeredCallCard.locator('.callout').filter({ hasText: /Saved · Open/ }).waitFor({ state: 'visible' });

    // Full lifecycle (answer -> defer -> reopen -> 409 conflict reload) in workflow=all.
    await goAdmin(
      page,
      '#/review?workflow=all&linked=all',
      page.locator('.review-card', { hasText: 'Add seasonal market guide?' }),
    );
    const decisionCard = page.locator('.review-card', { hasText: 'Add seasonal market guide?' });
    await decisionCard.locator('select').selectOption('yes');
    await decisionCard.locator('textarea').fill('Yes, add in spring.');
    await decisionCard.getByRole('button', { name: 'Save answer' }).click();
    await decisionCard.locator('.callout').filter({ hasText: /Saved as answered/ }).waitFor({ state: 'visible' });

    await decisionCard.locator('details summary', { hasText: /Defer/ }).click();
    await decisionCard.locator('input[type="date"]').fill('2027-06-01');
    await decisionCard.getByRole('button', { name: /^Defer$/ }).click();
    await decisionCard.locator('.callout').filter({ hasText: /Saved · Deferred/ }).waitFor({ state: 'visible' });
    assert.match(await decisionCard.locator('.meta-line').innerText(), /Jun 1, 2027/);

    await decisionCard.getByRole('button', { name: 'Reopen' }).click();
    await decisionCard.locator('.callout').filter({ hasText: /Saved · Open/ }).waitFor({ state: 'visible' });

    // Out-of-band review update -> 409 -> "Reload latest answer".
    const revData = await adminFetch(base, '/api/admin/review?workflow=all&linked=all');
    const decisionRow = revData.data.items.find((i) => i.key === 'e2e-decision-unlinked');
    assert.ok(decisionRow, 'Seeded decision review item not found');
    const oobReview = await adminFetch(base, `/api/admin/review/${decisionRow.id}`, {
      method: 'POST',
      body: { status: 'no', note: 'Changed in another tab', expected_version: decisionRow.version },
    });
    assert.equal(oobReview.status, 200);

    await decisionCard.locator('select').selectOption('yes');
    await decisionCard.locator('textarea').fill('My unsaved decision note');
    expectHttpError = true;
    await decisionCard.getByRole('button', { name: 'Save answer' }).click();
    await decisionCard.locator('.action-error').waitFor({ state: 'visible' });
    expectHttpError = false;

    await decisionCard.getByRole('button', { name: 'Reload latest answer' }).click();
    const conflictDraft = decisionCard.locator('.callout').filter({ hasText: /Latest version loaded/ });
    await conflictDraft.waitFor({ state: 'visible' });
    assert.match(await conflictDraft.innerText(), /My unsaved decision note/);

    // Save cleanly so data-unsaved clears before navigating away.
    await decisionCard.locator('textarea').fill('Reconciled note after reload');
    await decisionCard.getByRole('button', { name: 'Save answer' }).click();
    await decisionCard.locator('.callout').filter({ hasText: /Saved as answered/ }).waitFor({ state: 'visible' });

    // Inline review card on Edit page: saving a partial note with "Keep open" preserves controls.
    await goAdmin(page, '#/edit/pantry', page.locator('section.attention-box'));
    const inlineCard = page.locator('section.attention-box .review-card', { hasText: 'Confirm pantry evening hours' });
    await inlineCard.waitFor({ state: 'visible' });
    assert.equal(await inlineCard.locator('select').inputValue(), 'open');
    await inlineCard.locator('textarea').fill('Partial note: left voicemail');
    await inlineCard.getByRole('button', { name: 'Save answer' }).click();
    await inlineCard.locator('.callout').filter({ hasText: /Saved · Open/ }).waitFor({ state: 'visible' });
    await inlineCard.locator('fieldset.review-edit').waitFor({ state: 'visible' });
    assert.equal(await inlineCard.locator('select').inputValue(), 'open');
    assert.equal(await inlineCard.locator('textarea').inputValue(), 'Partial note: left voicemail');
    assert.equal(await page.locator('.review-card[data-unsaved]').count(), 0);

    // -----------------------------------------------------------------------
    // 5. Automation: bundle JSON import + idempotent re-import, owner-conflicted
    //    proposal override approve, rich Discovery preview <dl> + approve ->
    //    verify pre-filled fields on Edit page
    // -----------------------------------------------------------------------
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const observedAt = new Date(Date.now() - 30_000).toISOString();
    const finishedAt = new Date(Date.now() - 10_000).toISOString();
    const bundle = {
      idempotency_key: 'e2e-bundle-automation-001',
      source_kind: 'website',
      started_at: startedAt,
      finished_at: finishedAt,
      observations: [
        {
          listing_id: 'pantry',
          url: 'https://example.org/pantry',
          http_status: 200,
          final_url: 'https://example.org/pantry',
          content_hash: 'e2e-hash-pantry-001',
          verified_live: true,
          observed_at: observedAt,
          evidence: { http_status: 200, final_url: 'https://example.org/pantry', verified_live: true },
        },
      ],
      proposals: [
        {
          listing_id: 'pantry',
          proposal_type: 'field_change',
          confidence: 0.92,
          summary: 'Official website lists updated weekday hours.',
          fields: [
            {
              field: 'hours',
              old_value: 'Mon-Fri 9 AM-3 PM',
              new_value: 'Mon-Fri 8 AM-4 PM',
              reason: 'Updated schedule on official page',
            },
          ],
          evidence: {
            observed_at: observedAt,
            http_status: 200,
            final_url: 'https://example.org/pantry',
            content_hash: 'e2e-hash-pantry-001',
          },
        },
      ],
      discoveries: [
        {
          source_kind: 'website',
          external_id: 'e2e-disc-navigators',
          name: 'Sample Community Health Navigators',
          category: 'Food',
          county: primaryCounty,
          phone: '(518) 555-0142',
          website: 'https://example.org/navigators',
          address: '',
          score: 88,
          payload: {
            why_valuable: 'Fills local nutrition navigation gap with walk-in and telehealth options.',
            serves_counties: multiCounties,
            age_groups: ['Adults', 'Seniors'],
            cost: ['Free'],
            medicaid_plans: ['Fidelis Care'],
            hours: 'Mon-Thu 9 AM-4 PM',
            eligibility: 'Residents needing grocery navigation',
            description: 'Free navigation for local food and nutrition programs.',
            intake_method: ['walk_in', 'phone'],
            service_modes: ['in_person', 'telehealth'],
            accepting_status: 'accepting',
            accepting_as_of: today,
            sources: [
              { url: 'https://example.org/navigators/hours', label: 'Official hours page', seen: today },
            ],
          },
        },
        {
          // Stays pending so Phase-B mobile-a11y measures a real rich discovery card at 320px.
          source_kind: 'website',
          external_id: 'e2e-disc-mobile-pantry',
          name: 'Sample Mobile Pantry Van',
          category: 'Food',
          county: primaryCounty,
          phone: '(518) 555-0188',
          website: 'https://example.org/mobile-pantry',
          address: '',
          score: 81,
          payload: {
            why_valuable: 'Monthly mobile food delivery for rural towns.',
            serves_counties: multiCounties,
            cost: ['Free'],
            hours: 'First Tuesday 10 AM-1 PM',
            intake_method: ['walk_in'],
            service_modes: ['mobile'],
            sources: [
              { url: 'https://example.org/mobile-pantry/schedule', label: 'Schedule page', seen: today },
            ],
          },
        },
      ],
    };

    await goAdmin(page, '#/automation/overview', page.locator('form.automation-card'));
    const importForm = page.locator('form.automation-card');
    await importForm.locator('textarea').fill(JSON.stringify(bundle));
    await importForm.getByRole('button', { name: 'Import bundle' }).click();
    await importForm.locator('p[role="status"]').filter({ hasText: /imported.*1 staged.*2 discoveries/i }).waitFor({ state: 'visible' });
    await page.locator('form.automation-card[aria-busy="true"]').waitFor({ state: 'detached' });

    // Idempotent re-import of the identical bundle.
    await importForm.locator('textarea').fill(JSON.stringify(bundle));
    await importForm.getByRole('button', { name: 'Import bundle' }).click();
    await importForm.locator('p[role="status"]').filter({ hasText: /was already imported/i }).waitFor({ state: 'visible' });
    await page.locator('form.automation-card[aria-busy="true"]').waitFor({ state: 'detached' });

    // Owner-conflicted proposal requires explicit override before Approve enables.
    await goAdmin(
      page,
      '#/automation/proposals',
      page.locator('.automation-card', { hasText: 'Sample Pantry' }),
    );
    const propCard = page.locator('.automation-card', { hasText: 'Sample Pantry' });
    assert.match(await propCard.innerText(), /Edited by owner — protected/);
    const approveProp = propCard.getByRole('button', { name: 'Approve' });
    assert.equal(await approveProp.isDisabled(), true, 'Approve must stay disabled until owner conflict override is checked');
    await propCard.locator('label', { hasText: 'Override my earlier edit' }).locator('input[type="checkbox"]').check();
    assert.equal(await approveProp.isDisabled(), false);
    await approveProp.click();
    await page.locator('.callout').filter({ hasText: /Proposal approved\./ }).waitFor({ state: 'visible' });
    const pantryAfterProp = await adminFetch(base, '/api/admin/listings/pantry');
    assert.equal(pantryAfterProp.data.listing.hours, 'Mon-Fri 8 AM-4 PM');

    // Rich Discovery preview <dl> + approve -> verify pre-filled fields on Edit page.
    await goAdmin(
      page,
      '#/automation/discoveries',
      page.locator('form.automation-card', { hasText: 'Sample Community Health Navigators' }),
    );
    const discCard = page.locator('form.automation-card', { hasText: 'Sample Community Health Navigators' });
    const prefillDl = discCard.locator('dl.discovery-prefill');
    await prefillDl.waitFor({ state: 'visible' });
    const dlText = await prefillDl.innerText();
    assert.match(dlText, /Mon-Thu 9 AM-4 PM/);
    assert.match(dlText, /Residents needing grocery navigation/);
    assert.match(dlText, /Adults, Seniors/);
    assert.match(dlText, /Fidelis Care/);
    assert.match(dlText, /Taking new people/);
    assert.match(dlText, /Official hours page/);

    await discCard.getByRole('button', { name: /Approve as Internal listing/ }).click();
    const discReceipt = page.locator('.callout').filter({ hasText: /Created Internal listing\./ });
    await discReceipt.waitFor({ state: 'visible' });
    await discReceipt.getByRole('link', { name: 'Open listing' }).click();
    await page.locator('#main .loading').waitFor({ state: 'detached' });
    await page.locator('form.listing-form').waitFor({ state: 'visible' });

    assert.equal(await page.locator('#f-name').inputValue(), 'Sample Community Health Navigators');
    assert.equal(await page.locator('#f-phone').inputValue(), '(518) 555-0142');
    assert.equal(await page.locator('#f-hours').inputValue(), 'Mon-Thu 9 AM-4 PM');
    assert.equal(await page.locator('#f-eligibility').inputValue(), 'Residents needing grocery navigation');
    assert.equal(await page.locator('#f-description').inputValue(), 'Free navigation for local food and nutrition programs.');
    assert.match(await page.locator('#f-sources').inputValue(), /https:\/\/example\.org\/navigators\/hours/);
    assert.equal(await page.locator('input[name="age_groups"][value="Adults"]').isChecked(), true);
    assert.equal(await page.locator('input[name="medicaid_plans"][value="Fidelis Care"]').isChecked(), true);
    await page.locator('details.section-access > summary').click();
    assert.equal(await page.locator('input[name="intake_method"][value="walk_in"]').isChecked(), true);
    assert.equal(await page.locator('input[name="service_modes"][value="telehealth"]').isChecked(), true);
    assert.equal(await page.locator('#f-accepting_status').inputValue(), 'accepting');
    assert.equal(await page.locator('#f-accepting_as_of').inputValue(), today);

    // -----------------------------------------------------------------------
    // 6. Site Notice & Pause toggle (save/clear notice, pause cancel focus
    //    restore, confirm pause -> #pause-banner + 503 public / 200 admin ->
    //    unpause -> 200 public)
    // -----------------------------------------------------------------------
    await goAdmin(page, '#/notice', page.locator('#n-message'));
    await page.locator('#n-message').fill('Weather delay: local offices open at noon.');
    await page.locator('input[name="n-level"][value="urgent"]').check();
    await page.getByRole('button', { name: 'Save notice' }).click();
    await page.locator('.notice-status').filter({ hasText: /Showing on every public page/ }).waitFor({ state: 'visible' });

    const noticedHome = await fetch(base + '/');
    assert.equal(noticedHome.status, 200);
    const noticedHtml = await noticedHome.text();
    assert.match(noticedHtml, /site-notice urgent/);
    assert.match(noticedHtml, /Weather delay: local offices open at noon\./);

    await page.getByRole('button', { name: 'Clear notice' }).click();
    await page.locator('.notice-status').filter({ hasText: /No notice is showing/ }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('input[name="n-level"][value="info"]').isChecked(), true);

    // Pause Cancel must hide confirmation and restore focus to "Pause the public site".
    const pauseBox = page.locator('section.pause-box');
    await pauseBox.getByRole('button', { name: 'Pause the public site' }).click();
    await pauseBox.locator('.pause-confirm').waitFor({ state: 'visible' });
    await pauseBox.locator('.pause-confirm').getByRole('button', { name: 'Cancel' }).click();
    await pauseBox.locator('.pause-confirm').waitFor({ state: 'hidden' });
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Pause the public site',
      'Cancelling pause confirmation must restore focus to "Pause the public site"',
    );

    // Confirm pause -> #pause-banner + public /api/listings 503 while /admin/ stays 200 -> unpause -> 200.
    await pauseBox.getByRole('button', { name: 'Pause the public site' }).click();
    await pauseBox.locator('.pause-confirm').getByRole('button', { name: 'Yes, pause it now' }).click();
    pausedByTest = true;
    await page.locator('#pause-banner').waitFor({ state: 'visible' });
    await pauseBox.locator('.pause-status.on').waitFor({ state: 'visible' });

    const pubPausedApi = await fetch(base + '/api/listings');
    assert.equal(pubPausedApi.status, 503);
    assert.equal(pubPausedApi.headers.get('X-Site-Paused'), '1');
    const adminHtmlWhilePaused = await fetch(base + '/admin/');
    assert.equal(adminHtmlWhilePaused.status, 200);
    const adminApiWhilePaused = await adminFetch(base, '/api/admin/listings');
    assert.equal(adminApiWhilePaused.status, 200);

    await pauseBox.getByRole('button', { name: 'Turn the public site back on' }).click();
    pausedByTest = false;
    await page.locator('#pause-banner').waitFor({ state: 'detached' });
    await pauseBox.locator('.pause-status').filter({ hasText: /The public site is on\./ }).waitFor({ state: 'visible' });
    const pubResumedApi = await fetch(base + '/api/listings');
    assert.equal(pubResumedApi.status, 200);

    collector.assertClean('admin-workflows');
  } finally {
    if (pausedByTest) {
      await adminFetch(base, '/api/admin/pause', { method: 'PUT', body: { paused: false } }).catch(() => {});
    }
    await context.close();
  }
}
