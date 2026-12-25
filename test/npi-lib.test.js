// Matching rules used by `npm run npi:check` (scripts/npi-check.mjs), checked
// with small made-up registry results. No real listings or provider data are used here.

import { describe, it, expect } from 'vitest';
import { cacheFresh, publicActive } from '../scripts/mco-match.mjs';
import { addResult, classifyListing, looksLikePerson, nameSearchWords, newNpiStore, npiKinds, typeFits } from '../scripts/npi-lib.mjs';

const org = (o = {}) => ({
  number: '1000000001', enumeration_type: 'NPI-2', basic: { organization_name: 'SAMPLE DENTAL PLLC', last_updated: '2026-01-05', status: 'A' }, other_names: [],
  addresses: [{ address_purpose: 'LOCATION', address_1: '10 EXAMPLE ROAD STE 2', city: 'TESTVILLE', state: 'NY', postal_code: '123450001', telephone_number: '518-555-0100' },
    { address_purpose: 'MAILING', address_1: 'PO BOX 5', city: 'ELSEWHERE', state: 'NY', postal_code: '99999', telephone_number: '518-555-0199' }],
  taxonomies: [{ desc: 'Dentist, General Practice', primary: true }], ...o,
});
const person = (o = {}) => org({ number: '1000000002', enumeration_type: 'NPI-1', basic: { first_name: 'PAT', last_name: 'DOE', last_updated: '2019-03-01' }, ...o });
const listing = (o = {}) => ({ id: 'x', name: 'Sample Dental', category: 'Dental', phone: '(518) 555-0100', address: '10 Example Rd, Suite 2, Testville, NY 12345', town: 'Testville', ...o });
const storeWith = (...results) => { const s = newNpiStore(); for (const r of results) addResult(s, r); return s; };

describe('Kinds of care', () => {
  it('reads dentists, eye care and clinics from the registry wording', () => {
    expect([...npiKinds([{ desc: 'Dentist, Orthodontics and Dentofacial Orthopedics' }])]).toEqual(['dental']);
    expect([...npiKinds([{ desc: 'Optometrist' }])]).toEqual(['eye']);
    expect(npiKinds([{ desc: 'Ophthalmology' }]).has('eye')).toBe(true);
    expect(npiKinds([{ desc: 'Clinic/Center, Federally Qualified Health Center (FQHC)' }]).has('clinic')).toBe(true);
  });

  it('a clinic could be either kind; another kind of care is a mismatch', () => {
    expect(typeFits('Dental', new Set(['dental']))).toBe('yes');
    expect(typeFits('Eye Care', new Set(['clinic']))).toBe('unclear');
    expect(typeFits('Dental', new Set(['eye']))).toBe('no');
    expect(typeFits('Ophthalmology', new Set(['eye']))).toBe('yes');
  });
});

describe('Matching a listing to registry records', () => {
  it('address and phone match is Found; only the practice location counts, not the mailing address', () => {
    const c = classifyListing(listing(), storeWith(org()), '2026-10-18');
    expect(c.status).toBe('Found');
    expect(c.level).toBe('exact');
    expect(c.orgNames).toEqual(['SAMPLE DENTAL PLLC']);
    expect(c.stale).toBe(false);
  });

  it('a different phone at the same address still matches by address', () => {
    const c = classifyListing(listing({ phone: '(518) 555-0777' }), storeWith(org()), '2026-10-18');
    expect(c.status).toBe('Found');
    expect(c.level).toBe('address');
  });

  it('a record for a different kind of care is flagged', () => {
    const c = classifyListing(listing(), storeWith(org({ taxonomies: [{ desc: 'Optometrist' }] })), '2026-10-18');
    expect(c.status).toBe('Found, different kind of care');
  });

  it('a name match at another address is only a possible match', () => {
    const elsewhere = org({ addresses: [{ address_purpose: 'LOCATION', address_1: '99 OTHER STREET', city: 'TESTVILLE', state: 'NY', postal_code: '12345', telephone_number: '518-555-0999' }] });
    const c = classifyListing(listing({ phone: '(518) 555-0123' }), storeWith(elsewhere), '2026-10-18');
    expect(c.status).toBe('Possible: check by hand');
    expect(c.candidates.length).toBeGreaterThan(0);
  });

  it('same phone and street number with the street written differently counts as an address match', () => {
    const odd = org({ addresses: [{ address_purpose: 'LOCATION', address_1: '10 EXAMPLE ROAD SAMPLE PLAZA', city: 'TESTVILLE', state: 'NY', postal_code: '12345', telephone_number: '518-555-0100' }] });
    const c = classifyListing(listing({ address: '10 Other Rd, Testville, NY 12345' }), storeWith(odd), '2026-10-18');
    expect(c.status).toBe('Found');
    expect(c.level).toBe('address');
  });

  it('nothing in the registry is Not found', () => {
    expect(classifyListing(listing(), storeWith(), '2026-10-18').status).toBe('Not found');
  });

  it('flags records that have not been updated for more than eight years', () => {
    const old = org({ basic: { organization_name: 'SAMPLE DENTAL PLLC', last_updated: '2016-01-01' } });
    expect(classifyListing(listing(), storeWith(old), '2026-10-18').stale).toBe(true);
  });

  it('the same registry number is only counted once', () => {
    const c = classifyListing(listing(), storeWith(org(), org()), '2026-10-18');
    expect(c.npis).toEqual(['1000000001']);
  });

  it('counts people at the address separately from organizations', () => {
    const c = classifyListing(listing(), storeWith(org(), person()), '2026-10-18');
    expect(c.people).toBe(1);
    expect(c.orgNames.length).toBe(1);
  });
});

describe('Name search helpers', () => {
  it('search words skip generic words and the town', () => {
    expect(nameSearchWords({ name: 'Granville Family Dentistry', town: 'Granville' })).toEqual(['granville']);
    expect(nameSearchWords({ name: 'Brass Eye Center (Halfmoon)', town: 'Halfmoon' })).toEqual(['brass']);
  });

  it('recognizes listings named for a person', () => {
    expect(looksLikePerson('Dr. Shawn M. Allen, DDS')).toBe(true);
    expect(looksLikePerson('Jay K. Wasserman, DDS (Queensbury)')).toBe(true);
    expect(looksLikePerson('Brass Eye Center (Halfmoon)')).toBe(false);
  });
});

it('expires NPI entries at 90 days and excludes unknown or private listing states', () => {
  const cached_at = '2026-01-01T00:00:00Z';
  const expiry = Date.parse(cached_at) + 90 * 86400000;
  expect(cacheFresh({ cached_at, results: [] }, expiry - 1)).toBe(true);
  expect(cacheFresh({ cached_at, results: [] }, expiry)).toBe(false);
  expect(cacheFresh([], expiry)).toBe(false);
  const active = { visibility: 'Public', retired: 0 };
  expect([active, { ...active, retired: 1 }, { ...active, visibility: 'Internal' }, {}].filter(publicActive)).toEqual([active]);
});
