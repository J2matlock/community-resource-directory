// Rules used by `npm run mco:evidence` (scripts/mco-evidence.mjs), checked with
// made-up signals. No real listings or provider data are used here.

import { describe, it, expect } from 'vitest';
import { combine, historyLooks, parseOwnerMcoNotes, shortAnswer, webSignal } from '../scripts/mco-evidence-lib.mjs';

const file = (latest, looks, cls = 'stable') => ({ latest, looks, cls });

describe('Evidence strength', () => {
  it('the owner\'s confirmation is the strongest', () => {
    const r = combine({ owner: 'yes', file: file('L', 4), ours: 'names it' });
    expect(r).toMatchObject({ direction: 'takes', strength: 1, action: 'No change' });
  });

  it('a website that names the plan as Medicaid beats plan data', () => {
    const r = combine({ web: 'takes', file: file('L', 4), ours: 'does not name it' });
    expect(r).toMatchObject({ direction: 'takes', strength: 2 });
    expect(r.action).toMatch(/^Could add/);
  });

  it('plan data alone never counts as "takes": it is "likely takes"', () => {
    expect(combine({ file: file('L', 4) })).toMatchObject({ direction: 'likely takes', strength: 3 });
  });

  it('plan data in two or more looks is level 3, newest look only is level 4', () => {
    expect(combine({ file: file('L', 3, 'added') }).strength).toBe(3);
    expect(combine({ file: file('L', 1, 'new') }).strength).toBe(4);
  });

  it('the file and the Look-Up tool agreeing counts as two looks', () => {
    expect(combine({ file: file('L', 1, 'new'), tool: 'listed' }).strength).toBe(3);
  });

  it('only the tool listing it is level 4', () => {
    expect(combine({ file: file('.', 0, 'never listed'), tool: 'listed' })).toMatchObject({ direction: 'likely takes', strength: 4 });
  });

  it('nothing found is level 5 and "not listed" is never a no', () => {
    const r = combine({ file: file('.', 0, 'never listed'), tool: 'not listed' });
    expect(r).toMatchObject({ direction: 'unknown', strength: 5, action: 'No change' });
  });

  it('a plan that left the list is unknown, not a no', () => {
    expect(combine({ file: file('.', 2, 'dropped') }).direction).toBe('unknown');
  });
});

describe('Conflicts', () => {
  it('the website saying no against plan data saying yes is a conflict', () => {
    expect(combine({ web: 'no', file: file('L', 4) })).toMatchObject({ direction: 'conflict', action: 'Call to settle' });
  });

  it('a listing note that says "does not take it" against yes evidence is a conflict', () => {
    const r = combine({ web: 'name_only', file: file('L', 4), tool: 'listed', ours: 'says it does not take it' });
    expect(r.direction).toBe('conflict');
  });

  it('a website list without the plan is only "lean no" by itself', () => {
    expect(combine({ web: 'lean_no' })).toMatchObject({ direction: 'lean no', strength: 2 });
  });

  it('a website list that leaves the plan out, against plan data, is "mixed", not a conflict', () => {
    expect(combine({ web: 'lean_no', file: file('L', 4) })).toMatchObject({ direction: 'mixed', action: 'Call to settle' });
  });

  it('a tag with no support asks for a call before keeping it', () => {
    expect(combine({ ours: 'names it', file: file('.', 0, 'never listed') }).action).toBe('Call before keeping the tag');
  });
});

describe('Reading other reports', () => {
  it('turns website-check wording into a signal', () => {
    expect(webSignal('names it as Medicaid', '')).toBe('takes');
    expect(webSignal('plan name only (Medicaid product not stated)', '')).toBe('name_only');
    expect(webSignal('plan name only (hospital-system page, not this office)', '')).toBe('');
    expect(webSignal('', 'insurance list read: Medicaid and this plan not on it')).toBe('lean_no');
    expect(webSignal('', 'nothing found')).toBe('');
  });

  it('short answers for the overview table', () => {
    expect(shortAnswer('takes', 2)).toBe('Takes (2)');
    expect(shortAnswer('likely takes', 3)).toBe('Likely (3)');
    expect(shortAnswer('unknown', 5)).toBe('Unknown');
  });

  it('includes how the owner confirmed when ownerHow is given', () => {
    const r = combine({ owner: 'yes', ownerHow: 'phone, 2026-12-01', ours: 'names it' });
    expect(r.basis[0]).toBe('owner confirmed (phone, 2026-12-01)');
  });

  it('parses answered Medicaid review notes into plan confirmations', () => {
    const map = parseOwnerMcoNotes([
      {
        key: 'mco-call-1',
        grp: 'Medicaid plans: dental and eye care (Oct 2026)',
        title: 'Call Example Dental about Medicaid plans',
        listing_id: 'example-dental',
        status: 'done',
        owner_note: 'Called reception: takes CDPHP and Fidelis; no UHC; MVP: no.',
        updated_at: '2026-12-01T15:00:00.000Z',
      },
      {
        key: 'other-1',
        grp: 'Call list: Food',
        title: 'Check pantry hours',
        listing_id: 'example-pantry',
        status: 'done',
        owner_note: 'Takes CDPHP',
        updated_at: '2026-12-01T15:00:00.000Z',
      },
    ]);
    expect(map.has('example-pantry')).toBe(false);
    expect(map.get('example-dental').get('CDPHP')).toEqual({ answer: 'yes', how: 'phone, 2026-12-01' });
    expect(map.get('example-dental').get('Fidelis Care')).toEqual({ answer: 'yes', how: 'phone, 2026-12-01' });
    expect(map.get('example-dental').get('UnitedHealthcare Community Plan')).toEqual({ answer: 'no', how: 'phone, 2026-12-01' });
    expect(map.get('example-dental').get('MVP Health Care')).toEqual({ answer: 'no', how: 'phone, 2026-12-01' });
  });
});

const note = (owner_note) => ({ owner_note, listing_id: 'a', key: 'mco-call', status: 'done' });
it('distinguishes participation, uncertainty and intake limits', () => {
  const answers = parseOwnerMcoNotes([note('MVP now accepted; CDPHP: not sure; UHC: no new patients')]).get('a');
  expect(answers.get('MVP Health Care').answer).toBe('yes');
  expect(answers.get('CDPHP').answer).toBe('unknown');
  expect(answers.get('UnitedHealthcare Community Plan')).toMatchObject({ answer: 'unknown', new_patients: 'no' });
});
it('prefers dated structured answers to free text in either input order', () => {
  const confirmation = note(JSON.stringify({ plan: 'MVP', accepts: 'yes', new_patients: 'waitlist', date: '2026-12-01' }));
  const free = note('MVP: no');
  for (const input of [[confirmation, free], [free, confirmation]]) {
    expect(parseOwnerMcoNotes(input).get('a').get('MVP Health Care')).toMatchObject({ answer: 'yes', new_patients: 'waitlist' });
  }
});
it('reads a five-observation column and respects per-plan repeats', () => {
  const row = { 'Different looks listed (of 5)': '3' };
  expect(historyLooks(row)).toEqual({ looks: 3, total: 5 });
  expect(combine({ file: { latest: 'L', ...historyLooks(row) } }).basis[0]).toContain('3 of 5');
  expect(historyLooks({ ...row, 'Different looks for this plan': '4' }).total).toBe(4);
  expect(() => historyLooks({})).toThrow(/column/);
});
