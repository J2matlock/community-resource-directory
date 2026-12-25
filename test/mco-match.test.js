// Matching rules used by `npm run mco:check` (scripts/mco-check.mjs), checked
// with small made-up rows. No real listings or provider data are used here.

import { describe, it, expect } from 'vitest';
import {
  addRow, compareWithDirectory, findPossiblyNew, isConfirmed, kindOfFacility, kindOfProvider, matchListing,
  newIndex, normStreet, parseCsvLine, parseListingAddress, phone10, planKey, planResults,
} from '../scripts/mco-match.mjs';

const row = (o) => ({
  kind: 'dental', address: '10 Example Road', city: 'Testville', zip: '12345', county: 'Warren', phone: '5185550100', siteName: 'Sample Dental',
  last: 'Doe', first: 'Pat', specialty: '800', planName: 'MVP Health Plan, Inc.', medicaid: true, chp: false, harp: false, source: 'individual', ...o,
});
const listing = (o) => ({ id: 'x', name: 'Sample Dental', category: 'Dental', phone: '(518) 555-0100', address: '10 Example Rd, Suite 2, Testville, NY 12345', town: 'Testville', counties: ['Warren'], medicaid_plans: [], ...o });

describe('Street and phone cleanup', () => {
  it('different spellings of the same street give the same key', () => {
    const keys = ['1092 State Route 9, Suite 5', '1092 ROUTE 9', '1092 NY-9', '1092 Rte 9 #4'].map((a) => normStreet(a).key);
    expect(new Set(keys).size).toBe(1);
    expect(normStreet('12 Mountain Ledge Drive').key).toBe(normStreet('12 MOUNTAIN LEDGE').key);
    expect(normStreet('89 North Street').key).toBe(normStreet('89 N ST').key);
  });

  it('keeps different street numbers apart', () => {
    expect(normStreet('4 Fairfield Drive').key).not.toBe(normStreet('6 Fairfield Drive').key);
  });

  it('finds the street part of a listing address and its ZIP', () => {
    const a = parseListingAddress('Plank Road Medical Arts Center, 648 Plank Road, Suite 201, Clifton Park, NY 12065', 'Clifton Park');
    expect(a.street.key).toBe(normStreet('648 PLANK RD').key);
    expect(a.zip).toBe('12065');
  });

  it('reads phones in any format and ignores extensions and placeholders', () => {
    expect(phone10('(518) 555-0100 x12')).toBe('5185550100');
    expect(phone10('518', '5550100')).toBe('5185550100');
    expect(phone10('1-518-555-0100')).toBe('5185550100');
    expect(phone10('555-0100')).toBe('');
    expect(phone10('518', '9999999')).toBe('');
  });

  it('reads quoted CSV lines', () => {
    expect(parseCsvLine('"a","b, c","say ""hi""",""')).toEqual(['a', 'b, c', 'say "hi"', '']);
    expect(parseCsvLine('"a","b",')).toEqual(['a', 'b', '']);
  });
});

describe('Plans and kinds of office', () => {
  it('only the Medicaid UnitedHealthcare name counts as the Community Plan', () => {
    expect(planKey('UnitedHealthcare of New York, Inc.')).toBe('uhc');
    expect(planKey('UnitedHealthcare of New York, Inc.: QHP')).toBe(null);
    expect(planKey('UnitedHealthcare Insurance Company of NY')).toBe(null);
    expect(planKey("Capital District Physicians' Health Plan, Inc. (CDPHP)")).toBe('cdphp');
    expect(planKey('New York Quality Healthcare Corporation')).toBe('fidelis');
    expect(planKey('MVP Health Plan, Inc. ')).toBe('mvp');
    expect(planKey('Molina Healthcare of New York, Inc.')).toBe(null);
  });

  it('sorts dentists and eye providers by the state codes', () => {
    expect(kindOfProvider('8', '800')).toBe('dental');
    expect(kindOfProvider('1', '808')).toBe('dental');
    expect(kindOfProvider('6', '716')).toBe('eye');
    expect(kindOfProvider('1', '100')).toBe('eye');
    expect(kindOfProvider('1', '060')).toBe(null);
    expect(kindOfFacility('919')).toBe('eye');
    expect(kindOfFacility('351')).toBe('dental');
    expect(kindOfFacility('914')).toBe(null);
  });
});

describe('Matching a listing to an office', () => {
  it('address and phone together are an exact match, and plan results follow the Medicaid flag', () => {
    const idx = newIndex();
    addRow(idx, row());
    addRow(idx, row({ planName: 'New York Quality Healthcare Corporation', medicaid: false }));
    const m = matchListing(listing(), idx, 'dental');
    expect(m.level).toBe('exact');
    const r = planResults(m);
    expect(r.mvp.result).toBe('Found');
    expect(r.fidelis.result).toBe('Not found'); // in the data, but not as Medicaid
    expect(r.fidelis.note).toMatch(/not for Medicaid/);
    expect(r.cdphp.result).toBe('Not found');
  });

  it('same address with a different phone is an address-only match, and says so', () => {
    const idx = newIndex();
    addRow(idx, row());
    const m = matchListing(listing({ phone: '(518) 555-0199' }), idx, 'dental');
    expect(m.level).toBe('address');
    expect(isConfirmed(m)).toBe(true);
    expect(m.note).toMatch(/Phone differs/);
  });

  it('several practices at one address with no phone or name match is ambiguous, not guessed', () => {
    const idx = newIndex();
    addRow(idx, row({ siteName: 'Alpha Smiles', last: 'Alpha', phone: '5185550101' }));
    addRow(idx, row({ siteName: 'Bravo Orthodontics', last: 'Bravo', phone: '5185550102' }));
    const m = matchListing(listing({ name: 'Zulu Dental', phone: '(518) 555-0199' }), idx, 'dental');
    expect(m.level).toBe('ambiguous');
    expect(isConfirmed(m)).toBe(false);
    expect(planResults(m).mvp.result).toBe('Unclear');
  });

  it('the name can pick one practice out of a shared address', () => {
    const idx = newIndex();
    addRow(idx, row({ siteName: 'Alpha Smiles', last: 'Alpha', phone: '5185550101' }));
    addRow(idx, row({ siteName: 'Bravo Orthodontics', last: 'Bravo', phone: '5185550102' }));
    const m = matchListing(listing({ name: 'Bravo Orthodontics (Testville)', phone: '(518) 555-0199' }), idx, 'dental');
    expect(m.level).toBe('address');
    expect(m.offices[0].names.has('Bravo Orthodontics')).toBe(true);
  });

  it('a matching phone at another address is only a possible match', () => {
    const idx = newIndex();
    addRow(idx, row({ address: '99 Other Street' }));
    const m = matchListing(listing(), idx, 'dental');
    expect(m.level).toBe('phone');
    expect(isConfirmed(m)).toBe(false);
    expect(planResults(m).mvp.result).toBe('Unclear');
  });

  it('a similar name at another address, with no phone match, is only a possible match', () => {
    const idx = newIndex();
    addRow(idx, row({ address: '99 Other Street', phone: '5185550177', siteName: 'Maple Grove Dentistry', last: 'Grove' }));
    const m = matchListing(listing({ name: 'Maple Grove Dentistry', phone: '(518) 555-0100' }), idx, 'dental');
    expect(m.level).toBe('name');
    expect(isConfirmed(m)).toBe(false);
  });

  it('nothing close gives no match, and does not borrow from the other kind of office', () => {
    const idx = newIndex();
    addRow(idx, row({ kind: 'eye', specialty: '716' }));
    const m = matchListing(listing(), idx, 'dental');
    expect(m.level).toBe('none');
    expect(planResults(m).mvp.result).toBe('Not in data');
  });
});

describe('Proposals and new offices', () => {
  it('flags disagreements both ways and changes nothing', () => {
    const idx = newIndex();
    addRow(idx, row());
    const l = listing({ medicaid_plans: ['Fidelis Care', 'Straight Medicaid (fee-for-service)'] });
    const m = matchListing(l, idx, 'dental');
    const p = compareWithDirectory(l, m, planResults(m));
    expect(p.some((x) => /names Fidelis Care, but the state data does not show/.test(x))).toBe(true);
    expect(p.some((x) => /shows this office in MVP Health Care Medicaid; the listing does not name it/.test(x))).toBe(true);
    expect(l.medicaid_plans).toEqual(['Fidelis Care', 'Straight Medicaid (fee-for-service)']);
  });

  it('lists offices with no listing at their address, and skips the ones we already have', () => {
    const idx = newIndex();
    addRow(idx, row()); // we list this one
    addRow(idx, row({ address: '55 New Place', siteName: 'Newcomer Dental', last: 'Newcomer', phone: '5185550166' }));
    addRow(idx, row({ address: '77 Far Away', county: 'Albany', siteName: 'Elsewhere Dental', last: 'Else' }));
    addRow(idx, row({ address: '88 Not Medicaid', planName: 'MVP Health Plan, Inc.', medicaid: false, siteName: 'Commercial Only', last: 'Com' }));
    const retired = listing({ id: 'old', name: 'Retired One', address: '55 New Place, Testville, NY 12345', phone: '' });
    const fresh = findPossiblyNew(idx, [listing()], ['WARREN']);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].office.names.has('Newcomer Dental')).toBe(true);
    // a retired listing at that address also counts as "already known"
    expect(findPossiblyNew(idx, [listing(), retired], ['WARREN'])).toHaveLength(0);
  });
});

it('does not share plans across two practices at one address, even with one switchboard', () => {
  for (const phone of ['5185550101', '5185550100']) {
    const idx = newIndex();
    addRow(idx, row({ npi: '1000000001' }));
    addRow(idx, row({ npi: '1000000002', siteName: 'Bravo Dental', phone, planName: 'CDPHP' }));
    const a = planResults(matchListing(listing(), idx, 'dental'));
    const b = planResults(matchListing(listing({ name: 'Bravo Dental', phone }), idx, 'dental'));
    expect([a.mvp.result, a.cdphp.result]).toEqual(['Found', 'Not found']);
    expect([b.mvp.result, b.cdphp.result]).toEqual(['Not found', 'Found']);
  }
});
