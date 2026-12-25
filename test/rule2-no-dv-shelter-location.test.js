// Rule 2: never store a domestic violence shelter's location. A DV program
// may keep only an office address, and only when the owner confirms it.

import { validateListing, decodeURIComponentSafe, dvSourceAllowed, hasResidualEncoding, MAP_HOSTS, STREET_WORDS } from '../src/validate.js';
import { env } from 'cloudflare:test';
import { legacyNeutralId } from '../src/lib/neutral-id.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { call, token, resetDb, countRows, validListing, validRequest, fakeEmail } from './helpers.js';

const dv = (extra = {}) => validListing({
  name: 'Practice Domestic Violence Program', category: 'Housing and Shelter', tags: ['domestic violence'],
  description: '24-hour hotline and emergency shelter.', ...extra,
});

describe('Rule 2: no domestic violence shelter locations', () => {
  beforeEach(resetDb);

  it('refuses an address on a DV program unless confirmed as an office', async () => {
    const t = await token();
    const before = await countRows('listings');
    const res = await call('/api/admin/listings', { method: 'POST', as: t, body: dv({ address: '9 Example Road, Glens Falls, NY' }) });
    expect(res.status).toBe(422);
    expect((await res.json()).errors.address).toMatch(/office address/);
    expect(await countRows('listings')).toBe(before);
  });

  it('screens location clues in every field even with a confirmed office', () => {
    const lists = { categories: ['Housing and Shelter'], plans: [] };
    for (const clue of ['43.3095, -73.6440', '43.31 -73.64', '12 2nd Street', '34 3rd Ave', '5 1st Rd',
      'Shelter: Hudson Falls', 'shelter Queensbury', 'Town of Queensbury', 'https://maps.google.com', 'https://maps.apple.com',
      'https://goo.gl/maps/xyz', 'https://openstreetmap.org', 'https://waze.com']) {
      const text = Object.fromEntries(['description', 'private_notes', 'transit_access', 'what_to_bring', 'accessibility',
        'hours', 'eligibility', 'medicaid_notes'].map((f) => [f, clue]));
      const website = 'https://example.org/' + encodeURIComponent(clue);
      const { errors } = validateListing(dv({ ...text, address: '12 2nd Street', confirm_office_address: true, website,
        tags: [clue], languages: [clue], sources: [{ url: 'https://example.org', label: clue }] }), lists);
      for (const field of [...Object.keys(text), 'website', 'tags', 'languages', 'sources']) {
        expect(errors[field], field + ' ' + clue).toBeTruthy();
      }
    }
    for (const address of ['Shelter: Lake George', '5 1st Rd (shelter)', '43.31,-73.64', 'https://maps.apple.com']) {
      expect(validateListing(dv({ address, confirm_office_address: true }), lists).errors.address).toBeTruthy();
    }
  });

  it('infers DV from access fields and screens isolated DV wording on ordinary programs', () => {
    const lists = { categories: ['Food'], plans: [] };
    for (const f of ['eligibility', 'transit_access', 'what_to_bring', 'accessibility', 'private_notes']) {
      const { errors } = validateListing(validListing({ [f]: 'For survivors of domestic violence', hours: '5 1st Rd' }), lists);
      expect(errors.hours, f).toBeTruthy();
    }
    for (const f of ['hours', 'private_notes', 'transit_access', 'medicaid_notes', 'organization_key']) {
      const { errors } = validateListing(validListing({ [f]: 'DV shelter: 34 3rd Ave', confirm_office_address: true }), lists);
      expect(errors[f], f).toBeTruthy();
    }
  });

  it('allows a confirmed office address', async () => {
    const res = await call('/api/admin/listings', {
      method: 'POST', as: await token(), body: dv({ address: '9 Example Road, Glens Falls, NY', confirm_office_address: true }),
    });
    expect(res.status).toBe(201);
  });

  it('allows a DV program with a hotline and no address', async () => {
    const res = await call('/api/admin/listings', { method: 'POST', as: await token(), body: dv({ phone: '(518) 555-0120' }) });
    expect(res.status).toBe(201);
  });

  it('refuses a shelter location in private notes', async () => {
    const res = await call('/api/admin/listings', {
      method: 'POST', as: await token(), body: dv({ private_notes: 'The shelter is located at 9 Example Road.' }),
    });
    expect(res.status).toBe(422);
    expect((await res.json()).errors.private_notes).toBeTruthy();
  });

  it('refuses a shelter location in any field, including public ones', async () => {
    const t = await token();
    for (const extra of [
      { description: 'Our safe house on Elm Street has 10 beds.' },
      { hours: 'Shelter is located behind the church.' },
      { eligibility: 'Women; shelter at 12 Example Road' },
      { medicaid_notes: 'Safehouse location given after screening: 4 Pine Lane' },
    ]) {
      const res = await call('/api/admin/listings', { method: 'POST', as: t, body: dv(extra) });
      expect(res.status, JSON.stringify(extra)).toBe(422);
    }
  });

  it('refuses a street address outside the address box, even with the office tick', async () => {
    const t = await token();
    for (const extra of [
      { description: 'Walk-in office at 35 Example Street, Glens Falls.' },
      { private_notes: 'Safe house 14 Maple Ave' },
      { private_notes: 'Shelter: 12 Elm St' },
    ]) {
      const res = await call('/api/admin/listings', { method: 'POST', as: t, body: dv({ ...extra, confirm_office_address: true }) });
      expect(res.status, JSON.stringify(extra)).toBe(422);
    }
  });

  it('remembers a confirmed office address, and asks again if it changes', async () => {
    const t = await token();
    const created = await call('/api/admin/listings', {
      method: 'POST', as: t, body: dv({ address: '9 Example Road, Glens Falls, NY', confirm_office_address: true }),
    });
    const { listing } = await created.json();
    // Editing something else: no need to tick again.
    let res = await call(`/api/admin/listings/${listing.id}`, {
      method: 'PUT', as: t, body: { ...listing, hours: 'Mon–Fri 9–5', expected_updated_at: listing.updated_at },
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()).listing;
    // Changing the address: must confirm again.
    res = await call(`/api/admin/listings/${listing.id}`, {
      method: 'PUT', as: t, body: { ...updated, address: '10 Other Road, Glens Falls, NY', expected_updated_at: updated.updated_at },
    });
    expect(res.status).toBe(422);
  });

  it('refuses a location typed in lowercase or worded as a home, in any field', async () => {
    const t = await token();
    for (const private_notes of [
      'safe home is 12 elm street, queensbury',
      'clients stay at 22 maple ave',
      'the house is located on Ridge Rd',
      'clients stay at 1092 state route 9',
      'safe home: 55 county rte 4',
    ]) {
      const res = await call('/api/admin/listings', { method: 'POST', as: t, body: dv({ private_notes }) });
      expect(res.status, private_notes).toBe(422);
      expect((await res.json()).errors.private_notes, private_notes).toBeTruthy();
    }
  });

  it('allows DV wording about home addresses that gives no location', async () => {
    const res = await call('/api/admin/listings', {
      method: 'POST', as: await token(), body: dv({ description: 'Your home address is kept private through the Address Confidentiality Program. If your home is not safe, the location is confidential. 24 hour court advocacy. Help for 2 family court hearings. Serves 3 counties along route 9. 12-step recovery support. 12-step Support Circle. 24 hour support circle.' }),
    });
    expect(res.status).toBe(201);
  });

  it('catches expanded street abbreviations, capitalized suffixes, and alpha/hyphen house numbers', () => {
    const lists = { categories: ['Housing and Shelter'], plans: [] };
    for (const addr of [
      '12A oak pkwy', '12-14 maple cir', '5 pine ter', '8 valley trl', '3 town sq',
      '90 old tpke', '45 river parkway', '77 north turnpike',
      '12A Oak Circle', '12-14 Maple Terrace', '5 Pine Trail',
      '8 Valley Square', '90 River Bypass', '44 Old Pike',
    ]) {
      const { errors } = validateListing(dv({ private_notes: `Office note: ${addr}` }), lists);
      expect(errors.private_notes, addr).toBeTruthy();
    }
    expect(STREET_WORDS.test('help 12a oak circle')).toBe(true);
    expect(STREET_WORDS.test('12 14 maple terrace')).toBe(true);
    expect(MAP_HOSTS.test('maps.google.com')).toBe(true);
  });

  it('rejects credentialed website as own host, blocks residual encoding with 422, and drops only the bad source on public read', async () => {
    expect(decodeURIComponentSafe('bad%ff%E0%A4%A')).toBe('bad%ff%E0%A4%A');
    expect(hasResidualEncoding('https://example.org/a%2525252520b')).toBe(true);
    expect(hasResidualEncoding('https://example.org/%25252531')).toBe(true);
    expect(hasResidualEncoding('https://example.org/a%20b')).toBe(false);
    expect(hasResidualEncoding('https://example.org/%ff')).toBe(false);
    expect(dvSourceAllowed({ url: 'https://example.org/help', label: 'Help' }, 'https://user:pass@example.org')).toBe(false);
    expect(dvSourceAllowed({ url: 'https://example.org/a%2525252520b', label: 'Help' }, 'https://example.org')).toBe(false);
    expect(dvSourceAllowed({ url: 'https://example.org/help', label: 'Help %25252531' }, 'https://example.org')).toBe(false);

    const lists = { categories: ['Housing and Shelter'], plans: [] };
    expect(validateListing(dv({
      phone: '(518) 555-0120',
      website: 'https://example.org',
      sources: [{ url: 'https://example.org/a%2525252520b', label: 'Bad', seen: '2026-10-11' }],
    }), lists).errors.sources).toBeTruthy();
    expect(validateListing(dv({ description: 'Encoded %25252531' }), lists).errors.description).toBeTruthy();

    await env.DB.prepare('UPDATE listings SET sources = ? WHERE id = ?').bind(JSON.stringify([
      { url: 'https://example.org/a%2525252520b', label: 'Bad', seen: '2026-10-11' },
      { url: 'https://example.org/valid', label: 'Good', seen: '2026-10-11' },
    ]), 'sample-food-pantry').run();
    const res = await call('/api/listings', { sitePublic: true });
    expect(res.status).toBe(200);
    const data = await res.json();
    const pantry = data.listings.find((l) => l.id === 'sample-food-pantry');
    expect(pantry.sources).toEqual([{ url: 'https://example.org/valid', label: 'Good', seen: '2026-10-11' }]);
  });

  it('still allows ordinary wording like "emergency shelter" and a hotline number', async () => {
    const res = await call('/api/admin/listings', {
      method: 'POST', as: await token(),
      body: dv({ description: '24-hour hotline, emergency shelter, counseling. Call (518) 555-0120.' }),
    });
    expect(res.status).toBe(201);
  });

  it('detects DV programs by name, tags or description', async () => {
    const t = await token();
    for (const extra of [
      { name: 'Relationship Abuse Help', tags: [], description: '' },
      { name: 'Safe Home', tags: ['DV'], description: '' },
      { name: 'Safe Home', tags: [], description: 'Help for victims of domestic violence.' },
    ]) {
      const res = await call('/api/admin/listings', {
        method: 'POST', as: t, body: validListing({ ...extra, address: '9 Example Road' }),
      });
      expect(res.status, JSON.stringify(extra)).toBe(422);
    }
  });

  it('the correction form refuses a DV shelter location or street address', async () => {
    const sendReq = (extra, ip) => call('/api/requests', {
      method: 'POST', sitePublic: true, headers: { 'CF-Connecting-IP': ip }, envExtra: { SEND_EMAIL: fakeEmail().binding },
      body: validRequest({ organization: 'Practice Domestic Violence Services', ...extra }),
    });
    expect((await sendReq({ correction: 'Safe house on Elm Street, 10 beds' }, '192.0.2.51')).status).toBe(422);
    expect((await sendReq({ correction: 'They moved to 14 Maple Ave' }, '192.0.2.52')).status).toBe(422);
    expect(await countRows('provider_requests')).toBe(0);
    expect((await sendReq({ correction: 'The hotline number changed to (518) 555-0123.' }, '192.0.2.53')).status).toBe(201);
  });

  it('an address saved before a listing became a DV program must be confirmed again', async () => {
    const t = await token();
    const created = await (await call('/api/admin/listings', {
      method: 'POST', as: t, body: validListing({ name: 'Practice Help Center', address: '9 Example Road, Glens Falls, NY' }),
    })).json();
    const l = created.listing;
    const res = await call(`/api/admin/listings/${l.id}`, {
      method: 'PUT', as: t, body: { ...l, description: 'Now runs a domestic violence program.', expected_updated_at: l.updated_at },
    });
    expect(res.status).toBe(422);
    expect((await res.json()).errors.address).toBeTruthy();
  });
});

describe('Rule 2: sources on DV programs never point to a location', () => {
  beforeEach(resetDb);

  it('refuses a map link or a street address as a source', async () => {
    const t = await token();
    for (const s of [
      { url: 'https://www.google.com/maps/search/?api=1&query=9+Example+Road', label: 'Map', seen: '2026-10-11' },
      { url: 'https://example.org/about', label: 'Shelter at 9 Example Road', seen: '2026-10-11' },
    ]) {
      const res = await call('/api/admin/listings', { method: 'POST', as: t, body: dv({ phone: '(518) 555-0120', sources: [s] }) });
      expect(res.status).toBe(422);
      expect((await res.json()).errors.sources).toBeTruthy();
    }
  });

  it('allows a plain source link on a DV program', async () => {
    const res = await call('/api/admin/listings', {
      method: 'POST', as: await token(),
      body: dv({ phone: '(518) 555-0120', sources: [{ url: 'https://example.org/hotline', label: 'Hotline page', seen: '2026-10-11' }] }),
    });
    expect(res.status).toBe(201);
  });
});

describe('Rule 2: DV source links can\'t carry a location in web-address form', () => {
  beforeEach(resetDb);

  it('refuses location links written as web addresses, map sites and coordinates', async () => {
    const t = await token();
    for (const url of [
      'https://example.org/shelter/12-elm-street-glens-falls',
      'https://www.openstreetmap.org/?mlat=43.31&mlon=-73.64',
      'https://waze.com/ul?ll=43.31,-73.64',
      'https://www.google.com/search?q=12+Elm+St+Glens+Falls',
      'https://someone-else.org/about',
    ]) {
      const res = await call('/api/admin/listings', {
        method: 'POST', as: t,
        body: dv({ phone: '(518) 555-0120', website: 'https://example.org', sources: [{ url, label: 'Page', seen: '2026-10-11' }] }),
      });
      expect(res.status, url).toBe(422);
      expect((await res.json()).errors.sources).toBeTruthy();
    }
  });

  it('allows the program\'s own page or a government page', async () => {
    const res = await call('/api/admin/listings', {
      method: 'POST', as: await token(),
      body: dv({ phone: '(518) 555-0120', website: 'https://example.org', sources: [
        { url: 'https://example.org/get-help', label: 'Get help', seen: '2026-10-11' },
        { url: 'https://opdv.ny.gov/hotline', label: 'State hotline page', seen: '2026-10-11' },
      ] }),
    });
    expect(res.status).toBe(201);
  });

  it('screens towns, neighborhoods, landmarks and directions across DV fields', async () => {
    const as = await token();
    for (const extra of [
      { tags: ['shelter in Queensbury'] }, { website: 'https://example.org/near-the-library' },
      { private_notes: 'Located in Hudson Falls' }, { hours: 'Behind the church' },
      { eligibility: 'Across from City Hall' }, { description: 'The shelter is in the East End neighborhood.' },
    ]) expect((await call('/api/admin/listings', { method: 'POST', as, body: dv(extra) })).status).toBe(422);
  });

  it('keeps cross-category sensitivity and a stable ID until explicitly cleared', async () => {
    const as = await token();
    const body = validListing({ organization: 'DV Advocacy' });
    const { listing } = await (await call('/api/admin/listings', { method: 'POST', as, body })).json();
    expect(listing.public_id).toMatch(/^h-[0-9a-f]{16}$/);
    const patch = async (body) => (await call('/api/admin/listings/' + listing.id, { method: 'PATCH', as, body })).json();
    const changed = await patch({ organization: '', is_sensitive: false, expected_version: 1 });
    expect(changed.listing).toMatchObject({ is_sensitive: 1, public_id: listing.public_id });
    const alias = legacyNeutralId(listing.id);
    expect((await env.DB.prepare('SELECT listing_id FROM listing_aliases WHERE alias_id = ?').bind(alias).first()).listing_id).toBe(listing.id);
    for (const path of ['/api/listings', '/sitemap.xml', '/listing/' + alias]) {
      const text = await (await call(path, { sitePublic: true })).text();
      expect(text).toContain(listing.public_id);
      expect(text).not.toContain(listing.id);
    }
    expect((await patch({ confirm_clear_sensitive: true, expected_version: 2 })).listing.is_sensitive).toBe(0);
  });

  it('repairs a missing alias on a no-op save and protects explicitly sensitive review items', async () => {
    const as = await token();
    const id = 'sample-legal-help';
    await env.DB.prepare("UPDATE listings SET is_sensitive = 1, public_id = 'h-abcdef0123456789' WHERE id = ?").bind(id).run();
    const saved = await call('/api/admin/listings/' + id, { method: 'PATCH', as, body: { expected_version: 1 } });
    expect(saved.status).toBe(200);
    expect((await env.DB.prepare('SELECT alias_id FROM listing_aliases').first()).alias_id).toBe(legacyNeutralId(id));
    const item = await env.DB.prepare(`INSERT INTO review_items (key, kind, grp, title, listing_id)
      VALUES ('check', 'call', 'Review', 'Confirm program', ?) RETURNING id`).bind(id).first();
    const res = await call('/api/admin/review/' + item.id, { method: 'POST', as, body: { status: 'done', note: '12 Example Street' } });
    expect(res.status).toBe(422);
  });
});
