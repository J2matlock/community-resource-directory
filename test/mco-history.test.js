// Rules used by `npm run mco:history` (scripts/mco-history-lib.mjs), checked with made-up
// quarter patterns. No real listings or provider data are used here.

import { describe, it, expect } from 'vitest';
import { addRow, facilityRow, matchListing, newIndex, planResults, providerRow } from '../scripts/mco-match.mjs';
import { classifyHistory, distinctLooks, requireColumns, lastStep, missingColumns, quarterFromName, REQUIRED_PROVIDER_COLUMNS, statusOf, summarize } from '../scripts/mco-history-lib.mjs';

const S = (s) => [...s].map((c) => ({ L: 'listed', '.': 'not listed', '-': 'office not found', '?': 'unclear' }[c]));

describe('Classifying five quarters', () => {
  it('listed in every quarter is stable', () => {
    expect(classifyHistory(S('LLLLL'))).toBe('stable');
  });

  it('listed only in the latest quarter or two is new', () => {
    expect(classifyHistory(S('....L'))).toBe('new');
    expect(classifyHistory(S('...LL'))).toBe('new');
    expect(classifyHistory(S('---LL'))).toBe('new'); // not in the file before: still new
  });

  it('listed in the latest three or four, but not before, is added', () => {
    expect(classifyHistory(S('..LLL'))).toBe('added');
    expect(classifyHistory(S('.LLLL'))).toBe('added');
  });

  it('listed earlier but not in the latest quarter is dropped', () => {
    expect(classifyHistory(S('LLLL.'))).toBe('dropped');
    expect(classifyHistory(S('LL...'))).toBe('dropped');
    expect(classifyHistory(S('.LL..'))).toBe('dropped');
    expect(classifyHistory(S('LLLL-'))).toBe('dropped');
  });

  it('listed in separate stretches is flapping', () => {
    expect(classifyHistory(S('L.LLL'))).toBe('flapping');
    expect(classifyHistory(S('LL.LL'))).toBe('flapping');
    expect(classifyHistory(S('L.L..'))).toBe('flapping');
    expect(classifyHistory(S('.L.L.'))).toBe('flapping');
  });

  it('never listed, and an office that is never found, are kept apart', () => {
    expect(classifyHistory(S('.....'))).toBe('never listed');
    expect(classifyHistory(S('..-..'))).toBe('never listed');
    expect(classifyHistory(S('-----'))).toBe('office never found');
  });

  it('possible matches are skipped, and too few answers are not guessed at', () => {
    expect(classifyHistory(S('LL?LL'))).toBe('stable');
    expect(classifyHistory(S('L.?LL'))).toBe('flapping');
    expect(classifyHistory(S('?L?L?'))).toBe('not enough data');
    expect(classifyHistory(S('???.L'))).toBe('not enough data');
  });

  it('describes the last step', () => {
    expect(lastStep(S('LLLL.'))).toBe('left in the latest quarter');
    expect(lastStep(S('....L'))).toBe('joined in the latest quarter');
    expect(lastStep(S('LLLLL'))).toBe('no change');
    expect(lastStep(S('.....'))).toBe('no change');
  });
});

describe('Reading one quarter for one listing', () => {
  const rowOf = (o) => ({ kind: 'dental', address: '10 Example Road', city: 'Testville', zip: '12345', county: 'Warren', phone: '5185550100', siteName: 'Sample Dental', last: 'Doe', first: 'Pat', specialty: '800', planName: 'MVP Health Plan, Inc.', medicaid: true, chp: false, harp: false, source: 'individual', ...o });
  const listing = { id: 'x', name: 'Sample Dental', category: 'Dental', phone: '(518) 555-0100', address: '10 Example Rd, Testville, NY 12345', town: 'Testville', counties: ['Warren'], medicaid_plans: [] };

  it('turns matching results into the four statuses', () => {
    const withMvp = newIndex(); addRow(withMvp, rowOf());
    const notMvp = newIndex(); addRow(notMvp, rowOf({ medicaid: false }));
    const empty = newIndex(); addRow(empty, rowOf({ address: '99 Elsewhere Street', phone: '5185550199', siteName: 'Unrelated Practice', last: 'Zed' }));
    const phoneOnly = newIndex(); addRow(phoneOnly, rowOf({ address: '99 Elsewhere Street' }));
    const st = (idx) => statusOf(planResults(matchListing(listing, idx, 'dental')), 'mvp');
    expect(st(withMvp)).toBe('listed');
    expect(st(notMvp)).toBe('not listed');
    expect(st(empty)).toBe('office not found');
    expect(st(phoneOnly)).toBe('unclear');
  });

  it('reads provider and facility rows the same way for every quarter', () => {
    const H = Object.fromEntries(['StreetAddress', 'City', 'ZipCode', 'County', 'AreaCode', 'PhoneNumber', 'SiteName', 'LastName', 'FirstName', 'PrimarySpecialty', 'ProviderType', 'PlanName', 'MedicaidProviderIndicator', 'ChildHealthPlusProviderIndicator', 'HARPIndicator'].map((h, i) => [h, i]));
    const f = ['1 A St', 'Town', '12345', 'WARREN', '518', '5550100', 'Site', 'Doe', 'Pat', '800', '8', 'MVP Health Plan, Inc.', '1', '0', '0'];
    const r = providerRow(f, H);
    expect(r.phone).toBe('5185550100');
    expect(r.medicaid).toBe(true);
    expect(r.chp).toBe(false);
    const HF = Object.fromEntries(['StreetAddres', 'City', 'Zip', 'CountyName', 'AreaCode', 'PhoneNumber', 'SiteName', 'DesignatedService', 'PlanName', 'MedicaidProviderIndicator', 'CHPIndicator', 'HARPIndicator'].map((h, i) => [h, i]));
    const g = facilityRow(['2 B St', 'Town', '12345', 'WARREN', '518', '5550101', 'Clinic', '351', 'CDPHP', '0', '1', '0'], HF);
    expect(g.specialty).toBe('351');
    expect(g.medicaid).toBe(false);
    expect(g.chp).toBe(true);
  });
});

describe('Summaries and file layout', () => {
  it('counts and rounds by group', () => {
    const rows = [{ k: 'a', cls: 'stable' }, { k: 'a', cls: 'stable' }, { k: 'a', cls: 'dropped' }, { k: 'b', cls: 'flapping' }];
    const out = summarize(rows, (r) => r.k);
    const a = out.find((g) => g.key === 'a');
    expect(a.total).toBe(3);
    expect(a.counts.stable).toBe(2);
    expect(a.pct.stable).toBe(67);
    expect(a.pct.dropped).toBe(33);
    expect(summarize(rows, (r) => r.k, ['b', 'a']).map((g) => g.key)).toEqual(['b', 'a']);
  });

  it('names a quarter from the state file name or catalog name', () => {
    expect(quarterFromName('NYSDOH_PNDS_OpenData_Q3-2025.zip')).toMatchObject({ slug: '2025-q3', label: '2025 Q3' });
    expect(quarterFromName('Provider Network Data: 2026 Quarter 1')).toMatchObject({ slug: '2026-q1' });
    expect(quarterFromName('something else')).toBe(null);
  });

  it('says which columns are missing when a quarter has a different layout', () => {
    const header = REQUIRED_PROVIDER_COLUMNS.filter((c) => c !== 'PlanName');
    expect(missingColumns(header, REQUIRED_PROVIDER_COLUMNS)).toEqual(['PlanName']);
    expect(missingColumns([...REQUIRED_PROVIDER_COLUMNS, 'Extra '], REQUIRED_PROVIDER_COLUMNS)).toEqual([]);
  });
});

it('requires an observable change in the latest quarter', () => {
  for (const pattern of ['L?', 'LL?', '?L', 'L']) expect(lastStep(S(pattern))).toBe('no change');
});
it('counts repeated data separately for each plan and rejects missing columns', () => {
  const a = { rows: 10, a: 1, b: 2 }, b = { ...a, b: 3 };
  expect(distinctLooks([a, { ...a }, a, b])).toEqual([0, 3]);
  expect(distinctLooks([a, b, b, b])).toEqual([0, 1]);
  expect(() => requireColumns(['City'], REQUIRED_PROVIDER_COLUMNS)).toThrow(/StreetAddress/);
});
