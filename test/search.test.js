// Directory search (public/js/search.js) with the real everyday-words list.
// The full real-life check against live listings is scripts/search-check.mjs.

import { describe, it, expect, vi } from 'vitest';
import '../public/js/search.js';
import { REGION } from '../src/region.js';
import words from '../public/content/words.json';

const L = (id, category, name, extra = {}) => ({
  id, category, name, tags: [], organization: '', town: '', serves_counties: [], medicaid_plans: [],
  description: '', eligibility: '', ...extra,
});
const listings = [
  L('dss', 'Social Services', 'Warren County DSS', { tags: ['dss'] }),
  L('pantry', 'Food', 'Hometown Food Pantry', { town: 'Granville', description: 'Free groceries.' }),
  L('rent', 'Rent, Utility and Emergency Help', 'Emergency Fund', { description: 'Help with back rent and utility bills.' }),
  L('dv', 'Domestic Violence', 'Safe Home Hotline', { description: 'Help if you are not safe at home.' }),
  L('ride', 'Transportation', 'Medicaid Rides', { description: 'Rides to medical appointments.' }),
  L('clinic', 'Medical', 'Family Doctor Office', { description: 'Primary care doctor.' }),
  L('dentist', 'Dental', 'Smile Dentist', { medicaid_plans: ['Straight Medicaid (fee-for-service)'] }),
  L('office', 'Senior Centers and Social', 'Senior Office', { description: 'Office hours for seniors.' }),
  L('recovery', 'Substance Use and Recovery', 'Recovery Center', { description: 'Peer support.' }),
  L('hiv', 'Medical', 'Health Alliance', { tags: ['hiv testing', 'syringe exchange'] }),
];
const engine = globalThis.SADKSearch.create(listings, words);
const top = (q) => engine.search(q).results.map((l) => l.id);

describe('Search', () => {
  it('understands everyday words and drops filler words', () => {
    expect(top('I need help paying my rent')[0]).toBe('rent');
    expect(top('welfare')[0]).toBe('dss');
    expect(top('I need food')[0]).toBe('pantry');
  });

  it('lets the longest phrase win ("ride to doctor" is a ride)', () => {
    expect(top('ride to doctor')[0]).toBe('ride');
  });

  it('finds a syringe program filed under another category by its tags', () => {
    const r = top('needle exchange');
    expect(r.indexOf('hiv')).toBeLessThan(r.indexOf('recovery'));
  });

  it('puts domestic violence help first and flags the search as sensitive', () => {
    const r = engine.search('he beat me');
    expect(r.results[0].id).toBe('dv');
    expect(r.safety).toBe(true);
  });

  it('matches dictionary words as whole words only ("off" is not "office")', () => {
    expect(top('lights shut off')).not.toContain('office');
  });

  it('treats singular and plural as the same word, without trimming words like "news"', () => {
    const p = globalThis.SADKSearch.create([
      L('vcl', 'Crisis Help', 'Veterans Crisis Line', { tags: ['veterans', 'suicide'] }),
      L('agency', 'Veterans', 'County Veterans Agency'),
      L('dent', 'Dental', 'Family Dentist'),
      L('glass', 'Eye Care', 'Eye Glass Shop'),
      L('ny', 'Social Services', 'New York Benefits'),
    ], words);
    const first = (q) => p.search(q).results.map((l) => l.id);
    expect(first('suicidal veteran')[0]).toBe('vcl');
    expect(first('dentists')).toContain('dent');
    expect(first('glasses')).toContain('glass');
    expect(p.search('urgent cares').mode).toBe('understood'); // "cares" is "care", not "car"
    expect(p.search('news').mode).toBe('unsure'); // only the typo fallback, never a real match
  });

  it('shows a plain explainer for local names', () => {
    expect(engine.search('OFA').notes[0]).toMatch(/Office for the Aging/);
  });

  it('understands a small typo in an everyday word, and says what it searched for', () => {
    const r = engine.search('dentst');
    expect(r.mode).toBe('understood');
    expect(r.corrected).toBe('dentist');
    expect(r.results[0].id).toBe('dentist');
    expect(engine.search('food stampes').results[0].id).toBe('dss');
  });

  it('allows other small typos only when nothing matches, and says it is unsure', () => {
    const r = engine.search('smilee');
    expect(r.mode).toBe('unsure');
    expect(r.results[0].id).toBe('dentist');
  });

  it('never "corrects" a word a listing actually uses', () => {
    expect(engine.search('hometown').corrected).toBe('');
  });

  it('never turns a real word into a different one ("pills" is not "bills")', () => {
    for (const w of ['pills', 'hitting', 'poison', 'trapped', 'fleeing', 'overdue', 'mediation', 'hopeless', 'addition', 'heroine', 'dientes']) {
      expect(engine.guess(w), w).toBe(w);
    }
    expect(engine.guess('stampes')).toBe('stamps');
    expect(engine.guess('methadon')).toBe('methadone');
  });

  it('a search in quotes is taken exactly as typed', () => {
    expect(engine.search('"dentst"').corrected).toBe('');
  });

  it('a long message still gets the safety handling from words near the end', () => {
    const r = engine.search('hi i am looking for some help for me and my kids because my husband beat me');
    expect(r.safety).toBe(true);
    expect(r.results[0].id).toBe('dv');
  });

  it('cost and place words never break a safety phrase that shares a word', () => {
    for (const q of ['not insured and not safe', 'afraid of him need help free of charge']) {
      const r = engine.search(q);
      expect(r.safety, q).toBe(true);
      expect(r.results[0].id, q).toBe('dv');
    }
  });

  it('a lone cost word still means its everyday thing ("uninsured" finds clinics)', () => {
    const r = engine.search('uninsured');
    expect(r.results.map((l) => l.id)).toContain('clinic');
    expect(r.lowCost).toBe(true);
  });

  it('generic words ("benefits") still search when nothing else was typed', () => {
    const p = globalThis.SADKSearch.create([L('ui', 'Employment', 'Unemployment Benefits Line'), L('x', 'Food', 'Pantry')], words);
    expect(p.search('benefits').results.map((l) => l.id)).toEqual(['ui']);
  });

  it('a town is a wish, not a need: nearby help first, nothing hidden', () => {
    const towns = { Granville: 'Washington', 'Glens Falls': 'Warren' };
    const p = globalThis.SADKSearch.create([
      L('far', 'Food', 'Pantry Far', { town: 'Glens Falls', serves_counties: ['Warren'] }),
      L('near', 'Food', 'Pantry Near', { town: 'Granville', serves_counties: ['Washington'] }),
      L('doc', 'Medical', 'Granville Doctor', { town: 'Granville', serves_counties: ['Washington'] }),
    ], words, { towns, counties: ['Warren', 'Washington'] });
    const r = p.search('food pantry granville');
    expect(r.results.map((l) => l.id)).toEqual(['near', 'far']);
    expect(r.places).toEqual(['Granville']);
    expect(p.search('granville').results.map((l) => l.id)).toEqual(['doc', 'near']);
  });

  it('cost words move free and low-cost help up without hiding the rest', () => {
    const p = globalThis.SADKSearch.create([
      L('paid', 'Dental', 'Alpha Dentist', { cost: ['Insurance'] }),
      L('free', 'Dental', 'Zeta Dental Clinic', { cost: ['Sliding scale', 'Uninsured OK'] }),
    ], words);
    const r = p.search('no insurance dentist');
    expect(r.results.map((l) => l.id)).toEqual(['free', 'paid']);
    expect(r.lowCost).toBe(true);
    expect(p.search('dentist').results[0].id).toBe('paid');
  });

  it('a child or elder abuse search finds the hotline and APS, not every DV program, and keeps the quick exit', () => {
    const p = globalThis.SADKSearch.create([
      L('dv', 'Domestic Violence', 'Partner Abuse Hotline'),
      L('cps', 'Crisis Help', 'Child Abuse and Maltreatment Hotline'),
      L('aps', 'Social Services', 'Adult Protective Services (APS)'),
    ], words);
    const child = p.search('child abuse');
    expect(child.results[0].id).toBe('cps');
    expect(child.safety).toBe(true);
    expect(p.search('elder abuse').results[0].id).toBe('aps');
    expect(p.search('he beat me').results[0].id).toBe('dv');
  });

  it('general help comes before specialists unless the search names the specialty', () => {
    const p = globalThis.SADKSearch.create([
      L('ortho', 'Dental', 'Adirondack Orthodontics', { tags: ['dentist', 'orthodontist'] }),
      L('gen', 'Dental', 'Zeta Family Dentist', { tags: ['dentist'] }),
    ], words);
    expect(p.search('dentist').results.map((l) => l.id)).toEqual(['gen', 'ortho']);
    expect(p.search('orthodontist').results[0].id).toBe('ortho');
  });

  it('offices outside the area come after local ones on ties', () => {
    const p = globalThis.SADKSearch.create([
      L('albany', 'Legal Help', 'Aardvark Legal Aid', { town: 'Albany' }),
      L('local', 'Legal Help', 'Zeta Legal Aid', { town: 'Glens Falls' }),
    ], words, { towns: { 'Glens Falls': 'Warren' }, counties: ['Warren'] });
    expect(p.search('lawyer').results.map((l) => l.id)).toEqual(['local', 'albany']);
  });

  it('caps ordinary searches at 40 words but scans all 400 characters for urgent help', () => {
    const prefix = 'i '.repeat(39);
    expect(top(prefix + 'rent food')).toEqual(['rent']);
    for (const q of ['i '.repeat(41) + 'he hits me', 'he hits me'.padStart(400)]) {
      expect(engine.search(q).safety).toBe(true);
      expect(top(q)[0]).toBe('dv');
    }
    expect(engine.search('i '.repeat(41) + 'overdose').urgentNotes[0].kind).toBe('overdose');
    expect(engine.search('z '.repeat(200) + 'rent').mode).toBe('none');
  });

  it('distinguishes a bed for tonight from furniture or transportation', () => {
    const p = globalThis.SADKSearch.create([
      ...listings, L('beds', 'Furniture and Appliances', 'Beds'), L('housing', 'Housing and Shelter', 'Shelter'),
    ], words);
    for (const q of ['sleeping in my car', 'living in their car', 'couch surfing', 'bed tonight', 'kicked out of my house', 'staying with friends', 'landlord changed the locks']) {
      expect(p.search(q).results[0].id, q).toBe('housing');
    }
    for (const q of ['bed frame', 'mattress']) expect(p.search(q).results[0].id).toBe('beds');
  });

  it('keeps separate safety phrases and never caps urgent notes', () => {
    const q = 'he hits me and hurts my child';
    expect(engine.search(q).urgentNotes.map(n => n.kind).sort()).toEqual(['child-abuse', 'dv']);
    const r = engine.search(q + ' elder abuse overdose suicide');
    expect(r.urgentNotes).toHaveLength(5);
    expect(r.notes).toEqual(r.urgentNotes.map(n => n.text));
    expect(engine.search('dont want to live').urgentNotes[0].kind).toBe('crisis');
    expect(engine.search('want to live').urgentNotes).toEqual([]);
  });

  it.each([['suicide', 'crisis', '988'], ['overdose', 'overdose', '911']])('puts %s before both benefit notes', (term, kind, number) => {
    const r = engine.search('food stamps heating oil ' + term);
    const note = { kind, lang: 'en', text: r.notes[0] };
    if (kind === 'overdose') note.related_learn = 'overdose-treatment';
    expect(r.urgentNotes).toEqual([note]);
    expect(r.notes[0]).toContain(number);
    expect(r.notes).toHaveLength(3);
  });

  it('finds each urgent phrase beyond the ordinary word limit', () => {
    for (const entry of words.entries.filter(e => e.urgent)) {
      for (const phrase of entry.match) {
        const r = engine.search('i '.repeat(41) + phrase);
        expect(r.urgentNotes.map(n => n.kind), phrase).toContain(entry.kind);
      }
    }
  });

  it('recognizes coercion and Spanish phrases and labels Spanish notes', () => {
    for (const q of ['he checks my phone', 'me amenaza', 'tengo miedo', 'controla mi teléfono', 'me pega']) {
      expect(engine.search(q).safety, q).toBe(true);
      expect(top(q)[0]).toBe('dv');
    }
    for (const q of ['quiero morir', 'no quiero vivir', 'suicidio']) expect(engine.search(q).notes[0]).toContain('988');
    expect(engine.search('ayuda').noteDetails[0].lang).toBe('es');
  });

  it('routes program names and worker needs to the appropriate services', () => {
    const p = globalThis.SADKSearch.create([
      ...listings, L('hiicap', 'Navigation and Advocacy', 'HIICAP Medicare counseling'),
      L('medicaid', 'Social Services', 'Medicaid enrollment'), L('jobs', 'Employment', 'Jobs'),
      L('school', 'Disability Services', 'School accommodations'),
    ], words);
    for (const [q, id] of Object.entries({medicare: 'hiicap', farmworker: 'jobs', NEMT: 'ride', LIHEAP: 'rent', NYRx: 'clinic', '504 plan': 'school'})) {
      expect(p.search(q).results[0].id, q).toBe(id);
    }
    expect(p.search('migrant').suggestions).toEqual(['Employment', 'Medical', 'Food', 'Legal Help']);
    expect(p.search('HCV').suggestions).toContain('Housing and Shelter');
  });

  it('groups partial and broad matches separately from strong matches', () => {
    const p = globalThis.SADKSearch.create([
      L('first', 'Food', 'Maple Pantry'), L('other', 'Food', 'Oak Pantry'),
      L('mention', 'Medical', 'Maple Clinic', { description: 'Near the food pantry.' }),
    ], words);
    const r = p.search('maple food');
    expect(r.strong.map(x => x.id)).toEqual(['first']);
    expect(r.related.map(x => x.id).sort()).toEqual(['mention', 'other']);
    expect(r.results).toEqual([...r.strong, ...r.related]);
    expect(engine.search('smilee').strong).toEqual([]);
  });

  it('recognizes rural towns and abbreviations', () => {
    const p = globalThis.SADKSearch.create(['Hadley', 'Johnsburg', 'Fort Ann'].map(town =>
      L(town, 'Food', 'Pantry', { town, serves_counties: [REGION.townCounty[town]] })),
      words, { towns: REGION.townCounty, counties: REGION.counties });
    expect(p.search('food Johnsburg').results[0].town).toBe('Johnsburg');
    expect(p.search('food Hadley').results[0].town).toBe('Hadley');
    expect(p.search('ft ann').results[0].town).toBe('Fort Ann');
    expect(REGION.townCounty.Hadley).toBe('Saratoga');
    expect(REGION.townCounty.Johnsburg).toBe('Warren');
  });

  it.each(['Free', 'Sliding scale', 'Uninsured OK'])('filters by explicit %s access', cost => {
    const match = globalThis.SADKSearch.matchesAccess;
    expect(match({ cost: [cost] }, { cost })).toBe(true);
    expect(match({ cost: ['Insurance'] }, { cost })).toBe(false);
  });

  it('matches Walk-in only for recorded walk-in and drop-in intake', () => {
    const match = l => globalThis.SADKSearch.matchesAccess(l, { walkIn: true });
    for (const method of ['walk_in', 'drop_in']) expect(match({ intake_method: [method] })).toBe(true);
    expect(match({ intake_method: ['appointment_only'], service_modes: ['in_person'] })).toBe(false);
    expect(match({ description: 'Walk-in' })).toBe(false);
  });

  it('matches Phone or online by intake or service mode and combines filters', () => {
    const match = globalThis.SADKSearch.matchesAccess;
    const filter = { phoneOnline: true };
    for (const mode of ['telehealth', 'phone_only']) expect(match({ service_modes: [mode] }, filter)).toBe(true);
    for (const method of ['phone', 'online']) expect(match({ intake_method: [method] }, filter)).toBe(true);
    expect(match({ phone: '211', service_modes: ['home_visit'] }, filter)).toBe(false);
    expect(match({ intake_method: ['phone'] }, { ...filter, walkIn: true })).toBe(false);
    expect(match({ intake_method: ['phone', 'drop_in'] }, { ...filter, walkIn: true })).toBe(true);
  });

  it('requires fresh confirmation for Taking new people, including day 90 across a clock change', () => {
    const { matchesAccess, acceptingStatus } = globalThis.SADKSearch;
    const today = '2026-04-01';
    const match = (accepting_as_of, accepting_status = 'accepting') =>
      matchesAccess({ accepting_as_of, accepting_status }, { accepting: true }, today);
    expect(match(today)).toBe(true);
    expect(match('2026-01-01')).toBe(true);
    for (const date of ['2025-12-31', '', undefined, 'unknown', '2026-02-30', '2026-04-02']) {
      expect(match(date)).toBe(false);
      expect(acceptingStatus({ accepting_status: 'waitlist', accepting_as_of: date }, today)).toBe('unknown');
    }
    for (const status of ['waitlist', 'not_accepting', 'unknown']) expect(match(today, status)).toBe(false);
    expect(acceptingStatus({ accepting_status: 'waitlist', accepting_as_of: today }, today)).toBe('waitlist');
  });

  it('limits after-hours matches to explicit hours and tags', () => {
    const late = x => globalThis.SADKSearch.matchesAccess(x, { late: true });
    expect(late({ hours: 'Open 24/7' })).toBe(true);
    expect(late({ hours: 'Monday until 8 pm' })).toBe(true);
    expect(late({ hours: '24 hours notice' })).toBe(false);
    expect(late({ tags: ['After-hours'], status: 'Temporarily closed' })).toBe(false);
    expect(late({ category: 'Crisis Help' })).toBe(false);
  });

  it('requires both service and plan for a strong match', () => {
    const p = globalThis.SADKSearch.create([
      L('wrong', 'Medical', 'Clinic', { medicaid_plans: ['Fidelis Care'] }),
      L('check', 'Dental', 'Dentist', { description: 'Call about Fidelis' }),
      L('right', 'Dental', 'Dental clinic', { medicaid_plans: ['Fidelis Care'] }),
    ], words);
    for (const phrase of ['Fidelis Medicaid dentist', 'dentist that takes Fidelis Care', 'dentist medicaid']) {
      const r = p.search(phrase);
      expect(r.strong.map(x => x.id), phrase).toEqual(['right']);
      expect(r.related.map(x => x.id)).toEqual(['check']);
    }
    expect(globalThis.SADKSearch.matchesAccess(listings[6], { plan: 'Fidelis' })).toBe(false);
    expect(top('medicaid ride')[0]).toBe('ride');
  });

  it.each(['medicaid stopped', 'medicaid denied', 'medicaid cut off', 'lost medicaid', 'lost my medicaid',
    'medicaid appeal', 'medicaid renewal'])('keeps benefit guidance for %s', phrase => {
    const r = engine.search(phrase);
    expect(r.intersection).toBe(false);
    expect(r.noteDetails[0]).toMatchObject({ related_learn: 'benefits-cut-off', text: expect.stringMatching(/fair hearing/i) });
    expect(r.results[0].id).toBe('dss');
  });

  it('protects administrative phrases while retaining Medicaid as a service filter', () => {
    for (const [phrase, id] of [['medicaid card', 'dss'], ['medicaid ride', 'ride'], ['medicaid rides', 'ride']]) {
      const r = engine.search(phrase);
      expect(r.intersection).toBe(false);
      expect(r.strong[0].id).toBe(id);
    }
    expect(engine.search('medicaid dentist').intersection).toBe(true);
  });

  it('retains all distinct Learn destinations when ordinary notes are limited', () => {
    const r = engine.search('hospital bills heating oil eviction safety plan');
    expect(r.related_learn.sort()).toEqual(['eviction-lockout', 'medical-bills', 'safety-planning', 'winter-heat']);
    expect(r.noteDetails).toHaveLength(3);
  });

  it('requires more than a shared generic word for a strong dictionary match', () => {
    const plans = { medicaid_plans: ['Medicaid'] };
    const p = globalThis.SADKSearch.create([
      L('pet', 'Other', 'Pet Care'), L('urgent', 'Urgent Care', 'Walk-in Clinic'),
      L('tag', 'Medical', 'Clinic', { tags: ['urgent care'] }),
      L('general', 'Medical', 'Family Doctor', plans), L('eye', 'Optometrists', 'Vision', plans),
      L('plan', 'Medical', 'Health Plan'), L('dv', 'Domestic Violence', 'Hotline'),
    ], words);
    for (const [phrase, weak, strong] of [
      ['urgent care', 'pet', ['tag', 'urgent']], ['Medicaid eye doctor', 'general', ['eye']],
      ['safety plan', 'plan', ['dv']],
    ]) {
      const r = p.search(phrase);
      expect(r.strong.map(l => l.id).sort(), phrase).toEqual(strong);
      expect(r.related.map(l => l.id), phrase).toContain(weak);
    }
  });

  it.each(['safety plan', 'safety planning'])('preserves urgent Learn links for %s', phrase => {
    const r = engine.search(phrase);
    expect(r.safety).toBe(true);
    expect(r.urgentNotes[0]).toMatchObject({ kind: 'dv', related_learn: 'safety-planning' });
  });

  it.each(['no overnight', 'not 24 hours', 'not open overnight', '24-hour advance',
    '24 hours ahead', '24-hour notice', '24 hours notice'])('excludes %s from late hours', hours => {
    for (const x of [{ hours }, { tags: [hours] }]) expect(globalThis.SADKSearch.matchesAccess(x, { late: true })).toBe(false);
  });

  it('counts dual Medicaid and Medicare plans for Medicaid services', () => {
    const p = globalThis.SADKSearch.create(['Medicare', 'Medicare / Medicaid'].map(plan =>
      L(plan, 'Dental', 'Dentist', { medicaid_plans: [plan] })), words);
    expect(p.search('medicaid dentist').strong.map(l => l.id)).toEqual(['Medicare / Medicaid']);
  });

  it.each(['quiero morir', 'no quiero vivir', 'suicidio', 'me pega', 'me amenaza', 'tengo miedo',
    'controla mi teléfono'])('gives immediate Spanish guidance for %s', phrase => {
    const r = engine.search(phrase);
    expect(r.urgentNotes[0]).toMatchObject({ lang: 'es', text: expect.stringMatching(/llama al 911/i) });
    expect(r.noteDetails[0]).toEqual(r.urgentNotes[0]);
  });

  it('recognizes safety planning and gives the same Spanish guidance before the dictionary loads', async () => {
    const page = { addEventListener() {} };
    vi.stubGlobal('window', page);
    try {
      await import('../public/js/safety.js');
      for (const phrase of ['safety plan', 'safety planning']) {
        expect(page.SADKSafety.detectInput(phrase)).toMatchObject({ safety: true, urgentNotes: [{ kind: 'dv' }] });
      }
      for (const entry of words.entries.filter(e => e.urgent && e.lang === 'es')) {
        for (const phrase of entry.match) {
          expect(page.SADKSafety.detectInput(phrase).urgentNotes, phrase)
            .toEqual([{ kind: entry.kind, lang: 'es', text: entry.note }]);
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds the cost of searching a pasted paragraph', () => {
    const long = Array.from({ length: 400 }, (_, i) => `zq${i}x`).join(' ');
    const t0 = Date.now();
    engine.search(long);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('returns nothing (not random guesses) for unknown words', () => {
    expect(engine.search('xyzzy').results).toHaveLength(0);
  });

  it('every dictionary entry names only real-looking categories and has words to match', () => {
    for (const e of words.entries) {
      expect(e.match.length).toBeGreaterThan(0);
      for (const c of e.categories) expect(typeof c).toBe('string');
    }
  });
});
