import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { parseAdminRoute, listingFromRequest as reexportedListingFromRequest } from '../public/admin/admin.js';
import {
  COSTS, STATUSES, AGE_GROUPS, FIELD_LABELS, main,
  isRealDate, formatDate, formatDateTime, setRegionTimezone, getRegionTimezone,
  telHref, planOptions, classify422, nextDraftLock, isDraftLockCleared,
} from '../public/admin/modules/ui.js';
import {
  adminState, lists, listFilters, listPlace, expectedListing, checkedWords,
  acceptingDueState, verifiedStatus, restoredMessage, hasUnsaved,
} from '../public/admin/modules/state.js';
import { sourcesToText, textToSources, analyzeDraft } from '../public/admin/modules/drafts.js';
import { whoChanged, wordDiff } from '../public/admin/modules/history.js';
import { formatBackupAge } from '../public/admin/modules/health.js';
import { reportSummary, reportLabel } from '../public/admin/modules/reports.js';
import { BARRIER_FALLBACK_LABELS, buildBarrierLabels } from '../public/admin/modules/barriers.js';
import { reviewKind, groupItems, buildReviewSaveBody } from '../public/admin/modules/review.js';
import { pauseToastMessage } from '../public/admin/modules/notice.js';
import { recheckReason, recheckStateClass } from '../public/admin/modules/recheck.js';
import {
  requestValue, correctionListingName, correctionListingId, listingFromRequest,
} from '../public/admin/modules/requests.js';
import { groupOffices, recomputeSkippedGroups } from '../public/admin/modules/calls.js';
import {
  safeJsonParse, safeHttpsSources, extractDiscoveryPreview, resolveDiscoveryCounties,
  buildProposalApproveBody, findZipEocd, artifactParts, eventEndedOrExpired, localSeconds,
} from '../public/admin/modules/automation.js';
import { BARRIERS } from '../src/validate.js';

// Helper to build a minimal stored (method 0) or deflate (method 8) ZIP archive with an optional archive comment.
function makeStoredZip(entries, comment = '', { method = 0 } = {}) {
  const enc = new TextEncoder();
  const commentBytes = enc.encode(comment);
  const crc32 = (bytes) => {
    let crc = -1;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (~crc) >>> 0;
  };
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = enc.encode(name);
    const rawBytes = data instanceof Uint8Array ? data : enc.encode(data);
    const payload = method === 8 ? new Uint8Array(deflateRawSync(rawBytes)) : rawBytes;
    const crc = crc32(rawBytes);
    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }
  const cdSize = cdParts.reduce((n, p) => n + p.length, 0);
  const eocd = new Uint8Array(22 + commentBytes.length);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, commentBytes.length, true);
  eocd.set(commentBytes, 22);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

test('all admin modules import cleanly in Node, have zero circular imports, and obey Rule 5 (zero innerHTML/eval)', async () => {
  assert.equal(main, null);
  const modDir = resolve('public/admin/modules');
  const modFiles = readdirSync(modDir).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(modFiles, [
    'automation.js', 'barriers.js', 'calls.js', 'drafts.js', 'editor.js', 'health.js',
    'history.js', 'listings.js', 'lists.js', 'notice.js', 'recheck.js', 'reports.js',
    'requests.js', 'review.js', 'state.js', 'ui.js',
  ]);
  const allFiles = [resolve('public/admin/admin.js'), ...modFiles.map((f) => resolve(modDir, f))];

  // Import every module in Node (proves no unguarded document/window top-level access).
  for (const file of allFiles) {
    await import(new URL(`file://${file}`).href);
  }

  // Static Rule 5 scan and cycle detection.
  const graph = new Map();
  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b/;
  for (const file of allFiles) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, forbidden, `${file} contains forbidden DOM/eval sink`);
    const deps = [];
    for (const [, spec] of src.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) {
      deps.push(resolve(dirname(file), spec));
    }
    graph.set(file, deps);
  }

  const state = new Map(); // 1 = visiting, 2 = visited
  const visit = (node, trail) => {
    state.set(node, 1);
    for (const dep of graph.get(node) || []) {
      assert.notEqual(state.get(dep), 1, `Circular import detected: ${[...trail, dep].join(' -> ')}`);
      if (!state.get(dep)) visit(dep, [...trail, dep]);
    }
    state.set(node, 2);
  };
  for (const file of allFiles) {
    if (!state.get(file)) visit(file, [file]);
  }
});

test('parseAdminRoute parses all routes, rejects empty/malformed edit IDs with 404, and clamps offsets', () => {
  assert.deepEqual(parseAdminRoute(''), { view: 'listings' });
  assert.deepEqual(parseAdminRoute('#/listings'), { view: 'listings' });
  assert.deepEqual(parseAdminRoute('#/edit/'), { view: 'not-found' });
  assert.deepEqual(parseAdminRoute('#/edit'), { view: 'not-found' });
  assert.deepEqual(parseAdminRoute('#/edit/%E0%A4%A'), { view: 'not-found' });
  assert.deepEqual(parseAdminRoute('#/edit/%20%20'), { view: 'not-found' });
  assert.deepEqual(parseAdminRoute('#/edit/pantry'), { view: 'edit', id: 'pantry', handleRequest: null });
  assert.deepEqual(parseAdminRoute('#/edit/pantry?handle_request_id=42'), { view: 'edit', id: 'pantry', handleRequest: 42 });
  assert.deepEqual(parseAdminRoute('#/edit/pantry?handle_request_id=-3'), { view: 'edit', id: 'pantry', handleRequest: null });
  assert.deepEqual(parseAdminRoute('#/new?from-request'), { view: 'new', fromRequest: true });
  assert.deepEqual(parseAdminRoute('#/new'), { view: 'new', fromRequest: false });
  assert.deepEqual(parseAdminRoute('#/requests?offset=-25'), { view: 'requests', offset: 0 });
  assert.deepEqual(parseAdminRoute('#/requests?offset=abc'), { view: 'requests', offset: 0 });
  assert.deepEqual(parseAdminRoute('#/requests?offset=12.5'), { view: 'requests', offset: 0 });
  assert.deepEqual(parseAdminRoute('#/requests?offset=50'), { view: 'requests', offset: 50 });
  assert.deepEqual(parseAdminRoute('#/recheck/soon'), { view: 'recheck', section: 'soon' });
  assert.deepEqual(parseAdminRoute('#/automation/discoveries'), { view: 'automation', section: 'discoveries' });
  assert.deepEqual(parseAdminRoute('#/notice/pause'), { view: 'notice', focusPause: true });
  assert.deepEqual(parseAdminRoute('#/notice'), { view: 'notice', focusPause: false });
  assert.equal(reexportedListingFromRequest, listingFromRequest);
});

test('ui.js formatting, constants, and Rule 1/2 422 draft-lock classifier', () => {
  assert.ok(COSTS.includes('Free'));
  assert.ok(STATUSES.includes('Active'));
  assert.deepEqual(AGE_GROUPS, ['Children', 'Youth 16–24', 'Adults', 'Seniors']);
  assert.equal(FIELD_LABELS.accepting_as_of, 'Availability confirmed on');

  assert.equal(formatDateTime(null), '');
  assert.equal(formatDateTime(undefined), '');
  assert.equal(formatDateTime(''), '');
  assert.equal(formatDate(null), '');
  assert.equal(isRealDate('2026-02-28'), true);
  assert.equal(isRealDate('2026-02-30'), false);
  assert.equal(isRealDate('2028-02-29'), true);

  const prevTz = getRegionTimezone();
  setRegionTimezone('America/New_York');
  assert.match(formatDateTime('2026-07-01T16:30:00Z'), /Jul 1, 2026.*12:30 PM/);
  setRegionTimezone('America/Los_Angeles');
  assert.match(formatDateTime('2026-07-01T16:30:00Z'), /Jul 1, 2026.*9:30 AM/);
  setRegionTimezone(prevTz);

  assert.equal(telHref('(518) 555-1234 x12'), 'tel:+15185551234,12');
  assert.equal(telHref('988'), 'tel:988');
  assert.equal(telHref('not a phone'), null);
  assert.deepEqual(planOptions(['CDPHP', 'MVP'], ['MVP', 'Legacy']), ['MVP', 'Legacy', 'CDPHP']);

  // Warning-only 422 is not a rejection.
  assert.deepEqual(classify422({ status: 422, data: { errors: {}, warnings: ['Duplicate name'] } }), { kind: 'none', fields: [] });

  // Rule 1 client-info 422 -> safety lock, NEVER clears on input edits.
  const ssnErr = {
    status: 422,
    message: 'Please fix the highlighted fields.',
    data: { errors: { private_notes: 'This looks like a Social Security number. Client information must never be stored.' } },
  };
  assert.equal(classify422(ssnErr).kind, 'safety');
  let lock = nextDraftLock(null, ssnErr, { private_notes: '000-00-0000', name: 'Pantry' });
  assert.equal(lock.kind, 'safety');
  assert.equal(isDraftLockCleared(lock, { private_notes: 'cleaned', name: 'Changed' }), false);

  // Rule 2 DV shelter address -> safety lock, NEVER clears on input edits.
  const dvErr = {
    status: 422,
    message: 'Please fix the highlighted fields.',
    data: { errors: { address: 'This looks like a domestic violence program. Only an office address may be stored, never a shelter location.' } },
  };
  assert.equal(classify422(dvErr).kind, 'safety');

  // Whole-form 422 with no field keys (e.g. call-session note) -> safety lock.
  const wholeErr = { status: 422, message: 'Never store a domestic violence shelter\'s location, even in notes.', data: {} };
  assert.equal(classify422(wholeErr).kind, 'safety');

  // Structural field-level 422 -> unlocks ONLY when EVERY flagged field changes.
  const fieldErr = {
    status: 422,
    message: 'Please fix the highlighted fields.',
    data: { errors: { phone: 'Use a 10-digit number.', category: 'Choose a category from the list.' } },
  };
  assert.deepEqual(classify422(fieldErr), { kind: 'field', fields: ['phone', 'category'] });
  const fieldLock = nextDraftLock(null, fieldErr, { phone: '555', category: '', hours: '9-5' });
  assert.equal(isDraftLockCleared(fieldLock, { phone: '555', category: '', hours: '10-6' }), false);
  assert.equal(isDraftLockCleared(fieldLock, { phone: '(518) 555-0100', category: '', hours: '9-5' }), false);
  assert.equal(isDraftLockCleared(fieldLock, { phone: '(518) 555-0100', category: 'Food', hours: '9-5' }), true);

  // Safety lock cannot be downgraded to field lock by a later structural 422.
  const stillSafety = nextDraftLock(lock, fieldErr, { phone: '555', category: '' });
  assert.equal(stillSafety.kind, 'safety');
});

test('state.js availability staleness, verifiedStatus, and shared state helpers', () => {
  assert.equal(acceptingDueState({ accepting_status: 'accepting', accepting_as_of: '2026-09-20' }, '2026-12-25'), 'due');
  assert.equal(acceptingDueState({ accepting_status: 'waitlist', accepting_as_of: '2026-10-20' }, '2026-12-25'), 'soon');
  assert.equal(acceptingDueState({ accepting_status: 'accepting', accepting_as_of: '2026-12-01' }, '2026-12-25'), '');
  assert.equal(acceptingDueState({ accepting_status: 'unknown', accepting_as_of: '2026-01-01' }, '2026-12-25'), '');

  assert.equal(verifiedStatus({
    last_verified: '2026-10-01', recheck_due: '2027-10-01',
    accepting_status: 'accepting', accepting_as_of: '2026-09-01',
  }, '2026-12-25').className, 'state-due');
  assert.match(verifiedStatus({
    last_verified: '2026-10-01', recheck_due: '2027-10-01',
    accepting_status: 'accepting', accepting_as_of: '2026-09-01',
  }, '2026-12-25').text, /Availability stale/);
  assert.equal(verifiedStatus({ last_verified: '2026-12-01', recheck_due: '2027-12-01' }, '2026-12-25').className, 'state-ok');
  assert.equal(verifiedStatus({ last_verified: '', last_checked_online: '2026-12-01', recheck_due: '2027-03-01' }, '2026-12-25').className, 'state-never');
  assert.equal(checkedWords({ last_verified: '', last_checked_online: '' }), 'never checked');
  assert.deepEqual(expectedListing({ version: 3, updated_at: '2026-12-20T00:00:00Z' }), { expected_version: 3, expected_updated_at: '2026-12-20T00:00:00Z' });
  assert.match(restoredMessage({ visibility: 'Internal' }), /Internal/);
  assert.match(restoredMessage({ visibility: 'Public' }), /public site/);
  assert.equal(hasUnsaved(), false);
  assert.ok(Array.isArray(lists.categories) && typeof listFilters.q === 'string' && typeof listPlace.y === 'number');
  adminState.focusAttentionNext = true;
  assert.equal(adminState.focusAttentionNext, true);
  adminState.focusAttentionNext = false;
});

test('drafts.js sourcesToText/textToSources empty-label round-trip and deep conflict analysis', () => {
  const sample = [
    { url: 'https://example.org/hours', label: 'Hours page', seen: '2026-10-11' },
    { url: 'https://example.org/plain', label: '', seen: '2026-10-12' },
    { url: 'https://example.org/labeled', label: 'Main page', seen: '' },
    { url: 'https://example.org/bare', label: '', seen: '' },
  ];
  const text = sourcesToText(sample);
  assert.equal(text, [
    'https://example.org/hours | Hours page | 2026-10-11',
    'https://example.org/plain | | 2026-10-12',
    'https://example.org/labeled | Main page',
    'https://example.org/bare',
  ].join('\n'));
  assert.deepEqual(textToSources(text), sample);
  assert.deepEqual(textToSources('https://example.org/legacy | 2026-10-12'), [
    { url: 'https://example.org/legacy', label: '', seen: '2026-10-12' },
  ]);

  const draft = {
    base: { hours: '9-5', serves_counties: ['Warren'], cost: ['Free'], handle_note: '' },
    values: { hours: '9-4', serves_counties: ['Warren', 'Washington'], cost: ['Free', 'Sliding scale'], handle_note: 'secret' },
  };
  const current = { hours: '9-5', serves_counties: ['Warren'], cost: ['Insurance'] };
  const analysis = analyzeDraft(draft, current);
  assert.deepEqual(analysis.differs, ['hours', 'serves_counties', 'cost']);
  // serves_counties has a distinct array instance in current, but identical JSON value to base -> NOT a conflict.
  assert.deepEqual(analysis.conflicts, ['cost']);
});

test('history.js, health.js, reports.js, barriers.js, review.js, notice.js, recheck.js, requests.js, calls.js pure helpers', () => {
  assert.equal(whoChanged('owner@example.org'), 'by you');
  assert.equal(whoChanged('research 2026-10-11'), 'by research');
  assert.ok(Array.isArray(wordDiff('Open Monday to Friday from nine until five.', 'Open Monday to Friday from ten until five.')));
  assert.equal(wordDiff('Completely different first sentence here.', 'Unrelated words replace everything else.'), null);

  // health.js negative age clamp
  const now = Date.parse('2026-12-25T12:00:00Z');
  assert.deepEqual(formatBackupAge('2026-12-25T12:05:00Z', now), { age: 0, text: 'under 1h ago', stale: false, unknown: false });
  assert.equal(formatBackupAge('2026-12-24T12:00:00Z', now).text, '1 day ago');
  assert.equal(formatBackupAge('2026-12-10T12:00:00Z', now).stale, true);
  assert.equal(formatBackupAge(null, now).text, 'none recorded');

  // reports.js prototype safety
  assert.equal(reportSummary({ phone: 2, constructor: 99 }), "The phone number didn't work (2)");
  assert.match(reportLabel({ id: 5, reason: 'constructor', created_at: '2026-12-25T12:00:00Z' }), /#5 · constructor/);

  // barriers.js fallback labels match src/validate.js BARRIERS 1-to-1
  assert.deepEqual(Object.keys(BARRIER_FALLBACK_LABELS), BARRIERS.map(([id]) => id));
  for (const [id, label] of BARRIERS) {
    assert.equal(BARRIER_FALLBACK_LABELS[id], label);
  }
  const fallbackMap = buildBarrierLabels(null);
  assert.equal(fallbackMap.get('procedure_escort'), BARRIER_FALLBACK_LABELS.procedure_escort);

  // review.js unknown kind fallback + deferral preservation + no hybrid Deferred · Done
  assert.equal(reviewKind('unknown_kind').label, 'unknown_kind');
  assert.equal(reviewKind('constructor').label, 'constructor');
  assert.deepEqual(groupItems([{ grp: 'B', sort: 2, id: 1 }, { grp: 'A', sort: 1, id: 2 }]).map((g) => g.name), ['A', 'B']);
  assert.deepEqual(
    buildReviewSaveBody({ kind: 'call', status: 'open', workflow_state: 'deferred', version: 2 }, { mode: 'save', status: 'open', note: 'updated note', deferredUntil: '2027-02-01' }),
    { status: 'open', note: 'updated note', expected_version: 2, workflow_state: 'deferred', deferred_until: '2027-02-01' },
  );
  assert.deepEqual(
    buildReviewSaveBody({ kind: 'call', status: 'open', workflow_state: 'open', version: 2 }, { mode: 'defer', status: 'done', note: 'call later', deferredUntil: '2027-02-01' }),
    { status: 'open', note: 'call later', expected_version: 2, workflow_state: 'deferred', deferred_until: '2027-02-01' },
  );
  assert.deepEqual(
    buildReviewSaveBody({ kind: 'decision', status: 'open', workflow_state: 'open', version: 2 }, { mode: 'save', status: 'later', note: 'revisit', deferredUntil: '' }),
    { status: 'later', note: 'revisit', expected_version: 2, workflow_state: 'deferred', deferred_until: '' },
  );

  // notice.js backup_switch toast
  assert.equal(
    pauseToastMessage(false, { paused: true, backup_switch: true }),
    'The backup switch (SITE_PAUSED in Cloudflare) is still on, so the site stays paused.',
  );
  assert.equal(pauseToastMessage(true, { paused: true, backup_switch: false }), 'The public site is paused.');
  assert.equal(pauseToastMessage(false, { paused: false, backup_switch: false }), 'The public site is back on.');

  // recheck.js overdue online-only -> state-due, stale availability -> state-due + reason
  const overdueOnline = { last_verified: '', last_checked_online: '2026-01-01', recheck_due: '2026-04-01' };
  assert.equal(recheckStateClass(overdueOnline, '2026-12-25'), 'state-due');
  const staleAvail = { last_verified: '2026-10-01', recheck_due: '2027-10-01', accepting_status: 'accepting', accepting_as_of: '2026-09-01' };
  assert.equal(recheckStateClass(staleAvail, '2026-12-25'), 'state-due');
  assert.match(recheckReason(staleAvail, { today: '2026-12-25' }), /Availability stale/);
  assert.equal(recheckStateClass({ last_verified: '2026-12-01', recheck_due: '2027-01-10' }, '2026-12-25'), 'state-ok');

  // requests.js
  assert.equal(correctionListingName('Sample Food Pantry [listing: sample-food-pantry]'), 'Sample Food Pantry');
  assert.equal(correctionListingId('Sample Food Pantry [listing: sample-food-pantry]'), 'sample-food-pantry');
  assert.equal(requestValue({ request_type: 'correction', ok_to_publish: true }, 'ok_to_publish'), '');
  assert.equal(requestValue({ no_public_address: true, address: '123 Main' }, 'address'), 'No public address');
  assert.equal(requestValue({}, 'toString'), '');
  const reqListing = listingFromRequest({
    id: 9, created_at: '2026-12-20T15:00:00Z',
    fields: { organization: 'New Pantry', services: 'Groceries', cost: ['Free', 'Bogus'], counties: ['Warren'], no_public_address: true },
  }, { plans: ['CDPHP'], counties: ['Warren', 'Regional'] });
  assert.equal(reqListing.visibility, 'Internal');
  assert.equal(reqListing.category, '');
  assert.deepEqual(reqListing.cost, ['Free']);
  assert.deepEqual(reqListing.serves_counties, ['Warren']);

  // calls.js grouping & skipped group recomputation
  const groups = groupOffices([
    { id: 'a', organization: 'Org 1', phone: '(518) 555-0100' },
    { id: 'b', organization: 'Org 2', phone: '(518) 555-0200' },
    { id: 'c', organization: 'Org 1', phone: '(518) 555-0300' },
  ]);
  assert.deepEqual(groups, [['a', 'c'], ['b']]);
  assert.deepEqual(recomputeSkippedGroups([['a', 'c'], ['b', 'd']], ['c', 'b', 'd']), [['c'], ['b', 'd']]);
});

test('automation.js safeJsonParse, proposal approve body, discovery prefill parity, ZIP EOCD with comments, and event timing', async () => {
  assert.deepEqual(safeJsonParse('{"a":1}', {}), { a: 1 });
  assert.deepEqual(safeJsonParse('not json', { fallback: true }), { fallback: true });

  // Multi-field proposal omits field_ids when all fields checked so accepting_as_of override works.
  const fields = [{ id: 1, field: 'hours' }, { id: 2, field: 'accepting_status' }];
  assert.deepEqual(
    buildProposalApproveBody({ expectedListingVersion: 5, allFields: fields, chosenFields: fields, overrideChecked: true }),
    { expected_listing_version: 5, override_owner_conflict: true },
  );
  assert.deepEqual(
    buildProposalApproveBody({ expectedListingVersion: 5, allFields: fields, chosenFields: [fields[0]], overrideChecked: false }),
    { expected_listing_version: 5, field_ids: [1] },
  );

  // Discovery prefill parity with src/db/automation.js:discoveryPrefill
  const preview = extractDiscoveryPreview({
    payload_json: JSON.stringify({
      why_valuable: 'Fills evening dental gap.',
      organization: 'County Health',
      town: 'Glens Falls',
      hours: 'Mon-Fri 8-5',
      medicaid_notes: 'Call to verify.',
      transit_access: 'Bus route 4',
      what_to_bring: 'Photo ID',
      accessibility: 'Step-free entrance',
      location_type: 'Clinic',
      serves_counties: ['InvalidCounty'],
      service_counties: ['Warren', 'Washington'],
      age_groups: ['Adults', 'Martians'],
      cost: ['Free', 'Gold'],
      medicaid_plans: ['CDPHP', 'UnknownPlan'],
      intake_method: ['walk_in', 'carrier_pigeon'],
      service_modes: ['in_person', 'telepathy'],
      languages: ['English', 'english', 'Spanish'],
      tags: ['dental', 'clinic'],
      accepting_status: 'accepting',
      accepting_as_of: '2026-02-30', // invalid calendar date -> dropped
      sources: [
        { url: 'https://Example.ORG/info', label: 'Info', seen: '2026-12-20' },
        { url: 'https://example.org/info', label: 'Dup', seen: '2026-12-21' },
        { url: 'http://insecure.org', label: 'HTTP' },
        { url: 'https://user:pass@example.org/x', label: 'Creds' },
        { url: 'https://example.org/future', label: 'Future', seen: '2099-01-01' },
      ],
    }),
  }, { counties: ['Warren', 'Washington', 'Regional'], plans: ['CDPHP', 'MVP'], today: '2026-12-25' });

  assert.equal(preview.why, 'Fills evening dental gap.');
  assert.equal(preview.strings.organization, 'County Health');
  assert.equal(preview.strings.transit_access, 'Bus route 4');
  assert.equal(preview.strings.accessibility, 'Step-free entrance');
  assert.deepEqual(preview.serves_counties, ['Warren', 'Washington']);
  assert.deepEqual(preview.age_groups, ['Adults']);
  assert.deepEqual(preview.cost, ['Free']);
  assert.deepEqual(preview.medicaid_plans, ['CDPHP']);
  assert.deepEqual(preview.intake_method, ['walk_in']);
  assert.deepEqual(preview.service_modes, ['in_person']);
  assert.deepEqual(preview.languages, ['English', 'Spanish']);
  assert.deepEqual(preview.tags, ['dental', 'clinic']);
  assert.equal(preview.accepting_status, 'accepting');
  assert.equal(preview.accepting_as_of, '');
  assert.deepEqual(preview.sources, [
    { url: 'https://example.org/info', label: 'Info', seen: '2026-12-20' },
    { url: 'https://example.org/future', label: 'Future', seen: '' },
  ]);
  assert.deepEqual(safeHttpsSources([{ url: 'https://example.org', seen: '2026-12-24' }], '2026-12-25'), [
    { url: 'https://example.org/', label: '', seen: '2026-12-24' },
  ]);
  // Encoded href exceeding 500 chars must be dropped to match server discoveryPrefill().
  assert.deepEqual(safeHttpsSources([{ url: 'https://example.org/' + 'é'.repeat(90) }], '2026-12-25'), []);
  assert.deepEqual(resolveDiscoveryCounties('__prefill__', ['Warren', 'Washington']), ['Warren', 'Washington']);
  assert.deepEqual(resolveDiscoveryCounties('Warren', ['Warren', 'Washington']), ['Warren']);
  assert.deepEqual(resolveDiscoveryCounties('', ['Warren', 'Washington']), []);

  // ZIP EOCD backward scan with archive comment + deflate (method 8) + UTF-8 error handling.
  const bundleJson = JSON.stringify({ idempotency_key: 'k1', source_kind: 'website' });
  const zipWithComment = makeStoredZip([{ name: 'artifacts/bundle-1.json', data: bundleJson }], 'GitHub Actions artifact comment!');
  assert.ok(findZipEocd(zipWithComment) >= 0);
  const extracted = await artifactParts(new File([zipWithComment], 'monitor.zip'));
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].text, bundleJson);

  const deflateZip = makeStoredZip([{ name: 'artifacts/bundle-deflate.json', data: bundleJson }], 'deflate', { method: 8 });
  const extractedDeflate = await artifactParts(new File([deflateZip], 'deflate.zip'));
  assert.equal(extractedDeflate.length, 1);
  assert.equal(extractedDeflate[0].text, bundleJson);

  // Corrupt UTF-8 inside bundle entry throws friendly invalid error instead of raw TypeError.
  const badUtf8Zip = makeStoredZip([{ name: 'bundle.json', data: new Uint8Array([0xff, 0xfe, 0xfd]) }]);
  await assert.rejects(() => artifactParts(new File([badUtf8Zip], 'bad.zip')), /Cannot read this monitor ZIP/);

  // Event ended vs expired & localSeconds with optional seconds.
  assert.deepEqual(eventEndedOrExpired({ ends_at: 1000, expires_at: 2000 }, 1500 * 1000), { ended: true, expired: false });
  assert.deepEqual(eventEndedOrExpired({ ends_at: 2000, expires_at: 3000 }, 1500 * 1000), { ended: false, expired: false });
  const tMin = localSeconds('2027-01-15T10:30');
  const tSec = localSeconds('2027-01-15T10:30:45');
  assert.equal(tSec - tMin, 45);
  assert.throws(() => localSeconds('2027-02-30T10:30'), /valid local date/);
  assert.throws(() => localSeconds('2027-01-15T10:30Z'), /valid local date/);
});
