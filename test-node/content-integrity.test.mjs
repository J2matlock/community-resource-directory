import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { activeCalendarTriggers, calendarReport, checkContent, validateContent } from '../scripts/content-check.mjs';
import { activeSeasonalWindows } from '../scripts/lib/refresh-triage.mjs';
import { BARRIERS } from '../src/validate.js';
import '../public/js/search.js';

const read = name => JSON.parse(readFileSync('public/content/' + name + '.json', 'utf8'));
const guideIds = [
  'hospital-discharge', 'eviction-lockout', 'winter-heat', 'benefits-cut-off',
  'overdose-treatment', 'returning-home', 'safety-planning', 'medical-bills', 'family-caregiver',
];

test('public content and page anchors reference existing answers', () => {
  assert.deepEqual(checkContent().errors, []);
  const answers = read('learn').sections.flatMap(s => s.entries);
  const ids = new Set(answers.map(e => e.id));
  assert.equal(ids.size, answers.length);
  for (const entry of answers) {
    assert.ok(entry.related_categories.length && entry.related_answers.length, entry.id);
    for (const id of entry.related_answers) assert.ok(ids.has(id) && id !== entry.id, entry.id + ' → ' + id);
  }
  const needs = read('needs');
  assert.deepEqual(Object.keys(needs.barriers).sort(), BARRIERS.map(([key]) => key).sort());
  for (const item of [...needs.gaps, ...Object.values(needs.barriers)]) assert.ok(ids.has(item.related_learn), item.related_learn);
  for (const page of readdirSync('public').filter(name => name.endsWith('.html'))) {
    const html = readFileSync('public/' + page, 'utf8');
    for (const [, id] of html.matchAll(/href="\/learn#([^"]+)"/g)) assert.ok(ids.has(id), page + ' → ' + id);
  }
  for (const org of read('help').orgs) {
    const id = org.public_id || org.listing_id;
    if (id) assert.match(id, /^[a-z0-9][a-z0-9-]{0,79}$/);
  }
});

test('facts have dated primary sources, positive review cycles and matching published copies', () => {
  const data = read('facts');
  const byId = new Map(data.facts.map(f => [f.id, f]));
  assert.equal(byId.size, data.facts.length);
  assert.equal(byId.get('ovs-filing').value, '3 years');
  assert.match(byId.get('ovs-filing').source_url, /EXC\/625$/);
  assert.equal(byId.get('snap-expedited').value, '7 calendar days');
  const indexed = { learn: new Map(), needs: new Map() };
  const ids = new Set();
  for (const file of ['learn', 'needs', 'facts']) {
    assert.deepEqual(validateContent(file + '.json', JSON.stringify(read(file)), ids, indexed), []);
  }
  const fact = byId.get('medicaid-transport');
  fact.value = '999 hours';
  const drift = validateContent('facts.json', JSON.stringify(data), ids, indexed).join();
  assert.match(drift, /learn_ids.*missing canonical fact/);
  assert.match(drift, /needs_ids.*missing canonical fact/);
  for (const url of ['http://www.saccn.org/', 'https://agency.gov.example.org/', 'https://name@agency.gov/']) {
    Object.assign(fact, { as_of: '2026-02-30', review_cycle_days: 0, source_url: url });
    const errors = validateContent('facts.json', JSON.stringify(data)).join();
    for (const field of ['as_of', 'review_cycle_days', 'source_url']) assert.match(errors, new RegExp(field));
  }
});

test('facts validate needs_ids existence, calendar_trigger allowlist, and aligned seasonal windows', () => {
  const indexed = { learn: new Map(), needs: new Map(), words: new Map() };
  const ids = new Set();
  for (const file of ['learn', 'needs', 'words']) {
    assert.deepEqual(validateContent(file + '.json', JSON.stringify(read(file)), ids, indexed), []);
  }
  const data = read('facts');
  const transport = data.facts.find(f => f.id === 'medicaid-transport');
  transport.needs_ids = ['missing-gap-id'];
  transport.calendar_trigger = 'bogus-trigger';
  const badStr = validateContent('facts.json', JSON.stringify(data), ids, indexed).join();
  assert.match(badStr, /needs_ids\[0\]: unknown needs\.json gap id/);
  assert.match(badStr, /calendar_trigger: unknown trigger "bogus-trigger"/);

  transport.needs_ids = ['transportation'];
  transport.calendar_trigger = ['jan-1', 'bad-arr-trigger'];
  const badArr = validateContent('facts.json', JSON.stringify(data), ids, indexed).join();
  assert.match(badArr, /calendar_trigger\[1\]: unknown trigger "bad-arr-trigger"/);

  for (const trigger of ['jan-1', 'jan-4-2027', 'feb-gis', 'oct-1', 'nov-heap']) {
    transport.calendar_trigger = trigger;
    assert.deepEqual(validateContent('facts.json', JSON.stringify(data), ids, indexed), [], trigger);
  }

  const jan20 = calendarReport('public/content', '2027-01-20').activeWindows.map(w => w.trigger);
  assert.ok(jan20.includes('jan-1') && jan20.includes('feb-gis') && jan20.includes('nov-heap'));
  assert.ok(!jan20.includes('jan-4-2027'));

  const nov10 = calendarReport('public/content', '2027-11-10').activeWindows.map(w => w.trigger);
  assert.ok(nov10.includes('oct-1') && nov10.includes('nov-heap'));

  // content-check and refresh-triage must activate the exact same trigger set year-round.
  for (const date of ['2026-12-25', '2027-01-20', '2027-04-05', '2027-05-01', '2027-09-20', '2027-11-10']) {
    const contentTriggers = [...new Set(activeCalendarTriggers(date))].sort();
    const reportTriggers = [...new Set(calendarReport('public/content', date).activeWindows.map(w => w.trigger))].sort();
    const triageTriggers = [...new Set(activeSeasonalWindows(date).flatMap(w => w.triggers))].sort();
    assert.deepEqual(reportTriggers, contentTriggers, `calendarReport vs activeCalendarTriggers on ${date}`);
    assert.deepEqual(triageTriggers, contentTriggers, `refresh-triage vs content-check on ${date}`);
  }
  assert.deepEqual(activeCalendarTriggers('2027-04-05'), ['nov-heap']);
});

test('nine English guides have individual reviews, action steps, sources and links from all three content files', () => {
  const sections = read('learn').sections;
  const entries = sections.flatMap(s => s.entries);
  const guides = sections.find(s => s.id === 'life-situation-guides').entries;
  assert.deepEqual(guides.map(g => g.id).sort(), [...guideIds].sort());
  const needs = read('needs');
  const references = [read('words').entries, read('help').orgs, [...Object.values(needs.barriers), ...needs.gaps]];
  for (const g of guides) {
    assert.deepEqual(g.review, { as_of: '2026-12-17', granularity: 'item' });
    assert.ok(g.quick_steps.length >= 3 && g.quick_steps.length <= 5);
    assert.ok(new Set(g.sources.map(s => s.url)).size >= 5);
    assert.ok(g.sources.every(s => new URL(s.url).protocol === 'https:'));
    assert.ok(entries.some(e => !guides.includes(e) && e.related_answers.includes(g.id)), g.id);
    for (const rows of references) assert.ok(rows.some(r => r.related_learn === g.id || r.related_guides?.includes(g.id)), g.id);
  }
  assert.equal(guides.find(g => g.id === 'safety-planning').safety, true);
  assert.deepEqual(entries.find(e => e.id === 'where-to-start').review, { as_of: '2026-12-01', granularity: 'batch' });
});

test('section, review, related answer, guide and location mistakes fail without leaking sensitive text', () => {
  const data = read('learn');
  data.sections[1].id = data.sections[0].id;
  const guide = data.sections.find(s => s.id === 'life-situation-guides').entries.find(g => g.safety);
  delete guide.related_categories;
  guide.related_answers = [guide.id, 'absent'];
  guide.review = { as_of: '2026-04-31', granularity: 'batch' };
  guide.quick_steps = ['123 Sample Street', 'private@example.test'];
  guide.sources = Array(5).fill(guide.sources[0]);
  const errors = validateContent('learn.json', JSON.stringify(data)).join();
  for (const issue of ['duplicate id', 'related_categories', 'self link', 'missing Learn answer', 'review.as_of',
    'review.granularity', 'quick_steps', 'distinct official sources', 'shelter', 'email']) assert.ok(errors.includes(issue), issue);
  assert.doesNotMatch(errors, /Sample Street|private@example/);
});

test('everyday searches offer guide guidance without listings and retain urgent actions', () => {
  const engine = globalThis.SADKSearch.create([], read('words'));
  for (const query of ['hospital discharge', 'locked out', 'eviction', 'shutoff', 'no heat', 'narcan', 'reentry',
    'hospital bill', 'medical debt', 'caregiver', 'fair hearing', 'medicaid denied', 'safety plan']) {
    assert.ok(engine.search(query).notes.some(n => n.includes('Search Learn')), query);
  }
  assert.match(engine.search('narcan').urgentNotes[0].text, /911/);
  assert.equal(engine.search('safety plan').safety, true);
});

test('Learn renders quick steps as text before prose and supports old and new fragments', async () => {
  // Exercise the browser script with just the DOM operations used on first render.
  const nodes = new Map();
  const events = {};
  function element(tag) {
    return {
      tagName: tag.toUpperCase(), children: [], value: '',
      setAttribute(key, value) { this[key] = value; if (key === 'id') nodes.set(value, this); },
      get firstChild() { return this.children[0]; },
      appendChild(child) {
        this.children = this.children.filter(c => c !== child);
        this.children.push(child);
        child.parent = this;
      },
      insertBefore(child) { this.children.unshift(child); },
      addEventListener() {},
      querySelectorAll() { return []; },
      querySelector(selector) { return this.children.find(c => c.tagName === selector.toUpperCase()); },
      closest(selector) { return this.class === selector.slice(1) ? this : this.parent?.closest(selector); },
      scrollIntoView() { this.scrolled = true; },
      focus() { this.focused = true; },
    };
  }
  for (const key of ['list', 'toc', 'count', 'search', 'search-form']) nodes.set('learn-' + key, element('div'));
  const document = { getElementById: id => nodes.get(id), createElement: element, createTextNode: text => ({ text }) };
  const location = { hash: '#sec-0' };
  const data = read('learn');
  const guide = data.sections.find(s => s.id === 'life-situation-guides').entries[0];
  const untrusted = '<img src=x onerror=alert(1)>';
  guide.quick_steps[0] = untrusted;
  runInNewContext(readFileSync('public/js/learn.js', 'utf8'), {
    URL, document, location, window: { addEventListener(name, callback) { events[name] = callback; } },
    fetch: async () => ({ ok: true, json: () => data }),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(nodes.get('getting-started').scrolled);
  for (const [index, section] of data.sections.entries()) {
    for (const prefix of ['sec-', 'section-']) {
      assert.equal(nodes.get(prefix + index).closest('.learn-section').id, section.id);
    }
  }
  const details = nodes.get(guide.id);
  const box = details.children[1].firstChild;
  assert.equal(box.firstChild.firstChild.text, 'Quick steps');
  assert.equal(box.children[1].firstChild.firstChild.text, untrusted);
  location.hash = '#' + guide.id;
  events.hashchange();
  assert.ok(details.open && details.firstChild.focused);
});

test('English and Spanish urgent guidance works even without listings', () => {
  const engine = globalThis.SADKSearch.create([], read('words'));
  for (const phrase of ['suicidal', 'quiero morir', 'no quiero vivir']) {
    const result = engine.search(phrase);
    assert.ok(result.urgentNotes.some(n => n.kind === 'crisis' && /\b988\b/.test(n.text)), phrase);
  }
  for (const phrase of ['me amenaza', 'tengo miedo', 'controla mi teléfono', 'beat me']) {
    const result = engine.search(phrase);
    assert.ok(result.safety && result.urgentNotes.some(n => n.kind === 'dv' && /\b911\b/.test(n.text)), phrase);
  }
});

test('rejects malformed files, duplicate keys, duplicate IDs and category mistakes', () => {
  assert.match(validateContent('learn.json', '{').join(), /invalid JSON/);
  assert.match(validateContent('learn.json', '[]').join(), /object/);
  assert.match(validateContent('learn.json', '{"a":1,"\\u0061":2}').join(), /duplicate JSON key/);
  for (const file of ['learn', 'help', 'needs', 'words']) assert.ok(validateContent(file + '.json', '{}').length);
  const learn = read('learn');
  const entries = learn.sections[0].entries;
  entries.push(entries[0]);
  entries[0].related_categories = ['Foood'];
  const issues = validateContent('learn.json', JSON.stringify(learn)).join();
  assert.match(issues, /duplicate id/);
  assert.match(issues, /related_categories\[0\]: unknown category "Foood"/);
});

test('unsafe links, personal details, locations and weakened crisis guidance are rejected', () => {
  const help = read('help');
  for (const url of ['javascript:void(0)', 'data:text/plain,foo', 'http://example.org/', 'https://', 'https:///bad', 'https://user:pw@example.org', 'https://bad host.org', 'broken']) {
    help.orgs[0].donate_url = url;
    assert.match(validateContent('help.json', JSON.stringify(help)).join(), /donate_url: invalid or unsafe URL/);
  }
  const words = read('words');
  const dv = words.entries.find(e => e.kind === 'dv' && e.match.includes('me amenaza'));
  dv.match = dv.match.filter(p => p !== 'me amenaza');
  dv.note = '123 Example Street';
  words.entries[0].note = 'private@example.test';
  const issues = validateContent('words.json', JSON.stringify(words)).join();
  assert.match(issues, /me amenaza/);
  assert.match(issues, /shelter/);
  assert.match(issues, /email/);
  assert.doesNotMatch(issues, /Example Street|private@example/);
});
