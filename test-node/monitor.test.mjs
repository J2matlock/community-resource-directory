import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { importBundle as importAutomationBundle } from '../src/db/automation.js';
import { MAX_JSON_BYTES, readOptionalJson } from '../src/http.js';
import { assertSafeUrl, isBlockedIp, safeFetch, normalizeTextForHash } from '../scripts/monitor/safe-fetch.mjs';
import { monitorWebsites } from '../scripts/monitor/web-monitor.mjs';
import { nysSocrata } from '../scripts/monitor/connectors/nys-socrata.mjs';
import { hrsaHealthCenters } from '../scripts/monitor/connectors/hrsa-health-centers.mjs';
import { oasasExport } from '../scripts/monitor/connectors/oasas-export.mjs';
import { npiExpanded } from '../scripts/monitor/connectors/npi-expanded.mjs';
import { localFeeds, parseFeed } from '../scripts/monitor/connectors/local-feeds.mjs';
import { dedupAndScore, normalizePhone, normalizeAddress } from '../scripts/monitor/dedup-and-score.mjs';
import { splitBundle, stageProposals } from '../scripts/monitor/stage-proposals.mjs';
import { digest } from '../scripts/monitor/digest.mjs';
import { REGION } from '../src/region.js';
import { run } from '../scripts/monitor/run.mjs';

const address = { address: '8.8.8.8', family: 4 };
const region = { counties: ['Warren'], state: 'NY', townCounty: { Queensbury: 'Warren' } };
const offline = fetchImpl => ({ intervalMs: 0, lookupImpl: async () => [address], fetchImpl });
const reply = value => offline(async () => new Response(typeof value === 'string' ? value : JSON.stringify(value)));
const listing = { id: 'one', website: 'http://example.org/info?q=y', phone: '5185550100', name: 'Test Organization' };
const started_at = '2026-12-17T15:00:00.000Z';

test('reject unsafe schemes, literals, aliases and mixed DNS answers before making requests', async () => {
  for (const ip of ['0.0.0.0', '10.2.3.4', '127.255.0.1', '172.16.0.1', '172.31.255.255',
    '192.168.3.4', '169.254.169.254', '100.64.0.1', '100.127.255.254', '198.18.0.1',
    '192.0.2.1', '224.0.0.1', '255.255.255.255', '::', '::1', '2::1', 'fe80::1', 'fc00::1', 'fd00::1',
    '::ffff:127.0.0.1', '::ffff:808:808', '2001:db8::1', '64:ff9b::1', '2002::1', 'ff02::1']) {
    assert.equal(isBlockedIp(ip), true, ip);
    await assert.rejects(assertSafeUrl('http://' + (ip.includes(':') ? '[' + ip + ']' : ip)), /Blocked/);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111']) assert.equal(isBlockedIp(ip), false);
  for (const url of ['file:///etc/hosts', 'ftp://example.org', 'http://localhost.', 'http://2130706433',
    'https://user:pass@example.org', 'data:text/plain,hi']) await assert.rejects(assertSafeUrl(url), /Blocked/);
  await assert.rejects(assertSafeUrl(listing.website, { lookupImpl: async (host, opts) => {
    assert.equal(host, 'example.org');
    assert.deepEqual(opts, { all: true });
    return [address, { address: '::1', family: 6 }];
  } }), /Blocked/);
});

test('revalidate redirects, including DNS changes on the same host, cap at five hops', async () => {
  for (const location of ['http://169.254.169.254', 'http://[::1]', 'file:///tmp', '/next']) {
    let calls = 0, lookups = 0;
    await assert.rejects(safeFetch(listing.website, {
      ...offline(async (_, init) => {
        calls++;
        assert.equal(init.redirect, 'manual');
        assert.ok(init.headers['User-Agent'].startsWith((REGION.siteName.replace(/[^a-z0-9]/gi, '') || 'Directory') + '-Monitor'));
        assert.ok(init.headers['User-Agent'].includes(REGION.domain));
        return new Response(null, { status: 302, headers: { location } });
      }),
      lookupImpl: async () => lookups++ ? [{ address: '127.0.0.1', family: 4 }] : [address],
    }), /Blocked/);
    assert.equal(calls, 1);
  }
  let count = 0;
  await assert.rejects(safeFetch(listing.website, offline(async () => {
    count++;
    return Response.redirect(listing.website);
  })), /Too many redirects/);
  assert.equal(count, 6);
});

test('enforce streamed byte cap, timeout, per-host serialization and stable hashing', async () => {
  await assert.rejects(safeFetch(listing.website, { ...reply('ééé'), maxBytes: 5 }), /byte limit/);
  await assert.rejects(safeFetch(listing.website, { ...offline(() => new Promise(() => {})), timeoutMs: 10 }), /timed out/);
  let active = 0, peak = 0;
  const request = offline(async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 4));
    active--;
    return new Response('done');
  });
  await Promise.all([safeFetch(listing.website, request), safeFetch(listing.website, request)]);
  assert.equal(peak, 1);
  assert.equal(normalizeTextForHash('<style>x</style><script>a</script>Help <input name="csrf" value="x"> 2026-01-01T10:00:00Z'), 'Help');
  assert.equal(normalizeTextForHash('Help CSRF_token=abc123'), 'Help');
});

test('healthy page and exact matching HTTPS probe record structured evidence', async () => {
  const calls = [];
  const { observations: [o], proposals: [p] } = await monitorWebsites([listing], offline(async url => {
    calls.push(url);
    return new Response('Help <script>' + url + '</script>');
  }));
  assert.deepEqual(calls, [listing.website, 'https://example.org/info?q=y']);
  assert.equal(o.verified_live, true);
  assert.equal(o.http_status, 200);
  assert.equal(o.final_url, listing.website);
  assert.match(o.content_hash, /^[a-f0-9]{64}$/);
  assert.equal(p.proposal_type, 'https_upgrade');
  assert.equal(p.fields.website.new_value, calls[1]);
  const evidence = JSON.parse(p.evidence_json);
  assert.equal(evidence.tls_verified && evidence.content_matched, true);
  assert.equal(evidence.final_url, calls[1]);
  assert.equal(evidence.http_status, 200);
  assert.equal(evidence.content_hash, o.content_hash);
  for (const field of ['content_hash', 'final_url', 'http_status', 'content_matched', 'tls_verified']) {
    const incomplete = { ...p, evidence_json: JSON.stringify({ ...evidence, [field]: undefined }) };
    assert.deepEqual(stageProposals({ proposals: [incomplete] }).proposals, []);
  }
});

test('never upgrade on changed host/path, content mismatch, failed TLS, sensitive or donation pages', async () => {
  for (const target of ['https://elsewhere.org/', 'https://example.org/other', 'https://example.org/info?q=z']) {
    const result = await monitorWebsites([listing], offline(async url =>
      url === listing.website ? Response.redirect(target, 301) : new Response('Help')));
    assert.ok(!result.proposals.some(p => p.proposal_type === 'https_upgrade'));
    if (target.includes('elsewhere')) assert.equal(result.proposals[0].fields.website, target);
  }
  for (const probe of [async url => new Response(url), async url => {
    if (url.startsWith('https:')) throw new Error('TLS failure');
    return new Response('Help');
  }]) {
    const result = await monitorWebsites([listing], offline(probe));
    assert.equal(result.proposals.length, 0);
    assert.equal(result.observations[0].verified_live, true);
  }
  const sensitive = { ...listing, id: 'h-alias', is_sensitive: true };
  const result = await monitorWebsites([sensitive, { ...listing, website: 'http://example.org/%64onate' }], reply('Help'));
  assert.equal(result.proposals.length, 0);
  assert.equal(result.observations[0].listing_id, undefined);
});

test('closure, access changes and dead pages go to review', async () => {
  const row = { ...listing, website: 'https://example.org/', hours: 'Mon 8-10' };
  const { proposals } = await monitorWebsites([row], reply('Temporarily closed. Phone (518) 555-0123. Hours: Tue 8-11. Walk-ins welcome. Waitlist.'));
  assert.equal(proposals[0].proposal_type, 'closure_signal');
  assert.deepEqual(proposals[1].fields, { phone: '5185550123', hours: 'Tue 8-11', intake_method: ['walk_in'], accepting_status: 'waitlist' });
  for (const status of [404, 410]) {
    const result = await monitorWebsites([row], offline(async () => new Response('', { status })));
    assert.equal(result.observations[0].verified_live, false);
    assert.equal(JSON.parse(result.proposals[0].evidence_json).signal, 'dead_link');
  }
});

test('SODA queries and normalizes OMH, SNAP, WIC and community facilities', async () => {
  const data = {
    '6nvr-tbv8': { program_county: 'WARREN', program_name: 'Support', program_phone: '518-555-0111' },
    'qq4h-8p86': { county: 'Warren', market_name: 'Market', snap_status: 'Yes', market_link: { url: 'https://example.org' } },
    'g4i5-r6zx': { counties_boroughs_served: 'Warren', agency_name: 'WIC Office', site_number: '12' },
    'vn5v-hh5r': { county: 'Warren', facility_name: 'Center', description: 'Community clinic' },
  };
  const result = await nysSocrata({ region, ...offline(async url => {
    assert.match(new URL(url).searchParams.get('$where'), /'WARREN'/);
    const id = url.match(/resource\/(.{9})/)[1];
    return Response.json([data[id], { county: 'Saratoga', name: 'Outside' }]);
  }) });
  assert.deepEqual(result.map(r => r.category), ['Mental Health', 'Food', 'Food', 'Medical']);
  assert.equal(result[0].phone, '5185550111');
  assert.equal(result[1].website, 'https://example.org');
});

test('OASAS CSV and JSON use program county, public signals and no staff', async () => {
  const csv = 'Program Name,Program County,Program Type,Services,Program Director\n"Help, Inc",Warren,Clinic,Walk-in telehealth MAT,Staff\nOther,Albany,,,';
  const result = await oasasExport({ ...reply(csv), region });
  assert.equal(result.length, 1);
  assert.equal(result[0].name, 'Help, Inc');
  assert.deepEqual(result[0].service_modes, ['telehealth']);
  assert.deepEqual(result[0].intake_method, ['walk_in']);
  assert.equal(result[0].payload.medication_assisted, true);
  assert.doesNotMatch(JSON.stringify(result), /Staff/);
  const programs = await oasasExport({ ...reply([{ PROGRAM_NUMBER: 3, PROVIDER_NUMBER: 8,
    PROGRAM_NAME: 'Clinic', PROGRAM_COUNTY: 'Warren', PROVIDER_COUNTY: 'Albany' }]), region });
  assert.equal(programs[0].external_id, '8:3');
  const report = '<h2>Warren County</h2><div>Organization (123)</div><div>Programs:</div>' +
    '<td>Clinic (456)<br>Program Type: Outpatient<br>Service Type: Clinic</td>' +
    '<td>Address:</td><td>1 Main Street<br>Queensbury, NY 12804</td><td>Admission Phone: 518-555-0123<br>' +
    'Program Director: Staff<br>518-555-0101<input checked>Telehealth Services</td>';
  const [site] = await oasasExport({ region, ...reply(report) });
  assert.equal(site.external_id, '123:456');
  assert.equal(site.phone, '5185550123');
  assert.deepEqual(site.service_modes, ['telehealth']);
  assert.doesNotMatch(JSON.stringify(site), /Staff|0101/);
});

test('HRSA maps active service sites and enforces state and county', async () => {
  const site = { SITE_NM: 'Health', COUNTY_NM: 'Warren County', SITE_SOURCE_ID: 42, SITE_STATE_ABBR: 'NY' };
  const features = [site, { ...site, SITE_STATE_ABBR: 'NJ' }, { ...site, COUNTY_NM: 'Albany' },
    { ...site, HCC_STATUS_DESC: 'Closed' }].map(attributes => ({ attributes }));
  const results = await hrsaHealthCenters({ ...reply({ features }), region });
  assert.equal(results.length, 1);
  assert.equal(results[0].external_id, '42');
});

test('NPPES 2.1 selects community organizations in the practice ZIP', async () => {
  const org = { number: '1', enumeration_type: 'NPI-2', basic: { organization_name: 'Community Clinic' },
    addresses: [{ address_purpose: 'LOCATION', postal_code: '12804', state: 'NY' }],
    taxonomies: [{ code: '261QF0400X', desc: 'Federally Qualified Health Center' }] };
  const results = [org, { ...org, number: '2', taxonomies: [{ desc: 'Dentist' }] },
    { ...org, number: '3', taxonomies: [{ desc: 'Community Behavioral Health' }] },
    { ...org, number: '4', enumeration_type: 'NPI-1' },
    { ...org, number: '5', basic: { organization_name: 'Cosmetic Spa' } },
    { ...org, number: '6', addresses: [{ address_purpose: 'LOCATION', postal_code: '10001' }] }];
  const rows = await npiExpanded({ region, zips: { 12804: 'Warren' }, ...offline(async url => {
    assert.match(url, /version=2.1.*postal_code=12804/);
    return Response.json({ results });
  }) });
  assert.deepEqual(rows.map(r => r.category), ['Medical', 'Dental', 'Mental Health']);
});

const feed = { county: 'Warren', url: 'https://county.example.org/feed', stopId: '1' };
const news = '<item><title>Food assistance</title><pubDate>2026-12-01</pubDate></item>';
test('RSS, Atom, HTML and iCal yield announcements and ordered UTC epochs', async () => {
  const source = news + '<entry><title>Social services</title><link href="/news"/></entry>' +
    '<article><h2>Mobile food pantry</h2><time datetime="2030-07-01T10:00:00"></time></article>' +
    '\nBEGIN:VEVENT\nSUMMARY:Food distribution\nDTSTART;TZID=America/New_York:20300101T100000\nDTEND:20300101T160000Z\nEND:VEVENT';
  const { candidates, events } = await localFeeds({ ...reply(source), feeds: [feed], region, now: 0 });
  assert.equal(candidates.length, 2);
  assert.equal(candidates[1].website, 'https://county.example.org/news');
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(e => e.starts_at).sort(), [Date.UTC(2030, 0, 1, 15) / 1000, Date.UTC(2030, 6, 1, 14) / 1000]);
  assert.ok(events.every(e => Number.isInteger(e.ends_at) && e.ends_at === e.expires_at && e.ends_at > e.starts_at));
});

test('no CDTA stops request or enrichment unless explicitly enabled', async () => {
  const gtfsUrl = 'https://www.cdta.org/gtfs/stops.txt';
  const calls = [];
  const opts = { gtfsUrl, region, feeds: [feed], ...offline(async url => {
    calls.push(url);
    return new Response(url === gtfsUrl ? 'stop_id,stop_name\n1,Center' : news);
  }) };
  const off = await localFeeds(opts);
  assert.deepEqual(calls, [feed.url]);
  assert.equal(off.candidates[0].payload.transit_access, undefined);
  const on = await localFeeds({ ...opts, allowCdtaGtfs: true });
  assert.ok(calls.includes(gtfsUrl));
  assert.equal(on.candidates[0].payload.transit_access, 'Center');
});

const discovery = { source_kind: 'hrsa', external_id: '42', name: 'Community Care, Inc.', category: 'Medical',
  county: 'Warren', phone: '+1 (518) 555-0101', website: 'https://www.example.org/', address: '12 Main Street' };
const draft = { title: 'Mobile food pantry', county: 'Warren', starts_at: 1924992000, ends_at: 1924995600, expires_at: 1924995600 };

test('deduplication, stable scoring and existing directory coverage', () => {
  assert.equal(normalizePhone('+1 518.555.0123 ext 55'), '5185550123');
  assert.equal(normalizeAddress('12 Main Street'), normalizeAddress('12 Main St.'));
  const verified = { ...discovery, website_verified: true, phone_verified: true };
  const rows = [verified, { ...discovery, name: 'Another name', website: 'http://example.org/path' },
    { ...discovery, name: 'The Community Care LLC', phone: '', website: '' },
    { ...discovery, external_id: '7', name: 'Test Organization, Inc.' }];
  const ranked = dedupAndScore(rows, [listing], region);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].score, 1);
  assert.deepEqual(dedupAndScore([...rows].reverse(), [listing], region), ranked);
  assert.equal(dedupAndScore([discovery], [{ name: 'Other', address: '12 Main St.', phone: '5185550101' }]).length, 0);
  const score = dedupAndScore([discovery], [{ category: 'Medical' }])[0].score;
  assert.ok(score > 0 && score < dedupAndScore([discovery])[0].score);
});

test('drop sensitive locations even in nested payloads and events linked by listing ID', () => {
  const secret = '43 Hidden Road';
  const bundle = stageProposals({ started_at, listings: [{ id: 'alias', is_sensitive: true }],
    candidates: [{ ...discovery, category: 'Domestic Violence', address: secret },
      { ...discovery, payload: { notes: 'DV', address: secret } }],
    events: [{ ...draft, title: 'DV program', location_text: secret },
      { ...draft, listing_id: 'alias', location_text: secret },
      { ...draft, summary: 'Domestic violence help at ' + secret }] });
  assert.equal(bundle.discoveries.length + bundle.events.length, 0);
  assert.doesNotMatch(JSON.stringify(bundle), /Hidden/);
});

function sqlite(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync('migrations/' + file, 'utf8'));
  }
  db.exec("INSERT INTO categories (name) VALUES ('Medical')");
  db.prepare("INSERT INTO listings (id,name,category,website,last_checked_online) VALUES (?,?,'Medical',?,'2026-01-01')")
    .run(listing.id, listing.name, listing.website);
  const d1 = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        args: [],
        bind(...args) { this.args = args; return this; },
        first() { return stmt.get(...this.args); },
        all() { return { results: stmt.all(...this.args) }; },
      };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(s => s.all());
        db.exec('COMMIT');
        return results;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return { db, d1 };
}

async function readImport(bundle) {
  const request = new Request('https://example.org/api/admin/automation/import',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bundle) });
  const { body, error } = await readOptionalJson(request);
  assert.equal(error, undefined);
  return body;
}

test('real admin JSON reader and SQLite import, auto-apply, review, draft, digest and replay', async t => {
  const { db, d1 } = sqlite(t);
  const checks = await monitorWebsites([listing], reply('Walk-ins welcome. Call 518-555-0112.'));
  const input = { ...checks, started_at, listings: [listing], candidates: [discovery], events: [draft] };
  const bundle = stageProposals(input);
  assert.deepEqual(Object.keys(bundle), ['idempotency_key', 'source_kind', 'started_at', 'finished_at',
    'observations', 'proposals', 'discoveries', 'events']);
  assert.equal(bundle.idempotency_key, stageProposals(input).idempotency_key);
  const result = await importAutomationBundle(d1, await readImport(bundle), 'owner');
  assert.equal(result.run.status, 'success');
  assert.equal(result.run.auto_applied_count, 1);
  assert.equal(result.run.staged_count, 1);
  assert.equal(result.run.discovery_count, 1);
  const saved = db.prepare('SELECT * FROM listings').get();
  assert.equal(saved.website, 'https://example.org/info?q=y');
  assert.equal(saved.last_checked_online, '2026-01-01');
  assert.equal(saved.last_monitored_at, started_at);
  assert.equal(saved.phone, '');
  assert.equal(db.prepare('SELECT event_status FROM resource_events').get().event_status, 'draft');
  assert.equal(db.prepare('SELECT phone FROM discovery_candidates').get().phone, '5185550101');
  assert.equal((await importAutomationBundle(d1, bundle, 'owner')).idempotent, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM resource_events').get().n, 1);
  const { text, markdown } = digest(bundle);
  assert.match(text, /1 potential Tier 1/);
  assert.match(markdown, /1 Tier 2 change/);
  assert.doesNotMatch(markdown + text, /518|example.org|Main Street|Community Care/);
});

test('split by UTF-8 byte size and import all parts without data loss', async t => {
  const { db, d1 } = sqlite(t);
  const events = Array.from({ length: 66 }, (_, i) => ({ ...draft, title: draft.title + i, summary: 'é'.repeat(1200) }));
  const bundle = stageProposals({ started_at, events });
  const parts = splitBundle(bundle);
  assert.ok(parts.length > 1);
  assert.deepEqual(parts.flatMap(part => part.events), bundle.events);
  for (const part of parts) {
    assert.ok(Buffer.byteLength(JSON.stringify(part)) <= MAX_JSON_BYTES);
    await importAutomationBundle(d1, await readImport(part), 'owner');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM resource_events').get().n, events.length);
});

test('dry-run handles public snapshots, ignores internal rows and reports connector failure without details', async () => {
  const calls = [];
  const report = await run(['--public-url', 'https://directory.example.org/api/listings',
    '--connectors', 'website,hrsa', '--dry-run'], offline(async url => {
    calls.push(url);
    if (url.includes('/api/listings')) return Response.json({ listings: [
      listing, { id: 'hidden', visibility: 'Internal', website: 'https://internal.example.org' },
    ] });
    if (url.includes('hrsa.gov')) throw new Error('Sensitive details');
    return new Response('Open');
  }));
  assert.equal(calls.length, 4);
  assert.match(report, /1 site checked/);
  assert.match(report, /1 public data check failed/);
  assert.doesNotMatch(report, /Sensitive details|hidden|example.org/);
});

test('native transport keeps the original TLS hostname and pins DNS answers', async t => {
  let lookups = 0;
  t.mock.method(https, 'request', (url, opts, callback) => {
    assert.equal(url.hostname, 'example.org');
    assert.equal(opts.rejectUnauthorized, true);
    assert.equal(opts.agent, false);
    opts.lookup(url.hostname, { all: true }, (err, records) => {
      assert.ifError(err);
      assert.deepEqual(records, [address]);
    });
    opts.lookup(url.hostname, {}, (err, ip, family) => {
      assert.ifError(err);
      assert.deepEqual({ address: ip, family }, address);
    });
    return { on() {}, end() {
      callback(Object.assign(Readable.from([Buffer.from('open')]), { statusCode: 200, headers: {} }));
    } };
  });
  const page = await safeFetch('https://example.org/', { intervalMs: 0, lookupImpl: async () => {
    lookups++;
    return [address];
  } });
  assert.equal(page.body, 'open');
  assert.equal(lookups, 1);
});

test('public workflow keeps discovery requests and redirects on government HTTPS sites', async () => {
  const calls = [];
  const report = await run(['--public-url', 'https://directory.example.org/api/listings',
    '--connectors', 'local-feeds', '--government-only', '--dry-run'], {
    feeds: [feed, { county: 'Warren', url: 'https://county.gov/news' }],
    ...offline(async url => {
      calls.push(url);
      return url.endsWith('/api/listings') ? Response.json({ listings: [] }) : Response.redirect(feed.url);
    }),
  });
  assert.deepEqual(calls, ['https://directory.example.org/api/listings', 'https://county.gov/news']);
  assert.match(report, /1 public data check failed/);
});

test('sensitive or private fields are screened before calendar, JSON-LD and Socrata projection', async () => {
  const event = 'BEGIN:VEVENT\nSUMMARY:Food distribution\nDTSTART:20300101T100000Z\n';
  for (const extra of ['DESCRIPTION:Domestic violence program', 'CATEGORIES:DV', 'DESCRIPTION:DOB 01/01/2000',
    'LOCATION:Safe house', 'DESCRIPTION:Domestic vio\r\n lence\nDESCRIPTION:public']) {
    assert.deepEqual(parseFeed(event + extra + '\nEND:VEVENT', feed, region, 0), { events: [], candidates: [] });
  }
  const ld = { '@type': 'Event', name: 'Food distribution', startDate: '2030-01-01', description: 'DV program' };
  assert.deepEqual(parseFeed('<script type="application/ld+json">' + JSON.stringify(ld) + '</script>', feed, region, 0).events, []);
  const row = { county: 'Warren', name: 'Fixture Clinic' };
  const rows = await nysSocrata({ region, sources: [{ id: 'test', category: 'Food' }],
    ...reply([{ ...row, discarded: { warning: 'intimate partner violence' } }, { ...row, mrn: 12345 }, row]) });
  assert.equal(rows.length, 1);
});

test('calendar records keep UID, honor each timezone, match literal towns and reject impossible dates', () => {
  const calendar = 'BEGIN:VEVENT\nUID:event-42\nSUMMARY:Food pantry\nLOCATION:St. Pine\n' +
    'DTSTART;TZID=America/New_York:20300101T100000\nDTEND;TZID=America/Chicago:20300101T110000\nEND:VEVENT';
  const parse = text => parseFeed(text, { url: feed.url }, { ...region, townCounty: { 'St. Pine': 'Warren' } }, 0).events;
  const [event] = parse(calendar);
  assert.equal(event.external_id, 'event-42');
  assert.equal(stageProposals({ events: [event] }).events[0].external_id, event.external_id);
  assert.equal(event.ends_at - event.starts_at, 7200);
  assert.deepEqual(parse(calendar.replace('St.', 'Stx')), []);
  assert.deepEqual(parse(calendar.replaceAll('20300101', '20300230')), []);
  assert.deepEqual(parse(calendar.replace('20300101T110000', '20300230T110000Z')), []);
});

test('extract only structured hours and suppress decoded private evidence and observations', async () => {
  const site = { ...listing, website: 'https://example.org/info' };
  for (const text of ['Hours: Tue 8-11 DOB 01/01/2000', 'Hours: Wed 8-11. DOB 01/01/2000', 'Hours: Jane Example 10-11', 'Hours: DOB 10/10/1990']) {
    assert.deepEqual((await monitorWebsites([site], reply(text))).proposals, []);
  }
  const hours = 'Monday-Friday 9:30 AM–5 PM';
  assert.equal((await monitorWebsites([site], reply('Hours: ' + hours))).proposals[0].fields.hours, hours);
  const encoded = '%2544%254f%2542%252001%252F01%252F2000';
  const proposals = [{ summary: encoded }, { reason: 'direct line' }, { evidence: { nested: encoded } },
    { evidence_json: '{"note":"\\u0044OB 1990"}' }, { fields: [{ reason: encoded }] },
    ...['old_json', 'new_json'].map(key => ({ fields: { hours: { [key]: '"\\u0044OB 1990"' } } }))];
  const bundle = stageProposals({ proposals, observations: [{ final_url: site.website + '?' + encoded },
    { evidence_json: '{"note":"Ask for Jane"}' }] });
  assert.deepEqual(bundle.proposals, []);
  assert.deepEqual(bundle.observations, []);
});

test('sensitive websites keep only origins, and encoded donation links and explicit ports never upgrade', async () => {
  for (const row of [{ ...listing, id: 'h-alias' }, { ...listing, is_sensitive: true }]) {
    const { observations, proposals } = await monitorWebsites([row], offline(async url => url === listing.website
      ? Response.redirect('https://moved.example.org/private?location=hidden') : new Response('Open')));
    assert.deepEqual(proposals, []);
    assert.equal(observations[0].url, 'http://example.org');
    assert.equal(observations[0].final_url, 'https://moved.example.org');
    assert.doesNotMatch(JSON.stringify(observations), /private|hidden|location|alias|info/);
  }
  for (const suffix of [':80/', ':443/', '/%2564onate', '/%2567iving', '/x?next=pay%2570al']) {
    const result = await monitorWebsites([{ ...listing, website: 'http://example.org' + suffix }], reply('Open'));
    assert.deepEqual(result.proposals, []);
  }
});

test('negative claims never become positive access flags', async () => {
  const [row] = await oasasExport({ region, ...reply([{ county: 'Warren', name: 'Clinic',
    services: 'No walk-ins / No telehealth / does not offer MAT' }]) });
  assert.deepEqual(row.intake_method, []);
  assert.deepEqual(row.service_modes, []);
  assert.equal(row.payload.medication_assisted, false);
});

test('stateCode takes precedence and NY-only connectors skip without fetching', async () => {
  const ca = { ...region, stateCode: 'CA', counties: ['Cedar'], zips: { 90210: 'Cedar' } };
  const opts = { region: ca, ...offline(async url => {
    const query = new URL(url).searchParams;
    if (query.has('where')) {
      assert.match(query.get('where'), /SITE_STATE_ABBR='CA'/);
      return Response.json([{ SITE_NM: 'Clinic', COUNTY_NM: 'Cedar', SITE_STATE_ABBR: 'CA' }]);
    }
    assert.equal(query.get('state'), 'CA');
    return Response.json({ results: [] });
  }) };
  assert.deepEqual(await nysSocrata(opts), []);
  assert.deepEqual(await oasasExport(opts), []);
  assert.equal((await hrsaHealthCenters(opts)).length, 1);
  assert.deepEqual(await npiExpanded(opts), []);
});

test('connector recovery resets only its own dataset failures and removes stale parts', async t => {
  const { db, d1 } = sqlite(t);
  const dir = mkdtempSync(join(tmpdir(), 'monitor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.json'), out = join(dir, 'bundle.json');
  writeFileSync(input, '[]');
  for (const name of ['bundle.part2.json', 'bundle-3.json', 'other.part2.json']) writeFileSync(join(dir, name), '{}');
  const feeds = [{ ...feed, url: feed.url + '?id=1' }, { ...feed, url: feed.url + '?id=2' }];
  for (const healthy of [false, true]) {
    await run(['--input', input, '--connectors', 'local-feeds', '--out', out], { feeds, ...offline(async url =>
      new Response('<rss/>', { status: healthy || url.endsWith('2') ? 200 : 503 })) });
    const bundle = JSON.parse(readFileSync(out, 'utf8'));
    const [first, second] = bundle.observations;
    assert.notEqual(first.source_key, second.source_key);
    assert.equal(first.verified_live, healthy);
    assert.equal(second.kind, 'connector_success');
    await importAutomationBundle(d1, bundle, 'owner');
    assert.deepEqual(db.prepare('SELECT consecutive_failures AS n FROM monitor_sources ORDER BY id').all().map(r => r.n),
      [healthy ? 0 : 1, 0]);
  }
  assert.deepEqual(readdirSync(dir).sort(), ['bundle.json', 'input.json', 'other.part2.json']);
});

test('each government dataset uses the same key after an outage, including both Socrata hosts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-government-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.json'), out = join(dir, 'bundle.json');
  writeFileSync(input, '[]');
  async function check(healthy) {
    await run(['--input', input, '--connectors', 'nys-socrata,hrsa,npi,oasas', '--out', out], {
      region, zips: { 12804: 'Warren' }, ...offline(async url => {
        if (!healthy) return new Response('', { status: 503 });
        return Response.json(url.includes('npiregistry') ? { results: [] } : []);
      }),
    });
    const { observations } = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(observations.length, 7);
    assert.ok(observations.every(o => o.verified_live === healthy));
    const keys = new Set(observations.map(o => o.source_key));
    assert.equal(keys.size, 7);
    return keys;
  }
  assert.deepEqual(await check(false), await check(true));
});
