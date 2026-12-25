// Community needs page: the county dropdown on the anonymous barrier form is
// written into the page itself, so the form works even when the totals
// request fails. Its choices must match what the server accepts
// (BARRIER_COUNTIES in src/validate.js).

import { describe, it, expect } from 'vitest';
import { call } from './helpers.js';
import { REGION } from '../src/region.js';
import needs from '../public/content/needs.json';
import learn from '../public/content/learn.json';
import help from '../public/content/help.json';
import { BARRIERS, BARRIER_COUNTIES } from '../src/validate.js';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('Community needs page', () => {
  it('dates the data and links every report choice and documented gap to local help and a real answer', () => {
    expect(needs.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(needs.disclaimer).toMatch(/reports/i);
    expect(Object.keys(needs.barriers).sort()).toEqual(BARRIERS.map(([key]) => key).sort());
    const answers = new Set(learn.sections.flatMap(section => section.entries.map(e => e.id)));
    for (const topic of [...Object.values(needs.barriers), ...needs.gaps]) {
      expect(topic.related_categories.length).toBeGreaterThan(0);
      expect(answers.has(topic.related_learn)).toBe(true);
    }
    expect(needs.barriers.food.related_categories).toContain('Food');
    expect(needs.barriers.dental.related_categories).toContain('Dental');
  });

  it('provides a place for immediate help after a report', async () => {
    const html = await (await call('/needs', { sitePublic: true })).text();
    expect(html).toContain('id="needs-disclaimer"');
    expect(html).toContain('id="barrier-resources"');
    expect(html).toContain('id="barrier-form"');
  });

  it('includes offline organizations in the same filter data as online ones', () => {
    const all = [...help.orgs, ...help.no_online_page];
    expect(help.no_online_page.length).toBeGreaterThanOrEqual(4);
    expect(new Set(all.map(o => o.id)).size).toBe(all.length);
    for (const org of all) {
      expect(org.id).toMatch(/^[a-z0-9-]+$/);
      expect(Array.isArray(org.towns)).toBe(true);
      expect(org.topics.length).toBeGreaterThan(0);
      expect(org.county.length).toBeGreaterThan(0);
      for (const county of org.county) expect([...REGION.counties, 'Regional']).toContain(county);
      for (const town of org.towns) expect(org.county.includes('Regional') || org.county.includes(REGION.townCounty[town])).toBe(true);
    }
  });

  it('the county dropdown lists every county and "Other or prefer not to say" in the HTML', async () => {
    const html = await (await call('/needs', { sitePublic: true })).text();
    const m = html.match(/<select id="county"[^>]*>([\s\S]*?)<\/select>/);
    expect(m).not.toBeNull();
    const select = m[1];
    expect(select).toContain('<option value="">Choose…</option>');
    for (const county of REGION.counties) expect(select).toMatch(new RegExp(`<option>${esc(county)}</option>`));
    expect(select).toContain('<option>Other or prefer not to say</option>');
    const onPage = [...select.matchAll(/<option>([^<]+)<\/option>/g)].map((x) => x[1]);
    expect(onPage).toEqual(BARRIER_COUNTIES);
  });
});
