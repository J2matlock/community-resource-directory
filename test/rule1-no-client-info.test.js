// Rule 1: no client information, ever. Saves that look like they contain a
// client's details are refused, in every field including private notes.

import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { call, token, resetDb, countRows, validListing } from './helpers.js';
import { validateListing } from '../src/validate.js';

const lists = { categories: ['Food'], plans: [] };

describe('Rule 1: no client information', () => {
  beforeEach(resetDb);

  const examples = {
    'a Social Security number': { private_notes: 'Client SSN 123-45-6789' },
    'a space-separated Social Security number': { private_notes: 'Client SSN 123 45 6789' },
    'a date of birth': { private_notes: 'DOB: 4/12/1961' },
    'a DOB phrased with "is"': { private_notes: 'DOB is 4/12/1961' },
    'a D.O.B. phrased with "was"': { private_notes: 'D.O.B. was 1980-05-01' },
    'a written-out date of birth': { description: 'date of birth 1961-04-12' },
    'a "born on" numeric date': { private_notes: 'Client born on 4/12/1961' },
    'a "born on" ISO date': { private_notes: 'Client born on 1961-04-12' },
    'a "born on" month-name date': { private_notes: 'Client born on April 12, 1961' },
    'a "born on" abbreviated month date': { description: 'born on Jan. 5' },
    'a medical record number': { private_notes: 'MRN 00123456' },
    'a Medicaid ID': { private_notes: 'Medicaid AB12345C' },
  };

  for (const [label, fields] of Object.entries(examples)) {
    it(`refuses ${label}`, async () => {
      const { errors } = validateListing(validListing(fields), lists);
      expect(Object.keys(errors).length).toBeGreaterThan(0);

      const before = await countRows('listings');
      const res = await call('/api/admin/listings', { method: 'POST', as: await token(), body: validListing(fields) });
      expect(res.status).toBe(422);
      expect(await countRows('listings')).toBe(before);
    });
  }

  it('refuses client information in category and plan names', async () => {
    const res = await call('/api/admin/lists/categories', { method: 'POST', as: await token(), body: { name: 'Client 123-45-6789' } });
    expect(res.status).toBe(422);
  });

  it('allows fill-in-the-blank templates like [XX/XX/XXXX] and non-date "born on" prose', () => {
    const { errors } = validateListing(validListing({
      private_notes: 'Script: Last four of his social is [XXXX], date of birth [XX/XX/XXXX], DOB [XX/XX/XXXX].',
      eligibility: 'For adults born on or before 1960.',
      description: 'Reference code 123\n45\n6789 split across lines.',
    }), lists);
    expect(errors).toEqual({});
  });

  it('allows ordinary phone numbers and dates', () => {
    const { errors } = validateListing(validListing({ phone: '(518) 555-0123 x12', review_by: '2027-01-31', hours: 'Mon–Fri, 9–5' }), lists);
    expect(errors).toEqual({});
  });

  it('screens tags, encoded websites and handled notes before storing them', async () => {
    for (const extra of [{ tags: ['MRN 1234'] }, { tags: ['AB12345C'] }, { website: 'https://example.org/DOB%3A%2012' }]) {
      expect(validateListing(validListing(extra), lists).value).toBeNull();
    }
    const as = await token();
    const row = await env.DB.prepare("INSERT INTO provider_requests (fields) VALUES ('{}') RETURNING id").first();
    for (const note of ['Client DOB 2/1/1990', 'Shelter in Glens Falls', 123]) {
      expect((await call(`/api/admin/requests/${row.id}/handled`, { as, method: 'POST', body: { note } })).status).toBe(422);
    }
    expect((await env.DB.prepare('SELECT status FROM provider_requests').first()).status).toBe('New');
  });
});
