// Rules used by `npm run pnds:check` (scripts/pnds-check.mjs), checked with small
// made-up results. No real listings or provider data are used here.

import { describe, it, expect } from 'vitest';
import { cacheFresh } from '../scripts/mco-match.mjs';
import { compareWithFile, locationMatches, looksBlocked, parseAddressLines, parseProductLine, parseSubmitted, siteNamesAt, summarizeOffice, surnamesAt } from '../scripts/pnds-lib.mjs';

const listing = (o = {}) => ({ id: 'x', name: 'Sample Dental', address: '10 Example Rd, Suite 2, Testville, NY 12345', town: 'Testville', ...o });
const loc = (products, o = {}) => ({ name: 'SAMPLE DENTAL PLLC', street: '10 EXAMPLE ROAD', city: 'TESTVILLE', zip: '12345', products, ...o });

describe('Reading the tool\'s text', () => {
  it('turns "Sep 15, 2026" into a date', () => {
    expect(parseSubmitted('Sep 15, 2026')).toBe('2026-09-15');
    expect(parseSubmitted('July 21, 2026')).toBe('2026-07-21');
    expect(parseSubmitted('sometime')).toBe('');
  });

  it('splits a product line into the product and its date', () => {
    expect(parseProductLine('CDPHP - Medicaid data submitted on Sep 15, 2026')).toEqual({ name: 'CDPHP - Medicaid', submitted: '2026-09-15' });
    expect(parseProductLine('Dental Complete')).toEqual({ name: 'Dental Complete', submitted: '' });
  });

  it('reads an address block', () => {
    expect(parseAddressLines(['ALBERT TUCKER CLINICAL SERVICES CENTER', '3761 MAIN ST', 'WARRENSBURG, NY 12885'])).toEqual({ street: '3761 MAIN ST', city: 'WARRENSBURG', zip: '12885' });
  });
});

describe('What the tool shows at an office', () => {
  it('counts only the four plans\' Medicaid products', () => {
    const s = summarizeOffice(listing(), [loc([
      { name: 'CDPHP - Medicaid', submitted: '2026-09-15' }, { name: 'CDPHP - Child Health Plus', submitted: '2026-09-15' },
      { name: 'Fidelis Care - Essential Plan', submitted: '2026-09-01' }, { name: 'United Healthcare - Medicaid', submitted: '2026-08-01' },
    ])]);
    expect(s.found).toBe(true);
    expect(s.plans.cdphp).toMatchObject({ listed: true, newest: '2026-09-15' });
    expect(s.plans.fidelis.listed).toBe(false);
    expect(s.plans.uhc.listed).toBe(true);
    expect(s.plans.mvp.listed).toBe(false);
  });

  it('keeps the newest submission date and counts each plan once per site', () => {
    const s = summarizeOffice(listing(), [loc([{ name: 'MVP Health Care - Medicaid', submitted: '2026-06-01' }, { name: 'MVP Health Care - Medicaid', submitted: '2026-09-01' }])]);
    expect(s.plans.mvp).toMatchObject({ listed: true, newest: '2026-09-01', sites: 1 });
  });

  it('ignores other addresses', () => {
    const s = summarizeOffice(listing(), [loc([{ name: 'CDPHP - Medicaid', submitted: '2026-09-15' }], { street: '99 OTHER STREET' })]);
    expect(s.found).toBe(false);
    expect(s.plans.cdphp.listed).toBe(false);
  });

  it('notes other Medicaid plans and dental or vision vendors', () => {
    const s = summarizeOffice(listing(), [loc([{ name: 'EmblemHealth - Medicaid', submitted: '' }, { name: 'Healthplex, Inc.: Capital', submitted: '' }, { name: 'VNS Health - Medicaid Advantage Plus', submitted: '' }])]);
    expect(s.otherMedicaid).toEqual(['EmblemHealth - Medicaid']);
    expect(s.vendors).toEqual(['Healthplex, Inc.: Capital']);
  });

  it('matches the same street written differently, and rejects another ZIP', () => {
    expect(locationMatches(listing(), loc([], { street: '10 Example Rd Ste 2' }))).toBe(true);
    expect(locationMatches(listing(), loc([], { zip: '54321' }))).toBe(false);
  });
});

describe('Comparing with the quarterly file', () => {
  it('names each kind of change', () => {
    expect(compareWithFile(true, 'L', true)).toMatch(/^same/);
    expect(compareWithFile(false, 'L', true)).toMatch(/file listed it/);
    expect(compareWithFile(true, '.', true)).toMatch(/tool lists it, file did not/);
    expect(compareWithFile(false, '.', true)).toMatch(/^same/);
    expect(compareWithFile(false, 'L', false)).toMatch(/not found/);
  });
});

describe('Search helpers', () => {
  it('picks the most frequent surnames, at most three', () => {
    const rows = [{ last: 'Doe' }, { last: 'Roe' }, { last: 'Doe' }, { last: 'Poe' }, { last: 'Moe' }, { last: '' }];
    expect(surnamesAt(rows)).toEqual(['DOE', 'MOE', 'POE']);
  });

  it('picks the most common practice names, skipping addresses and blanks', () => {
    const rows = [{ site: 'Sample Clinic' }, { site: 'SAMPLE CLINIC' }, { site: '10 Example Rd' }, { site: '' }, { site: 'Other Group' }];
    expect(siteNamesAt(rows)).toEqual(['Sample Clinic', 'Other Group']);
  });

  it('recognizes a bot check or block', () => {
    expect(looksBlocked('Please verify you are human')).toBe(true);
    expect(looksBlocked('ok', 429)).toBe(true);
    expect(looksBlocked('Showing Results For: Last Name : Allen')).toBe(false);
  });
});

it('keeps co-located practice products separate', () => {
  const locations = [loc([{ name: 'CDPHP - Medicaid' }]), loc([{ name: 'MVP Health Care - Medicaid' }], { name: 'Bravo Dental' })];
  const a = summarizeOffice(listing(), locations);
  const b = summarizeOffice(listing({ name: 'Bravo Dental' }), locations);
  expect([a.plans.cdphp.listed, a.plans.mvp.listed]).toEqual([true, false]);
  expect([b.plans.cdphp.listed, b.plans.mvp.listed]).toEqual([false, true]);
  expect(summarizeOffice(listing({ name: 'Other' }), locations).found).toBe(false);
});
it('rejects expired or undated PNDS answers', () => {
  const now = Date.parse('2026-04-01T00:00:00Z');
  expect(cacheFresh({ cached_at: '2026-01-01T00:00:00Z' }, now)).toBe(false);
  expect(cacheFresh({ cached_at: '2026-01-02T00:00:00Z' }, now)).toBe(true);
  expect(cacheFresh({ asked: '2026-03-15' }, now)).toBe(false);
});

it('uses an explicit NPI to isolate two clinicians sharing a practice name and phone', () => {
  const common = { phone: '5185550100', name: 'Sample Dental' };
  const locations = [loc([{ name: 'CDPHP - Medicaid' }], { ...common, npi: '1000000001' }),
    loc([{ name: 'MVP Health Care - Medicaid' }], { ...common, npi: '1000000002' })];
  const result = summarizeOffice(listing({ ...common, npi: '1000000001' }), locations);
  expect(result.plans.cdphp.listed).toBe(true);
  expect(result.plans.mvp.listed).toBe(false);
});
