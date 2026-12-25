import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importBundle } from '../src/db/automation.js';
import { legacyNeutralId } from '../src/lib/neutral-id.js';
import { classifyPage } from '../scripts/monitor/classify-page.mjs';
import { contentInventory } from '../scripts/monitor/content-inventory.mjs';
import { monitorContent } from '../scripts/monitor/content-monitor.mjs';
import { safeFetch, sha256 } from '../scripts/monitor/safe-fetch.mjs';
import { extractJsonLd, organizationEntities, matchOrganization, extractOrganizationClaims,
  normalizeOpeningHours } from '../scripts/monitor/structured-data.mjs';
import { monitorWebsites } from '../scripts/monitor/web-monitor.mjs';
import { parseOasas } from '../scripts/monitor/connectors/oasas-export.mjs';
import { hrsaHealthCenters } from '../scripts/monitor/connectors/hrsa-health-centers.mjs';
import { npiExpanded } from '../scripts/monitor/connectors/npi-expanded.mjs';
import { nysSocrata } from '../scripts/monitor/connectors/nys-socrata.mjs';
import { parseFeed } from '../scripts/monitor/connectors/local-feeds.mjs';
import { reconcileRecords } from '../scripts/monitor/reconcile-records.mjs';
import { stageProposals } from '../scripts/monitor/stage-proposals.mjs';
import { digest } from '../scripts/monitor/digest.mjs';
import { run } from '../scripts/monitor/run.mjs';
import { runLinkCheck } from '../scripts/link-check.mjs';
import { looksLikeChallenge, readablePage, readerForContext } from '../scripts/page-text.mjs';

// Inject both DNS and HTTP, including into the CLI entry points. Nothing here
// depends on a browser installation, a public service, or real listing data.
const region = { counties: ['Cedar'], stateCode: 'NY', townCounty: { Willow: 'Cedar' },
  zips: {}, timezone: 'America/New_York' };
const website = 'https://clinic.example.org/program';
const listing = { id: 'community', name: 'Example Clinic', organization: 'Example Health', website,
  address: '12 Main Street, Willow, NY 12345', town: 'Willow', phone: '5185550100' };
const offline = fetchImpl => ({ fetchImpl, region, intervalMs: 0,
  lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }] });
const page = (body, init) => offline(async () => new Response(body, init));
const ld = data => '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
const check = (body, overrides = {}) => monitorWebsites([{ ...listing, ...overrides }], page(body));
const changes = async (body, overrides) => (await check(body, overrides)).proposals
  .find(p => p.proposal_type === 'field_change')?.fields || {};
const read = file => JSON.parse(readFileSync(file, 'utf8'));
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return name => join(dir, name);
}

test('classifies error templates, empty apps, content types and redirect destinations conservatively', () => {
  const kind = extra => classifyPage({ originalUrl: website, finalUrl: website, status: 200, body: 'Open', ...extra }).kind;
  for (const status of [401, 403, 429]) assert.equal(kind({ status }), 'blocked');
  for (const status of [404, 410]) assert.equal(kind({ status }), 'dead_link');
  for (const status of [0, 301, 500, 503]) assert.equal(kind({ status }), 'http_error');
  assert.equal(kind({ headers: { 'CF-Mitigated': 'challenge' } }), 'blocked');
  assert.equal(kind({ headers: new Headers({ 'x-datadome': 'shield' }) }), 'blocked');
  assert.equal(kind({ body: '<h1>Page not found</h1> This page no longer exists.' }), 'soft_404');
  assert.equal(kind({ title: '404', text: 'We could not find the requested page.' }), 'soft_404');
  for (const body of ['<title>Error</title>That page has been removed.',
    '<h1>404</h1>Sorry, this page cannot be found.', '<h1>We can’t find that page</h1>',
    '<title>404 Not Found</title><p>Sorry, that page isn’t here.</p>']) assert.equal(kind({ body }), 'soft_404');
  assert.equal(kind({ body: '<script>window._cf_chl_opt = {}</script>Checking your device.' }), 'blocked');
  assert.equal(kind({ title: 'How to fix a 404', text: 'Learn to maintain links.' }), 'healthy');
  assert.equal(kind({ body: 'The page may have moved. Read our guide.' }), 'healthy');
  for (const body of ['Buy this domain', 'This domain name is for sale', 'Parked courtesy of a registrar',
    'Example.org is parked free, courtesy of a registrar', 'Related searches. Sponsored listings.'])
    assert.equal(kind({ body }), 'parked_domain');
  for (const body of ['', '<script>document.write("Help")</script>', '<title>Clinic</title><div id="app"></div>',
    '<p>Please enable JavaScript to continue.</p>']) assert.equal(kind({ body }), 'empty_or_js_only');
  for (const contentType of ['application/pdf', 'image/png', 'application/json']) assert.equal(kind({ contentType }), 'unsupported_content');
  for (const path of ['/', '/home', '/index.html', '/en/home/']) assert.equal(kind({ finalUrl: new URL(path, website).href }), 'redirect_to_home');
  assert.equal(kind({ finalUrl: website + '-new' }), 'moved_page');
  assert.equal(kind({ finalUrl: 'https://elsewhere.example.org/' }), 'domain_change');
  assert.equal(kind({ originalUrl: website.replace('https:', 'http:') }), 'healthy');
  assert.equal(kind({ finalUrl: website + '/' }), 'healthy');
  assert.equal(kind({ chain: [{ to: 'https://outside.example.org/' }] }), 'domain_change');
});

test('long challenges and status zero never count as successful browser reads', () => {
  const text = 'intro '.repeat(1000) + 'Verify you are human' + ' tail'.repeat(2000);
  assert.equal(looksLikeChallenge('', text), true);
  assert.equal(looksLikeChallenge('Just a moment...', 'content '.repeat(3000)), true);
  assert.equal(classifyPage({ status: 200, text }).kind, 'blocked');
  for (const status of [0, 101, 199, 400, 429]) assert.equal(readablePage(status, 'Open', false), false);
  for (const status of [200, 302, 399]) assert.equal(readablePage(status, 'Open', false), true);
  assert.equal(readablePage(200, '', false), false);
  assert.equal(readablePage(200, text, true), false);
});

test('raw PDF digest hashes original bytes even when UTF-8 decoding loses the distinction', async () => {
  const pdf = byte => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([byte, 0, 10])]);
  const fetch = byte => safeFetch(website, page(pdf(byte), { headers: { 'content-type': 'application/pdf' } }));
  const [a, b] = await Promise.all([fetch(255), fetch(254)]);
  assert.equal(a.body, b.body);
  assert.equal(a.contentHash, b.contentHash);
  assert.equal(a.rawSha256, createHash('sha256').update(pdf(255)).digest('hex'));
  assert.notEqual(a.rawSha256, b.rawSha256);
  await assert.rejects(safeFetch(website, { ...page(pdf(254)), maxBytes: 5 }), /byte limit/);
});

test('semantic hash retains visible times while keeping script and nonce churn out of website changes', async () => {
  const html = (time, n) => '<p>Meet <time>' + time + '</time></p><script>' + n + '</script> nonce=' + n;
  const a = await safeFetch(website, page(html('10 AM', 'abc')));
  const b = await safeFetch(website, page(html('11 AM', 'abc')));
  const c = await safeFetch(website, page(html('10 AM', 'def')));
  assert.equal(a.contentHash, b.contentHash);
  assert.notEqual(a.semanticHash, b.semanticHash);
  assert.equal(a.semanticHash, c.semanticHash);
  assert.notEqual(a.rawSha256, c.rawSha256);
});

const modified = 'Mon, 07 Dec 2026 12:00:00 GMT';
const validators = { etag: '"version-1"', 'last-modified': modified };
test('304 carries response validators, has no empty-body hash and never follows Location', async () => {
  const calls = [];
  const response = await safeFetch(website, {
    ...offline(async (url, init) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return new Response(null, { status: 304, headers: { ...validators, location: '/do-not-follow', 'content-length': '9999999' } });
    }), ifNoneMatch: validators.etag, ifModifiedSince: modified,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get('if-none-match'), validators.etag);
  assert.equal(calls[0].headers.get('if-modified-since'), modified);
  assert.equal(response.notModified, true);
  assert.equal(response.etag, validators.etag);
  assert.equal(response.lastModified, modified);
  assert.equal(response.contentHash + response.semanticHash + response.rawSha256, '');
});

test('validators stay on one origin, including mixed-case headers and bounce-back redirects', async () => {
  for (const other of ['https://other.example.org/x', 'http://clinic.example.org/x', 'https://clinic.example.org:444/x']) {
    const calls = [];
    const urls = [website + '/local', other, website + '/return'];
    await safeFetch(website, {
      ...offline(async (_, init) => {
        const headers = new Headers(init.headers);
        calls.push([headers.get('if-none-match'), headers.get('if-modified-since')]);
        return urls.length ? Response.redirect(urls.shift()) : new Response('Open');
      }), headers: { 'if-NONE-match': validators.etag }, ifModifiedSince: modified,
    });
    assert.deepEqual(calls, [[validators.etag, modified], [validators.etag, modified], [null, null], [null, null]]);
  }
});

test('JSON-LD graphs and type arrays select a unique organization, excluding staff, patients and unsafe records', () => {
  const org = { '@type': ['Thing', 'MedicalClinic'], name: listing.name, telephone: '+1 518-555-0111',
    employee: { '@type': 'Person', telephone: '5185550122' }, faxNumber: '5185550133',
    openingHoursSpecification: { dayOfWeek: ['https://schema.org/Monday', 'Tuesday'], opens: '09:00', closes: '17:00' } };
  const other = { '@type': 'LocalBusiness', name: 'Other Clinic', telephone: '5185550144' };
  const html = ld([{ '@graph': [org, other, { ...org, '@type': ['Person', 'Organization'] },
    { ...other, '@type': 'Patient' }, { ...org, unused: { label: 'direct line' } }] }]);
  const data = extractJsonLd(html);
  assert.equal(organizationEntities(data).length, 2);
  assert.doesNotMatch(JSON.stringify(data), /employee|0122|Patient|Person|direct line/);
  assert.deepEqual(organizationEntities(ld([{ ...org, jobTitle: 'Staff' },
    { ...org, unrelated: { behavior_flags: ['sensitive'] } }])), []);
  const matched = matchOrganization(data, listing);
  assert.equal(matched.name, listing.name);
  assert.deepEqual(extractOrganizationClaims(matched), { phone: '5185550111', hours: 'Mon–Tue 09:00–17:00' });
  assert.equal(matchOrganization([org, { ...org, telephone: '5185550155' }], listing), undefined);
  assert.equal(matchOrganization(data, { ...listing, is_sensitive: '1' }), undefined);
  assert.equal(matchOrganization([other], listing), undefined);
  for (const type of ['Organization', 'LocalBusiness', 'MedicalClinic', 'MedicalOrganization', 'Hospital', 'Dentist',
    'GovernmentOffice', 'SocialService']) assert.equal(organizationEntities(ld({ ...org, '@type': type })).length, 1);
});

test('JSON-LD is inert, bounded by cumulative UTF-8 bytes, depth and entity count and never follows contexts', () => {
  const entity = { '@type': 'Hospital', name: 'É' };
  const html = ld(entity);
  const bytes = Buffer.byteLength(JSON.stringify(entity));
  assert.deepEqual(extractJsonLd(html, { maxBytes: bytes - 1 }), []);
  assert.deepEqual(extractJsonLd(html + html, { maxBytes: bytes }), []);
  assert.deepEqual(extractJsonLd(ld([entity, entity]), { maxEntities: 1 }), []);
  assert.deepEqual(extractJsonLd(ld({ ...entity, unused: { nested: { depth: 1 } } }), { maxDepth: 2 }), []);
  assert.deepEqual(extractJsonLd(ld({ ...entity, unused: 'a'.repeat(300000) })), []);
  assert.deepEqual(extractJsonLd(ld(Array(150).fill(entity))), []);
  const script = text => '<script type="application/ld+json">' + text + '</script>';
  const bad = script('globalThis.shouldNeverRun = 5') + script('{"@type":"Hospital","__proto__":{"flag":1}}') +
    '<script type="text/javascript">' + JSON.stringify(entity) + '</script><!--' + html + '-->';
  assert.deepEqual(extractJsonLd(bad + html), [entity]);
  assert.equal(globalThis.shouldNeverRun, undefined);
  assert.equal({}.flag, undefined);
});

test('opening hours canonicalize weekday intervals, aliases, split shifts, overnight hours and explicit closures', () => {
  const spec = [{ dayOfWeek: ['Monday', 'https://schema.org/Tuesday'], opens: '09:00', closes: '12:00' },
    { dayOfWeek: ['Tuesday', 'Monday'], opens: '13:00:00', closes: '17:00' }];
  const expected = ['Mo', 'Tu'].flatMap(day => [{ day, opens: 540, closes: 720 }, { day, opens: 780, closes: 1020 }]);
  assert.deepEqual(normalizeOpeningHours(spec), expected);
  assert.deepEqual(normalizeOpeningHours('Mon–Tue 9 AM–noon, 1–5 pm; Sunday closed'), expected);
  assert.deepEqual(normalizeOpeningHours(['Mo,Tu 09:00-12:00', 'Mo-Tu 13:00-17:00']), expected);
  assert.deepEqual(normalizeOpeningHours('Sunday 22:00–02:00'), [{ day: 'Mo', opens: 0, closes: 120 }, { day: 'Su', opens: 1320, closes: 1440 }]);
  assert.deepEqual(normalizeOpeningHours('Weekdays 9-5'), normalizeOpeningHours('Mo-Fr 09:00-17:00'));
  assert.equal(normalizeOpeningHours('24/7').length, 7);
  for (const text of ['Tue 8-11; Wed unknown', 'Wed 26:00-27:00', 'Thu 8-11 by appointment', 'Unknown', 'Sun 12:69-5'])
    assert.deepEqual(normalizeOpeningHours(text), []);
});

test('negative, conditional and waitlist language has priority over apparent acceptance', async () => {
  for (const text of ['No longer accepting new patients.', 'We are not currently accepting new clients.',
    'Not accepting new patients. No waitlist.', 'Currently unable to accept new clients.',
    'We are not taking any new patients.', 'New patients are not accepted.']) {
    assert.deepEqual(await changes(text), { accepting_status: 'not_accepting' }, text);
  }
  for (const text of ['No waitlist.', 'There is no waiting list.', 'We are only accepting new patients by referral.',
    'Call to check if we are accepting new patients.', 'Accepting new patients only with insurance.',
    'We may be accepting new clients soon.', 'Parking waitlist is open.', 'Check your housing waitlist position.']) {
    assert.deepEqual(await changes(text), {}, text);
  }
  for (const text of ['Accepting new patients. No waitlist.', 'We do not have a waitlist and are accepting new patients.',
    'Now accepting new clients.']) assert.equal((await changes(text)).accepting_status, 'accepting', text);
  for (const text of ['Waitlist.', 'New patients must join the waiting list.', 'Accepting new patients for the waitlist only.'])
    assert.equal((await changes(text)).accepting_status, 'waitlist', text);
});

test('walk-in changes cannot conflict with appointment-only intake or newly denied access', async () => {
  assert.deepEqual(await changes('Walk-ins welcome.', { intake_method: ['phone', 'appointment_only'] }),
    { intake_method: ['phone', 'walk_in'] });
  assert.deepEqual(await changes('Walk-ins are no longer accepted.', { intake_method: ['phone', 'walk_in'] }),
    { intake_method: ['phone'] });
  assert.deepEqual(await changes('Walk-ins welcome. By appointment only.'), {});
  assert.deepEqual(await changes('No walk-ins. Walk-ins accepted.'), {});
});

test('negated or unrelated closures are ignored and service endings go to review without a status mutation', async () => {
  for (const text of ['We are not permanently closed.', 'The clinic is not temporarily closed.',
    'The parking restriction was suspended.', 'The road is temporarily closed.', 'We have not ceased operations.',
    'This service has not been discontinued.']) assert.deepEqual((await check(text)).proposals, [], text);
  for (const text of ['The program ended.', 'Permanently closed.', 'Temporarily closed.',
    'This service was discontinued.', 'The clinic ceased operations.', 'Operations are suspended.']) {
    const { proposals } = await check(text);
    assert.equal(proposals[0]?.proposal_type, 'closure_signal', text);
    assert.deepEqual(proposals[0].fields, {});
    assert.ok(Date.parse(JSON.parse(proposals[0].evidence_json).observed_at));
  }
});

test('only an unambiguous organization number survives fax, TTY, staff and direct-line filtering', async () => {
  for (const text of ['Phone: 518-555-0111 Fax: 518-555-0122', 'Fax: 518-555-0122. Main phone: (518) 555-0111',
    'Phone: 518-555-0111, Fax: 518-555-0122', 'Main 518-555-0111 – Fax 518-555-0122',
    'Phone: 518-555-0111 (Fax: 518-555-0122)', 'Phone: 518-555-0111, direct line: 518-555-0122',
    '<p>Fax: 518-555-0122</p><p>Phone: 518-555-0111</p>', 'Main line: 518-555-0111 | TTY only: 518-555-0122',
    '<p>Call <a href="tel:+1-518-555-0111">us</a></p><p>Fax <a href="tel:5185550122">us</a></p>',
    '<p>Main office <a href="tel:5185550111">518-555-0111</a></p><p>Direct line: 518-555-0122</p>',
    '<h1>Example Clinic</h1><p>Phone: 518-555-0111</p>']) {
    assert.deepEqual(await changes(text), { phone: '5185550111' }, text);
  }
  for (const text of ['Direct line: 518-555-0111', 'TTY only 518-555-0111', 'Fax: 518-555-0111',
    '518-555-0111 fax', 'Phone: 518-555-0111 TTY only', 'Phone: 518-555-0111 for fax only',
    '518-555-0111 (fax)', 'Director: 518-555-0111', 'Coordinator <a href="tel:5185550111">Call</a>',
    '<p>Program Staff</p><p>Phone: 518-555-0111</p>', 'Phone: Sample Person 518-555-0111',
    '<a aria-label="TTY" href="tel:5185550111">Call</a>', 'Call 518-555-0111 or call 518-555-0122.'])
    assert.deepEqual(await changes(text), {}, text);
  assert.deepEqual(await changes('Phone 518-555-0111', { fax: '5185550111' }), {});
});

test('combines organization JSON-LD with visible evidence and suppresses conflicting main numbers', async () => {
  const clinic = { '@type': 'MedicalClinic', name: listing.name, telephone: '5185550111', openingHours: 'Mo-Fr 09:00-17:00' };
  const body = '<h1>Example Clinic</h1>' + ld({ '@graph': [clinic, { '@type': 'Person', telephone: '5185550122' }] });
  assert.deepEqual(await changes(body), { phone: '5185550111', hours: 'Mon–Fri 09:00–17:00' });
  assert.deepEqual(await changes(body, { hours: 'Monday-Friday 9 AM to 5 PM', phone: '5185550111' }), {});
  assert.deepEqual(await changes(body + 'Main line 518-555-0122.'), { hours: 'Mon–Fri 09:00–17:00' });
  assert.deepEqual(await changes('Welcome' + ld({ ...clinic, staff: { note: 'direct line' } })), {});
});

test('complete schedules survive semicolons, block layout and equivalent formatting', async () => {
  const raw = 'Monday–Friday 9am-5pm; Saturday 10am-2pm; Sunday closed';
  assert.deepEqual(await changes('Hours: ' + raw), { hours: raw });
  const table = '<h2>Office Hours</h2><table><tr><th>Mon-Fri</th><td>09:00–17:00</td></tr>' +
    '<tr><td>Sat</td><td>10:00-14:00</td></tr></table>';
  assert.deepEqual(await changes(table), { hours: 'Mon-Fri 09:00–17:00; Sat 10:00-14:00' });
  assert.deepEqual(await changes(table, { hours: raw }), {});
  assert.deepEqual(await changes('Hours: Mon 9-5; Tuesday by appointment only'), {});
});

test('bad landing pages never trigger field extraction, follow-up links or an HTTPS probe', async () => {
  const poison = ' Phone: 518-555-0111. No longer accepting new patients. <a href="/hours">Hours</a>';
  for (const [kind, text, init] of [
    ['parked_domain', 'This domain is for sale.'],
    ['soft_404', '<title>404</title>Sorry, the page you requested does not exist.'],
    ['blocked', 'Just a moment...' + 'Wait '.repeat(2000)],
    ['blocked', 'Contact details', { headers: { 'cf-mitigated': 'challenge' } }],
    ['blocked', 'Try again later.', { status: 429 }],
    ['unsupported_content', '%PDF-', { headers: { 'content-type': 'application/pdf' } }],
  ]) {
    const calls = [];
    const row = { ...listing, website: website.replace('https:', 'http:') };
    const { proposals, observations: [obs] } = await monitorWebsites([row], offline(async url => {
      calls.push(url);
      return new Response(text + poison, init);
    }));
    assert.deepEqual(calls, [row.website]);
    assert.equal(obs.verified_live, false);
    assert.equal(obs.page_kind, kind);
    assert.ok(proposals.every(p => p.proposal_type === 'closure_signal' && !Object.keys(p.fields).length));
  }
});

test('HTTPS probes require a healthy matching page, including meaningful time content', async () => {
  for (const [body, headers] of [['Open <time>11 AM</time>'], ['Open <time>10 AM</time>', { 'cf-mitigated': 'challenge' }]]) {
    const { proposals } = await monitorWebsites([{ ...listing, website: website.replace('https:', 'http:') }],
      offline(async url => url.startsWith('https:') ? new Response(body, { headers }) : new Response('Open <time>10 AM</time>')));
    assert.deepEqual(proposals, []);
  }
});

test('sibling listings share requests, follow at most two same-origin links and retain separate comparisons', async () => {
  const calls = [];
  const html = '<a href="https://offsite.example.org/">Contact</a><a href="/contact">Contact</a>' +
    '<a href="/contact#phone">Contact us</a><a href="/hours">Hours</a><a href="/locations">Locations</a>';
  const response = await monitorWebsites([listing, { ...listing, id: 'sibling', phone: '5185550111' }], offline(async url => {
    const path = new URL(url).pathname;
    calls.push(path);
    return new Response(path === '/program' ? html : path === '/contact' ? 'Phone: 518-555-0111' : 'Hours: Mon 9-5');
  }));
  assert.deepEqual(calls, ['/program', '/contact', '/hours']);
  assert.deepEqual(response.proposals.map(p => p.fields), [{ phone: '5185550111', hours: 'Mon 9-5' }, { hours: 'Mon 9-5' }]);
  assert.ok(response.proposals.every(p => Date.parse(JSON.parse(p.evidence_json).observed_at)));
  assert.equal(response.observations.length, 2);
});

test('optional contacts cannot redirect off-origin or extract fields from an unhealthy page', async () => {
  const urls = [];
  const response = await monitorWebsites([listing], offline(async url => {
    urls.push(url);
    if (url.endsWith('/contact')) return Response.redirect('https://offsite.example.org/');
    if (url.endsWith('/hours')) return new Response('Buy this domain. Hours: Mon 9-5.');
    return new Response('<a href="/contact">Contact</a><a href="/hours">Hours</a>');
  }));
  assert.deepEqual(urls.map(url => new URL(url).hostname), Array(3).fill('clinic.example.org'));
  assert.equal(response.observations[0].verified_live, true);
  assert.deepEqual(response.proposals, []);
});

test('restricted flags and public aliases retain only origin heartbeats without probes or extracts', async () => {
  for (const flags of [{ id: 'h-opaque' }, { public_id: 'h-opaque' }, { behavior_flags: ['sensitive'] },
    { is_sensitive: 'yes' }, { is_sensitive: 'unexpected' }]) {
    const calls = [];
    const result = await monitorWebsites([{ ...listing, ...flags }], offline(async url => {
      calls.push(url);
      return new Response('Call 518-555-0111 <a href="/hours">Hours</a>');
    }));
    assert.deepEqual(calls, [website]);
    assert.equal(result.observations[0].url, new URL(website).origin);
    assert.doesNotMatch(JSON.stringify(result), /listing_id|program|opaque|0111/);
    assert.deepEqual(result.proposals, []);
  }
});

const oasas = { PROGRAM_NUMBER: 17, PROVIDER_NUMBER: 77, PROGRAM_NAME: 'Example Clinic', PROGRAM_COUNTY: 'Cedar',
  PROGRAM_STREET_ADDRESS: '12 Main St', PROGRAM_CITY: 'Willow', PROGRAM_STATE: 'NY', PROGRAM_ZIP_CODE: '12345',
  ADMISSION_PHONE: '518-555-0111', ADMISSION_PHONE_EXT: '27', TELEHEALTH_SERVICES: 'Y',
  PROGRAM_DIRECTOR_TELEPHONE: '518-555-0133', PROGRAM_PHONE: '518-555-0144' };
test('official OASAS admission fields, additional outpatient sites and aliases project no staff data', () => {
  const additional = { ...oasas, ADDITIONAL_LOCATION_STREET: '20 Elm Street', ADDITIONAL_LOCATION_CITY: 'Willow',
    ADDITIONAL_LOCATION_ZIP: '12346', ADDITIONAL_LOCATION_COUNTYNAME: 'Cedar' };
  const rows = parseOasas(JSON.stringify([oasas, additional, additional, { ...additional, PROGRAM_NUMBER: 18,
    PROGRAM_COUNTY: 'Outside', ADDITIONAL_LOCATION_STREET: '10 Test Road' }]), region);
  assert.equal(rows.length, 3);
  const [primary, second, third] = rows;
  assert.equal(primary.external_id, '77:17');
  assert.equal(primary.phone, '5185550111');
  assert.equal(primary.payload.admission_phone_ext, '27');
  assert.deepEqual(primary.service_modes, ['telehealth']);
  assert.equal(second.address, '20 Elm Street, Willow, 12346');
  assert.equal(third.county, 'Cedar');
  assert.equal(new Set(rows.map(row => row.external_id)).size, 3);
  assert.doesNotMatch(JSON.stringify(rows), /0133|0144|DIRECTOR/);
  assert.deepEqual(parseOasas(JSON.stringify([{ ...additional, ignored: { label: 'direct line' } }]), region), []);
  const [legacy] = parseOasas('Program Name,Program County,Program Phone,Services\nExample,Cedar,518-555-0144,Telepractice', region);
  assert.equal(legacy.phone, '5185550144');
  assert.deepEqual(legacy.service_modes, ['telehealth']);
});

test('OASAS checkboxes require a checked attribute and do not bleed into the next program', () => {
  const html = '<h2>Cedar County</h2><p>Provider (10)</p><p>Programs:</p>' +
    ['aria-checked="false"', 'data-checked="true"', 'checked', 'aria-checked="true"'].map((attr, i) =>
      '<div>Program ' + i + ' (' + (20 + i) + ')</div><div>Program Type: Outpatient</div>' +
      '<div>Service Type: Clinic</div><div>Address: 12 Main St</div><div>Admission Phone: 518-555-0111</div>' +
      '<div>Program Director: Staff 518-555-0133</div><input type="checkbox" ' + attr + '>Telepractice Services').join('');
  const rows = parseOasas(html, region);
  assert.deepEqual(rows.map(row => row.service_modes), [[], [], ['telehealth'], ['telehealth']]);
  assert.doesNotMatch(JSON.stringify(rows), /0133|Staff/);
});

const hrsa = { SITE_SOURCE_ID: '42', SITE_NM: 'Example Clinic', SITE_ADDRESS: '12 Main St', SITE_CITY: 'Willow',
  SITE_STATE_ABBR: 'NY', SITE_ZIP_CD: '12345', COUNTY_NM: 'Cedar County', SITE_PHONE_NUM: '5185550111' };
const hrsaPage = (rows, more) => Response.json({ features: rows.map(attributes => ({ attributes })), exceededTransferLimit: more });

test('HRSA pages by offset and OBJECTID, keeps closed sites review-only and screens all raw fields', async t => {
  const file = workspace(t);
  const offsets = [], orders = [];
  const opts = offline(async url => {
    const query = new URL(url).searchParams;
    offsets.push(query.get('resultOffset'));
    orders.push(query.get('orderByFields'));
    if (query.get('resultOffset') === '0') return hrsaPage([
      { ...hrsa, OBJECTID: 1, SITE_NM: 'Another Clinic', SITE_SOURCE_ID: '43', SITE_ADDRESS: '20 Elm Street' },
      { ...hrsa, OBJECTID: 2, discarded: 'direct line' }], true);
    return hrsaPage([{ ...hrsa, OBJECTID: 3, HCC_STATUS_DESC: 'Inactive' },
      { ...hrsa, OBJECTID: 4, SITE_NM: 'Unlisted', HCC_STATUS_DESC: 'Closed' }], false);
  });
  writeFileSync(file('input'), JSON.stringify([listing]));
  await run(['--input', file('input'), '--connectors', 'hrsa', '--out', file('bundle.json')], opts);
  assert.deepEqual(offsets, ['0', '2']);
  assert.deepEqual(orders, ['OBJECTID ASC', 'OBJECTID ASC']);
  const bundle = read(file('bundle.json'));
  assert.deepEqual(bundle.discoveries.map(r => r.name), ['Another Clinic']);
  assert.equal(bundle.proposals.length, 1);
  assert.equal(bundle.proposals[0].proposal_type, 'closure_signal');
  assert.deepEqual(bundle.proposals[0].fields, {});
  assert.equal(JSON.parse(bundle.proposals[0].evidence_json).signal, 'registry_inactive');
  assert.doesNotMatch(JSON.stringify(bundle), /direct line|Unlisted/);
  assert.equal((await hrsaHealthCenters(opts)).length, 1);
});

test('HRSA rejects incomplete, repeated and over-cap page sequences', async () => {
  for (const [rows, cap, reason] of [[[], 2, /Incomplete/], [[hrsa], 2, /Repeated/], [[hrsa], 1, /limit/]]) {
    let calls = 0;
    await assert.rejects(hrsaHealthCenters({ ...offline(async () => { calls++; return hrsaPage(rows, true); }),
      maxPages: cap }), reason);
    assert.ok(calls <= cap);
  }
});

const npi = { number: '1000', enumeration_type: 'NPI-2', basic: { organization_name: 'Example Community Clinic' },
  taxonomies: [{ code: '261QF0400X', desc: 'Community clinic' }],
  addresses: [{ address_purpose: 'LOCATION', city: 'Willow', postal_code: '12345', state: 'NY',
    address_1: '12 Main St', telephone_number: '5185550111' }] };

test('NPI derives only terminal public ZIPs, continues after an outage and reports one failed dataset', async () => {
  const listings = [listing, { ...listing, address: '99999 Long St, Willow NY 12346-0123' },
    { ...listing, address: '76543 Main Street' },
    ...[{ is_sensitive: 'true' }, { behavior_flags: ['sensitive'] }, { public_id: 'h-key' }, { retired: 1 },
      { visibility: 'Internal' }].map((flags, i) => ({ ...listing, ...flags, address: 'Postal code 2100' + i }))];
  let successes = 0, failures = 0;
  const calls = [];
  const rows = await npiExpanded({ listings, onSuccess: () => successes++, onError: () => failures++,
    ...offline(async url => {
      const zip = new URL(url).searchParams.get('postal_code');
      calls.push(zip);
      if (zip === '12345') throw new Error('Temporary outage');
      return Response.json({ results: [npi, { ...npi, number: '1001', basic: { ...npi.basic, ignored: 'direct line' } }] });
    }) });
  assert.deepEqual(calls, ['12345', '12346']);
  assert.equal(successes, 0);
  assert.equal(failures, 1);
  assert.deepEqual(rows.map(row => row.external_id), ['1000']);
});

test('NPI and Socrata stop on repeated pages and flag truncation at the page cap', async () => {
  for (const kind of ['npi', 'socrata']) for (const maxPages of [1, 4]) {
    let requests = 0, failures = 0, successes = 0;
    const opts = { ...offline(async () => {
      requests++;
      return Response.json(kind === 'npi' ? { results: Array(200).fill({ number: '1' }) } : Array(500).fill({ id: '1' }));
    }), onError: () => failures++, onSuccess: () => successes++, maxPages };
    if (kind === 'npi') await npiExpanded({ ...opts, zips: { 12345: 'Cedar' } });
    else await nysSocrata({ ...opts, sources: [{ id: 'qq4h-8p86', category: 'Food' }] });
    assert.deepEqual([requests, successes, failures], [Math.min(2, maxPages), 0, 1]);
  }
});

test('farmers markets need affirmative SNAP evidence and never export a manager phone', async () => {
  const market = { county: 'Cedar', market_name: 'Example Market', phone: '5185550111',
    phone_number: '5185550122', market_manager_phone: '5185550133' };
  const data = [market, { ...market, snap_status: 'N' }, { ...market, snap: '?' }, { ...market, snap: 'Y' },
    { ...market, snap_status: true }, { ...market, snap: 'Y', ignored: 'direct line' }];
  const rows = await nysSocrata({ ...offline(async () => Response.json(data)), sources: [{ id: 'qq4h-8p86', category: 'Food' }] });
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.phone === ''));
  assert.doesNotMatch(JSON.stringify(rows), /518555|manager|direct line/);
});

test('local feeds honor cancellations, explicit DURATION, all-day boundaries and stable fallback IDs', () => {
  const feed = { url: 'https://events.example.org/calendar', county: 'Cedar' };
  const parse = (fields, now = 0) => parseFeed('BEGIN:VEVENT\nSUMMARY:Food distribution\n' + fields + '\nEND:VEVENT',
    feed, region, now).events;
  const start = 'DTSTART;TZID=America/New_York:20300501T130000';
  for (const status of ['cancelled', 'Cancelled', 'CANCELLED ']) assert.deepEqual(parse(start + '\nstatus:' + status), []);
  for (const [duration, seconds] of [['PT1H30M', 5400], ['PT45M', 2700], ['P1DT15M', 87300], ['P1W', 604800]]) {
    const [event] = parse(start + '\nDURATION:' + duration);
    assert.equal(event.ends_at - event.starts_at, seconds);
    assert.equal(event.summary, '');
    assert.equal(event.expires_at, event.ends_at);
    assert.ok(event.external_id);
    assert.equal(event.external_id, parse(start, 100)[0].external_id);
  }
  for (const [date, hours] of [['20300310', 23], ['20300501', 24], ['20301103', 25]]) {
    const [event] = parse('DTSTART;VALUE=DATE:' + date);
    assert.equal(event.ends_at - event.starts_at, hours * 3600);
    assert.equal(event.summary, '');
  }
  const [explicit] = parse('UID:fixture-42\nDTSTART;VALUE=DATE:20300501\nDTEND;VALUE=DATE:20300504');
  assert.equal(explicit.external_id, 'fixture-42');
  assert.equal(explicit.ends_at - explicit.starts_at, 3 * 86400);
  assert.deepEqual(parse(start + '\nDURATION:-PT30M'), []);
  assert.deepEqual(parse(start + '\nDURATION:PT'), []);
});

const record = { name: 'The Example Health, Inc.', county: 'Cedar', address: '12 Main St, Willow, 12345',
  source_kind: 'hrsa', external_id: '42', phone: '5185550111', town: 'Willow' };
test('each authoritative registry reconciles drift before discovery deduplication with independent match evidence', () => {
  for (const source_kind of ['oasas', 'hrsa', 'nys_socrata', 'npi']) {
    const bundle = stageProposals({ listings: [listing], candidates: [{ ...record, source_kind }], region });
    assert.equal(bundle.discoveries.length, 0);
    assert.equal(bundle.proposals.length, 1);
    const [p] = bundle.proposals;
    assert.equal(p.listing_id, listing.id);
    assert.equal(p.proposal_type, 'field_change');
    assert.deepEqual(p.fields, { phone: '5185550111' });
    const evidence = JSON.parse(p.evidence_json);
    assert.equal(evidence.source_kind, source_kind);
    assert.ok(Date.parse(evidence.observed_at));
    assert.deepEqual(evidence.matched_on, ['organization', 'address']);
  }
  const moved = { ...record, phone: listing.phone, address: '90 Example Avenue, Willow, NY 12345' };
  const [p] = reconcileRecords([moved], [listing], { region });
  assert.deepEqual(p.fields, { address: moved.address });
  assert.deepEqual(JSON.parse(p.evidence_json).matched_on, ['organization', 'phone', 'town']);
});

test('registry matching rejects a name alone, simultaneous phone and address changes, ambiguity and restricted listings', () => {
  const compare = (row, rows = [listing]) => reconcileRecords([row], rows, { region });
  for (const row of [{ ...record, address: '' }, { ...record, address: '20 Elm St' },
    { ...record, source_kind: 'local_feed' }, { ...record, name: 'A Different Clinic' }, { ...record, inactive: true, address: '' },
    { ...record, phone: listing.phone, address: '4 Oak Road', town: 'Another Town' }]) assert.deepEqual(compare(row), []);
  assert.deepEqual(compare(record, [listing, { ...listing, id: 'other' }]), []);
  assert.deepEqual(compare(record, [listing, { ...listing, id: 'other', address: '4 Oak Road', phone: record.phone }]), []);
  for (const flags of [{ visibility: 'Internal' }, { retired: '1' }, { is_sensitive: 'yes' }, { public_id: 'h-alias' },
    { behavior_flags: '["sensitive"]' }]) assert.deepEqual(compare(record, [{ ...listing, ...flags }]), []);
});

test('registry changes preserve existing service modes, ignore equivalent hours and never emit automatic upgrades', () => {
  const rows = parseOasas(JSON.stringify([oasas]), region);
  const [p] = reconcileRecords(rows, [{ ...listing, service_modes: ['in_person'] }], { region });
  assert.deepEqual(p.fields, { phone: '5185550111 x27', service_modes: ['in_person', 'telehealth'] });
  const [moved] = reconcileRecords([{ ...record, hours: 'Mo-Fr 09:00-17:00', website: 'https://new.example.org/' }],
    [{ ...listing, phone: record.phone, hours: 'Weekdays 9-5' }], { region });
  assert.equal(moved.proposal_type, 'field_change');
  assert.deepEqual(moved.fields, { website: 'https://new.example.org/' });
});

test('staging allows zero-field review signals only, enforces the field whitelist and suppresses restricted references', () => {
  const p = { listing_id: listing.id, proposal_type: 'closure_signal' };
  const signal = stageProposals({ proposals: [p, { ...p, fields: {} }, { ...p, fields: [] },
    { ...p, proposal_type: 'field_change', fields: {} }, { ...p, fields: { visibility: 'Public' } },
    { ...p, fields: [{ field: 'version', value: 2 }] }] });
  assert.equal(signal.proposals.length, 3);
  const draft = { title: 'Food distribution', starts_at: 10, ends_at: 20, expires_at: 20 };
  for (const flags of [{ public_id: 'h-alias' }, { is_sensitive: 'maybe' }, { behavior_flags: ['sensitive'] }]) {
    const hidden = { ...listing, ...flags };
    const bundle = stageProposals({ region, listings: [hidden],
      observations: [{ listing_id: listing.id, url: website + '?sensitive', final_url: website, http_status: 200,
        verified_live: true, evidence_json: '{"detail":"hidden"}' }],
      proposals: [p], candidates: [{ ...record, ...flags, name: 'Other' }, { ...record, name: 'Third', listing_id: listing.id }],
      events: [{ ...draft, ...flags }, { ...draft, listing_id: listing.id }] });
    assert.equal(bundle.observations.length, 1);
    assert.equal(bundle.observations[0].url, new URL(website).origin);
    assert.doesNotMatch(JSON.stringify(bundle), /alias|listing_id|program|hidden|sensitive|Other|Third/);
    assert.equal(bundle.proposals.length + bundle.discoveries.length + bundle.events.length, 0);
  }
});

function inMemoryAdmin(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync('migrations/' + file, 'utf8'));
  db.exec("INSERT INTO categories (name) VALUES ('Medical')");
  db.prepare("INSERT INTO listings (id, name, category, website, phone) VALUES (?, ?, 'Medical', ?, ?)")
    .run(listing.id, listing.name, listing.website, listing.phone);
  const d1 = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        args: [], bind(...args) { this.args = args; return this; },
        first() { return stmt.get(...this.args); }, all() { return { results: stmt.all(...this.args) }; },
      };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const result = statements.map(s => s.all());
        db.exec('COMMIT');
        return result;
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    },
  };
  return { db, d1 };
}

test('real admin import keeps closure-only and registry proposals at Tier 2 and accepts revalidated evidence', async t => {
  const { db, d1 } = inMemoryAdmin(t);
  const facts = { facts: [{ id: 'source', source_url: 'https://facts.example.gov/help' }] };
  const inventory = contentInventory({ facts });
  const previous = await monitorContent(inventory, page('Document', { headers: validators }));
  await importBundle(d1, stageProposals({ region, ...previous, started_at: '2026-12-01T00:00:00.000Z' }), 'owner');
  const result = await monitorContent(inventory, { ...page(null, { status: 304 }), previous });
  const bundle = stageProposals({ region, listings: [listing], ...result, candidates: [
    { ...record, inactive: true }, { ...record, source_kind: 'nys_socrata', external_id: '88' }] });
  const { run: saved } = await importBundle(d1, bundle, 'owner');
  assert.equal(saved.status, 'success');
  assert.equal(saved.staged_count, 2);
  assert.equal(saved.auto_applied_count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM resource_proposals WHERE tier='tier2_review'").get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposal_fields').get().n, 1);
  assert.equal(db.prepare('SELECT phone FROM listings').get().phone, listing.phone);
  assert.equal(db.prepare('SELECT last_http_status FROM monitor_sources').get().last_http_status, 304);
  assert.equal(db.prepare('SELECT last_hash FROM monitor_sources').get().last_hash, previous.observations[0].content_hash);
});

test('public listing redirects are pinned to the configured HTTPS origin and API path', async () => {
  const api = 'https://directory.example.org/api/listings';
  for (const dest of ['http://directory.example.org/api/listings', 'https://wrong.example.org/api/listings',
    'https://directory.example.org:444/api/listings', 'https://directory.example.org/api/admin']) {
    const calls = [];
    await assert.rejects(run(['--public-url', api, '--dry-run'], offline(async url => {
      calls.push(url);
      return Response.redirect(dest);
    })), { code: 'UNSAFE_URL' });
    assert.deepEqual(calls, [api]);
  }
  const report = await run(['--public-url', api, '--dry-run'], offline(async url => url === api ?
    Response.redirect(api + '?v=2') : Response.json({ listings: [] })));
  assert.match(report, /0 sites checked/);
});

const source = 'https://facts.example.gov/document';
const help = { orgs: [
  { id: 'giving', listing_id: listing.id, donate_url: 'https://clinic.example.org/donate',
    wishlist_url: 'https://clinic.example.org/wishlist', volunteer_url: 'https://clinic.example.org/volunteer' },
  { id: 'redirect', volunteer_url: 'https://clinic.example.org/redirect' },
  { id: 'expired', donate_url: 'https://clinic.example.org/expired' },
] };
const facts = { facts: [{ id: 'one', source_url: source }, { id: 'two', source_url: source + '#ref' }] };
test('help and facts inventory includes all link types, omits restricted cards and deduplicates requests', async () => {
  const inventory = contentInventory({ facts, listings: [listing, { id: 'protected', is_sensitive: 1 }],
    help: { orgs: [...help.orgs, { listing_id: 'protected', donate_url: 'https://unused.example.org' }] } });
  assert.equal(inventory.length, 7);
  const calls = [];
  const { observations } = await monitorContent(inventory, offline(async url => {
    calls.push(url);
    switch (new URL(url).pathname) {
      case '/donate': return new Response('', { status: 410 });
      case '/wishlist': return new Response('<h1>404</h1>This page was removed.');
      case '/volunteer': return new Response('This domain is parked.');
      case '/redirect': return Response.redirect('https://outside.example.org/');
      case '/expired': return new Response('This campaign has ended.');
      default: return new Response('Open');
    }
  }));
  assert.equal(calls.filter(u => u === source).length, 1);
  assert.deepEqual(Object.fromEntries(observations.filter(o => o.kind === 'content_issue')
    .map(o => [new URL(o.url).pathname, o.issue])), { '/donate': 'dead_link', '/wishlist': 'soft_404',
    '/volunteer': 'parked_domain', '/redirect': 'domain_mismatch', '/expired': 'campaign_ended' });
  assert.equal(observations.filter(o => o.verified_live).length, 2);
  assert.doesNotMatch(JSON.stringify(observations), /unused|This campaign/);
});

test('facts compare HTML raw bytes and each validator independently, and report unreachable sources', async () => {
  const inventory = contentInventory({ facts: { facts: [facts.facts[0]] } });
  const original = '<p>Public copy</p>';
  const previous = await monitorContent(inventory, page(original, { headers: validators }));
  for (const [body, headers, expected] of [
    [original, { ...validators, etag: '"new"' }, 'etag'],
    [original, { ...validators, 'last-modified': 'Thu, 10 Dec 2026 12:00:00 GMT' }, 'last_modified'],
    [original + '<!--revision-->', validators, 'raw_sha256'],
  ]) {
    const { observations: [obs] } = await monitorContent(inventory, { ...page(body, { headers }), previous });
    assert.equal(obs.kind, 'content_changed');
    assert.deepEqual(JSON.parse(obs.evidence_json).signals, [expected]);
  }
  const { observations: [failed] } = await monitorContent(inventory, offline(async () => { throw new Error('raw failure'); }));
  assert.equal(failed.issue, 'unreachable');
  assert.doesNotMatch(JSON.stringify(failed), /raw failure/);
});

test('fact PDFs use raw fingerprints and 304 revalidation carries hashes, never treating a stray 304 as live', async () => {
  const inventory = contentInventory({ facts: { facts: [facts.facts[0]] } });
  const bytes = value => Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.from([value])]);
  const document = value => page(bytes(value), { headers: { ...validators, 'content-type': 'application/pdf' } });
  const previous = await monitorContent(inventory, document(255));
  const [before] = previous.observations;
  assert.equal(before.verified_live, true);
  assert.equal(before.raw_sha256, sha256(bytes(255)));
  assert.equal(before.content_hash, before.raw_sha256);
  const { observations: [after] } = await monitorContent(inventory, { ...document(254), previous });
  assert.equal(after.kind, 'content_changed');
  assert.ok(JSON.parse(after.evidence_json).signals.includes('raw_sha256'));
  const calls = [];
  const cached = offline(async (_, req) => {
    calls.push(new Headers(req.headers));
    return new Response(null, { status: 304 });
  });
  const { observations: [confirmed] } = await monitorContent(inventory, { ...cached, previous });
  assert.equal(calls[0].get('if-none-match'), validators.etag);
  assert.equal(calls[0].get('if-modified-since'), modified);
  for (const k of ['verified_live', 'etag', 'last_modified', 'content_hash', 'raw_sha256', 'semantic_hash', 'pdf'])
    assert.equal(confirmed[k], before[k], k);
  assert.equal(confirmed.kind, 'content_checked');
  assert.equal((await monitorContent(inventory, cached)).observations[0].verified_live, false);
  const bad = await monitorContent(inventory, { ...cached, previous: { observations: [{ ...before, verified_live: false }] } });
  assert.equal(bad.observations[0].verified_live, false);
});

test('repeatable --previous compares the newest healthy website and content baselines and emits counts only', async t => {
  const file = workspace(t);
  writeFileSync(file('input'), JSON.stringify({ listings: [listing] }));
  const content = { help: { orgs: [help.orgs[1]] }, facts: { facts: [facts.facts[0]] } };
  const args = ['--input', file('input'), '--content', 'help,facts'];
  await run([...args, '--out', file('original.json')], { content, ...page('Open <time>8 AM</time>', { headers: validators }) });
  const first = read(file('original.json'));
  assert.equal(first.observations.length, 3);
  const web = first.observations.find(o => !o.content_kind);
  writeFileSync(file('web'), JSON.stringify({ ...first, observations: [web] }));
  writeFileSync(file('content'), JSON.stringify({ ...first, observations: first.observations.filter(o => o.content_kind) }));
  writeFileSync(file('stale'), JSON.stringify({ finished_at: '2020-01-01', observations: [{ ...web, etag: '"stale"' }] }));
  const requests = [];
  const report = await run([...args, '--previous', file('web'), '--previous', file('content'), '--previous', file('stale'),
    '--out', file('next.json'), '--digest', file('digest.md')], { content, ...offline(async (url, req) => {
    requests.push(new Headers(req.headers).get('if-none-match'));
    if (url.endsWith('/redirect')) return new Response('Campaign has ended.');
    return new Response('Open <time>9 AM</time>', { headers: validators });
  }) });
  assert.deepEqual(requests, [validators.etag, validators.etag, validators.etag]);
  const bundle = read(file('next.json'));
  assert.deepEqual(bundle.observations.map(o => o.kind), ['content_changed', 'content_issue', 'content_changed']);
  assert.equal(bundle.observations[0].content_hash, web.content_hash);
  assert.notEqual(bundle.observations[0].semantic_hash, web.semantic_hash);
  assert.equal(bundle.proposals.length, 0);
  assert.match(report, /2 content changes/);
  assert.match(report, /1 content issue/);
  assert.doesNotMatch(report + readFileSync(file('digest.md'), 'utf8'), /example|clinic|program|version-1|518|https?:\/\//i);
  assert.doesNotMatch(digest(bundle, { siteName: 'secret' }).markdown, /secret/);
});

test('old website hashes work, noisy markup is ignored, 304 and failed baselines never produce changes', async () => {
  const previous = await check('Open<script>old</script>');
  const [obs] = previous.observations;
  const watch = async (body, baseline = previous) => (await monitorWebsites([listing],
    { ...page(body), previous: baseline })).observations[0];
  assert.equal((await watch('Open<script>new</script>')).kind, 'healthy');
  assert.equal((await watch('Changed', { observations: [{ url: website, content_hash: obs.content_hash }] })).kind, 'content_changed');
  assert.equal((await watch('Changed', { observations: [{ ...obs, verified_live: false }] })).kind, 'healthy');
  assert.equal((await watch('This domain is for sale')).kind, 'parked_domain');
  const valid = await monitorWebsites([listing], page('Open', { headers: validators }));
  const cached = await monitorWebsites([listing], { ...page(null, { status: 304 }), previous: valid });
  assert.equal(cached.observations[0].verified_live, true);
  assert.equal(cached.observations[0].content_hash, valid.observations[0].content_hash);
  assert.equal(cached.observations[0].kind, 'not_modified');
  assert.deepEqual(cached.proposals, []);
});

test('content-only dry-run reads the public JSON inventory offline and never starts listing connectors', async () => {
  const inventory = contentInventory({ help: read('public/content/help.json'), facts: read('public/content/facts.json') });
  const urls = new Set(inventory.map(row => row.url));
  const calls = [];
  const report = await run(['--content', 'help,facts', '--dry-run'], offline(async url => {
    calls.push(url);
    return new Response('Public content');
  }));
  assert.equal(calls.length, urls.size);
  assert.match(report, new RegExp(inventory.length + ' content links checked'));
  assert.doesNotMatch(report, /https?:\/\//);
  await assert.rejects(run(['--content', 'other', '--dry-run']), /Unknown content/);
});

const base = 'https://directory.example.org';
const linkFixture = {
  '/api/listings': { listings: [listing, { id: 'h-current', public_id: 'h-current', name: 'Restricted Program',
    website: 'https://masked.example.org/private-page', sources: [{ url: 'https://masked.example.org/source' }] },
  { id: legacyNeutralId('legacy-reference'), name: 'Older Program', is_sensitive: true },
  { id: 'inactive', retired: true, name: 'No longer listed', website: 'https://removed.example.org/' }],
  categories: ['Food'] },
  '/content/learn.json': { sections: [{ entries: [{ q: 'Question', related_categories: ['Food', 'Missing'],
    sources: [{ url: 'https://restricted.example.org/check' }] }] }] },
  '/content/needs.json': { intro_sources: [{ url: 'https://moved.example.org/old' }] },
  '/content/help.json': { orgs: [
    { listing_id: 'original', public_id: 'h-current', name: 'Restricted Program', donate_url: 'https://masked.example.org/donate' },
    { listing_id: 'legacy-reference', name: 'Older Program', volunteer_url: 'https://hidden.example.org/help' },
    { listing_id: listing.id, name: listing.name, wishlist_url: 'https://clinic.example.org/wish' },
    { listing_id: 'expired', name: 'Missing Listing' }] },
  '/content/facts.json': { facts: [{ id: 'number', source_url: source }, { id: 'again', source_url: source + '#part' },
    { id: 'slow', source_url: 'https://limited.example.org/fact' }] },
};

function linksOffline(calls, browser) {
  return { ...offline(async (url, init) => {
    calls.push([url, init.method]);
    if (url.startsWith(base)) return Response.json(linkFixture[new URL(url).pathname]);
    if (url.endsWith('/old')) return Response.redirect('https://moved.example.org/new', 301);
    if (url.endsWith('/private-page')) return Response.redirect('https://hidden.example.org/destination', 301);
    if (url.endsWith('/fact')) return new Response(null, { status: 429 });
    if (url.endsWith('/check')) return new Response(null, { status: 403 });
    if (url === source || url.endsWith('/donate')) return new Response(null, { status: 404 });
    return new Response(null, { status: 200 });
  }), quiet: true, browserPauseMs: 0, openReader: async () => ({
    async read(url) {
      browser.push(url);
      return { ok: true, status: 200, finalUrl: url, text: 'Open' };
    },
    async close() {},
  }) };
}

test('link-check --json accompanies Markdown, resolves help aliases, checks facts, masks sensitive references and respects 429', async t => {
  const file = workspace(t), calls = [], browser = [];
  await runLinkCheck(['--base', base, '--out', file('links.md'), '--json', file('out/links.json'), '--allow-browser'],
    linksOffline(calls, browser));
  const json = read(file('out/links.json')), md = readFileSync(file('links.md'), 'utf8');
  assert.deepEqual(Object.keys(json), ['ok', 'broken', 'moved', 'hand', 'stale_refs']);
  assert.deepEqual(json.stale_refs.map(s => s.ref), ['Missing', 'expired']);
  assert.equal(json.broken.find(r => r.url === source).used.length, 2);
  assert.ok(json.ok.some(r => r.url === website));
  assert.equal(json.moved.find(r => r.url.endsWith('/old')).finalUrl, 'https://moved.example.org/new');
  assert.equal(json.hand.length, 1);
  assert.equal(json.hand[0].status, 429);
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/fact')), [['https://limited.example.org/fact', 'HEAD']]);
  assert.deepEqual(browser, ['https://restricted.example.org/check']);
  assert.ok(calls.some(([url]) => url.endsWith('/content/facts.json')));
  assert.ok(calls.every(([url]) => !url.includes('removed.example.org')));
  assert.match(md, /Fact: number/);
  assert.match(md, /Restricted listing/);
  assert.doesNotMatch(md + JSON.stringify(json), /Restricted Program|Older Program|masked\.example|hidden\.example|private-page|h-current|legacy-reference|destination/);
});

test('link-check --from-report intersects Markdown and JSON with the current active inventory', async t => {
  const file = workspace(t);
  const removed = 'https://removed.example.org/';
  writeFileSync(file('prior.md'), '## Broken (2)\n| ' + source + ' | gone |\n| ' + removed + ' | old |');
  writeFileSync(file('prior.json'), JSON.stringify({ broken: [{ url: source }], moved: [{ url: removed }], ok: [{ url: website }] }));
  for (const prior of ['prior.md', 'prior.json']) {
    const calls = [];
    const result = await runLinkCheck(['--base', base, '--out', file('results.md'), '--from-report', file(prior)],
      linksOffline(calls, []));
    assert.deepEqual(calls.filter(([url]) => !url.startsWith(base)), [[source, 'HEAD'], [source, 'GET']]);
    assert.deepEqual(result.broken.map(row => row.url), [source]);
    assert.equal(result.ok.length, 0);
  }
});

test('a challenge header or an untrusted baseline overrides a putative 304 success', async () => {
  const okPage = page('Open', { headers: validators });
  const blocked = page(null, { status: 304, headers: { 'cf-mitigated': 'challenge' } });
  const previous = await monitorWebsites([listing], okPage);
  const denied = await monitorWebsites([listing], { ...blocked, previous });
  assert.equal(denied.observations[0].page_kind, 'blocked');
  assert.equal(denied.observations[0].verified_live, false);
  const inventory = contentInventory({ facts });
  const deniedFacts = await monitorContent(inventory, { ...blocked, previous: await monitorContent(inventory, okPage) });
  assert.ok(deniedFacts.observations.every(row => !row.verified_live && row.issue === 'blocked'));
  const priorFailure = { ...previous.observations[0], http_status: 403 };
  const unverified = await monitorWebsites([listing], { ...page(null, { status: 304 }), previous: [priorFailure] });
  assert.equal(unverified.observations[0].verified_live, false);
  const fakeFile = await monitorContent(inventory, page('<html><h1>Checking if the site connection is secure</h1></html>',
    { headers: { 'content-type': 'application/pdf' } }));
  assert.ok(fakeFile.observations.every(row => !row.verified_live && row.issue === 'blocked'));
});

test('generated timestamps outside time elements are ignored but visible machine-readable dates are material', async () => {
  const first = '2026-10-01T10:00:00Z', next = '2026-10-02T11:00:00Z';
  const fetch = (stamp, value) => safeFetch(website, page('Open ' + stamp + ' <time>' + value + '</time>'));
  const a = await fetch(first, first), b = await fetch(next, first), c = await fetch(next, next);
  assert.equal(a.semanticHash, b.semanticHash);
  assert.notEqual(b.semanticHash, c.semanticHash);
  assert.equal(a.contentHash, c.contentHash);
});

test('conflicting link text, questions, split negations and ambiguous structured claims fail closed', async () => {
  assert.deepEqual(await changes('Call <a href="tel:5185550111">518-555-0122</a>'), {});
  assert.deepEqual(await changes('Are you accepting new patients? Call to find out.'), {});
  assert.deepEqual(await changes('Accepting new patients subject to approval.'), {});
  assert.equal((await changes('We are no longer<br>accepting new clients.')).accepting_status, 'not_accepting');
  assert.deepEqual((await check('We are not<br>permanently closed.')).proposals, []);
  assert.deepEqual(extractOrganizationClaims([{ '@type': 'Organization', telephone: '5185550111' },
    { '@type': 'Hospital', telephone: '5185550122' }]), {});
  assert.deepEqual(normalizeOpeningHours(['Mo-Fr 09:00-17:00', 'Sa-Su closed']), normalizeOpeningHours('Weekdays 9-5'));
  assert.deepEqual(await changes('Hours: Mon 9-5. Tue 10-4. Wed 9-5.'), { hours: 'Mon 9-5. Tue 10-4. Wed 9-5' });
});

test('an additional OASAS location sharing the primary admission line does not displace the primary site', () => {
  const sites = parseOasas(JSON.stringify([{ ...oasas, ADDITIONAL_LOCATION_STREET: '55 Oak Avenue',
    ADDITIONAL_LOCATION_CITY: 'Willow', ADDITIONAL_LOCATION_ZIP: '12346', ADDITIONAL_LOCATION_COUNTYNAME: 'Cedar' }]), region);
  const main = { ...listing, phone: '5185550111 x25', service_modes: ['telehealth'] };
  const bundle = stageProposals({ listings: [main], candidates: sites, region });
  assert.deepEqual(bundle.proposals.map(p => p.fields), [{ phone: '5185550111 x27' }]);
  assert.deepEqual(bundle.discoveries.map(d => d.address), ['55 Oak Avenue, Willow, 12346']);
  const secondary = { ...main, id: 'other', phone: '5185550122', address: '55 Oak Ave, Willow, NY 12346' };
  const known = stageProposals({ listings: [main, secondary], candidates: sites, region });
  assert.deepEqual(known.discoveries, []);
  assert.equal(known.proposals.find(p => p.listing_id === secondary.id).fields.phone, '5185550111 x27');
});

test('a town by itself is not an address match and untrusted heartbeat slots cannot carry strings', () => {
  const listingWithoutStreet = { ...listing, address: 'Willow, NY 12345' };
  assert.deepEqual(reconcileRecords([{ ...record, address: 'Willow, 12345' }], [listingWithoutStreet], { region }), []);
  const result = stageProposals({ observations: [{ listing_id: 'h-opaque', url: website,
    final_url: website, http_status: 'free text', verified_live: 'free text', content_hash: 'free text' }] });
  assert.doesNotMatch(JSON.stringify(result), /opaque|free text|program/);
});

test('different programs share an in-flight contact request across workers and reuse exact HTTPS probes', async () => {
  const calls = [];
  const result = await monitorWebsites([listing, { ...listing, id: 'b', website: website + '-two' },
    { ...listing, id: 'c', website: website.replace('https:', 'http:') }], offline(async url => {
    calls.push(url);
    return new Response(url.endsWith('/contact') ? 'Main line: 518-555-0111' : '<a href="/contact">Contact</a>');
  }));
  assert.equal(calls.filter(u => u === website).length, 1);
  assert.equal(calls.filter(u => u === 'https://clinic.example.org/contact').length, 1);
  assert.equal(calls.filter(u => u === 'http://clinic.example.org/contact').length, 1);
  assert.equal(result.proposals.filter(p => p.fields.phone === '5185550111').length, 3);
  assert.equal(result.proposals.filter(p => p.proposal_type === 'https_upgrade').length, 1);
});

test('subpage cache hits still enforce exact origin and do not follow a cached redirect to a different host', async () => {
  const contact = 'https://clinic.example.org/contact';
  const result = await monitorWebsites([{ ...listing, id: 'contact', website: contact }, listing], offline(async url => {
    if (url === contact) return Response.redirect('https://www.clinic.example.org/contact');
    if (url.includes('www.')) return new Response('Main office: 518-555-0111');
    return new Response('<a href="/contact">Contact</a>');
  }));
  assert.deepEqual(result.proposals.map(p => p.listing_id), ['contact']);
});

test('browser navigation rejects a missing response, persistent checks and challenge headers even on long pages', async () => {
  for (const [status, titles, headers, ok, challenged] of [
    [null, ['Home'], {}, false, false],
    [200, ['Just a moment', 'Just a moment'], {}, false, true],
    [200, ['Home'], { 'cf-mitigated': 'challenge' }, false, true],
    [200, ['Checking your browser', 'Home'], {}, true, false],
    [200, ['Home'], {}, true, false],
  ]) {
    let closed = false;
    const readPage = readerForContext({ async newPage() {
      return { async goto() { return status === null ? null : { status: () => status, headers: () => headers }; },
        async waitForTimeout() {}, async title() { return titles.shift(); }, async evaluate() { return 'Content '.repeat(1000); },
        url: () => website, async close() { closed = true; } };
    } });
    const result = await readPage(website);
    assert.equal(result.status, status ?? 0);
    assert.equal(result.challenged, challenged);
    assert.equal(result.ok, ok);
    assert.equal(closed, true);
    assert.equal(titles.length, 0);
  }
});

test('a help destination is compared with the current listing domain even when an earlier URL returns 304', async () => {
  const card = { orgs: [{ id: 'ways', listing_id: listing.id, donate_url: 'https://clinic.example.org/give' }] };
  const inventory = website => contentInventory({ help: card, listings: [{ ...listing, website }] });
  const previous = await monitorContent(inventory(website), page('Open', { headers: validators }));
  assert.equal(previous.observations[0].kind, 'content_checked');
  const result = await monitorContent(inventory('https://other.example.org/'), { ...page(null, { status: 304 }), previous });
  assert.equal(result.observations[0].issue, 'domain_mismatch');
});

test('statewide OASAS HTML screens hidden data and skips an overlong program without losing the next', () => {
  const item = (id, detail) => '<p>Test Program (' + id + ')</p><p>Program Type: Clinic</p><p>Service Type: Outpatient</p>' +
    '<p>Address: 12 Main Street</p><p>Admission Phone: 518-555-0111</p>' + detail;
  const rows = parseOasas('<h2>Cedar County</h2><p>Agency (12)</p><p>Programs:</p>' +
    item('11', '<input type="hidden" value="direct line">') +
    item('22', '<p>Other details</p>'.repeat(40)) + item('33', '<input checked>Telepractice'), region);
  assert.deepEqual(rows.map(row => row.external_id), ['12:33']);
  assert.deepEqual(rows[0].service_modes, ['telehealth']);
});

test('local JSON-LD keeps a stable event identity and evaluates durations without admitting cancelled events', () => {
  const item = { '@id': 'pop-up', '@type': ['Thing', 'Event'], name: 'Food distribution', startDate: '2030-05-01T09:00:00Z',
    duration: 'PT90M' };
  const body = ld({ '@graph': [item, { ...item, '@id': 'cancel', eventStatus: 'https://schema.org/EventCancelled' }] });
  const { events } = parseFeed(body, { county: 'Cedar', url: 'https://calendar.example.org/' }, region, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].external_id, 'pop-up');
  assert.equal(events[0].ends_at - events[0].starts_at, 5400);
});

test('routine day-of-week closures, discontinued newsletters, and disconnected numbers do not trigger closure proposals', async () => {
  for (const text of [
    'Closed Sundays.',
    'Clinic is closed Sundays.',
    'Program is closed Mondays.',
    'Service closed Sat & Sun.',
    'Clinic is closed weekends.',
    'Temporarily closed on weekends.',
    'Sundays: clinic is closed.',
    'Newsletter discontinued.',
    'Our monthly newsletter has been discontinued.',
    'Disconnected number.',
    'Our old fax line is disconnected.',
    'Old phone number discontinued; call 518-555-0199.',
  ]) {
    const { proposals } = await check(text);
    assert.ok(!proposals.some(p => p.proposal_type === 'closure_signal'), text);
  }
  for (const text of ['Permanently closed.', 'This service was discontinued.']) {
    const { proposals } = await check(text);
    assert.equal(proposals[0]?.proposal_type, 'closure_signal', text);
  }
});

test('reconcile-records does not match identical street addresses across different counties', () => {
  const multiRegion = {
    counties: ['Cedar', 'Pine'],
    stateCode: 'NY',
    townCounty: { Willow: 'Cedar', Oakville: 'Pine' },
    zips: {},
  };
  const cedarListing = {
    ...listing,
    id: 'cedar-clinic',
    address: '12 Main Street, Willow, NY 12345',
    town: 'Willow',
    serves_counties: ['Cedar'],
  };
  assert.deepEqual(reconcileRecords(
    [{ ...record, county: 'Pine', address: '12 Main St', town: '' }],
    [cedarListing],
    { region: multiRegion },
  ), []);
  assert.deepEqual(reconcileRecords(
    [{ ...record, county: 'Pine', address: '12 Main St', town: '' }],
    [{ ...cedarListing, address: '12 Main Street', town: '' }],
    { region: multiRegion },
  ), []);
  assert.deepEqual(reconcileRecords(
    [{ ...record, county: '', address: '12 Main St', town: '' }],
    [cedarListing],
    { region: multiRegion },
  ), []);
  const sameCounty = reconcileRecords(
    [{ ...record, county: 'Cedar', address: '12 Main St', town: '' }],
    [cedarListing],
    { region: multiRegion },
  );
  assert.equal(sameCounty.length, 1);
  assert.equal(sameCounty[0].listing_id, 'cedar-clinic');
});

test('page-text blocks private, localhost, non-http(s), and rebinding URLs before navigation and via route interception', async () => {
  let gotoCalls = 0;
  let routeHandler;
  const mockContext = {
    async newPage() {
      return {
        async route(_pattern, fn) { routeHandler = fn; },
        async goto() { gotoCalls++; return { status: () => 200, headers: () => ({}) }; },
        async waitForTimeout() {},
        async title() { return 'Home'; },
        async evaluate() { return 'Content'; },
        url: () => website,
        async close() {},
      };
    },
  };
  const readPage = readerForContext(mockContext);
  for (const unsafe of [
    'http://127.0.0.1/admin',
    'http://localhost/secret',
    'http://10.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://[::1]/',
    'http://printer.local/',
    'file:///etc/passwd',
    'ftp://example.org/file',
    'https://user:pass@example.org/',
  ]) {
    const res = await readPage(unsafe);
    assert.equal(res.ok, false, unsafe);
    assert.match(res.error, /Blocked/i, unsafe);
  }
  assert.equal(gotoCalls, 0);

  const rebindRead = readerForContext(mockContext, { lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }] });
  const rebindRes = await rebindRead('https://rebind.example.org/');
  assert.equal(rebindRes.ok, false);
  assert.match(rebindRes.error, /Blocked/i);
  assert.equal(gotoCalls, 0);

  const allowedRes = await readPage(website);
  assert.equal(allowedRes.ok, true);
  assert.equal(gotoCalls, 1);
  assert.equal(typeof routeHandler, 'function');

  for (const [reqUrl, expectAborted] of [
    ['http://127.0.0.1/sub', true],
    ['http://10.1.2.3/sub', true],
    ['http://169.254.169.254/latest', true],
    ['http://192.168.0.1/x', true],
    ['http://172.31.255.255/x', true],
    ['http://[::1]/x', true],
    ['http://localhost/x', true],
    ['http://nas.local/x', true],
    ['file:///etc/passwd', true],
    ['https://clinic.example.org/asset.js', false],
  ]) {
    let aborted = false, continued = false;
    await routeHandler({
      request: () => ({ url: () => reqUrl }),
      abort: () => { aborted = true; },
      continue: () => { continued = true; },
    });
    assert.equal(aborted, expectAborted, reqUrl);
    assert.equal(continued, !expectAborted, reqUrl);
  }
});
